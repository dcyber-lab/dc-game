// 对世界状态的只读查询：设备分类、端口、机柜资源、地址归属。
// 这些函数被命令校验、求解器、界面和 CLI 共用，保证各处对“资源还剩多少”的回答一致。

import { parseCidr, parseIp, cidrContains } from './ip.js';

export const isNetDev = (dev) => dev.kind === 'spine' || dev.kind === 'leaf';
export const isEndpoint = (dev) => dev.kind === 'server' || dev.kind === 'storage';

/** 已承诺的支出：已花费 + 已为排队作业预留。 */
export function committed(budget) {
  return budget.spent + budget.reserved;
}

export function portOf(dev, portId) {
  return dev.ports.find((p) => p.id === portId) ?? null;
}

/** 端口名的自然顺序（eth2 排在 eth10 前）。 */
export function comparePortId(a, b) {
  const na = Number(a.replace(/\D+/g, ''));
  const nb = Number(b.replace(/\D+/g, ''));
  return na - nb || (a < b ? -1 : a > b ? 1 : 0);
}

export function linkEnd(link, devId) {
  if (link.a.dev === devId) return link.a;
  if (link.b.dev === devId) return link.b;
  return null;
}

export function otherEnd(link, devId) {
  return link.a.dev === devId ? link.b : link.a;
}

/** 从 fromDev 发出时，流量走的是链路的哪个方向。 */
export function linkDir(link, fromDev) {
  return link.a.dev === fromDev ? 'ab' : 'ba';
}

export function linksOf(state, devId) {
  return Object.values(state.links).filter((l) => l.a.dev === devId || l.b.dev === devId);
}

/** 某设备上速率匹配的空闲端口。 */
export function freePorts(dev, role, speedKbps) {
  return dev.ports
    .filter((p) => p.role === role && p.use === null && p.speedKbps >= speedKbps)
    .map((p) => p.id)
    .sort(comparePortId);
}

/** 机柜内的设备（库存中的设备不算）。 */
export function devicesInRack(state, rackId) {
  return Object.values(state.devices).filter((d) => d.rackId === rackId && d.state !== 'stock');
}

/**
 * 机柜资源占用（设计文档 6.3 / 14.2）。
 * “已预留”指作业已提交但施工尚未开始的设备；它们同样占用机位、电力和接入口，
 * 防止两个并行作业重复占用同一资源。
 */
export function rackUsage(state, rackId) {
  const rack = state.racks[rackId];
  const slots = new Array(rack.uTotal + 1).fill(null); // 下标 1..uTotal
  let uUsed = 0;
  let uReserved = 0;
  let powerUsedW = 0;
  let powerReservedW = 0;
  for (const dev of devicesInRack(state, rackId)) {
    const reserved = dev.state === 'reserved';
    if (reserved) {
      uReserved += dev.uSize;
      powerReservedW += dev.powerW;
    } else {
      uUsed += dev.uSize;
      powerUsedW += dev.powerW;
    }
    for (let u = dev.uPos; u < dev.uPos + dev.uSize; u++) slots[u] = dev.id;
  }
  const usage = {
    rackId,
    uTotal: rack.uTotal,
    uUsed,
    uReserved,
    uFree: rack.uTotal - uUsed - uReserved,
    powerCapW: rack.powerCapW,
    powerUsedW,
    powerReservedW,
    powerFreeW: rack.powerCapW - powerUsedW - powerReservedW,
    slots,
    leafId: rack.leafId,
    accessTotal: 0,
    accessFree: 0,
    uplinkTotal: 0,
    uplinkFree: 0,
  };
  const leaf = rack.leafId ? state.devices[rack.leafId] : null;
  if (leaf) {
    for (const port of leaf.ports) {
      if (port.role === 'access') {
        usage.accessTotal++;
        if (!port.use) usage.accessFree++;
      } else {
        usage.uplinkTotal++;
        if (!port.use) usage.uplinkFree++;
      }
    }
  }
  return usage;
}

/** 在机柜里找最低的一段连续空闲机位；taken 是本次命令中已经分出去的 U 位。 */
export function findFreeSlot(slots, size, taken = new Set()) {
  for (let u = 1; u + size - 1 < slots.length; u++) {
    let free = true;
    for (let k = u; k < u + size; k++) {
      if (slots[k] !== null || taken.has(k)) {
        free = false;
        break;
      }
    }
    if (free) return u;
  }
  return null;
}

/** 解析后的全部网段（含所在 Leaf 与分区）。 */
export function parsedSubnets(state) {
  return Object.values(state.net.subnets).map((sn) => ({ ...sn, parsed: parseCidr(sn.cidr) }));
}

/** 地址所属的网段（最长匹配）；没有则返回 null。 */
export function subnetOfIp(subnets, ip) {
  let best = null;
  for (const sn of subnets) {
    if (cidrContains(sn.parsed, ip) && (!best || sn.parsed.len > best.parsed.len)) best = sn;
  }
  return best;
}

/** 设备地址所属的网络分区；未配置地址或地址不在任何网段内时返回 null。 */
export function zoneOfDevice(state, dev, subnets = parsedSubnets(state)) {
  if (!dev.ip) return null;
  const sn = subnetOfIp(subnets, parseIp(dev.ip));
  return sn ? sn.zoneId : null;
}

/** 某个分区内已配置地址的端点设备。 */
export function endpointsInZone(state, zoneId, subnets = parsedSubnets(state)) {
  return Object.values(state.devices)
    .filter((d) => isEndpoint(d) && zoneOfDevice(state, d, subnets) === zoneId)
    .map((d) => d.id);
}

/** 属于某项业务、且已经放进机柜的服务器。 */
export function placedServers(state, workloadId) {
  return state.workloads[workloadId].sources.filter((id) => state.devices[id].state !== 'stock');
}
