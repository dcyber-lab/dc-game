// 界面状态与动作。
//
// 世界只有一份：S.game（仿真内核）。界面读取它的快照 S.snap，
// 所有修改都通过 game.dispatch 提交命令——按钮、表单和 CLI 走的是同一个入口。
// 草案（S.draft）只是“打算提交的命令列表”，不属于世界；
// 规划后的样子（S.plan）由内核在世界副本上试算得到，界面不自己推断。

import { Game } from '../sim/game.js';
import { firstNight } from '../levels/first-night.js';
import { fmtT } from '../sim/format.js';
import { runCli } from '../cli/cli.js';
import { DRAFT_PRIORITY, draftText, insertDraft, queueHasContent } from './plan.js';
import { guideState, guideGuards, guidePause } from './guide-steps.js';
import * as persist from './persist.js';

export const level = firstNight;

/** 1 倍速下，现实 1 秒 = 游戏 10 秒：50 分钟的夜班约等于 5 分钟现实时间。 */
export const GAME_MS_PER_REAL_MS = 10;
export const SPEEDS = [1, 2, 4];

const VIEW_IDS = ['net', 'room', 'biz'];
const TAB_IDS = ['queue', 'events', 'verify', 'cli'];
const SEL_TABLES = { device: 'devices', link: 'links', rack: 'racks', workload: 'workloads', job: 'jobs' };
const GOAL_IDS = ['delivery', 'maintenance', 'backup', 'impact', 'access'];

export const S = {
  game: null,
  gameId: 0, // 每次换一局（重试、读档）都会递增，用来让各种缓存失效
  runId: '',
  snap: null,

  speed: 0, // 0 = 暂停
  resumeSpeed: 1,
  autoPaused: false, // 因切到后台而自动暂停

  view: 'net', // net | room | biz
  sel: null, // { kind: device|link|rack|workload|job|objective, id }
  hoverWl: null,

  draft: [], // [{ id, cmd, error? }]
  draftSeq: 0,
  plan: null, // 草案在世界副本上的试算结果
  forecast: null, // 已提交队列的时间预测
  preview: null, // 玩家主动发起的预演报告
  lastCommit: null,

  modal: null,
  modalResume: 0,
  tab: 'queue', // queue | events | verify | cli
  bottomCollapsed: null, // null = 跟着内容走（见 isBottomCollapsed）；true / false = 玩家自己开合过
  eventFilter: 'all',
  cli: { out: [], history: [], cursor: -1 },
  toasts: [],
  toastSeq: 0,

  saves: [],
  storage: 'memory',
  checkpoints: {}, // 检查点 id → { save, draft, timeMs }
  whatIf: null,
  reviewShown: false,
  logSeen: 0,
  briefed: false,

  // 新手引导。当前该做哪一步不存在这里：每次都由 guideNow() 从世界状态推出来。
  guide: {
    on: false,
    known: false, // 玩家已经用过或拒绝过引导：简报里不再主推
    seen: {}, // 点过“知道了”的说明步骤
    skipped: {}, // 这一局里跳过的步骤
    fired: {}, // 这一局里已经拦过的时刻
    last: null, // 上一次看到的步骤，用来判断要不要停表
    flash: null, // “指给我看”正在闪的目标
  },
};

// —— 订阅 ——

const listeners = new Set();
let scheduled = false;
let guideCache = null; // 见 guideNow()：任何状态变化都会让它失效

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify() {
  guideCache = null;
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    for (const fn of listeners) fn();
  });
}

// —— 快照、预测与规划 ——

const clone = (v) => JSON.parse(JSON.stringify(v));
const draftKey = () => JSON.stringify(S.draft.map((d) => d.cmd));

function refreshForecast() {
  if (S.forecast && S.forecast.rev === S.snap.rev && S.forecast.gameId === S.gameId) return;
  // 已提交的作业什么时候开始、什么时候结束：让内核在副本上跑一遍，而不是在界面里重写排程规则
  const p = S.game.preview({});
  S.forecast = { rev: S.snap.rev, gameId: S.gameId, jobs: p.final.jobs, final: p.final };
}

function refreshPlan(force) {
  if (S.draft.length === 0) {
    S.plan = null;
    return;
  }
  const key = draftKey();
  const now = performance.now();
  const same = S.plan && S.plan.key === key && S.plan.rev === S.snap.rev && S.plan.gameId === S.gameId;
  if (same && !force && (S.plan.timeMs === S.snap.timeMs || now - S.plan.madeAt < 1000)) return;
  const p = S.game.preview({ commands: S.draft.map((d) => d.cmd) });
  S.plan = {
    key, rev: S.snap.rev, gameId: S.gameId, timeMs: S.snap.timeMs, madeAt: now,
    results: p.commands.map((c) => c.result),
    after: p.afterCommands, // 提交后那一刻的世界：机位、端口、预算的预留情况
    jobs: p.final.jobs, // 草案里的作业预计何时进行
    final: p.final, // 草案和已提交的队列一起推演到结束的世界
  };
}

/** 重新读取快照并刷新派生数据。 */
export function sync(force = false) {
  S.snap = S.game.getSnapshot();
  refreshForecast();
  refreshPlan(force);
  const events = S.snap.log.slice(S.logSeen);
  noteNewEvents();
  guideWatch(events);
  if (S.snap.settled && !S.reviewShown) {
    S.reviewShown = true;
    S.speed = 0;
    S.modal = { type: 'review' };
    S.modalResume = 0;
    S.toasts = []; // 结算报告会完整交代结果，不让提示条压在上面
    autosave();
  }
  notify();
}

function noteNewEvents() {
  const log = S.snap.log;
  for (let i = S.logSeen; i < log.length; i++) {
    const e = log[i];
    // 只有出问题才弹提示；其余事件看底部标签栏的“最近事件”和事件记录
    if (e.kind === 'cmd' || (e.tone !== 'bad' && e.tone !== 'warn')) continue;
    toast(`${fmtT(e.t)} ${e.msg}`, e.tone);
  }
  S.logSeen = log.length;
}

// —— 提示 ——

/** @param {string} [slot] 同一个 slot 的提示只留最新的一条（引导连着说几句话时不叠成一摞） */
export function toast(text, tone = 'info', slot = null) {
  const id = ++S.toastSeq;
  S.toasts = [...S.toasts.filter((t) => !slot || t.slot !== slot).slice(-2), { id, text, tone, slot }];
  setTimeout(() => {
    S.toasts = S.toasts.filter((t) => t.id !== id);
    notify();
  }, tone === 'bad' ? 8000 : 4500);
  notify();
}

export function dismissToast(id) {
  S.toasts = S.toasts.filter((t) => t.id !== id);
  notify();
}

// —— 时钟 ——

export function setSpeed(n) {
  if (S.snap.settled) n = 0;
  if (n && !S.speed) {
    lastTickAt = null;
    // 引导只对时钟走起来之后发生的变化停表；停着的时候做了什么不算
    guideCache = null;
    S.guide.last = guideNow()?.key ?? null;
  }
  S.speed = n;
  if (n) S.resumeSpeed = n;
  S.autoPaused = false;
  if (!n) autosave();
  notify();
}

export function togglePause() {
  setSpeed(S.speed ? 0 : S.resumeSpeed || 1);
}

function captureCheckpoint(cp) {
  const data = { save: S.game.serialize(), draft: S.draft.map((d) => clone(d.cmd)), timeMs: S.game.timeMs, name: cp.name };
  S.checkpoints = { ...S.checkpoints, [cp.id]: data };
  persist.put({
    id: `cp:${cp.id}`, kind: 'checkpoint', name: cp.name, savedAt: Date.now(), timeMs: data.timeMs, runId: S.runId, data,
  }).then(refreshSaves);
  toast(`已建立${cp.name}（${fmtT(cp.atMs)}）：失败后可以回到这里重新安排`, 'info');
}

function advanceGame(targetMs) {
  let target = Math.min(targetMs, level.durationMs);
  // 引导开着时，在“过了就来不及”的时刻之前停一下（每局每个时刻只拦一次）
  const guard = S.guide.on
    ? guideGuards(level, S.game.state).filter((g) => !S.guide.fired[g.id] && target >= g.atMs).sort((a, b) => a.atMs - b.atMs)[0]
    : null;
  if (guard) target = Math.max(S.game.timeMs, guard.atMs);
  for (const cp of level.checkpoints) {
    if (S.game.timeMs < cp.atMs && target >= cp.atMs) {
      S.game.advanceTo(cp.atMs);
      if (!S.game.settled) captureCheckpoint(cp);
    }
  }
  S.game.advanceTo(target);
  if (guard) {
    S.guide.fired = { ...S.guide.fired, [guard.id]: true };
    S.speed = 0;
    toast(`引导：${guard.text}`, 'warn', 'guide');
  }
}

/** 暂停并跳到下一个事件（作业完成、定时命令、期限等）。 */
export function stepNext() {
  if (S.snap.settled) return;
  S.speed = 0;
  const next = S.snap.nextEventMs;
  if (next !== null) advanceGame(next);
  sync();
  autosave();
}

let lastTickAt = null;
let carry = 0;
let lastSyncAt = 0;
let lastAutosaveAt = 0;

/** 由 requestAnimationFrame 驱动。游戏时间按 100ms 的步长推进，画面刷新率不影响结果。 */
export function tick(nowMs) {
  if (!S.game || !S.speed || S.snap.settled) {
    lastTickAt = null;
    return;
  }
  if (lastTickAt === null) {
    lastTickAt = nowMs;
    return;
  }
  const dt = Math.min(nowMs - lastTickAt, 250);
  lastTickAt = nowMs;
  carry += dt * GAME_MS_PER_REAL_MS * S.speed;
  const step = level.rules.stepMs;
  const steps = Math.floor(carry / step);
  if (steps <= 0) return;
  carry -= steps * step;
  const logBefore = S.game.state.log.length;
  advanceGame(S.game.timeMs + steps * step);
  // 画面每秒刷新十来次就够了；有新事件、结算或被引导停表时立即刷新
  if (nowMs - lastSyncAt >= 80 || S.game.settled || !S.speed || S.game.state.log.length !== logBefore) {
    lastSyncAt = nowMs;
    sync();
  }
  if (nowMs - lastAutosaveAt > 15000) {
    lastAutosaveAt = nowMs;
    autosave();
  }
}

/** 切到后台时自动暂停（设计文档 3.3）。 */
export function onHidden() {
  if (S.game && S.speed) {
    S.speed = 0;
    S.autoPaused = true;
    notify();
  }
  autosave();
}

// —— 选择与视图 ——

export function select(kind, id) {
  S.sel = kind && id ? { kind, id } : null;
  S.whatIf = null;
  notify();
}

export function setView(view) {
  S.view = view;
  notify();
}

export function setTab(tab) {
  S.tab = tab;
  notify();
}

export function set(patch) {
  Object.assign(S, patch);
  notify();
}

/**
 * 底部面板现在是不是收起的。玩家没有自己开合过时跟着内容走：
 * 草案和已提交的队列都空着，面板里只有说明文字，就先收起来，把地方让给场景。
 */
export function isBottomCollapsed() {
  if (S.bottomCollapsed !== null) return S.bottomCollapsed;
  return S.tab === 'queue' && !queueHasContent(S.snap, S.draft);
}

export function openModal(modal) {
  if (!S.modal) S.modalResume = S.speed;
  S.speed = 0;
  S.modal = modal;
  notify();
}

export function closeModal() {
  const resume = S.modalResume;
  const closing = S.modal;
  S.modal = null;
  S.modalResume = 0;
  if (closing?.type === 'brief') {
    S.briefed = true;
    // 第一次来的玩家，不管怎么关掉简报都先跟着引导走；明确说了不要的除外（guideDecline）
    if (!S.guide.known) guideStart();
  }
  if (resume && !S.snap.settled) setSpeed(resume);
  else notify();
}

// —— 命令 ——

/** 向内核提交一条命令（立即执行的操作，如取消作业）。 */
export function dispatch(cmd) {
  const result = S.game.dispatch(cmd);
  sync(true);
  autosave();
  if (!result.ok) toast(`已拒绝：${result.message}`, 'bad');
  return result;
}

function putDraft(cmd) {
  S.draft = insertDraft(S.draft, clone(cmd), ++S.draftSeq).list;
  S.lastCommit = null;
  if (S.tab !== 'queue') S.tab = 'queue';
  sync(true);
}

/** 加入或更新一条草案。 */
export function draftPut(cmd) {
  // 草案从无到有：下一步要用的“预演”和“提交”都在底部面板里，哪怕玩家之前把它收起过，也重新让它跟着内容展开
  if (S.draft.length === 0) S.bottomCollapsed = null;
  putDraft(cmd);
}

export function draftRemove(id) {
  S.draft = S.draft.filter((d) => d.id !== id);
  sync(true);
}

export function draftRemoveType(type) {
  S.draft = S.draft.filter((d) => d.cmd.type !== type);
  sync(true);
}

export function draftMove(id, delta) {
  const i = S.draft.findIndex((d) => d.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= S.draft.length) return;
  const next = S.draft.slice();
  [next[i], next[j]] = [next[j], next[i]];
  S.draft = next;
  sync(true);
}

export function draftClear() {
  S.draft = [];
  sync(true);
}

export function draftFind(type) {
  return S.draft.find((d) => d.cmd.type === type) ?? null;
}

/** 修改一条草案：移除原条目，再按新命令放入（时间或对象变了也只保留一条）。 */
export function draftReplace(id, cmd) {
  S.draft = S.draft.filter((d) => d.id !== id);
  putDraft(cmd);
}

/**
 * 在草案的上下文里试提交一条命令：由内核在世界副本上校验，正式世界不变。
 * @param {object} cmd
 * @param {number|null} [replaceId] 正在修改的草案条目；试算时先把它拿掉
 * @returns {{result: object, after: object}} 内核的受理结果，以及提交后那一刻的世界
 */
export function tryCommand(cmd, replaceId = null) {
  const base = replaceId === null ? S.draft : S.draft.filter((d) => d.id !== replaceId);
  const { list, index } = insertDraft(base, cmd, -1);
  const p = S.game.preview({ commands: list.slice(0, index + 1).map((d) => d.cmd), untilMs: S.game.timeMs });
  return { result: p.commands[index].result, after: p.afterCommands };
}

/** 提交草案：逐条交给内核。被拒绝的条目留在草案里并写明原因。 */
export function commitDraft() {
  if (S.draft.length === 0) return;
  const results = [];
  const rest = [];
  for (const item of S.draft) {
    const result = S.game.dispatch(item.cmd);
    results.push({ cmd: item.cmd, result });
    if (!result.ok) rest.push({ ...item, error: result.message });
  }
  S.draft = rest;
  S.lastCommit = { atMs: S.game.timeMs, results };
  S.preview = null;
  const ok = results.filter((r) => r.result.ok).length;
  sync(true);
  autosave();
  if (rest.length === 0) toast(`已提交 ${ok} 项变更，开始按队列执行`, 'good');
  else toast(`提交了 ${ok} 项；${rest.length} 项被拒绝，仍留在草案里`, 'bad');
}

// —— 预演 ——

export function runPreview() {
  const result = S.game.preview({ commands: S.draft.map((d) => d.cmd) });
  S.preview = {
    result,
    key: draftKey(),
    version: S.snap.version,
    gameId: S.gameId,
    draft: S.draft.map((d) => clone(d.cmd)),
    logLen: S.snap.log.length, // 这之后的日志都是预演里“将要发生”的事
  };
  openModal({ type: 'preview' });
}

/** 预演所依据的快照或草案是否已经变化。 */
export function previewStale() {
  const p = S.preview;
  return !p || p.gameId !== S.gameId || p.version !== S.snap.version || p.key !== draftKey();
}

// —— 新手引导 ——

const GUIDE_PREF = 'dc-game:guide';

/** 那次预演推演的世界里，有没有本关要求的那次维护（玩家是不是已经看过“维护期间会怎样”）。 */
function previewHasMaintenance(p) {
  const deviceId = level.objectives.maintenance.deviceId;
  return Object.values(p.result.final.jobs).some((j) => j.kind === 'maintenance' && j.data.deviceId === deviceId && j.state !== 'cancelled');
}

/**
 * 引导现在指向哪一步（见 guide-steps.js）。引导关着时返回 null。
 * 结果在两次 notify() 之间复用：一轮重绘里各处问到的是同一个答案。
 */
export function guideNow() {
  if (!S.guide.on || !S.snap) return null;
  if (!guideCache) {
    guideCache = guideState({
      level,
      snap: S.snap,
      world: S.plan?.after ?? S.snap,
      draft: S.draft.map((d) => d.cmd),
      results: S.plan?.results ?? [],
      predicted: S.plan?.final ?? S.forecast?.final ?? null,
      preview: S.preview && S.preview.gameId === S.gameId
        ? { fresh: !previewStale(), maintenance: previewHasMaintenance(S.preview) }
        : null,
      seen: S.guide.seen,
      skipped: S.guide.skipped,
      hasCheckpoint: Boolean(S.checkpoints['pre-maint']),
      running: S.speed > 0,
    });
  }
  return guideCache;
}

/** 时钟在走的时候，替玩家在该动手的地方停下来。 */
function guideWatch(events) {
  if (!S.guide.on) return;
  guideCache = null;
  const g = guideNow();
  const pause = S.speed && !S.snap.settled ? guidePause(S.guide.last, g, events) : null;
  S.guide.last = g.key;
  if (pause) {
    S.speed = 0;
    toast(`引导：${pause.text}`, pause.reason === 'trouble' ? 'warn' : 'info', 'guide');
  }
}

/** 引导正指着的界面元素要加的 class；对话框打开时主界面上不指。 */
export function guideClass(id) {
  if (!S.guide.on || S.modal) return '';
  if (guideNow()?.target !== id) return '';
  return S.guide.flash === id ? 'is-guide-on is-guide-flash' : 'is-guide-on';
}

function loadGuidePref() {
  try {
    const pref = JSON.parse(localStorage.getItem(GUIDE_PREF) ?? 'null');
    return pref && typeof pref === 'object' ? pref : null;
  } catch {
    return null; // 存储不可用：每次打开都当作第一次来
  }
}

function saveGuidePref() {
  try {
    localStorage.setItem(GUIDE_PREF, JSON.stringify({ on: S.guide.on, seen: S.guide.seen }));
  } catch {
    // 记不住也不影响这一次
  }
}

const flags = (v) => (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).slice(0, 20).map((k) => [k, true])) : {});

function restoreGuide(pref, extra = {}) {
  if (!pref) return;
  S.guide = { ...S.guide, on: Boolean(pref.on), known: true, seen: flags(pref.seen), skipped: flags(extra.skipped), last: null };
}

export function guideStart() {
  S.guide = { on: true, known: true, seen: {}, skipped: {}, fired: {}, last: null, flash: null };
  guideCache = null;
  S.guide.last = guideNow()?.key ?? null;
  saveGuidePref();
  notify();
}

export function guideStop() {
  S.guide = { ...S.guide, on: false, known: true, flash: null };
  saveGuidePref();
  toast('引导已关闭。想再看的时候，点顶栏的“引导”。', 'info');
}

/** 第一次来但明确不要引导。 */
export function guideDecline() {
  S.guide = { ...S.guide, on: false, known: true };
  saveGuidePref();
  notify();
}

/** 说明步骤点了“知道了”。 */
export function guideAck(id) {
  S.guide.seen = { ...S.guide.seen, [id]: true };
  saveGuidePref();
  notify();
}

export function guideSkip(id) {
  S.guide.skipped = { ...S.guide.skipped, [id]: true };
  notify();
}

let flashTimer = 0;

/** “指给我看”：让目标闪一下。 */
export function guideFlash(id) {
  S.guide.flash = id;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    S.guide.flash = null;
    notify();
  }, 1800);
  notify();
}

/** 故障依赖分析：假设一些设备失效。 */
export function runWhatIf(key, deviceIds) {
  S.whatIf = { key, rev: S.snap.rev, ids: deviceIds, affected: S.game.whatIfFailed(deviceIds) };
  notify();
}

// —— CLI ——

export function cliRun(line) {
  const text = line.trim();
  if (!text) return;
  const cli = S.cli;
  cli.history = [...cli.history.filter((h) => h !== text), text].slice(-50);
  cli.cursor = -1;
  if (text === 'clear') {
    cli.out = [];
    notify();
    return;
  }
  const r = runCli(S.game, text);
  cli.out = [...cli.out, { kind: 'input', text, t: S.game.timeMs }, ...r.output].slice(-300);
  if (r.result) {
    sync(true);
    autosave();
  } else {
    notify();
  }
}

// —— 新局、读档、存档 ——

function installGame(game, opts = {}) {
  S.game = game;
  S.gameId += 1;
  S.runId = opts.runId ?? Date.now().toString(36);
  S.draft = (opts.draft ?? []).map((cmd) => ({ id: ++S.draftSeq, cmd }));
  S.plan = null;
  S.forecast = null;
  S.preview = null;
  S.lastCommit = null;
  S.whatIf = null;
  S.speed = 0;
  S.autoPaused = false;
  S.reviewShown = false;
  S.logSeen = game.state.log.length;
  S.checkpoints = opts.checkpoints ?? {};
  S.bottomCollapsed = null; // 换了一局：底部面板重新跟着内容走
  S.guide = { ...S.guide, skipped: {}, fired: {}, last: null, flash: null }; // 换了一局：跳过的步骤和拦过的时刻重新算
  if (S.sel && S.sel.kind === 'job') S.sel = null;
  S.toasts = []; // 上一个世界留下的提示不再作数
  carry = 0;
  lastTickAt = null;
  sync(true);
}

/** 整关重试。 */
export function newGame() {
  installGame(Game.create(level));
  S.modal = null;
  S.modalResume = 0;
  persist.remove('cp:pre-maint').then(refreshSaves);
  autosave();
  notify();
}

/** 回到检查点重新安排（设计文档 7.5）。 */
export function loadCheckpoint(id) {
  const cp = S.checkpoints[id];
  if (!cp) return;
  installGame(Game.load(level, cp.save), { draft: clone(cp.draft), runId: S.runId, checkpoints: S.checkpoints });
  S.modal = null;
  S.modalResume = 0;
  toast(`已回到${cp.name}（${fmtT(cp.timeMs)}），时钟已暂停`, 'info');
}

export async function refreshSaves() {
  S.saves = await persist.list();
  S.storage = persist.backendName();
  notify();
}

export async function autosave() {
  if (!S.game) return;
  await persist.put({
    id: 'autosave', kind: 'auto', name: '自动存档', savedAt: Date.now(), timeMs: S.game.timeMs, runId: S.runId,
    settled: Boolean(S.game.settled),
    data: { save: S.game.serialize(), draft: S.draft.map((d) => d.cmd) },
  });
  refreshSaves();
}

export async function saveManual(name) {
  const label = name.trim() || `手动存档 ${fmtT(S.game.timeMs)}`;
  await persist.put({
    id: `m:${Date.now().toString(36)}`, kind: 'manual', name: label, savedAt: Date.now(), timeMs: S.game.timeMs, runId: S.runId,
    settled: Boolean(S.game.settled),
    data: { save: S.game.serialize(), draft: S.draft.map((d) => d.cmd) },
  });
  await refreshSaves();
  toast(`已保存：${label}`, 'good');
}

/** 读取一条存档。失败时返回错误说明，世界保持不变。 */
export async function loadRecord(id) {
  const rec = await persist.get(id);
  if (!rec) return '这条存档已经不存在';
  try {
    const game = Game.load(level, rec.data.save);
    const checkpoints = {};
    if (rec.kind === 'checkpoint') checkpoints['pre-maint'] = rec.data;
    else {
      const cp = await persist.get('cp:pre-maint');
      if (cp && cp.runId === rec.runId && cp.timeMs <= rec.timeMs) checkpoints['pre-maint'] = cp.data;
    }
    installGame(game, { draft: clone(rec.data.draft ?? []), runId: rec.runId, checkpoints });
    S.modal = null;
    S.modalResume = 0;
    toast(`已读取“${rec.name}”（${fmtT(rec.timeMs)}），时钟已暂停`, 'info');
    return null;
  } catch (err) {
    return err.message;
  }
}

export async function deleteRecord(id) {
  await persist.remove(id);
  await refreshSaves();
}

/** 导出的文本就是内核存档，外加一份草案；内核读档时会忽略它不认识的字段。 */
export function exportText() {
  return JSON.stringify({ ...S.game.serialize(), draft: S.draft.map((d) => d.cmd) });
}

/** 外来的草案只留下内核能看懂的命令。 */
function sanitizeDraft(game, list) {
  if (!Array.isArray(list)) return [];
  const snap = game.getSnapshot();
  const out = [];
  for (const cmd of list.slice(0, 40)) {
    try {
      if (!cmd || typeof cmd !== 'object' || !(cmd.type in DRAFT_PRIORITY)) continue;
      draftText(snap, level, cmd);
      game.preview({ commands: [cmd], untilMs: game.timeMs });
      out.push(clone(cmd));
    } catch {
      // 看不懂的草案直接丢弃
    }
  }
  return out;
}

/** 从文本导入存档。失败时返回错误说明。 */
export function importText(text) {
  try {
    let doc;
    try {
      doc = JSON.parse(text.trim());
    } catch {
      throw new Error('这段文本不是有效的 JSON，可能没有复制完整');
    }
    const game = Game.load(level, doc);
    installGame(game, { draft: sanitizeDraft(game, doc.draft) });
    S.modal = null;
    S.modalResume = 0;
    autosave();
    toast(`已导入存档（${fmtT(S.game.timeMs)}），时钟已暂停`, 'info');
    return null;
  } catch (err) {
    return err.message;
  }
}

/** 上一版页面带过来的选择，只在它指的东西还在时保留。 */
function validSel(snap, sel) {
  if (!sel || typeof sel.kind !== 'string' || typeof sel.id !== 'string') return null;
  if (sel.kind === 'objective') return GOAL_IDS.includes(sel.id) ? { kind: sel.kind, id: sel.id } : null;
  const table = SEL_TABLES[sel.kind];
  return table && snap[table]?.[sel.id] ? { kind: sel.kind, id: sel.id } : null;
}

/**
 * 启动：探测本地存储，准备一局新游戏；如果有未完成的自动存档，由简报页询问是否继续。
 * hotData 是托管页面换新版本时带过来的那一局（见 hotState），有就直接接着玩。
 */
export async function boot(hotData) {
  installGame(Game.create(level));
  S.storage = await persist.init();
  await refreshSaves();
  if (hotData?.save) {
    try {
      const game = Game.load(level, hotData.save);
      const checkpoints = {};
      const cp = await persist.get('cp:pre-maint');
      if (cp && cp.runId === hotData.runId && cp.timeMs <= game.timeMs) checkpoints['pre-maint'] = cp.data;
      installGame(game, {
        draft: sanitizeDraft(game, hotData.draft),
        runId: typeof hotData.runId === 'string' ? hotData.runId : undefined,
        checkpoints,
      });
      const ui = hotData.ui ?? {};
      if (VIEW_IDS.includes(ui.view)) S.view = ui.view;
      if (TAB_IDS.includes(ui.tab)) S.tab = ui.tab;
      if (typeof ui.bottom === 'boolean') S.bottomCollapsed = ui.bottom;
      S.sel = validSel(S.snap, ui.sel);
      S.briefed = Boolean(ui.briefed);
      restoreGuide(ui.guide && typeof ui.guide === 'object' ? ui.guide : loadGuidePref(), ui.guide ?? {});
      if (!S.snap.settled) S.modal = null; // 已结算的一局接着显示结算报告
      sync(true);
      return;
    } catch {
      // 版本不兼容时从头开始
    }
  }
  restoreGuide(loadGuidePref());
  const auto = S.saves.find((s) => s.id === 'autosave');
  S.modal = { type: 'brief', resume: auto && auto.timeMs > 0 && !auto.settled ? auto : null };
  sync(true);
}

/** 页面热更新时要保留的状态。 */
export function hotState() {
  if (!S.game) return null;
  return {
    save: S.game.serialize(),
    draft: S.draft.map((d) => d.cmd),
    runId: S.runId,
    ui: {
      view: S.view, tab: S.tab, bottom: S.bottomCollapsed, sel: S.sel, briefed: S.briefed,
      guide: { on: S.guide.on, seen: S.guide.seen, skipped: S.guide.skipped },
    },
  };
}
