// 仿真 CLI：与界面共用命令入口和世界状态（设计文档 5.4）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli, renderText, completeCli, CLI_COMMANDS } from '../src/cli/cli.js';
import { Game } from '../src/sim/game.js';
import {
  level, T, G, newGame, deliver, maintain, backupRate, ALL_C, load,
} from './helpers.js';

const run = (game, line) => runCli(game, line);
const textOf = (game, line) => renderText(run(game, line).output).join('\n');

test('CLI：只用命令行就能完成参考方案一，结果与界面命令完全相同', () => {
  const cli = newGame();
  for (const line of [
    'place all rack-c',
    'net apply cust-new subnet leaf-c 10.30.0.64/26 allow cust-new storage stor-data allow mgmt cust-new ops',
    'validate',
    'maintenance start spine-1 at T20:00',
    'backup rate 10 at 20:00',
    'backup resume at 30',
  ]) {
    const r = run(cli, line);
    assert.ok(r.result?.ok, `${line} → ${renderText(r.output).join(' ')}`);
  }
  cli.advanceTo(T(50));

  const gui = newGame();
  deliver(gui, ALL_C);
  maintain(gui);
  backupRate(gui, 10, T(20));
  backupRate(gui, 40, T(30));
  gui.advanceTo(T(50));

  assert.equal(JSON.stringify(cli.serialize()), JSON.stringify(gui.serialize()));
  assert.equal(cli.getSnapshot().settled.passed, true);
  assert.equal(cli.getSnapshot().objectives.backup.doneAtMs, T(47.5));
});

test('CLI：查询输出来自当前模型', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  game.advanceTo(T(10));

  const links = textOf(game, 'show links');
  assert.match(links, /l-b-s1 .*62\.5G \(62\.5%\)/);
  assert.match(links, /l-b-s2 .*62\.5G \(62\.5%\)/);

  // 维护期间不调整备份：125G 需求挤 100G
  game.advanceTo(T(21));
  const during = textOf(game, 'show links');
  assert.match(during, /l-b-s1 .*退出承载/);
  assert.match(during, /l-b-s2 .*100G \(100%\)/);
  assert.equal(load(game.getSnapshot(), 'l-b-s2', 'ba'), G(100));
  assert.match(textOf(game, 'show workloads'), /已有在线业务\s+60G\s+48G\s+受影响（80%）/);
  assert.match(textOf(game, 'show workloads'), /备份\s+40G\s+32G/);
  assert.match(textOf(game, 'show impact'), /已有在线业务\s+1 分钟\s+5 秒\s+超限/);
  assert.match(textOf(game, 'show route leaf-a'), /10\.20\.0\.0\/24\s+Fabric\s+eth50→Spine-2$/m);
  assert.match(textOf(game, 'show route spine-1'), /维护，不参与转发/);
  assert.match(textOf(game, 'show devices'), /spine-1\s+Spine-1\s+Spine\s+N U41-42\s+维护/);
  assert.match(textOf(game, 'show status'), /T21:00 · 预算 已用 60 \+ 预留 0 \/ 100 点/);
  assert.match(textOf(game, 'show backup'), /限速 40 Gbps，实际 32 Gbps/);
  assert.match(textOf(game, 'show jobs'), /Spine-1 维护\s+进行中\s+T20:00～T30:00，当前“维护”/);
  assert.match(textOf(game, 'show racks'), /rack-b\s+共享存储机柜 B\s+4U\s+2\.2 kW\s+4\s+1/);
  assert.match(textOf(game, 'show racks'), /rack-c\s+待扩容机柜 C\s+36U/);
});

test('CLI：流分布与路径查询符合固定流夹具', () => {
  const game = newGame();
  const flows = textOf(game, 'show flows wl-online');
  assert.match(flows, /Leaf-A →\(eth49\) Spine-1 →\(eth2\) Leaf-B → 共享存储集群\s+10\s+30G\s+30G/);
  assert.match(flows, /Leaf-A →\(eth50\) Spine-2 →\(eth2\) Leaf-B → 共享存储集群\s+10\s+30G\s+30G/);
  assert.match(textOf(game, 'show flows new'), /新客户业务\s+尚未激活\s+20/);
  assert.match(textOf(game, 'show path ol-01'), /^ol-01 {2}在线业务服务器组 → Leaf-A →\(eth\d+\) Spine-\d/m);
  assert.match(textOf(game, 'show path ol-99'), /没有名为 ol-99 的流/);
  assert.match(textOf(game, 'show path bastion stor-b ops'), /可达：规则 p-40（允许）/);
});

test('CLI：访问测试给出卡在哪一步', () => {
  const game = newGame();
  assert.match(textOf(game, 'test access bastion stor-b ops'), /可达/);
  assert.match(textOf(game, 'test access bkp-a stor-b stor-backup'), /去程 备份源 → Leaf-A/);
  assert.match(textOf(game, 'test access bastion stor-b stor-data'), /不通。策略拒绝：未匹配任何规则，跨分区默认拒绝/);
  assert.match(textOf(game, 'test access n1 stor-b stor-data'), /不通。源端 新客户服务器 1 尚未运行（当前状态：待领用）/);
  assert.match(textOf(game, 'test access bastion stor-b nope'), /没有名为 nope 的服务/);

  // 不宣告路由：策略放行、去程存在，但缺少回程
  run(game, 'place all c');
  run(game, 'net apply cust-new subnet leaf-c 10.30.0.0/26 no-advertise allow cust-new storage stor-data');
  game.advanceTo(T(8));
  assert.match(textOf(game, 'test access n1 stor-b stor-data'), /缺少回程：Leaf-B 没有到 10\.30\.0\.2 的路由/);
  assert.match(textOf(game, 'show access'), /允许\s+新客户网络 → 指定共享存储服务\s+不成立/);
  assert.match(textOf(game, 'show subnets'), /10\.30\.0\.0\/26\s+新客户网络\s+Leaf-C\s+10\.30\.0\.1\s+否\s+本关提交/);
  assert.match(textOf(game, 'show policy'), /5\s+p-u1\s+新客户网络\s+存储网络\s+stor-data\s+允许\s+本关提交/);
});

test('CLI：被拒绝的命令说明原因，不改变世界', () => {
  const game = newGame();
  const before = JSON.stringify(game.serialize().state.devices);
  for (const [line, pattern] of [
    ['place all rack-a', /已拒绝：Leaf-A 空闲的 25G 接入口不足/],
    ['place n1 rack-z', /用法：place/],
    ['backup rate 55', /已拒绝：限速应在 0～40G 之间/],
    ['backup rate ten', /用法：backup rate/],
    ['backup rate 10 at soon', /时间写法应为/],
    ['maintenance start spine-1 at 19:00', /已拒绝：维护窗口约定 T20:00 开始，不能提前到 T19:00/],
    ['maintenance start spine-2', /已拒绝：Spine-2 没有已批准的维护计划/],
    ['link add leaf-a spine-2', /已拒绝：Leaf-A 没有空闲的 100G 上联口/],
    ['link add leaf-a leaf-b', /已拒绝：上联只能连接一台 Leaf 和一台 Spine/],
    ['interface leaf-a eth99 shutdown', /已拒绝：Leaf-A 没有端口 eth99/],
    ['net apply cust-new subnet leaf-c 10.30.0.0/26', /已拒绝：还没有放置任何属于新客户网络的服务器/],
    ['net apply mgmt subnet leaf-c 10.40.0.0/26', /已拒绝：管理网络由历史配置管理/],
    ['cancel job-99', /已拒绝：没有名为 job-99 的作业/],
    ['cancel backup-01', /已拒绝：备份不能取消/],
    ['frobnicate', /不认识的命令“frobnicate”/],
    ['show nonsense', /show 后面可以接/],
  ]) {
    assert.match(textOf(game, line), pattern, line);
  }
  assert.equal(JSON.stringify(game.serialize().state.devices), before);
  assert.deepEqual(run(game, '   ').output, []);
});

test('CLI：定时命令、端口操作与取消', () => {
  const game = newGame();
  assert.match(textOf(game, 'backup pause at 20:00'), /已登记定时命令：T20:00 暂停备份/);
  assert.match(textOf(game, 'show jobs'), /tc-1\s+T20:00\s+暂停备份/);
  assert.match(textOf(game, 'cancel tc-1'), /已取消定时命令 tc-1/);
  assert.match(textOf(game, 'show jobs'), /没有作业/);

  assert.match(textOf(game, 'interface leaf-a eth49 shutdown'), /立即生效：Leaf-A eth49 已关闭/);
  assert.match(textOf(game, 'show interfaces leaf-a'), /Leaf-A\s+eth49\s+100G\s+已关闭\s+Spine-1 eth1（l-a-s1）\s+0G\s+0G/);
  assert.match(textOf(game, 'show interfaces leaf-a'), /Leaf-A\s+eth50\s+100G\s+可转发\s+Spine-2 eth1（l-a-s2）\s+100G\s+0G/);
  assert.match(textOf(game, 'show interfaces leaf-a'), /Leaf-A\s+eth1-20\s+500G\s+运行\s+在线业务服务器组/);
  assert.match(textOf(game, 'interface Leaf-A eth49 up'), /已打开/);
  assert.equal(load(game.getSnapshot(), 'l-a-s1', 'ab'), G(50));
});

test('CLI：预演不改动正式世界，并能带一条待评估的变更', () => {
  const game = newGame();
  deliver(game, ALL_C);
  maintain(game);
  const before = JSON.stringify(game.serialize());

  const plain = textOf(game, 'preview');
  assert.match(plain, /预演基于 T00:00 的快照/);
  assert.match(plain, /在线业务影响\s+未达成\s+已有在线业务 10 分钟，新客户业务 10 分钟/);
  assert.match(plain, /需求达到容量的 125%/);
  assert.match(plain, /无法通过/);

  // 只限速不恢复：影响消除了，但备份来不及
  const half = textOf(game, 'preview backup rate 10 at 20:00');
  assert.match(half, /计划：备份限速设为 10G → 已登记定时命令：T20:00 备份限速设为 10G/);
  assert.match(half, /在线业务影响\s+已达成/);
  assert.match(half, /备份\s+未达成\s+到期时还剩 3\.75 TB/);
  assert.match(half, /无法通过/);
  assert.equal(JSON.stringify(game.serialize()), before);

  // 正式登记限速后，再预演“窗口结束时恢复”
  run(game, 'backup rate 10 at 20:00');
  const committed = JSON.stringify(game.serialize());
  const fixed = textOf(game, 'preview backup resume at 30:00');
  assert.match(fixed, /备份\s+已达成\s+T47:30 完成/);
  assert.match(fixed, /需求达到容量的 95%/);
  assert.match(fixed, /可以通过/);
  assert.match(textOf(game, 'preview link add leaf-a spine-2'), /会被拒绝：Leaf-A 没有空闲的 100G 上联口/);
  assert.match(textOf(game, 'preview show links'), /preview 后面接一条变更命令/);

  assert.equal(JSON.stringify(game.serialize()), committed);
});

test('CLI：故障依赖查询按实际依赖回答', () => {
  const game = newGame();
  // 新服务器还在库存里：只有已有业务依赖 Leaf-B；单台 Spine 失效时 100G 需求刚好放得下
  const fresh = textOf(game, 'show failure leaf-b');
  for (const name of ['已有在线业务', '备份']) assert.match(fresh, new RegExp(`${name}\\s+\\S+\\s+中断`));
  assert.doesNotMatch(fresh, /新客户业务/);
  assert.match(textOf(game, 'show failure spine-1'), /没有业务受影响/);
  assert.match(textOf(game, 'show failure nothing'), /没有名为 nothing 的设备或机柜/);

  deliver(game, ALL_C);
  game.advanceTo(T(9));
  const out = textOf(game, 'show failure leaf-b');
  for (const name of ['已有在线业务', '备份', '新客户业务']) assert.match(out, new RegExp(`${name}\\s+\\S+\\s+中断`));
  assert.match(textOf(game, 'show failure rack-b'), /新客户业务\s+25G\s+中断/);
  // Leaf-C 只承载新客户；Spine-1 失效后 125G 需求挤一条 100G 上联
  const leafC = textOf(game, 'show failure leaf-c');
  assert.match(leafC, /新客户业务\s+25G\s+中断/);
  assert.doesNotMatch(leafC, /已有在线业务/);
  const spine = textOf(game, 'show failure spine-1');
  assert.match(spine, /已有在线业务\s+60G\s+48G/);
  assert.match(spine, /备份\s+40G\s+32G/);
  assert.match(spine, /新客户业务\s+25G\s+20G/);
});

test('CLI：帮助列出全部已支持命令；补全给出候选', () => {
  const game = newGame();
  const help = textOf(game, 'help');
  for (const c of CLI_COMMANDS) assert.ok(help.includes(c.usage), `帮助中缺少 ${c.usage}`);
  assert.deepEqual(completeCli(game, 'show int'), ['interface', 'interfaces']);
  assert.deepEqual(completeCli(game, 'maintenance start spi'), ['spine-1', 'spine-2']);
  assert.deepEqual(completeCli(game, 'place all rack-'), ['rack-a', 'rack-b', 'rack-c', 'rack-n']);
  assert.deepEqual(completeCli(game, 'show '), []);
});

test('CLI：读档后的世界同样可用', () => {
  const game = newGame();
  run(game, 'place n1 n2 rack-b');
  game.advanceTo(T(3));
  const loaded = Game.load(level, JSON.stringify(game.serialize()));
  assert.equal(textOf(loaded, 'show jobs'), textOf(game, 'show jobs'));
  assert.match(textOf(loaded, 'show jobs'), /job-1\s+安装 2 台服务器（共享存储机柜 B 2 台）\s+已完成\s+T00:00～T02:00/);
  assert.match(textOf(loaded, 'show jobs'), /job-2\s+启动 2 台服务器\s+进行中/);
});
