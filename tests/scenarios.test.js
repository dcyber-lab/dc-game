// 场景基线验收 C01～C12（设计文档 14.1）。
//
// 期望值来自设计文档第 8 节的核算，或在测试中独立算出；内核只按规则计算。
// C01、C05 的链路数值依赖 8.3 节的固定流夹具（流标识 + ecmpSeed + HRW 选路）。
// 散列算法变化后需要重新运行 `npm run fixture` 并确认这些期望。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  level, T, G, newGame, must, place, configure, validate, deliver, maintain, backupRate, addUplink,
  load, offered, rate, assertInvariants, assertSaturated, ALL_B, ALL_C, networkConfig,
} from './helpers.js';
import { tb } from '../src/sim/units.js';

/** 统计某组流在某条链路某个方向上的条数。 */
function flowsOn(snap, workloadId, linkId, dir) {
  const res = `link:${linkId}:${dir}`;
  return Object.values(snap.net.flows).filter((f) => f.wl === workloadId && f.res.includes(res)).length;
}

test('C01 新业务全放 C，正常运行：B 两条上联各 62.5G，业务达标', () => {
  const game = newGame();
  deliver(game, ALL_C);
  game.advanceTo(T(10));
  const snap = game.getSnapshot();
  assertInvariants(snap);

  // 8.3 节的流分组：每组各有 10 条流首跳经 S1、10 条经 S2
  for (const wl of ['wl-online', 'wl-backup']) {
    assert.equal(flowsOn(snap, wl, 'l-a-s1', 'ab'), 10, `${wl} 经 S1 的流数`);
    assert.equal(flowsOn(snap, wl, 'l-a-s2', 'ab'), 10, `${wl} 经 S2 的流数`);
  }
  assert.equal(flowsOn(snap, 'wl-new', 'l-c-s1', 'ab'), 10);
  assert.equal(flowsOn(snap, 'wl-new', 'l-c-s2', 'ab'), 10);

  // 进入 B 的两条上联：10×3G + 10×2G + 10×1.25G = 62.5G
  assert.equal(load(snap, 'l-b-s1', 'ba'), G(62.5));
  assert.equal(load(snap, 'l-b-s2', 'ba'), G(62.5));
  assert.equal(load(snap, 'l-a-s1', 'ab'), G(50));
  assert.equal(load(snap, 'l-a-s2', 'ab'), G(50));
  assert.equal(load(snap, 'l-c-s1', 'ab'), G(12.5));
  assert.equal(load(snap, 'l-c-s2', 'ab'), G(12.5));

  assert.equal(rate(snap, 'wl-online'), G(60));
  assert.equal(rate(snap, 'wl-backup'), G(40));
  assert.equal(rate(snap, 'wl-new'), G(25));
  for (const wl of Object.values(snap.net.workloads)) assert.ok(wl.ok, `${wl.id} 应达标`);
  assert.equal(snap.objectives.delivery.status, 'met');
});

test('C02 同一部署，不调备份就维护：按比例得到 48G / 32G / 20G，在线业务记录影响', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  game.advanceTo(T(25));
  const snap = game.getSnapshot();
  assertInvariants(snap);

  // 进入 B 的总需求 125G，剩余容量 100G，单一瓶颈按 0.8 缩放
  assert.equal(offered(snap, 'l-b-s2', 'ba'), G(125));
  assert.equal(load(snap, 'l-b-s2', 'ba'), G(100));
  assert.equal(rate(snap, 'wl-online'), G(48));
  assert.equal(rate(snap, 'wl-backup'), G(32));
  assert.equal(rate(snap, 'wl-new'), G(20));
  assert.equal(snap.net.workloads['wl-online'].ok, false);
  assert.equal(snap.net.workloads['wl-new'].ok, false);
  assert.match(snap.net.workloads['wl-online'].cause, /瓶颈.*Spine-2 → Leaf-B.*125G.*100G/);

  // 两项在线业务各自累计受影响时间：T20 起 5 分钟
  const impact = snap.objectives.impact;
  assert.equal(impact.workloads['wl-online'].ms, T(5));
  assert.equal(impact.workloads['wl-new'].ms, T(5));
  assert.equal(impact.workloads['wl-online'].intervals[0].t0, T(20));
  assert.equal(impact.status, 'failed');

  game.advanceTo(T(50));
  const end = game.getSnapshot();
  assert.equal(end.settled.passed, false);
  // 失败依据是实际交付不足，而不是方案名称：维护本身按窗口完成
  assert.equal(end.objectives.maintenance.status, 'met');
  assert.equal(end.objectives.impact.status, 'failed');
  assert.equal(end.objectives.impact.workloads['wl-online'].ms, T(10));
  // 备份只拿到 32G：T20 剩 6TB，维护期传 32G×10min=2.4TB，之后 40G 传 3.6TB 需 12 分钟
  assert.equal(end.objectives.backup.doneAtMs, T(42));
});

test('C03 维护期把备份限为 10G：B 单上联 95G，备份 T47:30 完成', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  backupRate(game, 10, T(20));
  backupRate(game, 40, T(30));

  game.advanceTo(T(20));
  // T0～20 以 40G 完成 6TB
  assert.equal(game.getSnapshot().jobs['backup-01'].remainingBits, tb(6));

  game.advanceTo(T(25));
  const mid = game.getSnapshot();
  assertInvariants(mid);
  assert.equal(load(mid, 'l-b-s2', 'ba'), G(95));
  assert.equal(load(mid, 'l-b-s1', 'ba'), 0);
  assert.equal(load(mid, 'l-a-s2', 'ab'), G(70));
  assert.equal(rate(mid, 'wl-backup'), G(10));
  assert.ok(mid.net.workloads['wl-online'].ok && mid.net.workloads['wl-new'].ok);

  game.advanceTo(T(30));
  assert.equal(game.getSnapshot().jobs['backup-01'].remainingBits, tb(5.25));

  game.advanceTo(T(50));
  const end = game.getSnapshot();
  assert.equal(end.objectives.backup.doneAtMs, T(47.5));
  assert.equal(end.settled.passed, true);
  assert.equal(end.settled.perf.spent, 60);
  assert.deepEqual(end.settled.perf.impactMs, { 'wl-online': 0, 'wl-new': 0 });
});

test('C04 维护期暂停备份：在线需求 85G，备份恰好 T50 完成并判定按期', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  backupRate(game, 0, T(20));
  backupRate(game, 40, T(30));

  game.advanceTo(T(25));
  const mid = game.getSnapshot();
  assert.equal(offered(mid, 'l-b-s2', 'ba'), G(85));
  assert.equal(load(mid, 'l-b-s2', 'ba'), G(85));
  assert.equal(rate(mid, 'wl-backup'), 0);

  // 截止前一刻还没传完
  game.advanceTo(T(50) - 1);
  const before = game.getSnapshot();
  assert.equal(before.jobs['backup-01'].state, 'running');
  assert.equal(before.objectives.backup.status, 'pending');
  assert.equal(before.jobs['backup-01'].remainingBits, G(40)); // 1ms × 40G

  game.advanceTo(T(50));
  const end = game.getSnapshot();
  assert.equal(end.objectives.backup.doneAtMs, T(50));
  assert.equal(end.objectives.backup.status, 'met', '完成时间等于截止时间视为按期');
  assert.equal(end.settled.passed, true);
  assert.equal(end.settled.perf.backupMarginMs, 0);
});

test('C05 新增 B–S2 上联、备份 35G：A 上联 95G，B 两条链路 62.5G / 57.5G，备份 T41:15', () => {
  const game = newGame();
  deliver(game, ALL_C);
  const { linkId } = addUplink(game);
  maintain(game);
  backupRate(game, 35, T(20));
  backupRate(game, 40, T(30));

  // 增加并行链路之后、维护之前：进入 B 的三条链路 62.5G、32.5G、30G，均未超载
  game.advanceTo(T(15));
  const pre = game.getSnapshot();
  assertInvariants(pre);
  assert.equal(pre.links[linkId].state, 'forwarding');
  assert.equal(load(pre, 'l-b-s1', 'ba'), G(62.5));
  assert.equal(load(pre, 'l-b-s2', 'ba'), G(32.5));
  assert.equal(load(pre, linkId, 'ba'), G(30));

  game.advanceTo(T(25));
  const mid = game.getSnapshot();
  assertInvariants(mid);
  // 全部经 S2 时：在线 10/10 条、备份 10/10 条、新客户 12/8 条
  assert.equal(flowsOn(mid, 'wl-online', 'l-b-s2', 'ba'), 10);
  assert.equal(flowsOn(mid, 'wl-online', linkId, 'ba'), 10);
  assert.equal(flowsOn(mid, 'wl-backup', 'l-b-s2', 'ba'), 10);
  assert.equal(flowsOn(mid, 'wl-backup', linkId, 'ba'), 10);
  assert.equal(flowsOn(mid, 'wl-new', 'l-b-s2', 'ba'), 12);
  assert.equal(flowsOn(mid, 'wl-new', linkId, 'ba'), 8);
  // 30 + 17.5 + 15 = 62.5G；30 + 17.5 + 10 = 57.5G
  assert.equal(load(mid, 'l-b-s2', 'ba'), G(62.5));
  assert.equal(load(mid, linkId, 'ba'), G(57.5));
  assert.equal(load(mid, 'l-a-s2', 'ab'), G(95));
  assert.equal(load(mid, 'l-c-s2', 'ab'), G(25));
  for (const wl of Object.values(mid.net.workloads)) assert.ok(wl.ok);

  game.advanceTo(T(50));
  const end = game.getSnapshot();
  assert.equal(end.objectives.backup.doneAtMs, T(41.25));
  assert.equal(end.settled.passed, true);
  assert.equal(end.settled.perf.spent, 85);
  assert.equal(end.settled.perf.linksAdded, 1);
});

test('C06 新服务器全放 B、备份 35G：25G 留在柜内，跨柜 95G，备份 T41:15，扣减 4U / 2kW / 4 个接入口', () => {
  const game = newGame();
  const before = game.getSnapshot().perf.racks['rack-b'];
  assert.deepEqual(before, { uFree: 4, powerFreeW: 2200, accessFree: 4, uplinkFree: 1 });

  deliver(game, ALL_B);
  maintain(game);
  backupRate(game, 35, T(20));
  backupRate(game, 40, T(30));

  game.advanceTo(T(25));
  const mid = game.getSnapshot();
  assertInvariants(mid);
  // 新业务不经过任何跨机柜链路，只占本机网卡与存储处理能力
  for (const flow of Object.values(mid.net.flows).filter((f) => f.wl === 'wl-new')) {
    assert.ok(flow.reachable);
    assert.ok(flow.res.every((r) => !r.startsWith('link:')), `${flow.id} 不应经过上联`);
  }
  assert.equal(rate(mid, 'wl-new'), G(25));
  assert.equal(load(mid, 'l-a-s2', 'ab'), G(95));
  assert.equal(load(mid, 'l-b-s2', 'ba'), G(95));
  assert.equal(mid.net.res['ingest:stor-b'].loadKbps, G(120));

  const after = mid.perf.racks['rack-b'];
  assert.deepEqual(after, { uFree: 0, powerFreeW: 200, accessFree: 0, uplinkFree: 1 });
  assert.equal(mid.perf.racks['rack-c'].uFree, 40, 'C 的资源没有被占用');

  game.advanceTo(T(50));
  const end = game.getSnapshot();
  assert.equal(end.objectives.backup.doneAtMs, T(41.25));
  assert.equal(end.settled.passed, true);
  assert.equal(end.settled.perf.spent, 60);
  assert.equal(end.settled.perf.placement['rack-b'], 4);
});

test('C07 混合部署：按每台服务器的实际位置重算，不依赖方案名称', () => {
  // 穷举 16 种放法：跨机柜的新业务流量 = 6.25G × 放在 C 的台数
  for (let mask = 0; mask < 16; mask++) {
    const racks = [0, 1, 2, 3].map((i) => (mask & (1 << i) ? 'rack-c' : 'rack-b'));
    const inC = racks.filter((r) => r === 'rack-c').length;
    const game = newGame();
    deliver(game, racks);
    game.advanceTo(T(10));
    const snap = game.getSnapshot();
    assertInvariants(snap);
    assert.equal(rate(snap, 'wl-new'), G(25), `放法 ${racks.join(',')}`);
    const cross = load(snap, 'l-c-s1', 'ab') + load(snap, 'l-c-s2', 'ab');
    assert.equal(cross, G(6.25) * inC, `放法 ${racks.join(',')} 的跨柜流量`);
    assert.equal(load(snap, 'l-b-s1', 'ba') + load(snap, 'l-b-s2', 'ba'), G(100) + cross);
    for (const [i, rackId] of racks.entries()) {
      const flows = Object.values(snap.net.flows).filter((f) => f.src === `srv-n${i + 1}`);
      assert.equal(flows.length, 5);
      for (const f of flows) {
        const viaUplink = f.res.some((r) => r.startsWith('link:'));
        assert.equal(viaUplink, rackId === 'rack-c', `${f.id} 的路径应由所在机柜决定`);
      }
    }
    assert.equal(snap.perf.placement['rack-b'], 4 - inC);
    assert.equal(snap.perf.racks['rack-b'].uFree, inC);
    assert.equal(snap.perf.racks['rack-b'].powerFreeW, 2200 - 500 * (4 - inC));
  }

  // 两台放 B、两台放 C：维护期跨柜需求 = 60 + 备份 + 12.5。
  // 备份保持 40G → 112.5G 挤 100G，在线业务受影响；
  // 备份降到 27.5G → 恰好 100G，无影响。两种结果都由规则算出。
  const racks = ['rack-b', 'rack-b', 'rack-c', 'rack-c'];

  const tight = newGame();
  deliver(tight, racks);
  maintain(tight);
  tight.advanceTo(T(25));
  const t = tight.getSnapshot();
  assert.equal(offered(t, 'l-b-s2', 'ba'), G(112.5));
  assertSaturated(t, 'l-b-s2', 'ba');
  // 只有跨柜的那一半新业务被压缩：12.5G × 100/112.5，另一半 12.5G 在柜内不受影响
  const crossNew = Math.floor((G(1.25) * G(100)) / G(112.5)) * 10;
  assert.equal(rate(t, 'wl-new'), G(12.5) + crossNew);
  assert.equal(t.net.workloads['wl-online'].ok, false);

  const fit = newGame();
  deliver(fit, racks);
  maintain(fit);
  backupRate(fit, 27.5, T(20));
  backupRate(fit, 40, T(30));
  fit.advanceTo(T(25));
  const f = fit.getSnapshot();
  assert.equal(load(f, 'l-b-s2', 'ba'), G(100));
  for (const wl of Object.values(f.net.workloads)) assert.ok(wl.ok, `${wl.id} 应达标`);
  fit.advanceTo(T(50));
  const end = fit.getSnapshot();
  // T20 剩 6TB；维护期 27.5G×10min = 2.0625TB；余 3.9375TB 以 40G 需 13.125 分钟
  assert.equal(end.objectives.backup.doneAtMs, T(30) + T(13.125));
  assert.equal(end.settled.passed, true);
});

test('C08 新增上联尚未配置或验证：不能被当成已就绪的维护承载能力', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  backupRate(game, 35, T(20));
  backupRate(game, 40, T(30));
  game.advanceTo(T(16));
  // T16 才提交：T16～19 施工，T19～20 配置，T20～21 验证，T21 才可转发
  const { linkId } = addUplink(game);
  assert.equal(game.getSnapshot().links[linkId].state, 'planned');

  game.advanceTo(T(19));
  assert.equal(game.getSnapshot().links[linkId].state, 'cabled');

  game.advanceTo(T(20) + 30_000);
  const during = game.getSnapshot();
  assertInvariants(during);
  assert.equal(during.links[linkId].state, 'configured');
  assert.equal(during.net.links[linkId].forwarding, false);
  assert.equal(load(during, linkId, 'ba'), 0, '未验证的链路不承载业务');
  // 没有新链路可用：120G 需求挤在原有的 100G 上，在线业务受影响
  assert.equal(offered(during, 'l-b-s2', 'ba'), G(120));
  assertSaturated(during, 'l-b-s2', 'ba');
  assert.equal(during.net.workloads['wl-online'].ok, false);

  game.advanceTo(T(22));
  const after = game.getSnapshot();
  assert.equal(after.links[linkId].state, 'forwarding');
  assert.equal(load(after, 'l-b-s2', 'ba'), G(62.5));
  assert.equal(load(after, linkId, 'ba'), G(57.5));
  assert.ok(after.net.workloads['wl-online'].ok);
  // 受影响时间恰好是链路缺席的那一分钟
  assert.equal(after.objectives.impact.workloads['wl-online'].ms, T(1));
  assert.equal(after.objectives.impact.status, 'failed');
});

test('C09 允许访问项缺少回程或端点未就绪：验证失败并给出真实原因', () => {
  // (a) 新网段没有宣告：存储回不到新客户，管理网络也到不了新客户
  const noRoute = newGame();
  place(noRoute, ALL_C);
  configure(noRoute, { advertise: false });
  validate(noRoute);
  noRoute.advanceTo(T(10));
  let snap = noRoute.getSnapshot();
  let record = snap.validations.at(-1);
  assert.equal(record.passed, false);
  const acc1 = record.checks.find((c) => c.id === 'acc-1');
  assert.equal(acc1.ok, false);
  assert.match(acc1.text, /缺少回程.*Leaf-B 没有到 10\.30\.0\.\d+ 的路由/);
  const acc4 = record.checks.find((c) => c.id === 'acc-4');
  assert.equal(acc4.ok, false);
  assert.match(acc4.text, /去程不通.*Leaf-A 没有到 10\.30\.0\.\d+ 的路由/);
  assert.equal(snap.workloads['wl-new'].active, false, '验证未通过不能激活');
  assert.equal(snap.objectives.delivery.status, 'pending');

  // 修正配置并复验后可以交付
  configure(noRoute);
  validate(noRoute);
  noRoute.advanceTo(T(14));
  snap = noRoute.getSnapshot();
  assert.equal(snap.validations.at(-1).passed, true);
  assert.equal(snap.objectives.delivery.atMs, T(13));

  // (b) 端点未就绪：只放了三台
  const three = newGame();
  must(three.dispatch({
    type: 'PlaceServers',
    placements: [1, 2, 3].map((n) => ({ serverId: `srv-n${n}`, rackId: 'rack-c' })),
  }));
  configure(three);
  validate(three);
  three.advanceTo(T(10));
  record = three.getSnapshot().validations.at(-1);
  assert.equal(record.passed, false);
  const nodes = record.checks.find((c) => c.id === 'nodes');
  assert.equal(nodes.ok, false);
  assert.match(nodes.text, /1 台未就绪.*新客户服务器 4（待领用）/);
  assert.equal(record.checks.find((c) => c.id === 'throughput').ok, false);

  // (c) 还没有配置地址就验证
  const noConfig = newGame();
  place(noConfig, ALL_C);
  validate(noConfig);
  noConfig.advanceTo(T(8));
  record = noConfig.getSnapshot().validations.at(-1);
  assert.equal(record.passed, false);
  assert.equal(record.checks.find((c) => c.id === 'address').ok, false);
  assert.match(record.checks.find((c) => c.id === 'acc-1').text, /尚未运行|尚未配置地址/);
});

test('C10 新客户能够访问禁止网络：交付验证或持续策略检查失败，并记录违反的访问关系', () => {
  const permissive = [{ src: 'cust-new', dst: 'any', service: 'any', action: 'allow' }, ...networkConfig(newGame()).policies];

  // (a) 交付时：过宽的规则让新客户可以访问原有业务网络和管理网络
  const game = newGame();
  place(game, ALL_C);
  configure(game, { policies: permissive });
  validate(game);
  game.advanceTo(T(10));
  let snap = game.getSnapshot();
  const record = snap.validations.at(-1);
  assert.equal(record.passed, false);
  assert.equal(record.checks.find((c) => c.id === 'acc-1').ok, true, '存储访问本身是通的');
  for (const id of ['acc-2', 'acc-3']) {
    const check = record.checks.find((c) => c.id === id);
    assert.equal(check.ok, false);
    assert.match(check.text, /可以访问/);
  }
  assert.equal(snap.workloads['wl-new'].active, false);

  // (b) 交付之后再放宽：持续检查记录暴露并判定访问关系失败
  const later = newGame();
  deliver(later, ALL_C);
  later.advanceTo(T(12));
  assert.equal(later.getSnapshot().objectives.access.status, 'ontrack');
  configure(later, { policies: permissive });
  later.advanceTo(T(16));
  snap = later.getSnapshot();
  assert.equal(snap.objectives.access.status, 'failed');
  // 配置 T12 提交、T14 生效；到 T16 暴露了 2 分钟
  assert.equal(snap.objectives.access.exposureMs, T(2));
  const relIds = new Set(snap.objectives.access.exposures.map((e) => e.relId));
  assert.deepEqual([...relIds].sort(), ['acc-2', 'acc-3']);
  assert.equal(snap.objectives.access.exposures[0].t0, T(14));

  // 即使随后改回去，已经发生的暴露不会被抹掉
  configure(later);
  later.advanceTo(T(50));
  snap = later.getSnapshot();
  assert.equal(snap.objectives.access.exposureMs, T(4));
  assert.equal(snap.objectives.access.status, 'failed');
  assert.equal(snap.settled.passed, false);
});

test('C11 从 T0 按工期执行服务器与可选链路作业：T9 前全部就绪', () => {
  const game = newGame();
  deliver(game, ALL_C);
  const { linkId } = addUplink(game);
  game.advanceTo(T(9));
  const snap = game.getSnapshot();
  const jobs = Object.values(snap.jobs).filter((j) => j.kind !== 'backup');
  const times = Object.fromEntries(jobs.map((j) => [j.kind, [j.startedAtMs, j.finishedAtMs]]));
  // 物理施工串行占用施工队；启动、配置、验证不占施工队
  assert.deepEqual(times['install-servers'], [T(0), T(4)]);
  assert.deepEqual(times['boot-servers'], [T(4), T(6)]);
  assert.deepEqual(times['apply-config'], [T(6), T(8)]);
  assert.deepEqual(times.validate, [T(8), T(9)]);
  assert.deepEqual(times['install-link'], [T(4), T(7)]);
  assert.deepEqual(times['config-link'], [T(7), T(9)]);
  assert.equal(snap.links[linkId].state, 'forwarding');
  assert.equal(snap.objectives.delivery.atMs, T(9));
  assert.ok(T(9) <= level.objectives.delivery.deadlineMs);
  assert.ok(T(9) <= level.maintenancePlans[0].windowStartMs);
  assert.equal(snap.budget.spent, 85);
  assert.equal(snap.budget.reserved, 0);
});

test('C12 B 机柜故障依赖：无论新业务放 B 还是 C，都按共享存储的硬依赖计算影响', () => {
  for (const racks of [ALL_B, ALL_C]) {
    const game = newGame();
    deliver(game, racks);
    game.advanceTo(T(10));
    const snap = game.getSnapshot();
    const rackB = Object.values(snap.devices).filter((d) => d.rackId === 'rack-b').map((d) => d.id);

    // 整个 B 机柜失效：三项业务全部中断，与新业务放在哪里无关
    const affected = game.whatIfFailed(rackB);
    assert.deepEqual(affected.map((a) => a.id).sort(), ['wl-backup', 'wl-new', 'wl-online']);
    assert.ok(affected.every((a) => a.down), '应全部中断');

    // 只有存储失效：结果相同
    const storOnly = game.whatIfFailed(['stor-b']);
    assert.deepEqual(storOnly.map((a) => a.id).sort(), ['wl-backup', 'wl-new', 'wl-online']);

    // 依赖分析不改动正式世界
    assert.deepEqual(game.getSnapshot(), snap);
  }

  // C 机柜失效：只有真正部署在 C 的新业务受影响
  const inC = newGame();
  deliver(inC, ALL_C);
  inC.advanceTo(T(10));
  assert.deepEqual(inC.whatIfFailed(['leaf-c']).map((a) => a.id), ['wl-new']);

  const inB = newGame();
  deliver(inB, ALL_B);
  inB.advanceTo(T(10));
  assert.deepEqual(inB.whatIfFailed(['leaf-c']), []);
});
