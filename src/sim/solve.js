// 网络求解：从世界状态算出每条流的路径与实际速率（设计文档 10.2）。
//
// 计算顺序：
//   1. 构建转发视图（可转发链路、路由表）
//   2. 逐条流检查端点、地址、策略、去程与回程；不可达的流速率为 0
//   3. 把有向链路、网卡和存储处理能力作为资源约束，统一分配速率
//   4. 汇总各资源、链路、业务的需求与实际吞吐
//   5. 评估关卡要求的访问关系
//
// 这是纯函数：不修改状态，同样的状态得到同样的结果。
// 界面、CLI、交付验证、预演和依赖分析都调用它，不存在第二套算法。

import { buildForwarding, checkConnection } from './network.js';
import { allocate } from './allocate.js';
import { fnv1a32 } from './hash.js';
import { endpointsInZone } from './model.js';
import { fmtRate } from './format.js';

/** 资源标识 → 人能读的名字。 */
export function resourceLabel(state, resId) {
  const [kind, id, dir] = resId.split(':');
  if (kind === 'link') {
    const link = state.links[id];
    const from = dir === 'ab' ? link.a.dev : link.b.dev;
    const to = dir === 'ab' ? link.b.dev : link.a.dev;
    return `${state.devices[from].name} → ${state.devices[to].name}（${id}）`;
  }
  if (kind === 'nic') return `${state.devices[id].name} 的接入能力`;
  if (kind === 'ingest') return `${state.devices[id].name} 的处理能力`;
  return resId;
}

/** 当前各资源的容量（整数 kbps）。 */
export function capacities(state) {
  const caps = {};
  for (const link of Object.values(state.links)) {
    caps[`link:${link.id}:ab`] = link.capKbps;
    caps[`link:${link.id}:ba`] = link.capKbps;
  }
  for (const dev of Object.values(state.devices)) {
    if (dev.nicKbps > 0) caps[`nic:${dev.id}`] = dev.nicKbps;
    if (dev.ingestKbps > 0) caps[`ingest:${dev.id}`] = dev.ingestKbps;
  }
  return caps;
}

/** 一条流当前的需求。备份的需求是限速值在各条流之间的均分；传完之后为 0。 */
function demandOf(state, flow, wl, flowCount) {
  if (wl.kind !== 'backup') return flow.demandKbps;
  const job = state.jobs[wl.jobId];
  if (!job || job.state !== 'running') return 0;
  return Math.floor(job.limitKbps / flowCount);
}

function pathHash(hops) {
  return fnv1a32(hops.map((h) => `${h.from}>${h.linkId ?? ''}>${h.to}`).join('|'));
}

/** 展开访问关系中的端点描述。 */
function resolveEndpoints(state, ref) {
  if (ref.device) return [ref.device];
  if (ref.workload) return [...state.workloads[ref.workload].sources];
  if (ref.zone) return endpointsInZone(state, ref.zone);
  return [];
}

/**
 * 评估关卡要求的访问关系（设计文档 7.2）。
 *   allow：每一对端点都必须能建立连接（策略允许、去程与回程都在、端点就绪）
 *   deny ：任何一对端点、任何服务都不能由源端发起连接
 */
export function evalAccess(fw, level) {
  const { state } = fw;
  const allServices = Object.keys(state.net.services);
  return level.objectives.access.map((rel) => {
    const srcs = resolveEndpoints(state, rel.src);
    const dsts = resolveEndpoints(state, rel.dst);
    const items = [];
    if (rel.kind === 'allow') {
      for (const src of srcs) {
        for (const dst of dsts) {
          const c = checkConnection(fw, src, dst, rel.service);
          items.push({ src, dst, service: rel.service, connects: c.ok, stage: c.stage, text: c.text });
        }
      }
      const failed = items.filter((i) => !i.connects);
      const ok = items.length > 0 && failed.length === 0;
      const summary = ok
        ? `${items.length} 对端点全部可达，回程存在`
        : items.length === 0
          ? '没有可供验证的端点'
          : `${failed.length}/${items.length} 对端点不通：${failed[0].text}`;
      return { id: rel.id, kind: rel.kind, label: rel.label, ok, summary, items };
    }
    for (const src of srcs) {
      for (const dst of dsts) {
        for (const service of rel.service === 'any' ? allServices : [rel.service]) {
          const c = checkConnection(fw, src, dst, service, { requireListener: false });
          if (c.ok) items.push({ src, dst, service, connects: true, stage: c.stage, text: c.text });
        }
      }
    }
    const ok = items.length === 0;
    const summary = ok
      ? '无法发起连接，隔离成立'
      : `${state.devices[items[0].src].name} 可以访问 ${state.devices[items[0].dst].name} 的 ${items[0].service}（${items[0].text}）`;
    return { id: rel.id, kind: rel.kind, label: rel.label, ok, summary, items };
  });
}

/**
 * @param {object} state
 * @param {object} level
 * @param {{failed?: Set<string>, assumeActive?: Set<string>}} [opts]
 *   failed       假设故障的设备（依赖分析）
 *   assumeActive 假设已激活的业务（交付验证时检验“若上线，吞吐能否满足”）
 */
export function solveNetwork(state, level, opts = {}) {
  const fw = buildForwarding(state, { failed: opts.failed });
  const assume = opts.assumeActive ?? null;
  const okPct = level.rules.okRatioPct;
  const caps = capacities(state);

  const flowCount = {};
  for (const flow of state.flows) flowCount[flow.wl] = (flowCount[flow.wl] ?? 0) + 1;

  // —— 逐条流：需求与可达性 ——
  const flows = {};
  const input = [];
  const pathHashes = [];
  for (const flow of state.flows) {
    const wl = state.workloads[flow.wl];
    const active = wl.active || Boolean(assume && assume.has(wl.id));
    const rec = {
      id: flow.id, wl: flow.wl, src: flow.src, dst: flow.dst,
      active, demandKbps: 0, rateKbps: 0,
      reachable: false, why: null, hops: null, res: [], limitedBy: null,
    };
    flows[flow.id] = rec;
    if (!active) {
      pathHashes.push(0);
      continue;
    }
    rec.demandKbps = demandOf(state, flow, wl, flowCount[flow.wl]);
    const conn = checkConnection(fw, flow.src, flow.dst, flow.service, { flowKey: flow.id });
    if (!conn.ok) {
      rec.why = { stage: conn.stage, code: conn.code, text: conn.text };
      pathHashes.push(0);
      continue;
    }
    rec.reachable = true;
    rec.hops = conn.fwd.hops;
    rec.res = conn.fwd.res;
    pathHashes.push(pathHash(rec.hops));
    input.push({ id: flow.id, demand: rec.demandKbps, res: rec.res });
  }

  // —— 统一分配 ——
  const { rates, limitedBy } = allocate(input, caps);

  // —— 汇总 ——
  const res = {};
  const touch = (r) =>
    (res[r] ??= { id: r, capKbps: caps[r] ?? null, loadKbps: 0, offeredKbps: 0, byWl: {}, flows: 0 });
  for (const item of input) {
    const rec = flows[item.id];
    rec.rateKbps = rates[item.id];
    rec.limitedBy = limitedBy[item.id];
    for (const r of rec.res) {
      const slot = touch(r);
      slot.loadKbps += rec.rateKbps;
      slot.offeredKbps += rec.demandKbps;
      slot.byWl[rec.wl] = (slot.byWl[rec.wl] ?? 0) + rec.rateKbps;
      slot.flows++;
    }
  }

  const emptyDir = (r) => ({ id: r, capKbps: caps[r], loadKbps: 0, offeredKbps: 0, byWl: {}, flows: 0 });
  const links = {};
  for (const link of Object.values(state.links)) {
    const ab = `link:${link.id}:ab`;
    const ba = `link:${link.id}:ba`;
    links[link.id] = {
      id: link.id,
      forwarding: fw.forwardingLinks.has(link.id),
      ab: res[ab] ?? emptyDir(ab),
      ba: res[ba] ?? emptyDir(ba),
    };
  }

  const workloads = {};
  for (const wl of Object.values(state.workloads)) {
    const active = wl.active || Boolean(assume && assume.has(wl.id));
    const job = wl.jobId ? state.jobs[wl.jobId] : null;
    const agg = {
      id: wl.id, kind: wl.kind, active,
      done: Boolean(job && job.state === 'done'),
      flows: 0, reachableFlows: 0,
      demandKbps: 0, rateKbps: 0,
      ok: false, ratioPct: 100,
      bottlenecks: [], unreachable: [], cause: '',
    };
    const bottlenecks = new Set();
    const reasons = new Map();
    for (const flow of state.flows) {
      if (flow.wl !== wl.id) continue;
      const rec = flows[flow.id];
      agg.flows++;
      if (!rec.active) continue;
      agg.demandKbps += rec.demandKbps;
      agg.rateKbps += rec.rateKbps;
      if (rec.reachable) {
        agg.reachableFlows++;
        if (rec.limitedBy) bottlenecks.add(rec.limitedBy);
      } else {
        reasons.set(rec.why.text, (reasons.get(rec.why.text) ?? 0) + 1);
      }
    }
    agg.bottlenecks = [...bottlenecks].sort();
    agg.unreachable = [...reasons].map(([text, count]) => ({ text, count }));
    if (active && agg.demandKbps > 0) {
      // 达标：实际速率不低于需求的 okPct%（整数比较，没有浮点误差）
      agg.ok = agg.rateKbps * 100 >= agg.demandKbps * okPct;
      agg.ratioPct = Math.floor((agg.rateKbps * 1000) / agg.demandKbps) / 10;
    } else {
      agg.ok = active;
    }
    if (active && !agg.ok) {
      const parts = [];
      for (const u of agg.unreachable) parts.push(`${u.count} 条流不可达：${u.text}`);
      for (const r of agg.bottlenecks) {
        const slot = res[r];
        parts.push(
          `瓶颈 ${resourceLabel(state, r)}：需求 ${fmtRate(slot.offeredKbps)} / 容量 ${fmtRate(slot.capKbps)}`,
        );
      }
      agg.cause = parts.join('；') || '实际吞吐低于需求';
    }
    workloads[wl.id] = agg;
  }

  return {
    flows,
    res,
    links,
    workloads,
    access: evalAccess(fw, level),
    ribs: fw.ribs,
    pathHashes,
  };
}
