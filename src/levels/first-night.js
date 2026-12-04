// 首关《接班第一夜》的关卡定义（设计文档第 6～9 节）。
//
// 这里只描述初始世界、公开参数、任务期限与评价条件。
// 任何“某方案成功”的结论或链路数值都不写在这里，全部由仿真内核按规则算出。
// 所有容量、工期与费用都是游戏参数，不代表真实设备报价或性能承诺。

import { gbps, tb, minutes, SEC } from '../sim/units.js';

const G25 = gbps(25);
const G100 = gbps(100);

function accessPorts(count) {
  const ports = [];
  for (let i = 1; i <= count; i++) {
    ports.push({ id: `eth${i}`, role: 'access', speedKbps: G25 });
  }
  return ports;
}

function uplinkPorts(ids) {
  return ids.map((id) => ({ id, role: 'uplink', speedKbps: G100 }));
}

function range(prefix, from, to) {
  const ids = [];
  for (let i = from; i <= to; i++) ids.push(`${prefix}${i}`);
  return ids;
}

const newServers = [1, 2, 3, 4].map((n) => ({
  id: `srv-n${n}`,
  kind: 'server',
  name: `新客户服务器 ${n}`,
  model: '1U 通用服务器（25G 网卡）',
  state: 'stock',
  rackId: null,
  uSize: 1,
  powerW: 500,
  nicKbps: G25,
  cost: 15,
  services: ['ops'],
  owner: 'wl-new',
}));

export const firstNight = {
  id: 'first-night',
  version: 1,
  title: '接班第一夜',
  tagline: '接手一座已在运行的机房，在一个夜班里完成扩容、维护和备份。',

  durationMs: minutes(50),
  budget: 100,

  // 路径选择种子：与下面的流标识一起构成设计文档 8.3 节的固定流夹具。
  // 由 `npm run fixture` 搜索得到；散列算法或流标识变化后需要重新搜索并确认测试期望。
  ecmpSeed: 30699017,

  rules: {
    okRatioPct: 99, // 实际速率不低于需求的 99% 视为达标
    impactLimitMs: 5 * SEC, // 每项在线业务累计受影响时间上限
    stepMs: 100, // 游戏时钟的推进粒度
    installMsPerServer: minutes(1), // 批量安装：每台 1 分钟，四台 4 分钟
    bootMs: minutes(2),
    applyConfigMs: minutes(2),
    validateMs: minutes(1),
    installLinkMs: minutes(3),
    configLinkPhases: [
      { id: 'configure', name: '配置', ms: minutes(1) },
      { id: 'verify', name: '验证', ms: minutes(1) },
    ],
  },

  racks: [
    { id: 'rack-n', label: 'N', name: '核心网络柜', uTotal: 42, powerCapW: 6000, leafId: null },
    { id: 'rack-a', label: 'A', name: '业务机柜 A', uTotal: 42, powerCapW: 12000, leafId: 'leaf-a' },
    { id: 'rack-b', label: 'B', name: '共享存储机柜 B', uTotal: 42, powerCapW: 12000, leafId: 'leaf-b' },
    { id: 'rack-c', label: 'C', name: '待扩容机柜 C', uTotal: 42, powerCapW: 12000, leafId: 'leaf-c' },
  ],

  devices: [
    // —— 核心 ——
    {
      id: 'spine-1', kind: 'spine', name: 'Spine-1', model: '核心交换机（3×100G）',
      rackId: 'rack-n', uPos: 41, uSize: 2, powerW: 600, state: 'running',
      ports: uplinkPorts(['eth1', 'eth2', 'eth3']),
    },
    {
      id: 'spine-2', kind: 'spine', name: 'Spine-2', model: '核心交换机（4×100G）',
      rackId: 'rack-n', uPos: 39, uSize: 2, powerW: 600, state: 'running',
      ports: uplinkPorts(['eth1', 'eth2', 'eth3', 'eth4']),
    },

    // —— 机柜 A：已有在线业务、备份源、运维堡垒机；接入口已全部占用 ——
    {
      id: 'leaf-a', kind: 'leaf', name: 'Leaf-A', model: '接入交换机（24×25G + 2×100G）',
      rackId: 'rack-a', uPos: 42, uSize: 1, powerW: 300, state: 'running',
      ports: [...accessPorts(24), ...uplinkPorts(['eth49', 'eth50'])],
    },
    { id: 'pp-a', kind: 'passive', name: '配线架', rackId: 'rack-a', uPos: 41, uSize: 1, powerW: 0, state: 'running' },
    {
      id: 'app-a', kind: 'server', name: '在线业务服务器组', model: '20 台 1U 服务器',
      rackId: 'rack-a', uPos: 21, uSize: 20, powerW: 8000, state: 'running',
      attach: { leafId: 'leaf-a', ports: range('eth', 1, 20) }, nicKbps: 20 * G25,
      ip: '10.10.0.11', services: ['app', 'ops'],
    },
    {
      id: 'bkp-a', kind: 'server', name: '备份源', model: '2U 备份服务器（3×25G）',
      rackId: 'rack-a', uPos: 19, uSize: 2, powerW: 600, state: 'running',
      attach: { leafId: 'leaf-a', ports: range('eth', 21, 23) }, nicKbps: 3 * G25,
      ip: '10.10.0.40', services: ['ops'],
    },
    {
      id: 'bastion', kind: 'server', name: '运维堡垒机', model: '1U 服务器',
      rackId: 'rack-a', uPos: 18, uSize: 1, powerW: 200, state: 'running',
      attach: { leafId: 'leaf-a', ports: ['eth24'] }, nicKbps: G25,
      ip: '10.0.0.10', services: ['ops'],
    },

    // —— 机柜 B：共享存储；另有 4U、2.2kW、4 个 25G 接入口和 1 个 100G 上联口可用 ——
    {
      id: 'leaf-b', kind: 'leaf', name: 'Leaf-B', model: '接入交换机（24×25G + 3×100G）',
      rackId: 'rack-b', uPos: 42, uSize: 1, powerW: 300, state: 'running',
      ports: [...accessPorts(24), ...uplinkPorts(['eth49', 'eth50', 'eth51'])],
    },
    { id: 'pp-b', kind: 'passive', name: '配线架', rackId: 'rack-b', uPos: 41, uSize: 1, powerW: 0, state: 'running' },
    {
      id: 'stor-b', kind: 'storage', name: '共享存储集群', model: '9 节点分布式存储',
      rackId: 'rack-b', uPos: 5, uSize: 36, powerW: 9500, state: 'running',
      attach: { leafId: 'leaf-b', ports: range('eth', 1, 20) }, nicKbps: 20 * G25,
      ingestKbps: gbps(200), // 存储与 B 机柜内部的有效处理能力
      ip: '10.20.0.10', services: ['stor-data', 'stor-backup', 'ops'],
    },

    // —— 机柜 C：只有 Leaf 与双上联，等待扩容 ——
    {
      id: 'leaf-c', kind: 'leaf', name: 'Leaf-C', model: '接入交换机（24×25G + 2×100G）',
      rackId: 'rack-c', uPos: 42, uSize: 1, powerW: 300, state: 'running',
      ports: [...accessPorts(24), ...uplinkPorts(['eth49', 'eth50'])],
    },
    { id: 'pp-c', kind: 'passive', name: '配线架', rackId: 'rack-c', uPos: 41, uSize: 1, powerW: 0, state: 'running' },

    // —— 库存：四台新服务器，可立即领用 ——
    ...newServers,
  ],

  // 每个 Leaf 到两台 Spine 各一条 100G。并行链路各自独立建模和统计。
  links: [
    { id: 'l-a-s1', a: { dev: 'leaf-a', port: 'eth49' }, b: { dev: 'spine-1', port: 'eth1' }, capKbps: G100, p2p: '10.255.0.0/31' },
    { id: 'l-a-s2', a: { dev: 'leaf-a', port: 'eth50' }, b: { dev: 'spine-2', port: 'eth1' }, capKbps: G100, p2p: '10.255.0.2/31' },
    { id: 'l-b-s1', a: { dev: 'leaf-b', port: 'eth49' }, b: { dev: 'spine-1', port: 'eth2' }, capKbps: G100, p2p: '10.255.0.4/31' },
    { id: 'l-b-s2', a: { dev: 'leaf-b', port: 'eth50' }, b: { dev: 'spine-2', port: 'eth2' }, capKbps: G100, p2p: '10.255.0.6/31' },
    { id: 'l-c-s1', a: { dev: 'leaf-c', port: 'eth49' }, b: { dev: 'spine-1', port: 'eth3' }, capKbps: G100, p2p: '10.255.0.8/31' },
    { id: 'l-c-s2', a: { dev: 'leaf-c', port: 'eth50' }, b: { dev: 'spine-2', port: 'eth3' }, capKbps: G100, p2p: '10.255.0.10/31' },
  ],

  inventory: { uplinkKits: 1 },
  catalog: {
    uplinkKit: { name: '100G 上联组件', speedKbps: G100, cost: 25, p2pPool: '10.255.0.0/24' },
  },

  network: {
    zones: [
      { id: 'mgmt', name: '管理网络' },
      { id: 'biz-legacy', name: '原有客户业务网络' },
      { id: 'storage', name: '存储网络' },
      { id: 'cust-new', name: '新客户网络', playerManaged: true, suggestPool: '10.30.0.0/24', suggestLen: 26 },
    ],
    subnets: [
      { id: 'sn-mgmt', cidr: '10.0.0.0/24', zoneId: 'mgmt', leafId: 'leaf-a', advertise: true, locked: true },
      { id: 'sn-biz', cidr: '10.10.0.0/24', zoneId: 'biz-legacy', leafId: 'leaf-a', advertise: true, locked: true },
      { id: 'sn-stor', cidr: '10.20.0.0/24', zoneId: 'storage', leafId: 'leaf-b', advertise: true, locked: true },
    ],
    reserved: [{ cidr: '10.255.0.0/24', name: 'Fabric 互联地址' }],
    services: [
      { id: 'stor-data', name: '共享存储写入服务', proto: 'tcp', port: 8300 },
      { id: 'stor-backup', name: '备份接收服务', proto: 'tcp', port: 8400 },
      { id: 'app', name: '在线业务服务', proto: 'tcp', port: 443 },
      { id: 'ops', name: '运维服务', proto: 'tcp', port: 22 },
    ],
    // 历史规则，只读。新客户相关规则由玩家在网络配置中提交。未匹配任何规则的跨分区访问默认拒绝。
    policies: [
      { id: 'p-10', src: 'biz-legacy', dst: 'storage', service: 'stor-data', action: 'allow', note: '在线业务写入共享存储', locked: true },
      { id: 'p-20', src: 'biz-legacy', dst: 'storage', service: 'stor-backup', action: 'allow', note: '备份数据写入', locked: true },
      { id: 'p-30', src: 'mgmt', dst: 'biz-legacy', service: 'ops', action: 'allow', note: '运维管理原有业务', locked: true },
      { id: 'p-40', src: 'mgmt', dst: 'storage', service: 'ops', action: 'allow', note: '运维管理存储', locked: true },
    ],
  },

  // 负载：均为进入 B 的同方向有效数据流（设计文档 6.4）。
  workloads: [
    {
      id: 'wl-online', name: '已有在线业务', kind: 'online', service: 'stor-data', dst: 'stor-b',
      startsActive: true,
      sources: [{ device: 'app-a', flowPrefix: 'ol', flows: 20, demandKbps: gbps(3) }],
    },
    {
      id: 'wl-backup', name: '备份', kind: 'backup', service: 'stor-backup', dst: 'stor-b',
      startsActive: true,
      sources: [{ device: 'bkp-a', flowPrefix: 'bk', flows: 20 }],
      backup: { jobId: 'backup-01', totalBits: tb(12), limitKbps: gbps(40), maxKbps: gbps(40) },
    },
    {
      id: 'wl-new', name: '新客户业务', kind: 'online', service: 'stor-data', dst: 'stor-b',
      startsActive: false, zoneId: 'cust-new',
      sources: [1, 2, 3, 4].map((n) => ({
        device: `srv-n${n}`, flowPrefix: `nc-${n}`, flows: 5, demandKbps: gbps(1.25),
      })),
    },
  ],

  // 已批准的维护计划：由玩家提交 ScheduleMaintenance 驱动，场景不会代为执行。
  maintenancePlans: [
    {
      deviceId: 'spine-1',
      windowStartMs: minutes(20),
      durationMs: minutes(10),
      // 三个阶段只用于展示进度；整个窗口都按 Spine-1 退出承载计算（设计文档 7.1）。
      phases: [
        { id: 'drain', name: '排流', ms: minutes(1) },
        { id: 'service', name: '维护', ms: minutes(8) },
        { id: 'restore', name: '恢复与验证', ms: minutes(1) },
      ],
    },
  ],

  objectives: {
    delivery: { workloadId: 'wl-new', deadlineMs: minutes(15) },
    maintenance: { deviceId: 'spine-1' },
    backup: { jobId: 'backup-01', deadlineMs: minutes(50) },
    impact: { workloadIds: ['wl-online', 'wl-new'] },
    // 访问关系（设计文档 7.2）。allow 要求每一对端点都能建立连接并具备回程；
    // deny 要求任何一对端点、任何服务都无法由源端发起连接。
    access: [
      { id: 'acc-1', kind: 'allow', label: '新客户网络 → 指定共享存储服务', src: { workload: 'wl-new' }, dst: { device: 'stor-b' }, service: 'stor-data' },
      { id: 'acc-2', kind: 'deny', label: '新客户网络 → 原有客户业务网络', src: { workload: 'wl-new' }, dst: { zone: 'biz-legacy' }, service: 'any' },
      { id: 'acc-3', kind: 'deny', label: '新客户网络 → 管理网络', src: { workload: 'wl-new' }, dst: { zone: 'mgmt' }, service: 'any' },
      { id: 'acc-4', kind: 'allow', label: '管理网络 → 新客户指定运维服务', src: { zone: 'mgmt' }, dst: { workload: 'wl-new' }, service: 'ops' },
    ],
  },

  // 自动检查点：玩家失败后可以回到这里重新安排维护（设计文档 7.5）。
  checkpoints: [{ id: 'pre-maint', atMs: minutes(15), name: '维护前检查点' }],

  // 成就只展示方案特点，不改变基础通关规则（设计文档 9.1）。阈值是待试玩校准的参数。
  achievements: [
    {
      id: 'frugal', name: '精打细算', desc: '通关，且总支出不超过 60 点',
      test: (r) => r.passed && r.perf.spent <= 60,
    },
    {
      id: 'early-backup', name: '早早收工', desc: '通关，且备份在 T45:00 前完成',
      test: (r) => r.passed && r.perf.backupDoneAtMs !== null && r.perf.backupDoneAtMs <= minutes(45),
    },
    {
      id: 'room-to-grow', name: '留有余地', desc: '通关，且没有动用机柜 B 的扩容机位、电力和接入口',
      test: (r) => r.passed && r.perf.placement['rack-b'] === 0,
    },
    {
      id: 'smooth', name: '波澜不惊', desc: '通关，且所有在线业务的累计受影响时间为 0',
      test: (r) => r.passed && Object.values(r.perf.impactMs).every((ms) => ms === 0),
    },
  ],
};

export default firstNight;
