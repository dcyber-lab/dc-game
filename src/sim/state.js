// 由关卡定义构建初始世界状态（设计文档 11.1）。
//
// 状态是一个纯 JSON 对象：没有函数、没有循环引用，可以直接序列化成存档，
// 也可以整体克隆出预演用的副本。派生量（路由表、路径、速率）不放在这里，
// 由 solve.js 在需要时从状态重新算出。

import { KERNEL_VERSION } from './units.js';
import { parseCidr, formatIp, hostAt } from './ip.js';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 一个源（服务器）下各条流的稳定标识，例如 ol-01、nc-3-5。 */
export function flowIdsOf(source) {
  const width = String(source.flows).length;
  const ids = [];
  for (let k = 1; k <= source.flows; k++) {
    ids.push(`${source.flowPrefix}-${String(k).padStart(width, '0')}`);
  }
  return ids;
}

export function createInitialState(level) {
  const state = {
    kernelVersion: KERNEL_VERSION,
    levelId: level.id,
    levelVersion: level.version,
    seed: level.ecmpSeed >>> 0,

    timeMs: 0,
    seq: 0, // 命令、事件与作业共用的稳定序号
    rev: 0, // 已接受的玩家命令数；预演据此判断输入是否变化
    ids: { job: 0, timed: 0, rule: 0, subnet: 0 },

    budget: { total: level.budget, spent: 0, reserved: 0 },
    inventory: clone(level.inventory),

    racks: {},
    devices: {},
    links: {},
    net: { zones: {}, subnets: {}, services: {}, policies: [], reserved: clone(level.network.reserved) },

    workloads: {},
    flows: [],
    jobs: {},
    timed: [], // 定时命令，按 (atMs, seq) 执行

    objectives: null,
    validations: [], // 交付验证记录
    record: { segments: [], open: null }, // 事件边界之间的流量记录，用于复盘
    log: [],
    commandLog: [],
    settled: null,
  };

  for (const rack of level.racks) {
    state.racks[rack.id] = clone(rack);
  }

  for (const def of level.devices) {
    const dev = {
      id: def.id,
      kind: def.kind,
      name: def.name,
      model: def.model ?? '',
      state: def.state,
      rackId: def.rackId ?? null,
      uPos: def.uPos ?? null,
      uSize: def.uSize ?? 0,
      powerW: def.powerW ?? 0,
      ports: (def.ports ?? []).map((p) => ({ ...p, admin: 'up', use: null })),
      attach: def.attach ? clone(def.attach) : null,
      nicKbps: def.nicKbps ?? 0,
      ingestKbps: def.ingestKbps ?? 0,
      ip: def.ip ?? null,
      services: def.services ? [...def.services] : [],
      cost: def.cost ?? 0,
      owner: def.owner ?? null,
    };
    state.devices[dev.id] = dev;
  }

  const usePort = (devId, portId, use) => {
    const dev = state.devices[devId];
    const port = dev && dev.ports.find((p) => p.id === portId);
    if (!port) throw new Error(`关卡定义错误：${devId} 没有端口 ${portId}`);
    if (port.use) throw new Error(`关卡定义错误：${devId} ${portId} 被重复占用`);
    port.use = use;
  };

  for (const def of level.links) {
    state.links[def.id] = {
      id: def.id,
      a: { ...def.a },
      b: { ...def.b },
      capKbps: def.capKbps,
      state: 'forwarding',
      p2p: def.p2p ?? null,
      bits: { ab: 0, ba: 0 }, // 两个方向各自的累计传输量
      createdBy: null,
    };
    usePort(def.a.dev, def.a.port, { kind: 'link', id: def.id });
    usePort(def.b.dev, def.b.port, { kind: 'link', id: def.id });
  }

  for (const dev of Object.values(state.devices)) {
    if (!dev.attach) continue;
    for (const portId of dev.attach.ports) {
      usePort(dev.attach.leafId, portId, { kind: 'device', id: dev.id });
    }
  }

  for (const zone of level.network.zones) state.net.zones[zone.id] = clone(zone);
  for (const svc of level.network.services) state.net.services[svc.id] = clone(svc);
  for (const def of level.network.subnets) {
    const cidr = parseCidr(def.cidr);
    if (cidr.error) throw new Error(`关卡定义错误：网段 ${def.cidr} ${cidr.error}`);
    state.net.subnets[def.id] = {
      id: def.id,
      cidr: cidr.text,
      zoneId: def.zoneId,
      leafId: def.leafId,
      gateway: formatIp(hostAt(cidr, 1)),
      advertise: def.advertise !== false,
      locked: Boolean(def.locked),
    };
  }
  state.net.policies = level.network.policies.map((p) => clone(p));

  for (const def of level.workloads) {
    state.workloads[def.id] = {
      id: def.id,
      name: def.name,
      kind: def.kind,
      service: def.service,
      dst: def.dst,
      zoneId: def.zoneId ?? null,
      jobId: def.backup ? def.backup.jobId : null,
      sources: def.sources.map((s) => s.device),
      active: Boolean(def.startsActive),
      activatedAtMs: def.startsActive ? 0 : null,
    };
    for (const source of def.sources) {
      for (const id of flowIdsOf(source)) {
        state.flows.push({
          id,
          wl: def.id,
          src: source.device,
          dst: def.dst,
          service: def.service,
          demandKbps: def.kind === 'backup' ? null : source.demandKbps,
        });
      }
    }
    if (def.backup) {
      state.jobs[def.backup.jobId] = {
        id: def.backup.jobId,
        kind: 'backup',
        title: `${def.name}传输`,
        state: 'running',
        seq: ++state.seq,
        workloadId: def.id,
        totalBits: def.backup.totalBits,
        remainingBits: def.backup.totalBits,
        limitKbps: def.backup.limitKbps,
        maxKbps: def.backup.maxKbps,
        createdAtMs: 0,
        startedAtMs: 0,
        finishedAtMs: null,
        dependsOn: [],
      };
    }
  }

  const obj = level.objectives;
  const plan = level.maintenancePlans.find((p) => p.deviceId === obj.maintenance.deviceId);
  state.objectives = {
    delivery: { status: 'pending', deadlineMs: obj.delivery.deadlineMs, atMs: null },
    access: { status: 'pending', exposureMs: 0, exposures: [] },
    maintenance: {
      status: 'pending',
      deviceId: plan.deviceId,
      windowStartMs: plan.windowStartMs,
      windowEndMs: plan.windowStartMs + plan.durationMs,
      startedAtMs: null,
      endedAtMs: null,
      note: '',
    },
    impact: {
      status: 'ontrack',
      limitMs: level.rules.impactLimitMs,
      workloads: Object.fromEntries(
        obj.impact.workloadIds.map((id) => [id, { ms: 0, impacted: false, intervals: [] }]),
      ),
    },
    backup: { status: 'pending', deadlineMs: obj.backup.deadlineMs, doneAtMs: null },
    budget: { status: 'ontrack' },
  };

  return state;
}
