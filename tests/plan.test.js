// 草案规划用的纯函数（src/ui/plan.js）：网段自动分配、规划时的访问检查、条目说明。
// 它们只做“提交之前的提示”，结论必须和内核一致（设计文档 5.2 / 5.3）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCidr, cidrOverlaps } from '../src/sim/ip.js';
import {
  DRAFT_PRIORITY, autoSubnets, checkAccessPlan, draftText, insertDraft, leavesWithServers, queueHasContent,
} from '../src/ui/plan.js';
import {
  level, newGame, T, must, place, backupRate, STANDARD_POLICIES, ALL_C,
} from './helpers.js';

const MIXED = ['rack-b', 'rack-b', 'rack-c', 'rack-c'];
const mutable = (snap) => JSON.parse(JSON.stringify(snap));

test('自动分配网段：从建议地址池按顺序取互不重叠的网段，内核接受这份配置', () => {
  const game = newGame();
  place(game, MIXED);
  const snap = game.getSnapshot();
  const leaves = leavesWithServers(snap, 'cust-new').map((x) => x.leafId);
  assert.deepEqual(leaves, ['leaf-b', 'leaf-c']);

  // 地址池 10.30.0.0/24、每段 /26：前两段依次是 .0 和 .64
  const subnets = autoSubnets(snap, 'cust-new', leaves);
  assert.deepEqual(subnets, { 'leaf-b': '10.30.0.0/26', 'leaf-c': '10.30.0.64/26' });

  // 与机房里已有的任何网段都不重叠
  for (const cidr of Object.values(subnets)) {
    for (const existing of Object.values(snap.net.subnets)) {
      assert.equal(cidrOverlaps(parseCidr(cidr), parseCidr(existing.cidr)), false, `${cidr} 与 ${existing.cidr} 重叠`);
    }
  }

  must(game.dispatch({
    type: 'ApplyNetworkConfig',
    zoneId: 'cust-new',
    subnets: leaves.map((leafId) => ({ leafId, cidr: subnets[leafId], advertise: true })),
    policies: STANDARD_POLICIES,
  }));
});

test('自动分配网段：跳过已被占用的地址；地址池用尽时不硬塞', () => {
  const world = mutable(newGame().getSnapshot());
  world.net.reserved.push({ cidr: '10.30.0.0/25', name: '测试占用' });

  // 前半个 /24 被占，只剩 .128 和 .192 两段
  assert.deepEqual(autoSubnets(world, 'cust-new', ['leaf-b', 'leaf-c']), {
    'leaf-b': '10.30.0.128/26',
    'leaf-c': '10.30.0.192/26',
  });
  const three = autoSubnets(world, 'cust-new', ['leaf-a', 'leaf-b', 'leaf-c']);
  assert.deepEqual(Object.keys(three), ['leaf-a', 'leaf-b'], '第三台 Leaf 没有可用网段，不应出现在结果里');
});

test('自动分配网段：重新配置时，本分区已经用着的网段可以原样再用', () => {
  const game = newGame();
  place(game, ALL_C);
  must(game.dispatch({
    type: 'ApplyNetworkConfig',
    zoneId: 'cust-new',
    subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: true }],
    policies: STANDARD_POLICIES,
  }));
  game.advanceTo(T(9));
  const snap = game.getSnapshot();
  assert.ok(Object.values(snap.net.subnets).some((s) => s.zoneId === 'cust-new' && s.cidr === '10.30.0.0/26'), '配置应已生效');
  assert.deepEqual(autoSubnets(snap, 'cust-new', ['leaf-c']), { 'leaf-c': '10.30.0.0/26' });
});

test('规划时的访问检查：与内核在交付后的结论逐项一致', () => {
  const cases = [
    { name: '标准规则', policies: STANDARD_POLICIES },
    { name: '没有规则', policies: [] },
    { name: '只放行存储', policies: STANDARD_POLICIES.slice(0, 1) },
    {
      name: '多放行了原有客户网络',
      policies: [...STANDARD_POLICIES, { src: 'cust-new', dst: 'biz-legacy', service: 'any', action: 'allow' }],
    },
    {
      name: '多放行了管理网络',
      policies: [...STANDARD_POLICIES, { src: 'cust-new', dst: 'mgmt', service: 'any', action: 'allow' }],
    },
    {
      name: '先禁止再放行：按顺序匹配',
      policies: [{ src: 'cust-new', dst: 'storage', service: 'any', action: 'deny' }, ...STANDARD_POLICIES],
    },
  ];
  const seen = new Set();
  for (const c of cases) {
    const game = newGame();
    place(game, ALL_C);
    const spec = { subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: true }], policies: c.policies };

    const planned = checkAccessPlan(game.getSnapshot(), level, spec);
    must(game.dispatch({ type: 'ApplyNetworkConfig', zoneId: 'cust-new', ...spec }));
    game.advanceTo(T(9)); // 安装 4 + 启动 2 + 配置 2 分钟之后，服务器就绪、配置生效
    const actual = game.getSnapshot().net.access;

    assert.equal(actual.length, level.objectives.access.length);
    for (const rel of actual) {
      const item = planned.find((p) => p.id === rel.id);
      assert.ok(item, `${c.name}：规划检查缺少 ${rel.id}`);
      assert.equal(item.ok, rel.ok, `${c.name}：${rel.label} 规划时说${item.ok ? '成立' : '不成立'}，内核说${rel.ok ? '成立' : '不成立'}`);
      assert.ok(item.text.length > 0);
    }
    assert.equal(planned.find((p) => p.id === 'routes').ok, true, `${c.name}：网段已宣告`);
    seen.add(actual.map((r) => (r.ok ? '1' : '0')).join(''));
  }
  // 这些用例确实覆盖了不同的结论，而不是恰好全部成立
  assert.ok(seen.size >= 4, `用例只产生了 ${seen.size} 种结论`);
  assert.ok(seen.has('1111'), '标准规则应当全部成立');
});

test('规划时的访问检查：禁止项被放行时指出是哪条规则、放行了什么', () => {
  const snap = newGame().getSnapshot();
  const planned = checkAccessPlan(snap, level, {
    subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: true }],
    policies: [...STANDARD_POLICIES, { src: 'cust-new', dst: 'mgmt', service: 'ops', action: 'allow' }],
  });
  const leak = planned.find((p) => p.id === 'acc-3');
  assert.equal(leak.ok, false);
  assert.match(leak.text, /新规则 3/);
  assert.ok(leak.text.includes(snap.net.services.ops.name), leak.text);
  // 没被波及的禁止项仍然成立
  assert.equal(planned.find((p) => p.id === 'acc-2').ok, true);
});

test('规划时的访问检查：网段不宣告或没有网段时，路由一项不成立，内核同样判定不可达', () => {
  const game = newGame();
  place(game, ALL_C);
  const silent = { subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: false }], policies: STANDARD_POLICIES };

  const routes = checkAccessPlan(game.getSnapshot(), level, silent).find((p) => p.id === 'routes');
  assert.equal(routes.ok, false);
  assert.match(routes.text, /10\.30\.0\.0\/26 没有宣告/);

  const empty = checkAccessPlan(game.getSnapshot(), level, { subnets: [], policies: STANDARD_POLICIES }).find((p) => p.id === 'routes');
  assert.equal(empty.ok, false);
  assert.match(empty.text, /还没有配置网段/);

  // 内核：不宣告的网段让存储的回包无路可走，允许项不成立
  must(game.dispatch({ type: 'ApplyNetworkConfig', zoneId: 'cust-new', ...silent }));
  game.advanceTo(T(9));
  const access = game.getSnapshot().net.access;
  assert.equal(access.find((r) => r.id === 'acc-1').ok, false);
});

test('草案条目说明：费用与工期按关卡参数算出，覆盖所有可进草案的命令', () => {
  const snap = newGame().getSnapshot();
  const text = (cmd) => draftText(snap, level, cmd);

  const placed = text({
    type: 'PlaceServers',
    placements: MIXED.map((rackId, i) => ({ serverId: `srv-n${i + 1}`, rackId })),
  });
  const perServer = snap.devices['srv-n1'].cost;
  assert.ok(placed.detail.includes(`${snap.racks['rack-b'].name}：N1、N2`), placed.detail);
  assert.ok(placed.detail.includes(`${snap.racks['rack-c'].name}：N3、N4`), placed.detail);
  assert.ok(placed.detail.includes(`费用 ${4 * perServer} 点`), placed.detail);
  assert.ok(placed.detail.includes('安装 4 分钟 + 启动 2 分钟'), placed.detail);

  const link = text({ type: 'AddLink', a: 'leaf-b', b: 'spine-2' });
  assert.ok(link.detail.includes(`费用 ${level.catalog.uplinkKit.cost} 点`), link.detail);
  assert.ok(link.detail.includes('施工 3 分钟 + 配置与验证 2 分钟'), link.detail);

  const cfg = text({
    type: 'ApplyNetworkConfig',
    zoneId: 'cust-new',
    subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: false }],
    policies: STANDARD_POLICIES,
  });
  assert.ok(cfg.detail.includes('Leaf-C 10.30.0.0/26（不宣告）'), cfg.detail);
  assert.ok(cfg.detail.includes('2 条访问规则'), cfg.detail);

  // 不写开始时间的维护按已批准的窗口开始
  assert.ok(text({ type: 'ScheduleMaintenance', deviceId: 'spine-1' }).detail.startsWith('T20:00 开始，工期 10 分钟'));
  assert.ok(text({ type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(21) }).detail.startsWith('T21:00 开始'));

  assert.equal(text({ type: 'SetBackupRate', jobId: 'backup-01', gbps: 10 }).detail, '提交后立即生效');
  assert.equal(text({ type: 'SetBackupRate', jobId: 'backup-01', gbps: 10, executeAtMs: T(20) }).detail, 'T20:00 执行');

  const samples = {
    PlaceServers: { type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-c' }] },
    AddLink: { type: 'AddLink', a: 'leaf-b', b: 'spine-2' },
    ApplyNetworkConfig: { type: 'ApplyNetworkConfig', zoneId: 'cust-new', subnets: [], policies: [] },
    RunValidation: { type: 'RunValidation', workloadId: 'wl-new' },
    ScheduleMaintenance: { type: 'ScheduleMaintenance', deviceId: 'spine-1' },
    SetBackupRate: { type: 'SetBackupRate', jobId: 'backup-01', gbps: 0 },
    SetInterface: { type: 'SetInterface', deviceId: 'leaf-a', portId: snap.devices['leaf-a'].ports[0].id, admin: 'down' },
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(DRAFT_PRIORITY).sort(), '每种可进草案的命令都应有样例');
  for (const [type, cmd] of Object.entries(samples)) {
    const t = text(cmd);
    assert.ok(t.title && t.detail, `${type} 应有标题和说明`);
  }
});

test('草案的先后与落位统计：读的是规划后的世界，不改动正式世界', () => {
  const game = newGame();
  const before = game.getSnapshot();
  assert.deepEqual(leavesWithServers(before, 'cust-new'), []);

  const preview = game.preview({
    commands: [{ type: 'PlaceServers', placements: MIXED.map((rackId, i) => ({ serverId: `srv-n${i + 1}`, rackId })) }],
  });
  assert.equal(preview.commands[0].result.ok, true);
  assert.deepEqual(leavesWithServers(preview.afterCommands, 'cust-new'), [
    { leafId: 'leaf-b', count: 2 },
    { leafId: 'leaf-c', count: 2 },
  ]);
  // 正式世界没有变化
  assert.deepEqual(leavesWithServers(game.getSnapshot(), 'cust-new'), []);
  assert.equal(game.getSnapshot().rev, before.rev);

  // 施工在前，配置其次，验证再次，维护与限速最后
  const order = Object.entries(DRAFT_PRIORITY).sort((a, b) => a[1] - b[1]).map(([type]) => type);
  assert.ok(order.indexOf('PlaceServers') < order.indexOf('ApplyNetworkConfig'));
  assert.ok(order.indexOf('ApplyNetworkConfig') < order.indexOf('RunValidation'));
  assert.ok(order.indexOf('RunValidation') < order.indexOf('ScheduleMaintenance'));
});

test('草案的排列：同一件事只留一条，其余按施工 → 配置 → 验证 → 维护 → 限速排好', () => {
  const rate = (gbps, at) => ({ type: 'SetBackupRate', jobId: 'backup-01', gbps, ...(at === undefined ? {} : { executeAtMs: at }) });
  const cmds = [
    rate(40, T(30)),
    { type: 'RunValidation', workloadId: 'wl-new' },
    { type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(20) },
    rate(10, T(20)),
    { type: 'ApplyNetworkConfig', zoneId: 'cust-new', subnets: [], policies: [] },
    { type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-c' }] },
    rate(20),
  ];
  let list = [];
  cmds.forEach((cmd, i) => {
    const before = list;
    const r = insertDraft(list, cmd, i + 1);
    assert.equal(r.list[r.index].cmd, cmd);
    assert.notEqual(r.list, before); // 不修改原列表
    list = r.list;
  });
  assert.deepEqual(list.map((d) => [d.cmd.type, d.cmd.executeAtMs ?? null]), [
    ['PlaceServers', null],
    ['ApplyNetworkConfig', null],
    ['RunValidation', null],
    ['ScheduleMaintenance', null],
    ['SetBackupRate', null], // 立即生效的排在定时的前面
    ['SetBackupRate', T(20)],
    ['SetBackupRate', T(30)],
  ]);
  for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 4]]) {
    assert.ok(DRAFT_PRIORITY[list[a].cmd.type] <= DRAFT_PRIORITY[list[b].cmd.type]);
  }

  // 再规划一次放置：替换原条目，位置和编号不变
  const again = { type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-b' }] };
  const replaced = insertDraft(list, again, 99);
  assert.equal(replaced.index, 0);
  assert.equal(replaced.list.length, list.length);
  assert.deepEqual(replaced.list[0], { id: 6, cmd: again });
  // 同一时刻的限速也只留一条；不同时刻的各算各的
  assert.equal(insertDraft(list, rate(15, T(20)), 100).list.length, list.length);
  assert.equal(insertDraft(list, rate(15, T(25)), 100).list.length, list.length + 1);
});

test('底部面板有没有东西可看：开局没有；有草案、定时命令或作业（做完的也算）之后才有', () => {
  // 开局只有一直在跑的备份，它不算队列里的作业：面板里只有说明文字，界面会先把它收起来
  const fresh = newGame();
  assert.equal(queueHasContent(fresh.getSnapshot(), []), false);

  // 草案里有东西：有
  const draft = [{ id: 1, cmd: { type: 'RunValidation', workloadId: 'wl-new' } }];
  assert.equal(queueHasContent(fresh.getSnapshot(), draft), true);

  // 只提交了一条定时限速：有（它列在“已提交”里）
  const timed = newGame();
  backupRate(timed, 10, T(20));
  assert.equal(timed.getSnapshot().timed.length, 1);
  assert.equal(queueHasContent(timed.getSnapshot(), []), true);

  // 提交了放置：有作业；全部做完以后仍然算有，面板不会在作业结束的那一刻自己合上
  const game = newGame();
  place(game, ALL_C);
  assert.equal(queueHasContent(game.getSnapshot(), []), true);
  game.advanceTo(T(8));
  const done = game.getSnapshot();
  assert.ok(Object.values(done.jobs).filter((j) => j.kind !== 'backup').every((j) => j.state === 'done'));
  assert.equal(queueHasContent(done, []), true);
});
