// 内核不变量与边界（设计文档 14.2）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/sim/game.js';
import {
  level, T, G, newGame, must, refused, place, configure, validate, deliver, maintain, backupRate,
  addUplink, load, rate, assertInvariants, ALL_B, ALL_C,
} from './helpers.js';

/** 一段覆盖了大多数机制的操作脚本：命令都按游戏时间提交。 */
const SCRIPT = [
  [0, (g) => place(g, ['rack-b', 'rack-c', 'rack-c', 'rack-b'])],
  [0, (g) => configure(g)],
  [0, (g) => validate(g)],
  [T(3.2), (g) => addUplink(g)],
  [T(12.7), (g) => backupRate(g, 33.3)],
  [T(18), (g) => maintain(g)],
  [T(18), (g) => backupRate(g, 22.5, T(20))],
  [T(18), (g) => backupRate(g, 40, T(30))],
  [T(24.1), (g) => backupRate(g, 0)],
  [T(26), (g) => must(g.dispatch({ type: 'SetInterface', deviceId: 'leaf-a', portId: 'eth50', admin: 'down' }))],
  [T(26) + 250, (g) => must(g.dispatch({ type: 'SetInterface', deviceId: 'leaf-a', portId: 'eth50', admin: 'up' }))],
  [T(27), (g) => refused(g.dispatch({ type: 'AddLink', a: 'leaf-b', b: 'spine-2' }))],
];

/** 用给定的推进方式跑完整段脚本。advance(game, t) 负责把时钟推到 t。 */
function runScript(advance, until = T(50)) {
  const game = newGame();
  for (const [at, act] of SCRIPT) {
    if (at > until) break;
    advance(game, at);
    act(game);
  }
  advance(game, until);
  return game;
}

const oneShot = (game, t) => game.advanceTo(t);
const stepped = (step) => (game, t) => {
  while (game.timeMs < t) game.advanceTo(Math.min(t, game.timeMs + step));
};

test('暂停、倍速和刷新率不改变结果：任意分片推进得到完全相同的世界', () => {
  const reference = JSON.stringify(runScript(oneShot).serialize());
  // 100ms = 1 倍速下的一步；400ms = 4 倍速；其余模拟不同刷新率造成的不规则步长
  for (const step of [100, 200, 400, 1000, 7300]) {
    assert.equal(JSON.stringify(runScript(stepped(step)).serialize()), reference, `步长 ${step}ms`);
  }
  let seed = 12345;
  const irregular = (game, t) => {
    while (game.timeMs < t) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      game.advanceTo(Math.min(t, game.timeMs + 1 + (seed % 9000)));
    }
  };
  assert.equal(JSON.stringify(runScript(irregular).serialize()), reference, '不规则步长');

  // 中途反复读取快照（界面每帧都会这样做）也不改变结果
  const polled = (game, t) => {
    while (game.timeMs < t) {
      game.advanceTo(Math.min(t, game.timeMs + 500));
      game.getSnapshot();
      game.nextEventTimeMs();
    }
  };
  assert.equal(JSON.stringify(runScript(polled).serialize()), reference, '每步读取快照');
});

test('存读档保留世界、事件顺序、剩余工期、预算和备份量', () => {
  const reference = runScript(oneShot);
  const expected = JSON.stringify(reference.serialize());

  for (const at of [T(1), T(5), T(8.5), T(20), T(20) + 1, T(26) + 100, T(29.999), T(41), T(49.99)]) {
    const first = runScript(oneShot, at);
    const before = first.getSnapshot();
    const text = JSON.stringify(first.serialize());

    const loaded = Game.load(level, text, { freeze: true });
    const after = loaded.getSnapshot();
    // 读档后立刻比较：除快照版本号外完全一致
    assert.deepEqual({ ...after, version: 0 }, { ...before, version: 0 }, `读档后状态应一致（${at}ms）`);
    assert.equal(after.jobs['backup-01'].remainingBits, before.jobs['backup-01'].remainingBits);
    assert.deepEqual(after.budget, before.budget);
    assert.equal(loaded.nextEventTimeMs(), first.nextEventTimeMs());

    // 接着把剩下的脚本跑完
    for (const [t, act] of SCRIPT) {
      if (t <= at) continue;
      loaded.advanceTo(t);
      act(loaded);
    }
    loaded.advanceTo(T(50));
    assert.equal(JSON.stringify(loaded.serialize()), expected, `从 ${at}ms 的存档继续应得到相同结局`);
  }
});

test('读档校验结构与版本，拒绝不兼容的存档', () => {
  const save = newGame().serialize();
  assert.throws(() => Game.load(level, '{oops'), /不是有效的 JSON/);
  assert.throws(() => Game.load(level, { hello: 1 }), /不是 DC Game 的存档/);
  assert.throws(() => Game.load(level, { ...save, formatVersion: 99 }), /格式版本/);
  assert.throws(() => Game.load(level, { ...save, levelId: 'other' }), /关卡/);
  assert.throws(() => Game.load(level, { ...save, levelVersion: 2 }), /关卡版本/);
  assert.throws(() => Game.load(level, { ...save, kernelVersion: '9.9.9' }), /内核/);
  const { jobs, ...partial } = save.state;
  assert.throws(() => Game.load(level, { ...save, state: partial }), /缺少 jobs/);
  assert.throws(() => Game.load(level, { ...save, state: { ...save.state, timeMs: -5 } }), /游戏时间/);
  assert.doesNotThrow(() => Game.load(level, save));
});

test('按命令记录重放得到相同的世界', () => {
  const reference = runScript(stepped(400));
  const replayed = Game.replay(level, reference.getSnapshot().commandLog);
  assert.equal(JSON.stringify(replayed.serialize()), JSON.stringify(reference.serialize()));
});

test('预演不修改正式世界；条件不变时预演与执行一致', () => {
  const game = newGame();
  place(game, ALL_C);
  game.advanceTo(T(2));

  const plan = {
    commands: [
      {
        type: 'ApplyNetworkConfig', zoneId: 'cust-new',
        subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: true }],
        policies: [
          { src: 'cust-new', dst: 'storage', service: 'stor-data', action: 'allow' },
          { src: 'mgmt', dst: 'cust-new', service: 'ops', action: 'allow' },
        ],
      },
      { type: 'RunValidation', workloadId: 'wl-new' },
      { type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(20) },
      { type: 'SetBackupRate', jobId: 'backup-01', gbps: 10, executeAtMs: T(20) },
      { type: 'SetBackupRate', jobId: 'backup-01', gbps: 40, executeAtMs: T(30) },
    ],
  };

  const before = JSON.stringify(game.serialize());
  const version = game.getSnapshot().version;
  const preview = game.preview(plan, version);
  assert.equal(preview.ok, true);
  assert.equal(JSON.stringify(game.serialize()), before, '预演不能改动正式世界');
  assert.equal(game.getSnapshot().version, version, '预演不能改变快照版本');
  assert.equal(game.getSnapshot().budget.spent, 60, '预演不扣正式预算');

  // 预演记录了快照时间、计划动作、需求假设和内核版本
  assert.equal(preview.base.timeMs, T(2));
  assert.equal(preview.base.version, version);
  assert.equal(preview.base.kernelVersion, game.getSnapshot().kernelVersion);
  assert.equal(preview.commands.length, 5);
  assert.ok(preview.commands.every((c) => c.result.ok));
  assert.ok(preview.assumptions.length > 0);
  assert.equal(preview.final.settled.passed, true);
  assert.equal(preview.final.objectives.backup.doneAtMs, T(47.5));

  // 正式执行同一份计划
  for (const cmd of plan.commands) must(game.dispatch(cmd));
  game.advanceTo(T(50));
  const actual = game.getSnapshot();
  assert.deepEqual({ ...actual, version: 0 }, { ...preview.final, version: 0 }, '预演与执行应完全一致');

  // 正式状态变化后，旧版本号的预演请求会被标记为过期
  const stale = game.preview(plan, version);
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
});

test('预演可以发现风险，但不替玩家拦截；被拒绝的计划命令如实报告', () => {
  const game = newGame();
  deliver(game, ALL_C);
  const risky = game.preview({
    commands: [
      { type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(20) },
      { type: 'AddLink', a: 'leaf-a', b: 'spine-2' }, // Leaf-A 没有空闲上联口
    ],
  });
  assert.equal(risky.commands[0].result.ok, true);
  assert.equal(risky.commands[1].result.ok, false);
  assert.equal(risky.commands[1].result.code, 'insufficient');
  assert.equal(risky.final.settled.passed, false);
  assert.equal(risky.final.objectives.impact.status, 'failed');
  // 玩家仍然可以照此执行，结果按实际交付评价
  maintain(game);
  game.advanceTo(T(50));
  assert.equal(game.getSnapshot().objectives.impact.status, 'failed');
});

test('截止时刻完成视为按期；晚 100ms 则逾期', () => {
  // T6 提交：安装 T6～10，启动～12，配置～14，验证～15，恰好 T15 交付
  const onTime = newGame();
  onTime.advanceTo(T(6));
  deliver(onTime, ALL_C);
  onTime.advanceTo(T(15));
  let snap = onTime.getSnapshot();
  assert.equal(snap.objectives.delivery.atMs, T(15));
  assert.equal(snap.objectives.delivery.status, 'met');

  const late = newGame();
  late.advanceTo(T(6) + 100);
  deliver(late, ALL_C);
  late.advanceTo(T(15));
  assert.equal(late.getSnapshot().objectives.delivery.status, 'failed');
  late.advanceTo(T(16));
  snap = late.getSnapshot();
  assert.equal(snap.objectives.delivery.status, 'failed');
  assert.equal(snap.objectives.delivery.atMs, T(15) + 100, '逾期交付仍记录实际时间，供复盘使用');
  assert.equal(snap.workloads['wl-new'].active, true);
});

test('维护必须按窗口开始：未安排、提前、晚到都不满足', () => {
  // 未安排：场景不会代替玩家关闭设备
  const none = newGame();
  none.advanceTo(T(25));
  let snap = none.getSnapshot();
  assert.equal(snap.objectives.maintenance.status, 'failed');
  assert.equal(snap.devices['spine-1'].state, 'running');
  assert.match(snap.objectives.maintenance.note, /没有按约定开始/);

  // 不能提前到窗口之前
  const early = newGame();
  refused(early.dispatch({ type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(19) }), 'precondition');

  // 晚启动：按实际起止时间记录，可以继续完成，但目标不满足
  const lateGame = newGame();
  maintain(lateGame, T(22));
  lateGame.advanceTo(T(33));
  snap = lateGame.getSnapshot();
  assert.equal(snap.objectives.maintenance.status, 'failed');
  assert.equal(snap.objectives.maintenance.startedAtMs, T(22));
  assert.equal(snap.objectives.maintenance.endedAtMs, T(32));
  assert.equal(snap.devices['spine-1'].state, 'running');

  // 最后一刻安排仍然有效
  const justInTime = newGame();
  justInTime.advanceTo(T(20) - 100);
  maintain(justInTime, T(20));
  justInTime.advanceTo(T(30));
  snap = justInTime.getSnapshot();
  assert.equal(snap.objectives.maintenance.status, 'met');
  assert.deepEqual([snap.objectives.maintenance.startedAtMs, snap.objectives.maintenance.endedAtMs], [T(20), T(30)]);

  // 只有已批准计划的设备可以维护；同一设备不能重复安排
  refused(justInTime.dispatch({ type: 'ScheduleMaintenance', deviceId: 'spine-2', startAtMs: T(35) }), 'precondition');
  refused(justInTime.dispatch({ type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(35) }), 'precondition');
});

test('维护期间 Spine-1 完全退出承载，结束后恢复原有路径', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  backupRate(game, 10, T(20));
  backupRate(game, 40, T(30));
  game.advanceTo(T(19));
  const before = game.getSnapshot();
  const pathsBefore = Object.fromEntries(Object.values(before.net.flows).map((f) => [f.id, JSON.stringify(f.hops)]));

  for (const t of [T(20), T(20.5), T(21), T(25), T(29), T(29.99)]) {
    game.advanceTo(t);
    const snap = game.getSnapshot();
    assertInvariants(snap);
    assert.equal(snap.devices['spine-1'].state, 'maintenance');
    for (const id of ['l-a-s1', 'l-b-s1', 'l-c-s1']) {
      assert.equal(snap.links[id].state, 'drained');
      assert.equal(load(snap, id, 'ab') + load(snap, id, 'ba'), 0);
    }
    for (const flow of Object.values(snap.net.flows)) {
      assert.ok(flow.reachable, `${flow.id} 应经 Spine-2 可达`);
      assert.ok(flow.hops.every((h) => h.to !== 'spine-1'));
    }
  }

  game.advanceTo(T(31));
  const after = game.getSnapshot();
  assert.equal(after.devices['spine-1'].state, 'running');
  for (const flow of Object.values(after.net.flows)) {
    assert.equal(JSON.stringify(flow.hops), pathsBefore[flow.id], `${flow.id} 应回到维护前的路径`);
  }
  // 记录中的改道数：维护开始与结束时，各有 30 条原先经 S1 的流改道
  const reroutes = after.record.segments.filter((s) => s.rerouted > 0).map((s) => [s.t0, s.rerouted]);
  assert.deepEqual(reroutes, [[T(20), 30]]);
  game.advanceTo(T(50));
  const all = game.getSnapshot().record.segments.filter((s) => s.rerouted > 0).map((s) => [s.t0, s.rerouted]);
  assert.deepEqual(all, [[T(20), 30], [T(30), 30]]);
});

test('在线业务影响按每项业务累计：5 秒以内达标，超过即失败', () => {
  const run = (delayMs) => {
    const game = newGame();
    deliver(game, ALL_C);
    maintain(game);
    backupRate(game, 10, T(20) + delayMs);
    backupRate(game, 40, T(30));
    game.advanceTo(T(50));
    return game.getSnapshot();
  };
  const ok = run(5000);
  assert.equal(ok.objectives.impact.workloads['wl-online'].ms, 5000);
  assert.equal(ok.objectives.impact.workloads['wl-new'].ms, 5000);
  assert.equal(ok.objectives.impact.status, 'met');
  assert.equal(ok.settled.passed, true);
  assert.equal(ok.settled.achievements.includes('smooth'), false, '有影响就不算“波澜不惊”');

  const bad = run(5100);
  assert.equal(bad.objectives.impact.workloads['wl-online'].ms, 5100);
  assert.equal(bad.objectives.impact.status, 'failed');
  assert.equal(bad.settled.passed, false);
  // 超限的那一刻有事件记录：T20:05.001 → 显示为 T20:05.0
  const event = bad.log.find((e) => e.kind === 'obj' && /累计受影响超过/.test(e.msg));
  assert.equal(event.t, T(20) + 5001);
});

test('同一端口、机位、电力和预算不能被并行作业重复占用', () => {
  // 机位与端口：B 只剩 4U 和 4 个接入口
  const game = newGame();
  must(game.dispatch({
    type: 'PlaceServers',
    placements: [1, 2, 3].map((n) => ({ serverId: `srv-n${n}`, rackId: 'rack-b' })),
  }));
  assertInvariants(game.getSnapshot());
  // 已预留的服务器不能再次放置
  refused(game.dispatch({ type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-c' }] }), 'precondition');
  must(game.dispatch({ type: 'PlaceServers', placements: [{ serverId: 'srv-n4', rackId: 'rack-b' }] }));
  let snap = game.getSnapshot();
  assertInvariants(snap);
  const positions = [1, 2, 3, 4].map((n) => snap.devices[`srv-n${n}`].uPos).sort();
  assert.deepEqual(positions, [1, 2, 3, 4]);
  const ports = [1, 2, 3, 4].map((n) => snap.devices[`srv-n${n}`].attach.ports[0]).sort();
  assert.deepEqual(ports, ['eth21', 'eth22', 'eth23', 'eth24']);

  // 上联口与组件：只有一套组件、一对空闲端口
  addUplink(game);
  refused(game.dispatch({ type: 'AddLink', a: 'leaf-b', b: 'spine-2' }), 'insufficient');
  assertInvariants(game.getSnapshot());

  // A 的接入口已全部占用；核心柜没有接入交换机
  const other = newGame();
  const a = refused(other.dispatch({ type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-a' }] }), 'insufficient');
  assert.match(a.message, /Leaf-A 空闲的 25G 接入口不足/);
  refused(other.dispatch({ type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-n' }] }), 'precondition');

  // 电力：把 B 的余量改成 1.2kW，只放得下两台（每台 500W）
  const tightPower = {
    ...level,
    racks: level.racks.map((r) => (r.id === 'rack-b' ? { ...r, powerCapW: 11000 } : r)),
  };
  const p = newGame(tightPower);
  const three = refused(p.dispatch({
    type: 'PlaceServers',
    placements: [1, 2, 3].map((n) => ({ serverId: `srv-n${n}`, rackId: 'rack-b' })),
  }), 'insufficient');
  assert.match(three.message, /电力不足：需要 1\.5 kW，余量 1\.2 kW/);
  must(p.dispatch({ type: 'PlaceServers', placements: [1, 2].map((n) => ({ serverId: `srv-n${n}`, rackId: 'rack-b' })) }));
  refused(p.dispatch({ type: 'PlaceServers', placements: [{ serverId: 'srv-n3', rackId: 'rack-b' }] }), 'insufficient');
  assertInvariants(p.getSnapshot());

  // 预算：预留的费用同样占用预算
  const tightBudget = newGame({ ...level, budget: 70 });
  place(tightBudget, ALL_C);
  snap = tightBudget.getSnapshot();
  assert.equal(snap.budget.spent + snap.budget.reserved, 60);
  const overspend = refused(tightBudget.dispatch({ type: 'AddLink', a: 'leaf-b', b: 'spine-2' }), 'insufficient');
  assert.match(overspend.message, /预算不足：需要 25 点，可用 10 点/);
  assertInvariants(tightBudget.getSnapshot());
});

test('取消与撤销遵循公开规则：未开始的作业可取消并释放预留，已开始的不能抹掉', () => {
  const game = newGame();
  addUplink(game); // 施工队先装上联（T0～3）
  const placed = place(game, ALL_B); // 服务器安装排在后面，尚未开始
  configure(game);
  validate(game);
  let snap = game.getSnapshot();
  assert.equal(snap.budget.spent, 25);
  assert.equal(snap.budget.reserved, 60);
  assert.equal(snap.jobs[placed.jobIds[0]].state, 'waiting');
  assert.equal(snap.perf.racks['rack-b'].uFree, 0);

  // 自动接续的启动作业不能单独取消
  refused(game.dispatch({ type: 'CancelJob', jobId: placed.jobIds[1] }), 'precondition');
  // 取消安装：连带取消启动、配置和验证，释放机位、端口和预算
  const cancelled = must(game.dispatch({ type: 'CancelJob', jobId: placed.jobIds[0] }));
  assert.equal(cancelled.jobIds.length, 4);
  snap = game.getSnapshot();
  assertInvariants(snap);
  assert.equal(snap.budget.reserved, 0);
  assert.equal(snap.perf.racks['rack-b'].uFree, 4);
  assert.equal(snap.perf.racks['rack-b'].accessFree, 4);
  for (let n = 1; n <= 4; n++) {
    assert.equal(snap.devices[`srv-n${n}`].state, 'stock');
    assert.equal(snap.devices[`srv-n${n}`].rackId, null);
  }

  // 正在进行的上联施工不能取消，已发生的费用保留
  const running = Object.values(snap.jobs).find((j) => j.kind === 'install-link');
  assert.equal(running.state, 'running');
  refused(game.dispatch({ type: 'CancelJob', jobId: running.id }), 'precondition');
  assert.equal(game.getSnapshot().budget.spent, 25);
  refused(game.dispatch({ type: 'CancelJob', jobId: 'backup-01' }), 'unsupported');

  // 释放后的服务器可以重新放置
  place(game, ALL_C);
  assertInvariants(game.getSnapshot());

  // 尚未开始的上联可以取消：链路、端口、组件和预算都恢复
  const fresh = newGame();
  place(fresh, ALL_C); // 施工队先装服务器
  const link = addUplink(fresh);
  must(fresh.dispatch({ type: 'CancelJob', jobId: link.jobIds[0] }));
  snap = fresh.getSnapshot();
  assertInvariants(snap);
  assert.equal(snap.links[link.linkId], undefined);
  assert.equal(snap.inventory.uplinkKits, 1);
  assert.equal(snap.perf.racks['rack-b'].uplinkFree, 1);
  assert.equal(snap.budget.reserved, 0);
  addUplink(fresh);

  // 定时命令在执行前可以取消
  const timed = backupRate(fresh, 10, T(20));
  must(fresh.dispatch({ type: 'CancelTimed', id: timed.timedId }));
  refused(fresh.dispatch({ type: 'CancelTimed', id: timed.timedId }), 'invalid');
  fresh.advanceTo(T(21));
  assert.equal(fresh.getSnapshot().jobs['backup-01'].limitKbps, G(40));

  // 维护在开始前可以取消；之后目标按实际情况判定
  const m = newGame();
  const job = maintain(m);
  must(m.dispatch({ type: 'CancelJob', jobId: job.jobIds[0] }));
  m.advanceTo(T(21));
  assert.equal(m.getSnapshot().objectives.maintenance.status, 'failed');
});

test('同刻事件按稳定序号处理', () => {
  const a = newGame();
  backupRate(a, 10, T(20));
  backupRate(a, 20, T(20));
  a.advanceTo(T(20));
  assert.equal(a.getSnapshot().jobs['backup-01'].limitKbps, G(20), '后提交的定时命令后执行');

  const b = newGame();
  backupRate(b, 20, T(20));
  backupRate(b, 10, T(20));
  b.advanceTo(T(20));
  assert.equal(b.getSnapshot().jobs['backup-01'].limitKbps, G(10));

  // 事件记录的时间不回退、序号严格递增
  const game = runScript(stepped(400));
  const log = game.getSnapshot().log;
  for (let i = 1; i < log.length; i++) {
    assert.ok(log[i].t >= log[i - 1].t, '事件时间不应回退');
    assert.ok(log[i].seq > log[i - 1].seq, '事件序号应严格递增');
  }
});

test('整段脚本的每个时刻都满足容量与资源不变量', () => {
  const game = newGame();
  let index = 0;
  for (let t = 0; t <= T(50); t += 10_000) {
    while (index < SCRIPT.length && SCRIPT[index][0] <= t) {
      game.advanceTo(SCRIPT[index][0]);
      SCRIPT[index][1](game);
      assertInvariants(game.getSnapshot());
      index++;
    }
    game.advanceTo(t);
    assertInvariants(game.getSnapshot());
  }
  // 端口关闭的 250ms 内，A 只剩经 S1 的路径可用；维护又让 S1 退出，于是 A 的业务不可达
  const snap = game.getSnapshot();
  const outage = snap.objectives.impact.workloads['wl-online'].intervals.find((i) => i.t0 === T(26));
  assert.ok(outage, '端口关闭期间应记录影响');
  assert.equal(outage.t1 - outage.t0, 250);
  assert.match(outage.cause, /不可达/);
});

test('结算之后世界冻结：不再接受命令，也不再推进', () => {
  const game = newGame();
  game.advanceTo(T(60));
  assert.equal(game.timeMs, T(50));
  assert.ok(game.settled);
  const before = JSON.stringify(game.serialize());
  refused(game.dispatch({ type: 'SetBackupRate', jobId: 'backup-01', gbps: 10 }), 'precondition');
  game.advanceTo(T(70));
  // 结算后的世界完全冻结：被拒绝的命令不留痕迹，存档逐字节不变
  assert.equal(JSON.stringify(game.serialize()), before);
  assert.equal(game.nextEventTimeMs(), null);
});

test('模型输出中不包含未建模的指标', () => {
  // 没有队列模型，就不应出现延迟、抖动或丢包率（设计文档 10.7）
  const game = runScript(oneShot);
  const text = JSON.stringify(game.getSnapshot());
  for (const word of ['latency', 'jitter', 'packetLoss', 'lossRate', '时延', '抖动', '丢包']) {
    assert.equal(text.includes(word), false, `快照中出现了未建模的指标：${word}`);
  }
});

test('什么都不做：备份 T40 完成，但交付与维护目标失败，结算如实反映', () => {
  const game = newGame();
  game.advanceTo(T(50));
  const snap = game.getSnapshot();
  assert.equal(snap.objectives.backup.doneAtMs, T(40));
  assert.equal(snap.objectives.backup.status, 'met');
  assert.equal(snap.objectives.delivery.status, 'failed');
  assert.equal(snap.objectives.maintenance.status, 'failed');
  assert.equal(snap.objectives.access.status, 'failed');
  assert.equal(snap.objectives.impact.status, 'met');
  assert.equal(snap.objectives.budget.status, 'met');
  assert.equal(snap.settled.passed, false);
  assert.deepEqual(snap.settled.achievements, []);
});

test('规则允许的其他解法同样通过：放 B 不限速、加上联不限速', () => {
  // 新业务留在 B 内部时，维护期跨柜需求恰好 100G，等于单条上联容量
  const local = newGame();
  deliver(local, ALL_B);
  maintain(local);
  local.advanceTo(T(25));
  let snap = local.getSnapshot();
  assert.equal(load(snap, 'l-a-s2', 'ab'), G(100));
  assert.equal(load(snap, 'l-b-s2', 'ba'), G(100));
  assert.equal(rate(snap, 'wl-backup'), G(40));
  local.advanceTo(T(50));
  snap = local.getSnapshot();
  assert.equal(snap.settled.passed, true);
  assert.equal(snap.objectives.backup.doneAtMs, T(40));

  const uplink = newGame();
  deliver(uplink, ALL_C);
  addUplink(uplink);
  maintain(uplink);
  uplink.advanceTo(T(50));
  snap = uplink.getSnapshot();
  assert.equal(snap.settled.passed, true);
  assert.equal(snap.objectives.backup.doneAtMs, T(40));
  assert.deepEqual(snap.settled.perf.impactMs, { 'wl-online': 0, 'wl-new': 0 });
});
