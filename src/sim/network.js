// 转发视图：可转发链路、路由表、逐跳选路、访问策略与连接检查
// （设计文档 4.2 / 7.2 / 10.2 / 10.3）。
//
// 拓扑连通不等于可达。一条连接要成立，需要同时满足：
//   端点已就绪并有地址 → 策略允许发起 → 存在去程路由 → 存在回程路由。
// 路由来自“已安装的前缀和下一跳”：Leaf 的直连网段，加上经 Fabric 学到的、
// 由其他 Leaf 宣告的网段（下一跳取到宣告者的等价最短路径集合）。

import { parseIp, cidrContains } from './ip.js';
import { hrwChoose } from './hash.js';
import { isNetDev, parsedSubnets, subnetOfIp, comparePortId, portOf } from './model.js';
import { DEVICE_STATE_NAME } from './log.js';

const MAX_HOPS = 8;

/** 链路当前是否承载转发：状态为“可转发”，两端设备在线，两端端口未被关闭。 */
function linkForwards(state, link, devUp) {
  if (link.state !== 'forwarding') return false;
  if (!devUp(link.a.dev) || !devUp(link.b.dev)) return false;
  const pa = portOf(state.devices[link.a.dev], link.a.port);
  const pb = portOf(state.devices[link.b.dev], link.b.port);
  return pa.admin === 'up' && pb.admin === 'up';
}

/**
 * 从状态构建转发视图。
 * @param {object} state
 * @param {{failed?: Set<string>}} [opts] failed：假设故障的设备（只用于依赖分析与测试）
 */
export function buildForwarding(state, opts = {}) {
  const failed = opts.failed ?? new Set();
  const up = (id) => {
    const dev = state.devices[id];
    return Boolean(dev) && !failed.has(id) && dev.state === 'running';
  };

  // 邻接表：网络设备 → 可用的出方向
  const adj = {};
  for (const dev of Object.values(state.devices)) {
    if (isNetDev(dev)) adj[dev.id] = [];
  }
  const forwardingLinks = new Set();
  for (const link of Object.values(state.links)) {
    if (!linkForwards(state, link, up)) continue;
    forwardingLinks.add(link.id);
    adj[link.a.dev].push({ port: link.a.port, linkId: link.id, dir: 'ab', peer: link.b.dev });
    adj[link.b.dev].push({ port: link.b.port, linkId: link.id, dir: 'ba', peer: link.a.dev });
  }
  for (const list of Object.values(adj)) list.sort((x, y) => comparePortId(x.port, y.port));

  const subnets = parsedSubnets(state);

  // 到每个宣告者 Leaf 的最短跳数
  const distTo = {};
  for (const sn of subnets) {
    if (distTo[sn.leafId] || !up(sn.leafId)) continue;
    const dist = { [sn.leafId]: 0 };
    const queue = [sn.leafId];
    while (queue.length) {
      const cur = queue.shift();
      for (const edge of adj[cur]) {
        if (dist[edge.peer] === undefined) {
          dist[edge.peer] = dist[cur] + 1;
          queue.push(edge.peer);
        }
      }
    }
    distTo[sn.leafId] = dist;
  }

  // 路由表
  const ribs = {};
  for (const devId of Object.keys(adj)) {
    const entries = [];
    if (up(devId)) {
      for (const sn of subnets) {
        if (sn.leafId === devId) {
          entries.push({ cidr: sn.cidr, parsed: sn.parsed, kind: 'connected', subnetId: sn.id, origin: devId, nextHops: [] });
          continue;
        }
        if (!sn.advertise) continue;
        const dist = distTo[sn.leafId];
        if (!dist || dist[devId] === undefined) continue;
        const nextHops = adj[devId]
          .filter((edge) => dist[edge.peer] === dist[devId] - 1)
          .map((edge) => ({ port: edge.port, linkId: edge.linkId, dir: edge.dir, peer: edge.peer }));
        if (nextHops.length) {
          entries.push({ cidr: sn.cidr, parsed: sn.parsed, kind: 'fabric', subnetId: sn.id, origin: sn.leafId, nextHops });
        }
      }
    }
    entries.sort((x, y) => y.parsed.len - x.parsed.len || x.parsed.base - y.parsed.base);
    ribs[devId] = entries;
  }

  return { state, failed, up, adj, ribs, subnets, forwardingLinks, seed: state.seed };
}

/** 最长前缀匹配。 */
export function lookupRoute(rib, ip) {
  for (const entry of rib) {
    if (cidrContains(entry.parsed, ip)) return entry;
  }
  return null;
}

function nameOf(state, id) {
  return state.devices[id]?.name ?? id;
}

/** 端点是否在线并可收发业务。 */
function endpointProblem(fw, devId, role) {
  const { state } = fw;
  const dev = state.devices[devId];
  const who = role === 'src' ? '源端' : '目的端';
  if (!dev) return { code: `${role}-missing`, text: `${who} ${devId} 不存在` };
  if (fw.failed.has(devId)) return { code: `${role}-down`, text: `${who} ${dev.name} 故障` };
  if (dev.state !== 'running') {
    return { code: `${role}-down`, text: `${who} ${dev.name} 尚未运行（当前状态：${DEVICE_STATE_NAME[dev.state] ?? dev.state}）` };
  }
  if (!dev.ip) return { code: `${role}-no-ip`, text: `${who} ${dev.name} 尚未配置地址` };
  if (!dev.attach) return { code: `${role}-detached`, text: `${who} ${dev.name} 没有接入任何 Leaf` };
  return null;
}

/**
 * 逐跳转发：从源端点出发，按各节点路由表和流散列走到目的端点。
 * @returns {{ok: true, hops: object[], res: string[]} | {ok: false, code: string, text: string, at?: string}}
 */
export function trace(fw, srcId, dstId, flowKey) {
  const { state } = fw;
  const src = state.devices[srcId];
  const dst = state.devices[dstId];
  const srcIp = parseIp(src.ip);
  const dstIp = parseIp(dst.ip);

  const gw = src.attach.leafId;
  if (!fw.up(gw)) {
    return { ok: false, code: 'gateway-down', at: gw, text: `${src.name} 所在的 ${nameOf(state, gw)} 不可用` };
  }
  const srcSubnet = subnetOfIp(fw.subnets, srcIp);
  if (!srcSubnet || srcSubnet.leafId !== gw) {
    return {
      ok: false, code: 'no-gateway', at: gw,
      text: `${src.name} 的地址 ${src.ip} 不在 ${nameOf(state, gw)} 的直连网段内，没有可用网关`,
    };
  }

  const hops = [{ from: srcId, to: gw }];
  const res = [`nic:${srcId}`];
  let cur = gw;
  for (let i = 0; i < MAX_HOPS; i++) {
    const route = lookupRoute(fw.ribs[cur], dstIp);
    if (!route) {
      return { ok: false, code: 'no-route', at: cur, text: `${nameOf(state, cur)} 没有到 ${dst.ip} 的路由` };
    }
    if (route.kind === 'connected') {
      if (dst.attach.leafId !== cur) {
        return {
          ok: false, code: 'host-unreachable', at: cur,
          text: `${dst.ip} 所在网段直连于 ${nameOf(state, cur)}，但 ${dst.name} 并不接在这台 Leaf 上`,
        };
      }
      hops.push({ from: cur, to: dstId });
      res.push(`nic:${dstId}`);
      if (dst.ingestKbps > 0) res.push(`ingest:${dstId}`);
      return { ok: true, hops, res };
    }
    const port = hrwChoose(fw.seed, flowKey, cur, route.nextHops.map((n) => n.port));
    const next = route.nextHops.find((n) => n.port === port);
    hops.push({ from: cur, to: next.peer, port, linkId: next.linkId, dir: next.dir });
    res.push(`link:${next.linkId}:${next.dir}`);
    cur = next.peer;
  }
  return { ok: false, code: 'loop', at: cur, text: `去往 ${dst.ip} 的转发超过 ${MAX_HOPS} 跳，疑似环路` };
}

/**
 * 访问策略评估：按连接的发起方向和服务，自上而下取第一条匹配的规则。
 * 同一分区内默认放行；跨分区未匹配任何规则时默认拒绝。
 */
export function evalPolicy(state, srcZone, dstZone, serviceId) {
  if (!srcZone || !dstZone) {
    return { action: 'deny', ruleId: null, basis: 'no-zone', text: '端点不属于任何网络分区' };
  }
  if (srcZone === dstZone) {
    return { action: 'allow', ruleId: null, basis: 'same-zone', text: '同一分区内默认放行' };
  }
  for (const rule of state.net.policies) {
    const srcOk = rule.src === 'any' || rule.src === srcZone;
    const dstOk = rule.dst === 'any' || rule.dst === dstZone;
    const svcOk = rule.service === 'any' || rule.service === serviceId;
    if (srcOk && dstOk && svcOk) {
      return {
        action: rule.action, ruleId: rule.id, basis: 'rule',
        text: `规则 ${rule.id}（${rule.action === 'allow' ? '允许' : '拒绝'}）`,
      };
    }
  }
  return { action: 'deny', ruleId: null, basis: 'default', text: '未匹配任何规则，跨分区默认拒绝' };
}

/**
 * 检查一条由 src 发起、访问 dst 上某项服务的连接能否成立。
 * 返回值里的 stage 指出卡在哪一步：endpoint / policy / forward / return。
 *
 * @param {object} fw            buildForwarding 的结果
 * @param {string} srcId
 * @param {string} dstId
 * @param {string} serviceId
 * @param {{flowKey?: string, requireListener?: boolean}} [opts]
 *   requireListener 为 false 时不要求目的端确实提供该服务（用于“禁止访问”项：
 *   只要策略放行且路径存在，就视为可以发起连接）。
 */
export function checkConnection(fw, srcId, dstId, serviceId, opts = {}) {
  const { state } = fw;
  const flowKey = opts.flowKey ?? `probe:${srcId}>${dstId}:${serviceId}`;
  const requireListener = opts.requireListener !== false;

  const problem = endpointProblem(fw, srcId, 'src') ?? endpointProblem(fw, dstId, 'dst');
  if (problem) return { ok: false, stage: 'endpoint', ...problem };

  const src = state.devices[srcId];
  const dst = state.devices[dstId];
  if (requireListener && !dst.services.includes(serviceId)) {
    return { ok: false, stage: 'endpoint', code: 'no-service', text: `${dst.name} 不提供服务 ${serviceId}` };
  }

  const srcZone = subnetOfIp(fw.subnets, parseIp(src.ip))?.zoneId ?? null;
  const dstZone = subnetOfIp(fw.subnets, parseIp(dst.ip))?.zoneId ?? null;
  const policy = evalPolicy(state, srcZone, dstZone, serviceId);
  if (policy.action !== 'allow') {
    return { ok: false, stage: 'policy', code: 'policy-deny', text: `策略拒绝：${policy.text}`, policy };
  }

  const fwd = trace(fw, srcId, dstId, flowKey);
  if (!fwd.ok) {
    return { ok: false, stage: 'forward', code: fwd.code, text: `去程不通：${fwd.text}`, policy, at: fwd.at };
  }
  const ret = trace(fw, dstId, srcId, `${flowKey}~ret`);
  if (!ret.ok) {
    return { ok: false, stage: 'return', code: ret.code, text: `缺少回程：${ret.text}`, policy, fwd, at: ret.at };
  }
  return { ok: true, stage: 'ok', code: 'ok', text: `可达：${policy.text}`, policy, fwd, ret };
}

/** 把一条路径写成人能读的形式：app-a → Leaf-A →(eth50) Spine-2 →(eth2) Leaf-B → stor-b。 */
export function describePath(state, hops) {
  if (!hops || !hops.length) return '';
  let text = nameOf(state, hops[0].from);
  for (const hop of hops) {
    text += hop.port ? ` →(${hop.port}) ` : ' → ';
    text += nameOf(state, hop.to);
  }
  return text;
}

/**
 * 从某台 Leaf 看去往某个目的地址的走法：本地直连，还是经哪些下一跳。
 * 放置服务器前用它预告业务路径。
 */
export function routeFromLeaf(fw, leafId, dstIpText) {
  const route = lookupRoute(fw.ribs[leafId] ?? [], parseIp(dstIpText));
  if (!route) return { kind: 'none', via: [] };
  if (route.kind === 'connected') return { kind: 'local', via: [] };
  return { kind: 'fabric', via: [...new Set(route.nextHops.map((n) => n.peer))] };
}
