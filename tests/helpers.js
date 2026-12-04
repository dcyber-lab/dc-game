// 测试共用的搭建函数。所有期望值要么来自设计文档，要么在测试里独立算出，
// 不从内核的输出反推。

import assert from 'node:assert/strict';
import { Game } from '../src/sim/game.js';
import { firstNight } from '../src/levels/first-night.js';
import { minutes, gbps } from '../src/sim/units.js';
import { rackUsage } from '../src/sim/model.js';

export const level = firstNight;
export const T = minutes;
export const G = gbps;

/** 新开一局。快照会被深度冻结，任何对快照的误改都会抛错。 */
export function newGame(customLevel = level) {
  return Game.create(customLevel, { freeze: true });
}

/** 断言命令被接受。 */
export function must(result) {
  assert.ok(result.ok, `命令应被接受，实际：${result.code} ${result.message}`);
  return result;
}

/** 断言命令被拒绝，并返回结果供进一步检查。 */
export function refused(result, code) {
  assert.equal(result.ok, false, `命令应被拒绝，实际被接受：${result.message}`);
  if (code) assert.equal(result.code, code, result.message);
  return result;
}

export const ALL_C = ['rack-c', 'rack-c', 'rack-c', 'rack-c'];
export const ALL_B = ['rack-b', 'rack-b', 'rack-b', 'rack-b'];

/** 按顺序把 srv-n1..n4 放进给定的机柜。 */
export function place(game, racks = ALL_C) {
  return must(
    game.dispatch({
      type: 'PlaceServers',
      placements: racks.map((rackId, i) => ({ serverId: `srv-n${i + 1}`, rackId })),
    }),
  );
}

export const STANDARD_POLICIES = [
  { src: 'cust-new', dst: 'storage', service: 'stor-data', action: 'allow' },
  { src: 'mgmt', dst: 'cust-new', service: 'ops', action: 'allow' },
];

const SUBNET_FOR = { 'leaf-b': '10.30.0.0/26', 'leaf-c': '10.30.0.64/26' };

/** 为所有已放置新服务器的 Leaf 生成网络配置命令。 */
export function networkConfig(game, overrides = {}) {
  const snap = game.getSnapshot();
  const leaves = new Set();
  for (const id of snap.workloads['wl-new'].sources) {
    const dev = snap.devices[id];
    if (dev.attach) leaves.add(dev.attach.leafId);
  }
  return {
    type: 'ApplyNetworkConfig',
    zoneId: 'cust-new',
    subnets: [...leaves].sort().map((leafId) => ({
      leafId,
      cidr: SUBNET_FOR[leafId],
      advertise: overrides.advertise ?? true,
    })),
    policies: overrides.policies ?? STANDARD_POLICIES,
  };
}

export function configure(game, overrides) {
  return must(game.dispatch(networkConfig(game, overrides)));
}

export function validate(game) {
  return must(game.dispatch({ type: 'RunValidation', workloadId: 'wl-new' }));
}

/** 放置、配置、验证一气呵成（T0 提交则 T9 交付）。 */
export function deliver(game, racks = ALL_C) {
  place(game, racks);
  configure(game);
  validate(game);
}

export function maintain(game, at = T(20)) {
  return must(game.dispatch({ type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: at }));
}

export function backupRate(game, value, at) {
  const cmd = { type: 'SetBackupRate', jobId: 'backup-01', gbps: value };
  if (at !== undefined) cmd.executeAtMs = at;
  return must(game.dispatch(cmd));
}

export function addUplink(game) {
  return must(game.dispatch({ type: 'AddLink', a: 'leaf-b', b: 'spine-2' }));
}

/** 某条链路某个方向上的实际负载（kbps）。ab 为 Leaf→Spine，ba 为 Spine→Leaf。 */
export function load(snap, linkId, dir) {
  return snap.net.links[linkId][dir].loadKbps;
}

export function offered(snap, linkId, dir) {
  return snap.net.links[linkId][dir].offeredKbps;
}

export function rate(snap, workloadId) {
  return snap.net.workloads[workloadId].rateKbps;
}

/**
 * 断言某条链路方向已被占满。速率向下取整到 kbps，所以每条流最多留下不足 1kbps 的空隙。
 */
export function assertSaturated(snap, linkId, dir) {
  const slot = snap.net.links[linkId][dir];
  const slack = slot.capKbps - slot.loadKbps;
  assert.ok(slack >= 0, `${linkId}:${dir} 超过容量`);
  assert.ok(slack < slot.flows, `${linkId}:${dir} 应被占满，实际还剩 ${slack} kbps`);
}

/**
 * 内核不变量（设计文档 14.2）：速率不超过需求；任一资源上的分配之和不超过容量；
 * 不可转发的链路不承载业务；资源占用不超过容量。
 */
export function assertInvariants(snap) {
  const perRes = {};
  for (const flow of Object.values(snap.net.flows)) {
    assert.ok(flow.rateKbps >= 0, `${flow.id} 速率为负`);
    assert.ok(flow.rateKbps <= flow.demandKbps, `${flow.id} 速率 ${flow.rateKbps} 超过需求 ${flow.demandKbps}`);
    assert.ok(Number.isInteger(flow.rateKbps), `${flow.id} 速率不是整数`);
    if (!flow.reachable) assert.equal(flow.rateKbps, 0, `${flow.id} 不可达却有速率`);
    for (const r of flow.res) perRes[r] = (perRes[r] ?? 0) + flow.rateKbps;
  }
  for (const [resId, total] of Object.entries(perRes)) {
    const slot = snap.net.res[resId];
    assert.equal(slot.loadKbps, total, `${resId} 的负载与各条流之和不一致`);
    assert.ok(total <= slot.capKbps, `${resId} 负载 ${total} 超过容量 ${slot.capKbps}`);
  }
  for (const link of Object.values(snap.links)) {
    const view = snap.net.links[link.id];
    const usable = link.state === 'forwarding';
    if (!usable || !view.forwarding) {
      assert.equal(view.ab.loadKbps, 0, `${link.id} 不可转发却承载了业务`);
      assert.equal(view.ba.loadKbps, 0, `${link.id} 不可转发却承载了业务`);
    }
  }
  assert.ok(snap.budget.spent + snap.budget.reserved <= snap.budget.total, '支出与预留超过预算');
  assert.ok(snap.budget.spent >= 0 && snap.budget.reserved >= 0, '预算出现负数');

  // 机位、电力：已用与已预留之和不超过容量；同一 U 位不被两台设备占用
  for (const rack of Object.values(snap.racks)) {
    const usage = rackUsage(snap, rack.id);
    assert.ok(usage.uFree >= 0, `${rack.id} 机位超占`);
    assert.ok(usage.powerFreeW >= 0, `${rack.id} 电力超占`);
    const occupied = new Map();
    for (const dev of Object.values(snap.devices)) {
      if (dev.rackId !== rack.id || dev.state === 'stock') continue;
      for (let u = dev.uPos; u < dev.uPos + dev.uSize; u++) {
        assert.ok(!occupied.has(u), `${rack.id} U${u} 同时被 ${occupied.get(u)} 和 ${dev.id} 占用`);
        assert.ok(u >= 1 && u <= rack.uTotal, `${dev.id} 超出机柜范围`);
        occupied.set(u, dev.id);
      }
    }
  }

  // 端口：一个端口只属于一条链路或一台设备，且与对端的记录一致
  for (const dev of Object.values(snap.devices)) {
    for (const port of dev.ports) {
      if (!port.use) continue;
      if (port.use.kind === 'link') {
        const link = snap.links[port.use.id];
        assert.ok(link, `${dev.id} ${port.id} 指向不存在的链路`);
        const end = link.a.dev === dev.id ? link.a : link.b;
        assert.equal(end.port, port.id, `${link.id} 的端口记录与 ${dev.id} 不一致`);
      } else {
        const peer = snap.devices[port.use.id];
        assert.ok(peer && peer.attach && peer.attach.leafId === dev.id, `${dev.id} ${port.id} 的占用记录有误`);
        assert.ok(peer.attach.ports.includes(port.id), `${peer.id} 没有登记端口 ${port.id}`);
      }
    }
  }
  for (const link of Object.values(snap.links)) {
    for (const end of [link.a, link.b]) {
      const port = snap.devices[end.dev].ports.find((p) => p.id === end.port);
      assert.deepEqual(port.use, { kind: 'link', id: link.id }, `${link.id} 的端口 ${end.dev} ${end.port} 被别处占用`);
    }
  }
}
