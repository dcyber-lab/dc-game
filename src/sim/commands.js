// 命令：玩家改变世界的唯一入口（设计文档 5.2 / 11.2）。
//
// GUI 和 CLI 提交的是同一类命令对象。每条命令先校验，再预留资源并生成作业，
// 或者立即生效，或者登记为定时命令。返回结果明确属于以下之一：
//   ok: true   status = 'queued'    已接受并排队
//              status = 'applied'   立即生效
//              status = 'scheduled' 已登记为定时命令
//   ok: false  code = 'invalid'       参数或格式不合法
//              code = 'precondition'  前置条件不满足
//              code = 'insufficient'  资源不足
//              code = 'unsupported'   命令不支持

import { gbps } from './units.js';
import { fmtT, fmtRate, fmtPower, fmtDuration } from './format.js';
import { parseCidr, cidrOverlaps, usableHosts, isPrivate, formatIp } from './ip.js';
import {
  isNetDev, committed, rackUsage, findFreeSlot, freePorts, portOf, placedServers,
} from './model.js';
import { addJob, cancelJob, jobDuration, pendingJobs } from './jobs.js';
import { logEvent, DEVICE_STATE_NAME } from './log.js';

const accept = (status, message, extra = {}) => ({ ok: true, status, message, ...extra });
const reject = (code, message) => ({ ok: false, code, message });

// —— PlaceServers：把库存中的服务器放进机柜 ——

function placeServers(state, level, cmd) {
  const list = cmd.placements;
  if (!Array.isArray(list) || list.length === 0) return reject('invalid', '放置清单为空');

  const seen = new Set();
  const byRack = new Map();
  let cost = 0;
  for (const item of list) {
    const dev = state.devices[item?.serverId];
    if (!dev || dev.kind !== 'server') return reject('invalid', `没有名为 ${item?.serverId} 的服务器`);
    if (seen.has(dev.id)) return reject('invalid', `${dev.name} 在清单中出现了两次`);
    seen.add(dev.id);
    if (dev.state !== 'stock') {
      return reject('precondition', `${dev.name} 已经领用（当前状态：${DEVICE_STATE_NAME[dev.state]}）`);
    }
    const rack = state.racks[item.rackId];
    if (!rack) return reject('invalid', `没有名为 ${item.rackId} 的机柜`);
    if (!rack.leafId) return reject('precondition', `${rack.name} 没有接入交换机，不能放置服务器`);
    if (!byRack.has(rack.id)) byRack.set(rack.id, []);
    byRack.get(rack.id).push(dev);
    cost += dev.cost;
  }

  // 机位、电力、接入口逐项检查，并为每台服务器选定位置和端口
  const plan = [];
  for (const [rackId, devs] of byRack) {
    const rack = state.racks[rackId];
    const leaf = state.devices[rack.leafId];
    const usage = rackUsage(state, rackId);
    const needU = devs.reduce((n, d) => n + d.uSize, 0);
    const needW = devs.reduce((n, d) => n + d.powerW, 0);
    if (usage.uFree < needU) {
      return reject('insufficient', `${rack.name} 机位不足：需要 ${needU}U，空闲 ${usage.uFree}U`);
    }
    if (usage.powerFreeW < needW) {
      return reject(
        'insufficient',
        `${rack.name} 电力不足：需要 ${fmtPower(needW)}，余量 ${fmtPower(usage.powerFreeW)}`,
      );
    }
    const taken = new Set();
    const ports = freePorts(leaf, 'access', Math.max(...devs.map((d) => d.nicKbps)));
    if (ports.length < devs.length) {
      return reject(
        'insufficient',
        `${leaf.name} 空闲的 ${fmtRate(devs[0].nicKbps)} 接入口不足：需要 ${devs.length} 个，空闲 ${ports.length} 个`,
      );
    }
    for (const dev of devs) {
      const uPos = findFreeSlot(usage.slots, dev.uSize, taken);
      if (uPos === null) return reject('insufficient', `${rack.name} 没有连续 ${dev.uSize}U 的空闲机位`);
      for (let u = uPos; u < uPos + dev.uSize; u++) taken.add(u);
      plan.push({ dev, rack, leaf, uPos, port: ports.shift() });
    }
  }

  const left = state.budget.total - committed(state.budget);
  if (cost > left) return reject('insufficient', `预算不足：需要 ${cost} 点，可用 ${left} 点`);

  // 预留机位、电力、端口和预算
  for (const p of plan) {
    p.dev.state = 'reserved';
    p.dev.rackId = p.rack.id;
    p.dev.uPos = p.uPos;
    p.dev.attach = { leafId: p.leaf.id, ports: [p.port] };
    portOf(p.leaf, p.port).use = { kind: 'device', id: p.dev.id };
  }
  state.budget.reserved += cost;

  const servers = plan.map((p) => p.dev.id);
  const where = [...byRack].map(([id, devs]) => `${state.racks[id].name} ${devs.length} 台`).join('、');
  const install = addJob(state, {
    kind: 'install-servers',
    title: `安装 ${servers.length} 台服务器（${where}）`,
    needsCrew: true,
    phases: [{ id: 'install', name: '上架、供电与接线', ms: servers.length * level.rules.installMsPerServer }],
    data: { servers, cost },
  });
  const boot = addJob(state, {
    kind: 'boot-servers',
    title: `启动 ${servers.length} 台服务器`,
    cancellable: false,
    dependsOn: [install.id],
    phases: [{ id: 'boot', name: '启动', ms: level.rules.bootMs }],
    data: { servers },
  });
  logEvent(state, 'cmd', 'info', `已提交放置：${where}，费用 ${cost} 点`, install.id);
  return accept(
    'queued',
    `已接受并排队：安装 ${fmtDuration(jobDuration(install))}（占用施工队），随后自动启动 ${fmtDuration(jobDuration(boot))}`,
    { jobIds: [install.id, boot.id] },
  );
}

// —— AddLink：领用上联组件，新增一条 Leaf–Spine 链路 ——

function nextP2p(state, pool) {
  const base = parseCidr(pool);
  const used = new Set(Object.values(state.links).map((l) => l.p2p));
  for (let offset = 0; offset < base.size; offset += 2) {
    const text = `${formatIp(base.base + offset)}/31`;
    if (!used.has(text)) return text;
  }
  return null;
}

function addLink(state, level, cmd) {
  const kit = level.catalog.uplinkKit;
  const devA = state.devices[cmd.a];
  const devB = state.devices[cmd.b];
  if (!devA || !devB) return reject('invalid', '链路两端必须是已有的设备');
  if (!isNetDev(devA) || !isNetDev(devB) || devA.kind === devB.kind) {
    return reject('invalid', '上联只能连接一台 Leaf 和一台 Spine');
  }
  const leaf = devA.kind === 'leaf' ? devA : devB;
  const spine = devA.kind === 'leaf' ? devB : devA;
  if (state.inventory.uplinkKits < 1) return reject('insufficient', `库存中没有可领用的${kit.name}`);

  const pick = (dev, wanted) => {
    const free = freePorts(dev, 'uplink', kit.speedKbps);
    if (wanted) return free.includes(wanted) ? wanted : null;
    return free[0] ?? null;
  };
  const leafPort = pick(leaf, devA === leaf ? cmd.aPort : cmd.bPort);
  const spinePort = pick(spine, devA === spine ? cmd.aPort : cmd.bPort);
  if (!leafPort) return reject('insufficient', `${leaf.name} 没有空闲的 ${fmtRate(kit.speedKbps)} 上联口`);
  if (!spinePort) return reject('insufficient', `${spine.name} 没有空闲的 ${fmtRate(kit.speedKbps)} 端口`);

  const left = state.budget.total - committed(state.budget);
  if (kit.cost > left) return reject('insufficient', `预算不足：需要 ${kit.cost} 点，可用 ${left} 点`);

  // 并行链路各有独立 ID：在同一对设备已有链路的名字后面加序号
  const sibling = Object.values(state.links).filter(
    (l) => l.a.dev === leaf.id && l.b.dev === spine.id,
  );
  const baseId = sibling.length ? sibling[0].id : `l-${leaf.id}-${spine.id}`;
  let serial = sibling.length + 1;
  let linkId = sibling.length ? `${baseId}-${serial}` : baseId;
  while (state.links[linkId]) linkId = `${baseId}-${++serial}`;

  state.links[linkId] = {
    id: linkId,
    a: { dev: leaf.id, port: leafPort },
    b: { dev: spine.id, port: spinePort },
    capKbps: kit.speedKbps,
    state: 'planned',
    p2p: nextP2p(state, kit.p2pPool),
    bits: { ab: 0, ba: 0 },
    createdBy: null,
  };
  portOf(leaf, leafPort).use = { kind: 'link', id: linkId };
  portOf(spine, spinePort).use = { kind: 'link', id: linkId };
  state.inventory.uplinkKits -= 1;
  state.budget.reserved += kit.cost;

  const name = `${leaf.name} ${leafPort} ↔ ${spine.name} ${spinePort}`;
  const install = addJob(state, {
    kind: 'install-link',
    title: `安装上联 ${name}`,
    needsCrew: true,
    phases: [{ id: 'install', name: '布线与安装', ms: level.rules.installLinkMs }],
    data: { linkId, cost: kit.cost },
  });
  const config = addJob(state, {
    kind: 'config-link',
    title: `上联 ${linkId} 配置与验证`,
    cancellable: false,
    dependsOn: [install.id],
    phases: level.rules.configLinkPhases.map((p) => ({ ...p })),
    data: { linkId },
  });
  state.links[linkId].createdBy = install.id;
  logEvent(state, 'cmd', 'info', `已提交新增上联 ${name}，费用 ${kit.cost} 点`, linkId);
  return accept(
    'queued',
    `已接受并排队：施工 ${fmtDuration(jobDuration(install))}（占用施工队），随后配置与验证 ${fmtDuration(jobDuration(config))}；验证完成后才可转发`,
    { jobIds: [install.id, config.id], linkId },
  );
}

// —— ApplyNetworkConfig：新客户网络的网段、路由宣告与访问规则 ——

function checkNetworkSpec(state, cmd) {
  const zone = state.net.zones[cmd.zoneId];
  if (!zone) return reject('invalid', `没有名为 ${cmd.zoneId} 的网络分区`);
  if (!zone.playerManaged) return reject('precondition', `${zone.name}由历史配置管理，本关不能修改`);

  const workloads = Object.values(state.workloads).filter((w) => w.zoneId === zone.id);
  const servers = workloads.flatMap((w) => placedServers(state, w.id));
  if (servers.length === 0) {
    return reject('precondition', `还没有放置任何属于${zone.name}的服务器，无法应用部署配置`);
  }

  if (!Array.isArray(cmd.subnets) || cmd.subnets.length === 0) {
    return reject('invalid', '至少需要配置一个网段');
  }
  const others = [
    ...Object.values(state.net.subnets)
      .filter((s) => s.zoneId !== zone.id || s.locked)
      .map((s) => ({ name: `${state.net.zones[s.zoneId].name} ${s.cidr}`, parsed: parseCidr(s.cidr) })),
    ...state.net.reserved.map((r) => ({ name: `${r.name} ${r.cidr}`, parsed: parseCidr(r.cidr) })),
  ];
  const parsedList = [];
  const leaves = new Set();
  for (const item of cmd.subnets) {
    const leaf = state.devices[item?.leafId];
    if (!leaf || leaf.kind !== 'leaf') return reject('invalid', `网段必须指定一台 Leaf 作为网关，${item?.leafId} 不是`);
    if (leaves.has(leaf.id)) return reject('invalid', `${leaf.name} 上配置了两个网段，本关每台 Leaf 只需一个`);
    leaves.add(leaf.id);
    const cidr = parseCidr(item.cidr);
    if (cidr.error) return reject('invalid', `${leaf.name} 的网段“${item.cidr}”不合法：${cidr.error}`);
    if (cidr.len < 16 || cidr.len > 30) {
      return reject('invalid', `${leaf.name} 的网段 ${cidr.text} 前缀长度应在 /16～/30 之间`);
    }
    if (!isPrivate(cidr)) return reject('invalid', `${cidr.text} 不在私有地址空间内`);
    const clash = others.find((o) => cidrOverlaps(o.parsed, cidr));
    if (clash) return reject('invalid', `${cidr.text} 与已有的“${clash.name}”地址冲突`);
    const self = parsedList.find((p) => cidrOverlaps(p.cidr, cidr));
    if (self) return reject('invalid', `${cidr.text} 与本次配置中的 ${self.cidr.text} 重叠`);
    parsedList.push({ leafId: leaf.id, cidr, advertise: item.advertise !== false });
  }

  // 每台有新服务器的 Leaf 都要有网段，且地址够用（网关占一个）
  const perLeaf = new Map();
  for (const id of servers) {
    const leafId = state.devices[id].attach.leafId;
    perLeaf.set(leafId, (perLeaf.get(leafId) ?? 0) + 1);
  }
  for (const [leafId, count] of perLeaf) {
    const leaf = state.devices[leafId];
    const item = parsedList.find((p) => p.leafId === leafId);
    if (!item) return reject('invalid', `${leaf.name} 下有 ${count} 台新服务器，但没有为它配置网段和网关`);
    if (usableHosts(item.cidr) < count + 1) {
      return reject(
        'invalid',
        `${item.cidr.text} 只有 ${usableHosts(item.cidr)} 个可用地址，不够 ${count} 台服务器加一个网关使用`,
      );
    }
  }

  const rules = cmd.policies ?? [];
  if (!Array.isArray(rules)) return reject('invalid', '访问规则应为列表');
  if (rules.length > 16) return reject('invalid', '访问规则最多 16 条');
  const zoneOk = (z) => z === 'any' || Boolean(state.net.zones[z]);
  for (const [i, rule] of rules.entries()) {
    const n = i + 1;
    if (!zoneOk(rule?.src)) return reject('invalid', `第 ${n} 条规则的源分区“${rule?.src}”不存在`);
    if (!zoneOk(rule.dst)) return reject('invalid', `第 ${n} 条规则的目的分区“${rule.dst}”不存在`);
    if (rule.service !== 'any' && !state.net.services[rule.service]) {
      return reject('invalid', `第 ${n} 条规则的服务“${rule.service}”不存在`);
    }
    if (rule.action !== 'allow' && rule.action !== 'deny') {
      return reject('invalid', `第 ${n} 条规则的动作应为 allow 或 deny`);
    }
  }

  return {
    ok: true,
    zone,
    servers,
    spec: {
      subnets: parsedList.map((p) => ({ leafId: p.leafId, cidr: p.cidr.text, advertise: p.advertise })),
      policies: rules.map((r) => ({ src: r.src, dst: r.dst, service: r.service, action: r.action, note: r.note ?? '' })),
    },
  };
}

function applyNetworkConfig(state, level, cmd) {
  const checked = checkNetworkSpec(state, cmd);
  if (!checked.ok) return checked;
  const { zone, servers, spec } = checked;

  // 相关对象需要已就绪：等这些服务器装好并启动；同一分区的配置变更依次排队
  const dependsOn = pendingJobs(
    state,
    (j) =>
      ((j.kind === 'install-servers' || j.kind === 'boot-servers') &&
        j.data.servers.some((id) => servers.includes(id))) ||
      (j.kind === 'apply-config' && j.data.zoneId === zone.id),
  );
  const job = addJob(state, {
    kind: 'apply-config',
    title: `应用${zone.name}配置`,
    dependsOn,
    phases: [{ id: 'apply', name: '下发配置', ms: level.rules.applyConfigMs }],
    data: { zoneId: zone.id, spec, targets: servers },
  });
  logEvent(
    state, 'cmd', 'info',
    `已提交${zone.name}配置：${spec.subnets.map((s) => `${state.devices[s.leafId].name} ${s.cidr}`).join('、')}，` +
      `${spec.policies.length} 条访问规则`,
    job.id,
  );
  return accept(
    'queued',
    dependsOn.length
      ? `已接受并排队：等待相关服务器就绪后下发，用时 ${fmtDuration(jobDuration(job))}`
      : `已接受：开始下发配置，用时 ${fmtDuration(jobDuration(job))}`,
    { jobIds: [job.id] },
  );
}

// —— RunValidation：新客户交付验证 ——

function runValidation(state, level, cmd) {
  const wl = state.workloads[cmd.workloadId];
  if (!wl || wl.id !== level.objectives.delivery.workloadId) {
    return reject('invalid', `没有可验证的交付对象 ${cmd.workloadId}`);
  }
  const running = pendingJobs(state, (j) => j.kind === 'validate' && j.data.workloadId === wl.id);
  if (running.length) return reject('precondition', `${wl.name}已有一项交付验证在排队或进行中`);

  const servers = wl.sources;
  const dependsOn = pendingJobs(
    state,
    (j) =>
      ((j.kind === 'install-servers' || j.kind === 'boot-servers') &&
        j.data.servers.some((id) => servers.includes(id))) ||
      (j.kind === 'apply-config' && j.data.zoneId === wl.zoneId),
  );
  const job = addJob(state, {
    kind: 'validate',
    title: `${wl.name}交付验证`,
    dependsOn,
    phases: [{ id: 'validate', name: '验证', ms: level.rules.validateMs }],
    data: { workloadId: wl.id },
  });
  logEvent(state, 'cmd', 'info', `已提交${wl.name}交付验证`, job.id);
  return accept(
    'queued',
    dependsOn.length
      ? `已接受并排队：等待安装、启动和配置完成后开始，用时 ${fmtDuration(jobDuration(job))}`
      : `已接受：开始验证，用时 ${fmtDuration(jobDuration(job))}`,
    { jobIds: [job.id] },
  );
}

// —— SetBackupRate：备份限速，0 表示暂停 ——

function checkBackupRate(state, level, cmd) {
  const job = state.jobs[cmd.jobId];
  if (!job || job.kind !== 'backup') return reject('invalid', `没有名为 ${cmd.jobId} 的备份作业`);
  const value = Number(cmd.gbps);
  if (!Number.isFinite(value) || typeof cmd.gbps === 'boolean' || cmd.gbps === null || cmd.gbps === '') {
    return reject('invalid', '限速应为数字（单位 Gbps）');
  }
  const kbps = gbps(value);
  if (kbps < 0 || kbps > job.maxKbps) {
    return reject('invalid', `限速应在 0～${fmtRate(job.maxKbps)} 之间，0 表示暂停`);
  }
  return { ok: true, job, kbps };
}

function setBackupRate(state, level, cmd) {
  const checked = checkBackupRate(state, level, cmd);
  if (!checked.ok) return checked;
  const { job, kbps } = checked;
  if (job.state !== 'running') return reject('precondition', '备份已经完成，无需再调整限速');
  const before = job.limitKbps;
  job.limitKbps = kbps;
  const text = kbps === 0 ? '备份已暂停' : `备份限速 ${fmtRate(before)} → ${fmtRate(kbps)}`;
  logEvent(state, 'cmd', 'info', text, job.id);
  return accept('applied', `立即生效：${text}`);
}

// —— ScheduleMaintenance：按已批准的维护计划安排设备维护 ——

function scheduleMaintenance(state, level, cmd) {
  const dev = state.devices[cmd.deviceId];
  if (!dev) return reject('invalid', `没有名为 ${cmd.deviceId} 的设备`);
  const plan = level.maintenancePlans.find((p) => p.deviceId === dev.id);
  if (!plan) return reject('precondition', `${dev.name} 没有已批准的维护计划`);
  const existing = Object.values(state.jobs).find(
    (j) => j.kind === 'maintenance' && j.data.deviceId === dev.id && j.state !== 'cancelled' && j.state !== 'failed',
  );
  if (existing) {
    return reject(
      'precondition',
      existing.state === 'done' ? `${dev.name} 的维护已经完成` : `${dev.name} 已有维护安排（${existing.id}）`,
    );
  }
  const startAt = cmd.startAtMs ?? Math.max(plan.windowStartMs, state.timeMs);
  if (!Number.isInteger(startAt)) return reject('invalid', '开始时间应为整数毫秒');
  if (startAt < plan.windowStartMs) {
    return reject('precondition', `维护窗口约定 ${fmtT(plan.windowStartMs)} 开始，不能提前到 ${fmtT(startAt)}`);
  }
  if (startAt < state.timeMs) return reject('invalid', `开始时间 ${fmtT(startAt)} 早于当前时间`);
  if (startAt >= level.durationMs) return reject('invalid', '开始时间超出了本关时间范围');

  const job = addJob(state, {
    kind: 'maintenance',
    title: `${dev.name} 维护`,
    startAtMs: startAt,
    phases: plan.phases.map((p) => ({ ...p })),
    data: { deviceId: dev.id, drained: [] },
  });
  const late = startAt > plan.windowStartMs;
  logEvent(
    state, 'cmd', late ? 'warn' : 'info',
    `已安排 ${dev.name} 维护：${fmtT(startAt)}～${fmtT(startAt + plan.durationMs)}` +
      (late ? `（晚于约定窗口 ${fmtT(plan.windowStartMs)}）` : ''),
    job.id,
  );
  return accept(
    'queued',
    `已接受并排队：${fmtT(startAt)} 开始，工期 ${fmtDuration(plan.durationMs)}，期间 ${dev.name} 退出承载`,
    { jobIds: [job.id] },
  );
}

// —— SetInterface：打开或关闭网络设备端口 ——

function checkInterface(state, level, cmd) {
  const dev = state.devices[cmd.deviceId];
  if (!dev || !isNetDev(dev)) return reject('invalid', `${cmd.deviceId} 不是网络设备`);
  const port = portOf(dev, cmd.portId);
  if (!port) return reject('invalid', `${dev.name} 没有端口 ${cmd.portId}`);
  if (cmd.admin !== 'up' && cmd.admin !== 'down') return reject('invalid', '端口状态应为 up 或 down');
  return { ok: true, dev, port };
}

function setInterface(state, level, cmd) {
  const checked = checkInterface(state, level, cmd);
  if (!checked.ok) return checked;
  const { dev, port } = checked;
  port.admin = cmd.admin;
  const text = `${dev.name} ${port.id} ${cmd.admin === 'up' ? '已打开' : '已关闭'}`;
  logEvent(state, 'cmd', cmd.admin === 'up' ? 'info' : 'warn', text, dev.id);
  return accept('applied', `立即生效：${text}`);
}

// —— 取消 ——

function cancelJobCommand(state, level, cmd) {
  const job = state.jobs[cmd.jobId];
  if (!job) return reject('invalid', `没有名为 ${cmd.jobId} 的作业`);
  if (job.kind === 'backup') return reject('unsupported', '备份不能取消；需要时可以把限速设为 0 暂停');
  if (job.state !== 'waiting') {
    return reject('precondition', `“${job.title}”已经开始或结束，不能取消；已发生的费用和影响会保留`);
  }
  if (!job.cancellable) {
    return reject('precondition', `“${job.title}”是自动接续的作业，请取消它所依赖的施工作业`);
  }
  const ids = cancelJob(state, level, job.id, '玩家取消');
  logEvent(
    state, 'cmd', 'info',
    `已取消“${job.title}”${ids.length > 1 ? `及 ${ids.length - 1} 个依赖它的作业` : ''}，预留的资源已释放`,
    job.id,
  );
  return accept('applied', `立即生效：已取消 ${ids.length} 个作业并释放预留`, { jobIds: ids });
}

function cancelTimed(state, level, cmd) {
  const index = state.timed.findIndex((t) => t.id === cmd.id);
  if (index < 0) return reject('invalid', `没有名为 ${cmd.id} 的定时命令（可能已经执行）`);
  const [item] = state.timed.splice(index, 1);
  logEvent(state, 'cmd', 'info', `已取消定时命令 ${item.id}（原定 ${fmtT(item.atMs)}）`, item.id);
  return accept('applied', `立即生效：已取消定时命令 ${item.id}`);
}

const COMMANDS = {
  PlaceServers: { run: placeServers },
  AddLink: { run: addLink },
  ApplyNetworkConfig: { run: applyNetworkConfig },
  RunValidation: { run: runValidation },
  SetBackupRate: { run: setBackupRate, check: checkBackupRate, timed: true },
  ScheduleMaintenance: { run: scheduleMaintenance },
  SetInterface: { run: setInterface, check: checkInterface, timed: true },
  CancelJob: { run: cancelJobCommand },
  CancelTimed: { run: cancelTimed },
};

export const COMMAND_TYPES = Object.keys(COMMANDS);

/** 一条命令的简短中文描述，用于定时队列和记录。 */
export function describeCommand(state, cmd) {
  switch (cmd.type) {
    case 'SetBackupRate':
      return Number(cmd.gbps) === 0 ? '暂停备份' : `备份限速设为 ${Number(cmd.gbps)}G`;
    case 'SetInterface':
      return `${state.devices[cmd.deviceId]?.name ?? cmd.deviceId} ${cmd.portId} ${cmd.admin === 'up' ? '打开' : '关闭'}`;
    case 'PlaceServers':
      return `放置 ${cmd.placements?.length ?? 0} 台服务器`;
    case 'AddLink':
      return `新增上联 ${state.devices[cmd.a]?.name ?? cmd.a} ↔ ${state.devices[cmd.b]?.name ?? cmd.b}`;
    case 'ApplyNetworkConfig':
      return `应用${state.net.zones[cmd.zoneId]?.name ?? cmd.zoneId}配置`;
    case 'RunValidation':
      return `${state.workloads[cmd.workloadId]?.name ?? cmd.workloadId}交付验证`;
    case 'ScheduleMaintenance':
      return `安排 ${state.devices[cmd.deviceId]?.name ?? cmd.deviceId} 维护`;
    case 'CancelJob':
      return `取消作业 ${cmd.jobId}`;
    case 'CancelTimed':
      return `取消定时命令 ${cmd.id}`;
    default:
      return cmd.type;
  }
}

/**
 * 校验并执行一条命令。
 * @param {object} state
 * @param {object} level
 * @param {object} cmd
 * @param {{seq: number, timed?: boolean}} ctx timed 为 true 表示这是到点执行的定时命令
 */
export function executeCommand(state, level, cmd, ctx) {
  if (!cmd || typeof cmd.type !== 'string') return reject('invalid', '命令缺少 type');
  const def = COMMANDS[cmd.type];
  if (!def) return reject('unsupported', `不支持的命令：${cmd.type}`);

  const at = cmd.executeAtMs;
  if (at !== undefined && at !== null && !ctx.timed) {
    if (!def.timed) return reject('unsupported', `${cmd.type} 不支持定时执行`);
    if (!Number.isInteger(at)) return reject('invalid', '执行时间应为整数毫秒');
    if (at < state.timeMs) return reject('invalid', `执行时间 ${fmtT(at)} 早于当前时间 ${fmtT(state.timeMs)}`);
    if (at > level.durationMs) return reject('invalid', '执行时间超出了本关时间范围');
    if (at > state.timeMs) {
      const checked = def.check(state, level, cmd);
      if (!checked.ok) return checked;
      const { executeAtMs, ...rest } = cmd;
      const id = `tc-${++state.ids.timed}`;
      state.timed.push({ id, atMs: at, seq: ctx.seq, cmd: rest });
      state.timed.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
      const text = describeCommand(state, rest);
      logEvent(state, 'cmd', 'info', `已定时：${fmtT(at)} ${text}`, id);
      return accept('scheduled', `已登记定时命令：${fmtT(at)} ${text}`, { timedId: id });
    }
  }
  return def.run(state, level, cmd, ctx);
}

/**
 * 执行当前时刻到期的定时命令（按时间和稳定序号）。
 * @returns {boolean} 是否执行了命令
 */
export function runTimedCommands(state, level, now) {
  let ran = false;
  while (state.timed.length && state.timed[0].atMs <= now) {
    const item = state.timed.shift();
    const result = executeCommand(state, level, item.cmd, { seq: item.seq, timed: true });
    // auto 标记：这条记录是定时命令到点执行的结果，重放时由原始命令重新产生，不再单独重放
    state.commandLog.push({
      t: now, seq: item.seq, cmd: item.cmd, auto: true, timedId: item.id,
      ok: result.ok, status: result.ok ? result.status : result.code, message: result.message,
    });
    if (!result.ok) {
      logEvent(state, 'cmd', 'warn', `定时命令 ${item.id} 未能执行：${result.message}`, item.id);
    }
    ran = true;
  }
  return ran;
}

/** 下一条定时命令的时刻（严格晚于 now），没有则返回 null。 */
export function nextTimedTime(state, now) {
  for (const item of state.timed) {
    if (item.atMs > now) return item.atMs;
  }
  return null;
}
