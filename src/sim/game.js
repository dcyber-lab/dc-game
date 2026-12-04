// Game：仿真内核对外的唯一入口（设计文档 11.2 / 12.3）。
//
//   game.dispatch(cmd)        校验并执行一条命令（GUI 与 CLI 共用）
//   game.advanceTo(ms)        推进游戏时钟
//   game.getSnapshot()        只读快照，带版本号
//   game.preview(plan)        在世界副本上预演，不改动正式世界
//   game.serialize() / load   存档与读档
//
// 内核不依赖 DOM、渲染库或真实时间。相同的关卡、种子和按游戏时间记录的命令，
// 无论以什么倍速、什么分片方式推进，或中途存读档，结果都一致。

import { KERNEL_VERSION } from './units.js';
import { createInitialState } from './state.js';
import { solveNetwork } from './solve.js';
import { buildForwarding, checkConnection, routeFromLeaf } from './network.js';
import { executeCommand, runTimedCommands, nextTimedTime } from './commands.js';
import { runJobs, nextJobTime } from './jobs.js';
import {
  integrate, settleTransfers, nextProgressTime, checkDeadlines, rollSegment, computePerf,
} from './progress.js';

const SAVE_FORMAT = 'dc-game-save';
const SAVE_VERSION = 1;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export class Game {
  /**
   * 请使用 Game.create / Game.load，而不是直接调用构造函数。
   * @param {object} level
   * @param {object} state
   * @param {{freeze?: boolean, preview?: boolean}} [opts] freeze：冻结快照，测试时用来发现误改
   */
  constructor(level, state, opts = {}) {
    this.level = level;
    this.state = state;
    this.opts = opts;
    this.isPreview = Boolean(opts.preview);
    this._net = null; // 派生的网络求解结果，状态变化后置空
    this._version = 0; // 任何变化（包括时间推进）都会递增
    this._snapshot = null;
    this._settle();
  }

  /** 从关卡定义开始一局新游戏。 */
  static create(level, opts) {
    return new Game(level, createInitialState(level), opts);
  }

  get timeMs() {
    return this.state.timeMs;
  }

  get settled() {
    return this.state.settled;
  }

  // —— 派生状态 ——

  /** 当前的网络求解结果。只在状态变化后重算，同一时刻内多次读取得到同一个对象。 */
  net() {
    if (!this._net) {
      this._net = solveNetwork(this.state, this.level);
      if (this.opts.freeze) deepFreeze(this._net);
      if (!this.state.settled) rollSegment(this.state, this._net);
    }
    return this._net;
  }

  _touch() {
    this._net = null;
    this._version += 1;
    this._snapshot = null;
  }

  /** 处理当前时刻到期的一切：完成的作业 → 可开始的作业 → 定时命令，直到稳定；然后检查期限。 */
  _settle() {
    const s = this.state;
    if (s.settled) return;
    for (;;) {
      const jobs = runJobs(s, this.level, s.timeMs);
      const timed = runTimedCommands(s, this.level, s.timeMs);
      if (!jobs && !timed) break;
      this._touch();
    }
    const before = s.log.length;
    checkDeadlines(s, this.level, this.net(), s.timeMs);
    if (s.log.length !== before || s.settled) {
      this._version += 1;
      this._snapshot = null;
    }
  }

  // —— 时间 ——

  /** 下一个事件的游戏时间（严格晚于当前时间）；已结算时返回 null。 */
  nextEventTimeMs() {
    const s = this.state;
    if (s.settled) return null;
    const now = s.timeMs;
    const candidates = [
      nextJobTime(s, now),
      nextTimedTime(s, now),
      nextProgressTime(s, this.level, this.net(), now),
    ].filter((t) => t !== null);
    return candidates.length ? Math.min(...candidates) : null;
  }

  /**
   * 把游戏时钟推进到 targetMs（不会超过关卡结束时间）。
   * 每一步：用旧状态结算到下一个事件时刻 → 标记已传完的数据和已完成的作业 →
   * 按时间和稳定序号处理同刻命令 → 重算路径和速率 → 检查期限。
   */
  advanceTo(targetMs) {
    const s = this.state;
    const target = Math.min(Math.floor(targetMs), this.level.durationMs);
    while (!s.settled && s.timeMs < target) {
      const next = this.nextEventTimeMs();
      const until = next === null ? target : Math.min(next, target);
      integrate(s, this.level, this.net(), s.timeMs, until);
      s.timeMs = until;
      this._version += 1;
      this._snapshot = null;
      if (settleTransfers(s, until)) this._touch();
      this._settle();
    }
    return s.timeMs;
  }

  // —— 命令 ——

  /** 校验并执行一条命令。命令对象不会被修改。 */
  dispatch(cmd) {
    const s = this.state;
    if (s.settled) {
      return { ok: false, code: 'precondition', message: '本关已经结算，不能再提交命令；可以重试或回到检查点' };
    }
    const copy = clone(cmd ?? null);
    const seq = ++s.seq;
    const result = executeCommand(s, this.level, copy, { seq });
    s.commandLog.push({
      t: s.timeMs, seq, cmd: copy,
      ok: result.ok, status: result.ok ? result.status : result.code, message: result.message,
    });
    if (result.ok) {
      s.rev += 1;
      this._touch();
      this._settle();
    } else {
      this._version += 1;
      this._snapshot = null;
    }
    return result;
  }

  // —— 查询 ——

  /**
   * 只读快照：世界状态的副本加上派生的网络求解结果。
   *   version  任何变化都会改变，界面据此判断是否需要重绘
   *   rev      已接受的命令数，预演据此判断输入是否已经变化
   */
  getSnapshot() {
    if (!this._snapshot) {
      const net = this.net();
      const snap = clone(this.state);
      // snap.net 同时包含网络配置（分区、网段、服务、规则）和求解结果（流、链路、业务、路由表）
      snap.net = { ...snap.net, ...net };
      snap.version = this._version;
      snap.nextEventMs = this.nextEventTimeMs();
      snap.perf = this.state.settled ? this.state.settled.perf : computePerf(this.state, this.level);
      this._snapshot = this.opts.freeze ? deepFreeze(snap) : snap;
    }
    return this._snapshot;
  }

  /** 检查一条连接能否成立，返回卡在哪一步及证据（CLI 与界面的访问测试）。 */
  probe(srcId, dstId, serviceId, opts = {}) {
    const s = this.state;
    if (!s.devices[srcId]) return { ok: false, stage: 'endpoint', code: 'src-missing', text: `没有名为 ${srcId} 的设备` };
    if (!s.devices[dstId]) return { ok: false, stage: 'endpoint', code: 'dst-missing', text: `没有名为 ${dstId} 的设备` };
    return checkConnection(buildForwarding(s), srcId, dstId, serviceId, opts);
  }

  /** 从某台 Leaf 去往某个地址的走法（本地直连，或经哪些下一跳）。 */
  routeFromLeaf(leafId, ip) {
    return routeFromLeaf(buildForwarding(this.state), leafId, ip);
  }

  /**
   * 故障依赖分析（设计文档 6.4 / 8.5）：假设某些设备失效，按完整依赖图重新求解，
   * 返回会受影响的业务。尚未交付的业务按“若已上线”计算。结果只取决于实际依赖，不看部署位置的名字。
   */
  whatIfFailed(deviceIds) {
    const s = this.state;
    const all = new Set(Object.keys(s.workloads));
    const base = solveNetwork(s, this.level, { assumeActive: all });
    const net = solveNetwork(s, this.level, { failed: new Set(deviceIds), assumeActive: all });
    const affected = [];
    for (const wl of Object.values(s.workloads)) {
      const before = base.workloads[wl.id];
      const after = net.workloads[wl.id];
      if (before.rateKbps > 0 && after.rateKbps < before.rateKbps) {
        affected.push({
          id: wl.id,
          beforeKbps: before.rateKbps,
          afterKbps: after.rateKbps,
          down: after.rateKbps === 0,
          cause: after.unreachable[0]?.text ?? after.cause,
        });
      }
    }
    return affected;
  }

  // —— 预演 ——

  /**
   * 在世界副本上预演一个计划（设计文档 5.5）。
   * 计划中的命令在快照时刻依次提交，然后用同一套内核推进到 untilMs（默认到关卡结束）。
   * 正式世界不会被修改，也不会被扣预算。
   *
   * @param {{commands?: object[], untilMs?: number}} [plan]
   * @param {number} [baseVersion] 传入时，若与当前快照版本不一致则返回 stale
   */
  preview(plan = {}, baseVersion) {
    if (baseVersion !== undefined && baseVersion !== this._version) {
      return { ok: false, stale: true, message: '预演所依据的快照已经过期，请重新预演' };
    }
    const base = {
      timeMs: this.state.timeMs,
      version: this._version,
      rev: this.state.rev,
      kernelVersion: KERNEL_VERSION,
      levelId: this.level.id,
      levelVersion: this.level.version,
    };
    const copy = new Game(this.level, clone(this.state), { preview: true });
    const commands = (plan.commands ?? []).map((cmd) => ({ cmd: clone(cmd), result: copy.dispatch(cmd) }));
    const afterCommands = copy.getSnapshot();
    copy.advanceTo(plan.untilMs ?? this.level.durationMs);
    return {
      ok: true,
      stale: false,
      base,
      assumptions: [
        '业务需求为确定性的基准负载，不随时间波动',
        '施工、配置和维护工期按关卡公开参数执行',
        '计划中的命令在快照时刻一次性提交',
      ],
      commands,
      afterCommands,
      final: copy.getSnapshot(),
    };
  }

  // —— 存档 ——

  /** 导出存档：完整的世界状态加版本信息。 */
  serialize() {
    return {
      format: SAVE_FORMAT,
      formatVersion: SAVE_VERSION,
      kernelVersion: KERNEL_VERSION,
      levelId: this.level.id,
      levelVersion: this.level.version,
      state: clone(this.state),
    };
  }

  /**
   * 读档。结构或版本不符时抛出带说明的错误，不会尝试带病运行。
   * @param {object} level
   * @param {object|string} save serialize() 的结果或其 JSON 文本
   */
  static load(level, save, opts) {
    let data = save;
    if (typeof save === 'string') {
      try {
        data = JSON.parse(save);
      } catch {
        throw new Error('存档不是有效的 JSON');
      }
    }
    if (!data || data.format !== SAVE_FORMAT) throw new Error('这不是 DC Game 的存档');
    if (data.formatVersion !== SAVE_VERSION) {
      throw new Error(`存档格式版本 ${data.formatVersion} 与当前版本 ${SAVE_VERSION} 不兼容`);
    }
    if (data.levelId !== level.id) throw new Error(`存档属于关卡 ${data.levelId}，不是当前关卡 ${level.id}`);
    if (data.levelVersion !== level.version) {
      throw new Error(`存档的关卡版本 ${data.levelVersion} 与当前关卡版本 ${level.version} 不兼容`);
    }
    if (data.kernelVersion !== KERNEL_VERSION) {
      throw new Error(`存档由内核 ${data.kernelVersion} 生成，与当前内核 ${KERNEL_VERSION} 不兼容`);
    }
    const s = data.state;
    const required = ['timeMs', 'seq', 'rev', 'budget', 'racks', 'devices', 'links', 'net', 'workloads', 'flows', 'jobs', 'timed', 'objectives', 'record', 'log', 'commandLog'];
    if (!s || typeof s !== 'object') throw new Error('存档缺少世界状态');
    for (const key of required) {
      if (s[key] === undefined) throw new Error(`存档不完整：缺少 ${key}`);
    }
    if (!Number.isSafeInteger(s.timeMs) || s.timeMs < 0 || s.timeMs > level.durationMs) {
      throw new Error('存档中的游戏时间不合法');
    }
    return new Game(level, clone(s), opts);
  }

  /**
   * 按记录重放命令：把一份命令记录在一局新游戏上按原游戏时间重新提交。
   * 用于验证确定性，也可用于复盘。
   */
  static replay(level, commandLog, untilMs, opts) {
    const game = Game.create(level, opts);
    for (const entry of commandLog) {
      if (entry.auto) continue;
      game.advanceTo(entry.t);
      game.dispatch(entry.cmd);
    }
    game.advanceTo(untilMs ?? level.durationMs);
    return game;
  }
}
