// 时间区间内的累计、期限判定与结算（设计文档 7.3 / 7.4 / 7.5 / 10.5）。
//
// 两次事件之间，所有速率都是常数，所以区间内的累计可以精确计算：
//   传输量 = 速率(kbps) × 时长(ms)，单位恰好是 bit，全程整数。
// 这与“固定 100ms 步长并在事件时刻切分区间”的结果完全相同，
// 且不受倍速、画面刷新率和推进分片方式的影响。

import { ceilDiv } from './units.js';
import { logEvent } from './log.js';
import { fmtT, fmtDuration } from './format.js';
import { rackUsage } from './model.js';

// —— 流量记录 ——

function segmentData(state, net) {
  const wl = {};
  for (const agg of Object.values(net.workloads)) {
    wl[agg.id] = [agg.demandKbps, agg.rateKbps, agg.active ? (agg.ok ? 1 : 0) : -1];
  }
  const links = {};
  for (const link of Object.values(net.links)) {
    links[link.id] = [link.ab.loadKbps, link.ba.loadKbps, link.ab.offeredKbps, link.ba.offeredKbps];
  }
  return { wl, links };
}

function pushSegment(record, open) {
  const seg = { t0: open.t0, t1: open.t1, wl: open.wl, links: open.links, rerouted: open.rerouted };
  const last = record.segments[record.segments.length - 1];
  if (
    last && last.t1 === seg.t0 && seg.rerouted === 0 &&
    JSON.stringify([last.wl, last.links]) === JSON.stringify([seg.wl, seg.links])
  ) {
    last.t1 = seg.t1;
    return;
  }
  record.segments.push(seg);
}

/**
 * 网络求解结果变化时，结束当前记录段并开启新的一段。
 * 结果没有变化时什么都不做，所以多次调用（例如读档后重新求解）不会把记录切碎。
 */
export function rollSegment(state, net) {
  const record = state.record;
  const data = segmentData(state, net);
  const sig = JSON.stringify([data, net.pathHashes]);
  const open = record.open;
  if (open && open.sig === sig) return;

  let prevPaths = null;
  if (open) {
    if (open.t1 > open.t0) {
      pushSegment(record, open);
      prevPaths = open.paths;
    } else {
      prevPaths = open.prevPaths; // 零时长的段不计入记录，改道数相对它之前的那一段计算
    }
  }
  let rerouted = 0;
  if (prevPaths) {
    for (let i = 0; i < net.pathHashes.length; i++) {
      if (prevPaths[i] !== 0 && net.pathHashes[i] !== 0 && prevPaths[i] !== net.pathHashes[i]) rerouted++;
    }
  }
  record.open = {
    t0: state.timeMs, t1: state.timeMs, ...data, rerouted, sig, paths: net.pathHashes, prevPaths,
  };
}

function closeRecord(state) {
  const open = state.record.open;
  if (open && open.t1 > open.t0) pushSegment(state.record, open);
  state.record.open = null;
}

// —— 区间累计 ——

/** 用区间开始时的速率结算 [t0, t1)。 */
export function integrate(state, level, net, t0, t1) {
  const dt = t1 - t0;
  if (dt <= 0) return;

  // 备份：按实际分配到的吞吐累计，而不是按限速值
  for (const job of Object.values(state.jobs)) {
    if (job.kind !== 'backup' || job.state !== 'running') continue;
    const rate = net.workloads[job.workloadId].rateKbps;
    job.remainingBits -= Math.min(job.remainingBits, rate * dt);
  }

  // 链路两个方向分别计数
  for (const link of Object.values(state.links)) {
    const load = net.links[link.id];
    link.bits.ab += load.ab.loadKbps * dt;
    link.bits.ba += load.ba.loadKbps * dt;
  }

  // 在线业务影响：每项业务各自累计
  for (const [wlId, rec] of Object.entries(state.objectives.impact.workloads)) {
    const agg = net.workloads[wlId];
    if (!agg.active || agg.ok) continue;
    rec.ms += dt;
    const last = rec.intervals[rec.intervals.length - 1];
    if (last && last.t1 === t0 && last.cause === agg.cause) {
      last.t1 = t1;
    } else {
      rec.intervals.push({ t0, t1, cause: agg.cause, ratioPct: agg.ratioPct });
    }
  }

  // 交付后的访问隔离：禁止项一旦可以发起连接，就记录为暴露
  const access = state.objectives.access;
  const delivered = state.workloads[level.objectives.delivery.workloadId].active;
  if (delivered) {
    const open = net.access.filter((rel) => rel.kind === 'deny' && !rel.ok);
    if (open.length) {
      access.exposureMs += dt;
      for (const rel of open) {
        const last = access.exposures[access.exposures.length - 1];
        if (last && last.relId === rel.id && last.t1 === t0) {
          last.t1 = t1;
        } else {
          access.exposures.push({ relId: rel.id, label: rel.label, t0, t1, text: rel.summary });
        }
      }
      if (access.status !== 'failed') {
        access.status = 'failed';
        access.note = `${fmtT(t0)} 起，${open[0].label}不再隔离：${open[0].summary}`;
        logEvent(state, 'obj', 'bad', `访问隔离被破坏：${open[0].label}。${open[0].summary}`, open[0].id);
      }
    }
  }

  state.record.open.t1 = t1;
}

/**
 * 把在当前时刻已经传完的备份标记为完成。
 * @returns {boolean} 是否有状态变化
 */
export function settleTransfers(state, now) {
  let changed = false;
  for (const job of Object.values(state.jobs)) {
    if (job.kind !== 'backup' || job.state !== 'running' || job.remainingBits > 0) continue;
    job.state = 'done';
    job.finishedAtMs = now;
    const obj = state.objectives.backup;
    obj.doneAtMs = now;
    // 完成时间等于截止时间视为按期：这里先于同一时刻的期限检查执行
    if (obj.status === 'pending') obj.status = 'met';
    logEvent(
      state, 'obj', obj.status === 'met' ? 'good' : 'warn',
      `备份传输完成${obj.status === 'met' ? '' : '，但已超过期限'}`, job.id,
    );
    changed = true;
  }
  return changed;
}

/** 下一个需要精确停下来的时刻（严格晚于 now）：传输完成、影响超限、各项期限。 */
export function nextProgressTime(state, level, net, now) {
  let next = null;
  const consider = (t) => {
    if (t > now && (next === null || t < next)) next = t;
  };

  for (const job of Object.values(state.jobs)) {
    if (job.kind !== 'backup' || job.state !== 'running') continue;
    const rate = net.workloads[job.workloadId].rateKbps;
    if (rate > 0) consider(now + ceilDiv(job.remainingBits, rate));
  }

  const impact = state.objectives.impact;
  for (const [wlId, rec] of Object.entries(impact.workloads)) {
    const agg = net.workloads[wlId];
    if (agg.active && !agg.ok && rec.ms <= impact.limitMs) consider(now + (impact.limitMs - rec.ms) + 1);
  }

  const obj = state.objectives;
  consider(obj.delivery.deadlineMs);
  consider(obj.maintenance.windowStartMs);
  consider(obj.backup.deadlineMs);
  consider(level.durationMs);
  return next;
}

// —— 期限与结算 ——

/** 在一个时刻的全部作业与命令处理完之后，检查期限和持续条件。 */
export function checkDeadlines(state, level, net, now) {
  const obj = state.objectives;

  if (obj.delivery.status === 'pending' && now >= obj.delivery.deadlineMs) {
    obj.delivery.status = 'failed';
    logEvent(state, 'obj', 'bad', `新客户没有在 ${fmtT(obj.delivery.deadlineMs)} 前完成交付`);
  }

  const maint = obj.maintenance;
  if (maint.status === 'pending' && now >= maint.windowStartMs && maint.startedAtMs !== maint.windowStartMs) {
    maint.status = 'failed';
    if (!maint.note) {
      maint.note = `到 ${fmtT(maint.windowStartMs)} 时没有按约定开始维护`;
    }
    logEvent(state, 'obj', 'bad', `${state.devices[maint.deviceId].name} 维护没有按窗口开始：${maint.note}`, maint.deviceId);
  }

  if (obj.backup.status === 'pending' && now >= obj.backup.deadlineMs) {
    obj.backup.status = 'failed';
    logEvent(state, 'obj', 'bad', `备份没有在 ${fmtT(obj.backup.deadlineMs)} 前完成`);
  }

  // 在线业务：记录受影响状态的变化，并检查累计是否超限
  const impact = obj.impact;
  for (const [wlId, rec] of Object.entries(impact.workloads)) {
    const agg = net.workloads[wlId];
    const impacted = agg.active && !agg.ok;
    if (impacted !== Boolean(rec.impacted)) {
      rec.impacted = impacted;
      const name = state.workloads[wlId].name;
      if (impacted) {
        logEvent(state, 'impact', 'bad', `${name}开始受影响（实际 ${agg.ratioPct}%）：${agg.cause}`, wlId);
      } else {
        logEvent(state, 'impact', 'good', `${name}恢复达标，累计受影响 ${fmtDuration(rec.ms)}`, wlId);
      }
    }
    if (impact.status === 'ontrack' && rec.ms > impact.limitMs) {
      impact.status = 'failed';
      logEvent(
        state, 'obj', 'bad',
        `${state.workloads[wlId].name}累计受影响超过 ${fmtDuration(impact.limitMs)} 的上限`, wlId,
      );
    }
  }

  if (!state.settled && now >= level.durationMs) settle(state, level, net);
}

/** 方案表现：成本、时间余量、业务影响、剩余资源（设计文档 9.1）。不合成单一总分。 */
export function computePerf(state, level) {
  const obj = state.objectives;
  const placement = {};
  const racks = {};
  for (const rack of Object.values(state.racks)) {
    placement[rack.id] = 0;
    const u = rackUsage(state, rack.id);
    racks[rack.id] = {
      uFree: u.uFree, powerFreeW: u.powerFreeW, accessFree: u.accessFree, uplinkFree: u.uplinkFree,
    };
  }
  for (const dev of Object.values(state.devices)) {
    if (dev.owner && dev.rackId) placement[dev.rackId] += 1;
  }

  // 记录中出现过的最高链路利用率与最高“需求/容量”比
  let peakLoad = { pct: 0, linkId: null, dir: null, atMs: null };
  let peakOffered = { pct: 0, linkId: null, dir: null, atMs: null };
  const segments = state.record.open ? [...state.record.segments, state.record.open] : state.record.segments;
  for (const seg of segments) {
    if (seg.t1 <= seg.t0) continue;
    for (const [linkId, v] of Object.entries(seg.links)) {
      const cap = state.links[linkId]?.capKbps;
      if (!cap) continue;
      for (const [dir, load, offered] of [['ab', v[0], v[2]], ['ba', v[1], v[3]]]) {
        const lp = Math.round((load * 1000) / cap) / 10;
        const op = Math.round((offered * 1000) / cap) / 10;
        if (lp > peakLoad.pct) peakLoad = { pct: lp, linkId, dir, atMs: seg.t0 };
        if (op > peakOffered.pct) peakOffered = { pct: op, linkId, dir, atMs: seg.t0 };
      }
    }
  }

  return {
    budgetTotal: state.budget.total,
    spent: state.budget.spent,
    reserved: state.budget.reserved,
    budgetLeft: state.budget.total - state.budget.spent - state.budget.reserved,
    deliveredAtMs: obj.delivery.atMs,
    deliveryMarginMs: obj.delivery.atMs === null ? null : obj.delivery.deadlineMs - obj.delivery.atMs,
    backupDoneAtMs: obj.backup.doneAtMs,
    backupMarginMs: obj.backup.doneAtMs === null ? null : obj.backup.deadlineMs - obj.backup.doneAtMs,
    maintStartedAtMs: obj.maintenance.startedAtMs,
    maintEndedAtMs: obj.maintenance.endedAtMs,
    impactMs: Object.fromEntries(Object.entries(obj.impact.workloads).map(([id, r]) => [id, r.ms])),
    exposureMs: obj.access.exposureMs,
    placement,
    racks,
    linksAdded: Object.values(state.links).filter((l) => l.createdBy).length,
    peakLoad,
    peakOffered,
  };
}

function settle(state, level, net) {
  const obj = state.objectives;

  if (obj.impact.status === 'ontrack') obj.impact.status = 'met';

  if (obj.access.status === 'ontrack') {
    const broken = net.access.filter((rel) => !rel.ok);
    if (broken.length === 0) {
      obj.access.status = 'met';
    } else {
      obj.access.status = 'failed';
      obj.access.note = `结算时不满足“${broken[0].label}”：${broken[0].summary}`;
    }
  } else if (obj.access.status === 'pending') {
    obj.access.status = 'failed';
    obj.access.note = '新客户没有交付，访问关系无从确认';
  }

  obj.budget.status = state.budget.spent + state.budget.reserved <= state.budget.total ? 'met' : 'failed';

  for (const key of ['delivery', 'maintenance', 'backup']) {
    if (obj[key].status === 'pending') obj[key].status = 'failed';
  }

  closeRecord(state);
  const perf = computePerf(state, level);
  const passed = Object.values(obj).every((o) => o.status === 'met');
  const result = { passed, perf };
  state.settled = {
    atMs: state.timeMs,
    passed,
    perf,
    achievements: level.achievements.filter((a) => a.test(result)).map((a) => a.id),
  };
  logEvent(state, 'obj', passed ? 'good' : 'bad', passed ? '全部交付条件达成，本关通过' : '结算：有交付条件没有达成');
}
