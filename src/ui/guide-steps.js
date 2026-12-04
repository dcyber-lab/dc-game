// 新手引导的步骤逻辑（纯函数：不依赖 DOM，也不读界面状态，可以在 Node 里直接测试）。
//
// 引导不记“走到第几步”，而是每次都从世界状态推出“现在该做什么”：第一个还没完成的步骤就是当前步骤。
// 所以玩家不按顺序操作、读档、回到检查点或整关重试之后，引导都能接上，也不会和世界状态说两种话。
//
// “做完没有”只看三样东西：正式世界的快照、草案生效后的世界，以及内核把“草案 + 已提交的队列”
// 推演到结束的结果（predicted）。引导自己不预测任何数字。
//
// 这里建议的做法（SUGGEST）只是对第一次玩最省事的一种：服务器全放进空机柜，维护期间让备份让路。
// 它不是唯一解，也不参与评价——能不能过关仍然只看内核按实际执行算出的结果。

import { fmtT, fmtClock, fmtDuration } from '../sim/format.js';
import { describeCommand } from '../sim/commands.js';
import { MIN } from '../sim/units.js';
import { leavesWithServers, autoSubnets, checkAccessPlan } from './plan.js';

/** 引导建议的做法（首关）。 */
export const SUGGEST = {
  rackId: 'rack-c',
  policies: [
    { src: 'cust-new', dst: 'storage', service: 'stor-data', action: 'allow' },
    { src: 'mgmt', dst: 'cust-new', service: 'ops', action: 'allow' },
  ],
  throttleGbps: 10,
};

export const GUIDE_STEP_IDS = ['goals', 'look', 'plan', 'commit', 'run', 'maint', 'go', 'finish'];

const OBJECTIVE_ORDER = ['delivery', 'access', 'maintenance', 'impact', 'backup', 'budget'];
const DELIVERY_COMMANDS = ['PlaceServers', 'ApplyNetworkConfig', 'RunValidation'];

const live = (job) => job.state === 'waiting' || job.state === 'running';

/** 两条限速命令是不是同一件事：同一个速度、同一个时刻。 */
export const sameRate = (a, b) => Number(a.gbps) === Number(b.gbps) && (a.executeAtMs ?? null) === (b.executeAtMs ?? null);

function objectiveLabel(snap, key) {
  switch (key) {
    case 'delivery': return '新客户交付';
    case 'access': return '访问隔离';
    case 'maintenance': return `${snap.devices[snap.objectives.maintenance.deviceId].name} 维护`;
    case 'impact': return '在线业务影响';
    case 'backup': return '备份';
    default: return '预算';
  }
}

/** 一条访问规则的说法，和网络配置表单里的选项一致。 */
export function ruleText(snap, rule) {
  const zone = (id) => (id === 'any' ? '任意分区' : snap.net.zones[id]?.name ?? id);
  const service = rule.service === 'any' ? '任意服务' : snap.net.services[rule.service]?.name ?? rule.service;
  return `${zone(rule.src)} → ${zone(rule.dst)} · ${service} · ${rule.action === 'allow' ? '允许' : '拒绝'}`;
}

/**
 * 引导建议的命令：按当前世界生成，交给界面放进草案（“替我做这一步”），测试里也直接用它们驱动内核。
 * world 是草案生效后的世界：网段要配在服务器将要落位的 Leaf 上。
 */
export function suggestedCommands(level, snap, world = snap) {
  const o = level.objectives;
  const wl = snap.workloads[o.delivery.workloadId];
  const stock = wl.sources.filter((id) => snap.devices[id].state === 'stock');
  const leaves = leavesWithServers(world, wl.zoneId).map((l) => l.leafId);
  const subnets = autoSubnets(world, wl.zoneId, leaves);
  const plan = level.maintenancePlans.find((p) => p.deviceId === o.maintenance.deviceId);
  const backup = snap.jobs[o.backup.jobId];
  const now = snap.timeMs;
  const windowEnd = plan.windowStartMs + plan.durationMs;

  const throttle = [];
  if (now < windowEnd) {
    const first = { type: 'SetBackupRate', jobId: backup.id, gbps: SUGGEST.throttleGbps };
    if (now < plan.windowStartMs) first.executeAtMs = plan.windowStartMs; // 维护已经开始时立即生效
    throttle.push(first, { type: 'SetBackupRate', jobId: backup.id, gbps: backup.maxKbps / 1e6, executeAtMs: windowEnd });
  }

  return {
    place: stock.length
      ? [{ type: 'PlaceServers', placements: stock.map((serverId) => ({ serverId, rackId: SUGGEST.rackId })) }]
      : [],
    netcfg: leaves.length && leaves.every((id) => subnets[id])
      ? [{
          type: 'ApplyNetworkConfig',
          zoneId: wl.zoneId,
          subnets: leaves.map((leafId) => ({ leafId, cidr: subnets[leafId], advertise: true })),
          policies: SUGGEST.policies.map((p) => ({ ...p })),
        }]
      : [],
    validate: [{ type: 'RunValidation', workloadId: wl.id }],
    schedule: [{ type: 'ScheduleMaintenance', deviceId: plan.deviceId, startAtMs: plan.windowStartMs }],
    throttle,
  };
}

/**
 * 时钟在走的时候，引导要替玩家拦住的两个时刻：过了就来不及了。
 * 只看正式世界（state 可以是内核状态，也可以是快照）。
 * @returns {{id: string, atMs: number, text: string}[]}
 */
export function guideGuards(level, state) {
  const out = [];
  const o = state.objectives;
  const rules = level.rules;
  const wl = state.workloads[level.objectives.delivery.workloadId];
  const servers = wl.sources.map((id) => state.devices[id]);

  // 交付：一台都还没领用时，从安装到通过验证的工期是确定的
  if (o.delivery.status === 'pending' && !wl.active && servers.every((d) => d.state === 'stock')) {
    const need = servers.length * rules.installMsPerServer + rules.bootMs + rules.applyConfigMs + rules.validateMs;
    const latest = o.delivery.deadlineMs - need;
    out.push({
      id: 'delivery',
      atMs: latest - MIN,
      text: `新客户从安装到通过验证一共要 ${fmtDuration(need)}，最晚 ${fmtT(latest)} 就得提交，否则赶不上 ${fmtT(o.delivery.deadlineMs)} 的交付期限。`,
    });
  }

  const m = o.maintenance;
  const scheduled = Object.values(state.jobs).some((j) => j.kind === 'maintenance' && j.data.deviceId === m.deviceId && live(j));
  if (m.status === 'pending' && !scheduled) {
    out.push({
      id: 'maintenance',
      atMs: m.windowStartMs - MIN,
      text: `${fmtT(m.windowStartMs)} 的维护窗口马上就到，${state.devices[m.deviceId].name} 的维护还没有提交：到点没有开始，这一项就失败了。`,
    });
  }
  return out;
}

/**
 * 时钟在走的时候，引导要不要替玩家停表：出了状况，或者轮到下一件需要动手的事。
 * 下一步本身就是“让时钟接着走”时不停。
 * @param {string|null} prevKey 上一次看到的 guideState().key
 * @param {object} g 现在的 guideState()
 * @param {object[]} [events] 这期间新增的日志
 * @returns {{reason: 'trouble'|'step', text: string}|null}
 */
export function guidePause(prevKey, g, events = []) {
  if (events.some((e) => e.tone === 'bad' && e.kind !== 'cmd')) {
    return { reason: 'trouble', text: '出状况了，时钟已暂停：先看看发生了什么。' };
  }
  if (prevKey !== null && g.key !== prevKey && g.step.id !== 'finish' && !g.item?.clock) {
    return { reason: 'step', text: `时钟已暂停。下一步：${g.step.title}${g.item ? ` · ${g.item.label}` : ''}` };
  }
  return null;
}

/**
 * @param {object} ctx
 * @param {object} ctx.level
 * @param {object} ctx.snap 正式世界的快照
 * @param {object} [ctx.world] 草案生效后的世界；没有草案时就是 snap
 * @param {object[]} [ctx.draft] 草案里的命令
 * @param {object[]} [ctx.results] 内核对每条草案的受理结果，与 draft 一一对应
 * @param {object|null} [ctx.predicted] “草案 + 已提交的队列”推演到结束的快照
 * @param {{fresh: boolean, maintenance?: boolean}|null} [ctx.preview] 玩家上一次主动预演：
 *   fresh 表示它仍然对应现在的世界和草案；maintenance 表示那次推演里已经包含了这次维护
 * @param {Record<string, boolean>} [ctx.seen] 已经点过“知道了”的说明步骤
 * @param {Record<string, boolean>} [ctx.skipped] 玩家选择跳过的步骤
 * @param {boolean} [ctx.hasCheckpoint] 有没有可以回去的检查点
 * @param {boolean} [ctx.running] 时钟是不是正在走（只影响“让时钟走”那两步的说法，不影响步骤的推导）
 */
export function guideState({
  level, snap, world = snap, draft = [], results = [], predicted = null, preview = null,
  seen = {}, skipped = {}, hasCheckpoint = false, running = false,
}) {
  const o = snap.objectives;
  const now = snap.timeMs;
  const settled = Boolean(snap.settled);
  const jobs = Object.values(snap.jobs);
  const wl = snap.workloads[level.objectives.delivery.workloadId];
  const zoneId = wl.zoneId;
  const plan = level.maintenancePlans.find((p) => p.deviceId === o.maintenance.deviceId);
  const maintDev = snap.devices[plan.deviceId];
  const windowStart = plan.windowStartMs;
  const windowEnd = windowStart + plan.durationMs;
  const backup = snap.jobs[level.objectives.backup.jobId];
  const maxGbps = backup.maxKbps / 1e6;
  const rack = snap.racks[SUGGEST.rackId];
  const suggest = suggestedCommands(level, snap, world);
  const ruleList = SUGGEST.policies.map((p, i) => `${'①②③④'[i]} ${ruleText(snap, p)}`).join('；');

  // 会被内核拒绝的草案不算数
  const accepted = draft.filter((_, i) => results[i]?.ok !== false);
  const drafted = (type) => accepted.some((c) => c.type === type);
  const fresh = Boolean(preview?.fresh);
  const sawMaint = Boolean(preview?.maintenance); // 玩家已经在预演里看过“维护期间会怎样”
  const started = now > 0 || snap.commandLog.length > 0 || draft.length > 0;

  // —— 交付 ——
  const stock = wl.sources.filter((id) => snap.devices[id].state === 'stock').length;
  const delivered = Boolean(wl.active);
  const placedPlan = wl.sources.every((id) => world.devices[id].state !== 'stock');
  const leaves = leavesWithServers(world, zoneId).map((l) => l.leafId);
  const cfgCmd = accepted.find((c) => c.type === 'ApplyNetworkConfig' && c.zoneId === zoneId);
  const cfgDraft = Boolean(cfgCmd);
  // 草案里的配置先过一遍规划时的访问检查：有问题当场就说，不用等排上验证才发现
  const planFails = cfgCmd
    ? checkAccessPlan(world, level, cfgCmd).filter((c) => !c.ok)
      .map((c) => ({ id: c.id, name: c.id === 'routes' ? c.label : `${c.kind === 'allow' ? '允许' : '禁止'}：${c.label}` }))
    : [];
  const cfgLive = jobs.some((j) => j.kind === 'apply-config' && live(j) && j.data.zoneId === zoneId);
  const cfgNow = leaves.length > 0 &&
    leaves.every((id) => Object.values(snap.net.subnets).some((s) => s.zoneId === zoneId && s.leafId === id));
  const valDraft = accepted.some((c) => c.type === 'RunValidation' && c.workloadId === wl.id);
  const valLive = jobs.some((j) => j.kind === 'validate' && live(j) && j.data.workloadId === wl.id);
  const valPlanned = valDraft || valLive;

  // 验证记录：最近一次实际的验证，以及预计中接下来的那一次
  const lastVal = snap.validations.length ? snap.validations[snap.validations.length - 1] : null;
  const valFailed = !delivered && Boolean(lastVal) && !lastVal.passed;
  const nextVal = predicted && predicted.validations.length > snap.validations.length
    ? predicted.validations[predicted.validations.length - 1]
    : null;
  const cfgCheckIds = new Set(['address', ...level.objectives.access.map((a) => a.id)]);
  const failedChecks = (v) => v.checks.filter((c) => !c.ok);
  const cfgFails = (v) => failedChecks(v).filter((c) => cfgCheckIds.has(c.id));
  const names = (checks) => checks.map((c) => `“${c.name}”`).join('、');

  let cfgProblem = null; // { checks, predicted }
  if (!delivered) {
    if (valPlanned && nextVal && !nextVal.passed && cfgFails(nextVal).length) {
      cfgProblem = { checks: cfgFails(nextVal), predicted: true };
    } else if (planFails.length) {
      cfgProblem = { checks: planFails, predicted: true };
    } else if (!valPlanned && valFailed && cfgFails(lastVal).length) {
      const redone = cfgDraft || cfgLive ||
        jobs.some((j) => j.kind === 'apply-config' && j.state === 'done' && j.finishedAtMs >= lastVal.t);
      if (!redone) cfgProblem = { checks: cfgFails(lastVal), predicted: false };
    }
  }
  // 验证预计会失败，但毛病不在网络配置上（比如上线后吞吐不够）
  const valProblem = !delivered && valPlanned && nextVal && !nextVal.passed && cfgFails(nextVal).length === 0
    ? failedChecks(nextVal)
    : null;

  const placeDone = delivered || placedPlan;
  const cfgDone = delivered || ((cfgDraft || cfgLive || cfgNow) && !cfgProblem);
  const valDone = delivered || (valPlanned && !valProblem);
  const planDone = placeDone && cfgDone && valDone;
  const deliveryInDraft = draft.some((c) => DELIVERY_COMMANDS.includes(c.type));
  const committed = delivered || (planDone && !deliveryInDraft);

  // —— 维护 ——
  const m = o.maintenance;
  const maintJob = jobs.some((j) => j.kind === 'maintenance' && j.data.deviceId === m.deviceId &&
    j.state !== 'cancelled' && j.state !== 'failed');
  const maintOver = m.status !== 'pending';
  const maintSet = drafted('ScheduleMaintenance') || maintJob || maintOver;

  // 已经安排上的限速（草案里的，加上已提交、到点才执行的），和建议的两条里还缺的
  const plannedRates = [
    ...accepted.filter((c) => c.type === 'SetBackupRate'),
    ...snap.timed.filter((x) => x.cmd.type === 'SetBackupRate').map((x) => ({ ...x.cmd, executeAtMs: x.atMs })),
  ];
  const missingRates = suggest.throttle.filter((cmd) => !plannedRates.some((p) => sameRate(p, cmd)));
  const throttled = plannedRates.length > 0 || backup.limitKbps < backup.maxKbps;

  // 已经无法挽回的条件，和“按现在的计划还会失败、但还来得及改”的条件
  const lost = OBJECTIVE_ORDER.filter((k) => o[k].status === 'failed');
  const fixable = predicted
    ? OBJECTIVE_ORDER.filter((k) => predicted.objectives[k].status === 'failed' && !lost.includes(k))
    : [];
  const willPass = Boolean(predicted?.settled?.passed);

  // —— 步骤 ——
  const steps = [];
  const add = (step) => {
    const items = step.items ?? [];
    const done = Boolean(skipped[step.id]) || (step.id !== 'finish' && settled) ||
      (items.length ? items.every((it) => it.done) : Boolean(step.done));
    steps.push({ ...step, items, done, skipped: Boolean(skipped[step.id]) });
  };

  add({
    id: 'goals',
    title: '今晚要办的三件事',
    body: `顶栏上列着这一关的交付条件：${fmtT(o.delivery.deadlineMs)} 前交付新客户，${fmtT(windowStart)}–${fmtT(windowEnd)} 完成 ${maintDev.name} 维护，` +
      `${fmtT(o.backup.deadlineMs)} 前传完备份；另外在线业务累计受影响不能超过 ${fmtDuration(level.rules.impactLimitMs)}，新客户的访问隔离要正确。` +
      '点其中一项可以看它的详情和当前状态。',
    ack: '知道了',
    target: 'goals',
    done: Boolean(seen.goals) || started,
  });

  add({
    id: 'look',
    title: '先看一眼现场',
    body: '时钟现在是暂停的，可以慢慢看。中间是机房的现状：“网络 / 机房 / 业务”三个视图看的是同一个世界，' +
      '点任何设备、链路或业务，就能看到它的详情。线上流动的色带是正在传输的业务流量：色带越粗速率越高，底下深色车道的宽度是链路容量。',
    ack: '开始规划',
    target: 'views',
    done: Boolean(seen.look) || started,
  });

  const cfgHint = () => {
    if (cfgProblem?.predicted) {
      return `按现在的草案，交付验证会卡在${names(cfgProblem.checks)}。重新打开“新客户网络配置”改正：访问规则应当是 ${ruleList}，网段要向 Fabric 宣告。`;
    }
    if (cfgProblem) {
      return `上一次交付验证没有通过：${names(cfgProblem.checks)}，底部“验证”标签里有每一项的原因。` +
        `重新打开“新客户网络配置”改正：访问规则应当是 ${ruleList}，网段要向 Fabric 宣告。`;
    }
    return `点“新客户网络配置”。网段已经自动分好，只差两条访问规则：${ruleList}。填好后“访问关系检查”会全部打勾，再点“加入草案”。`;
  };
  const valHint = () => {
    if (valProblem) {
      return `按现在的计划，交付验证通不过：${valProblem.map((c) => `${c.name}——${c.text}`).join('；')}。`;
    }
    if (valFailed && !valPlanned) return '上一次交付验证没有通过。改好以后再点一次“交付验证”，重新验证。';
    return '点“交付验证”，把验证也排进草案。它会等安装、启动和配置都完成后自动开始，通过了才算交付。';
  };

  add({
    id: 'plan',
    title: '规划新客户交付',
    items: [
      {
        id: 'place', label: '放置服务器', done: placeDone, target: 'act-place', modal: 'place',
        hint: `在“规划变更”里点“放置服务器”，给 ${wl.sources.length} 台新服务器选机柜。第一次玩可以直接点“全放 ${rack.label}”` +
          `（机柜 ${rack.label} 是空的），再点“加入草案”。草案不占用任何资源，随时能改。`,
        auto: suggest.place.length ? { kind: 'draft', commands: suggest.place, note: `把新服务器全放进机柜 ${rack.label}` } : null,
      },
      {
        id: 'netcfg', label: '配置网络', done: cfgDone, target: 'act-netcfg', modal: 'netcfg', hint: cfgHint(),
        auto: suggest.netcfg.length ? { kind: 'draft', commands: suggest.netcfg, note: '自动分配网段，并加上两条访问规则' } : null,
      },
      {
        id: 'validate', label: '交付验证', done: valDone, target: 'act-validate', hint: valHint(),
        auto: valProblem ? null : { kind: 'draft', commands: suggest.validate, note: '把交付验证排进草案' },
      },
    ],
  });

  add({
    id: 'commit',
    title: '预演，然后提交',
    items: [
      {
        id: 'preview', label: '预演', done: committed || fresh, target: 'preview', modal: 'preview',
        hint: `点底部草案栏的“预演”。内核会在世界副本上把草案一路推演到 ${fmtT(level.durationMs)}，逐项告诉你每个条件能不能达成；` +
          '正式世界不会动，预算也不会扣。',
        auto: { kind: 'preview' },
      },
      {
        id: 'commit', label: '提交', done: committed, target: 'commit',
        hint: '点“提交”（预演报告的右下角也有）。提交之后才会预留机位、端口和预算，作业开始排队执行。',
        auto: { kind: 'commit' },
      },
    ],
  });

  // “让时钟走”的两步：clock 标记告诉停表规则“这一步本身就是走时钟”；时钟已经在走时不再指着按钮
  const clockItem = (item) => ({
    ...item, clock: true, target: running ? null : 'clock', auto: running ? null : { kind: 'run' },
  });

  const eta = predicted?.objectives.delivery.atMs ?? null;
  add({
    id: 'run',
    title: '让时间走起来',
    items: [clockItem({
      id: 'run', label: '运行到交付', done: o.delivery.status !== 'pending',
      hint: `${running
        ? '时钟在走了（空格键暂停 / 继续）。'
        : '点顶栏的 2× 或 4× 让时钟走起来（空格键暂停 / 继续），“下一事件”可以直接跳到下一个作业完成的时刻。'}` +
        '底部“已提交”和时间线上能看到进度：安装 → 启动 → 下发配置 → 验证' +
        `${eta !== null ? `，预计 ${fmtT(eta)} 交付` : ''}。${maintSet ? '' : '交付之后引导会替你停下时钟，好安排维护。'}`,
    })],
  });

  const fixItem = () => {
    const key = fixable[0];
    const base = { id: 'fix', label: '让每一项都达成', done: fixable.length === 0, target: null, auto: null };
    if (!key) return { ...base, hint: '按现在的计划，每个条件都能达成。' };
    const p = predicted.objectives;
    switch (key) {
      case 'delivery':
        return {
          ...base, target: 'act-validate',
          hint: p.delivery.atMs === null
            ? '按现在的计划，新客户到结束都交付不了：检查放置、网络配置和交付验证是不是都在草案或队列里。'
            : `按现在的计划，新客户要到 ${fmtT(p.delivery.atMs)} 才能交付，晚于 ${fmtT(o.delivery.deadlineMs)} 的期限。`,
        };
      case 'access':
        return {
          ...base, target: 'act-netcfg',
          hint: `按现在的计划，访问隔离不符合要求${p.access.note ? `（${p.access.note}）` : ''}。重新打开“新客户网络配置”检查访问规则：应当是 ${ruleList}。`,
        };
      case 'maintenance':
        return {
          ...base, target: 'act-maint',
          hint: `按现在的计划，${maintDev.name} 维护不会按窗口完成${p.maintenance.note ? `（${p.maintenance.note}）` : ''}：开始时间必须正好是 ${fmtT(windowStart)}。`,
        };
      case 'impact': {
        const [worstId, worst] = Object.entries(p.impact.workloads).sort((a, b) => b[1].ms - a[1].ms)[0];
        const cause = worst.intervals[0]?.cause;
        return {
          ...base, target: 'act-rate', modal: 'rate',
          hint: `预演的结论：${snap.workloads[worstId].name}会累计受影响 ${fmtDuration(worst.ms)}，超过 ${fmtDuration(level.rules.impactLimitMs)}的上限` +
            `${cause ? `（${cause}）` : ''}。${maintDev.name} 维护期间只剩一台核心，跨机柜的流量挤在剩下的上联上，装不下时所有业务一起按比例降速。` +
            `最省事的办法是让备份让路：点“备份限速”，加两条定时限速——${fmtT(Math.max(windowStart, now))} 降到 ${SUGGEST.throttleGbps}G，${fmtT(windowEnd)} 恢复 ${maxGbps}G。` +
            '办法不止这一种，也可以花预算“新增上联”。',
          auto: missingRates.length
            ? { kind: 'draft', commands: missingRates, note: `维护期间把备份限到 ${SUGGEST.throttleGbps}G，结束后恢复 ${maxGbps}G` }
            : null,
        };
      }
      case 'backup': {
        // 降了速却没有恢复：两条限速只加了一条时的样子
        const restore = missingRates.find((c) => Number(c.gbps) === maxGbps);
        if (restore && throttled) {
          return {
            ...base, target: 'act-rate', modal: 'rate',
            hint: `限速还差一半：照现在的计划，备份降速之后一直没有恢复，到 ${fmtT(o.backup.deadlineMs)} 传不完。` +
              `再打开一次“备份限速”，加第二条：${fmtT(restore.executeAtMs)}（维护结束）恢复 ${maxGbps}G。`,
            auto: { kind: 'draft', commands: [restore], note: `${fmtT(restore.executeAtMs)} 把备份恢复到 ${maxGbps}G` },
          };
        }
        return {
          ...base, target: 'act-rate',
          hint: `按现在的计划，备份到 ${fmtT(o.backup.deadlineMs)} 传不完：限速压得太低，或者恢复得太晚。` +
            `把恢复 ${maxGbps}G 的时间提前，或者别压得那么低；也可以“新增上联”换容量。`,
        };
      }
      default:
        return { ...base, hint: '按现在的计划，支出会超过预算：去掉一项要花钱的变更。' };
    }
  };

  add({
    id: 'maint',
    title: `安排 ${maintDev.name} 维护`,
    items: [
      {
        id: 'schedule', label: '安排维护', done: maintSet, target: 'act-maint', modal: 'maint',
        hint: `${delivered ? '新客户已经交付。接下来' : ''}在“规划变更”里点“安排维护”：开始时间保持 ${fmtClock(windowStart)}（约定的窗口），` +
          '加入草案。提交之后到点自动开始，不用卡着时间点。',
        auto: { kind: 'draft', commands: suggest.schedule, note: `安排 ${maintDev.name} 在 ${fmtT(windowStart)} 开始维护` },
      },
      {
        // 预演是为了在提交前看见问题。看过之后（或者维护已经提交、看不看都得改），
        // 问题还没改完之前不用每改一笔就再预演一次；全部改好了再预演确认。
        id: 'check', label: '预演', target: 'preview', modal: 'preview',
        done: fresh ||
          ((maintJob || maintOver) && (draft.length === 0 || fixable.length > 0)) ||
          (sawMaint && fixable.length > 0),
        hint: willPass
          ? '再预演一次，确认每个条件都能达成。'
          : `点“预演”，看 ${maintDev.name} 停掉的 ${fmtDuration(plan.durationMs)}里会发生什么。`,
        auto: { kind: 'preview' },
      },
      fixItem(),
    ],
  });

  const cp = level.checkpoints[0];
  add({
    id: 'go',
    title: '提交，跑完这一夜',
    items: [
      {
        id: 'commit', label: '提交', done: draft.length === 0, target: 'commit',
        hint: `${willPass ? '预演里每个条件都能达成了。' : ''}点“提交 ${draft.length} 项”，把草案交给内核执行。`,
        auto: { kind: 'commit' },
      },
      clockItem({
        id: 'run', label: '运行到结算', done: settled,
        hint: `${running ? `时钟在走了，到 ${fmtT(level.durationMs)} 结算。` : `点 4× 跑到 ${fmtT(level.durationMs)}。`}` +
          `${cp && now < cp.atMs ? `${fmtT(cp.atMs)} 会自动建立检查点，万一后面出了岔子，可以回到那里重新安排。` : ''}` +
          `想看过程，可以切到“业务”视图看每项业务的实际速率，或者在 ${fmtT(windowStart)} 前后点一下 ${maintDev.name}。随时可以按空格暂停。`,
      }),
    ],
  });

  const passed = Boolean(snap.settled?.passed);
  add({
    id: 'finish',
    title: !settled ? '结算与复盘' : passed ? '通关了' : '这一局没过',
    body: !settled
      ? '时钟走到头就会结算，逐项给出结果和复盘。'
      : passed
        ? '结算报告里逐项列出了这套方案的实际表现和拿到的成就。这只是其中一种解法：把服务器放进机柜 B、新增一条上联，或者换一种限速时间，' +
          '成本和余量都不一样——“整关重试”可以再试别的。'
        : `结算报告的“发生了什么”写明了原因和当时的操作。${hasCheckpoint ? '“回到维护前检查点”可以保留已经完成的交付，只重新安排维护和备份；' : ''}` +
          '也可以“整关重试”。重来之后引导会接着陪你走。',
    ack: '结束引导',
    target: 'review',
    done: false,
  });

  const index = steps.findIndex((s) => !s.done);
  const step = steps[index];
  const item = step.items.find((it) => !it.done) ?? null;

  // —— 提醒 ——
  let warning = null;
  const rejected = draft.findIndex((_, i) => results[i]?.ok === false);
  if (!settled && lost.length) {
    warning = {
      kind: 'lost',
      lost,
      text: `${lost.map((k) => `“${objectiveLabel(snap, k)}”`).join('、')}已经没法达成，这一局过不了关了。可以接着练手，也可以重来。`,
    };
  } else if (!settled && rejected >= 0) {
    warning = {
      kind: 'rejected',
      text: `草案里的“${describeCommand(snap, draft[rejected])}”会被拒绝：${results[rejected].message}。点它右边的铅笔修改，或者把它移除。`,
    };
  } else if (!settled && !delivered && planDone && predicted?.objectives.delivery.status === 'failed') {
    // 该做的都排上了，算下来还是赶不上期限：照实说，不让玩家蒙在鼓里往下走
    warning = {
      kind: 'late',
      text: `${eta === null
        ? '按现在的计划，新客户到结束都交付不了。'
        : `按现在的计划，新客户要到 ${fmtT(eta)} 才能交付，赶不上 ${fmtT(o.delivery.deadlineMs)} 的期限。`}` +
        '施工队一次只做一件事：如果有别的施工排在前面，把“放置服务器”挪到最前面试试。' +
        '要是已经来不及，这一局就过不了关了——可以接着练手，也可以重来。',
    };
  }

  return {
    steps: steps.map((s) => ({ id: s.id, title: s.title, done: s.done, skipped: s.skipped })),
    total: steps.length,
    index,
    step,
    item,
    target: item ? item.target : step.target ?? null,
    key: `${step.id}:${item?.id ?? ''}`,
    warning,
    willPass,
  };
}
