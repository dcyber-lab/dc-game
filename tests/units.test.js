// 基础模块的单元测试：速率分配、流散列、地址工具、格式化。

import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from '../src/sim/allocate.js';
import { fnv1a32, fmix32, hrwChoose, hrwScore } from '../src/sim/hash.js';
import {
  parseIp, formatIp, parseCidr, cidrContains, cidrOverlaps, usableHosts, hostAt, isPrivate,
} from '../src/sim/ip.js';
import {
  fmtT, fmtDuration, fmtRate, fmtData, fmtPower, fmtPct, parseT,
} from '../src/sim/format.js';
import { gbps, tb, minutes, ceilDiv, floorDiv } from '../src/sim/units.js';

// —— 速率分配 ——

test('分配：单个共同瓶颈时按需求比例缩放（125G 挤 100G → 48 / 32 / 20）', () => {
  const flows = [
    { id: 'online', demand: gbps(60), res: ['up'] },
    { id: 'backup', demand: gbps(40), res: ['up'] },
    { id: 'new', demand: gbps(25), res: ['up'] },
  ];
  const { rates, limitedBy } = allocate(flows, { up: gbps(100) });
  assert.deepEqual(rates, { online: gbps(48), backup: gbps(32), new: gbps(20) });
  assert.deepEqual(limitedBy, { online: 'up', backup: 'up', new: 'up' });
});

test('分配：容量足够时每条流得到完整需求；未列出的资源不限速', () => {
  const flows = [
    { id: 'a', demand: 700, res: ['x', 'free'] },
    { id: 'b', demand: 300, res: ['x'] },
  ];
  const { rates, limitedBy } = allocate(flows, { x: 1000 });
  assert.deepEqual(rates, { a: 700, b: 300 });
  assert.deepEqual(limitedBy, { a: null, b: null });
});

test('分配：多个瓶颈统一求解，第一个瓶颈之后的剩余容量继续分给其他流', () => {
  // a 经过 x、y；b 只经过 x；c 只经过 y。y 更紧：a、c 先在 y 冻结，b 再把 x 剩下的拿走。
  const flows = [
    { id: 'a', demand: 100, res: ['x', 'y'] },
    { id: 'b', demand: 100, res: ['x'] },
    { id: 'c', demand: 100, res: ['y'] },
  ];
  const { rates, limitedBy } = allocate(flows, { x: 150, y: 80 });
  assert.deepEqual(rates, { a: 40, b: 100, c: 40 });
  assert.deepEqual(limitedBy, { a: 'y', b: null, c: 'y' });

  // 把 x 再收紧：b 在 x 上受限，拿到 x 扣除 a 之后的全部剩余
  const tight = allocate(flows, { x: 110, y: 80 });
  assert.deepEqual(tight.rates, { a: 40, b: 70, c: 40 });
  assert.deepEqual(tight.limitedBy, { a: 'y', b: 'x', c: 'y' });
});

test('分配：零需求、零容量和空输入都有确定结果', () => {
  assert.deepEqual(allocate([], { x: 10 }), { rates: {}, limitedBy: {} });
  const zero = allocate(
    [{ id: 'idle', demand: 0, res: ['x'] }, { id: 'busy', demand: 50, res: ['x'] }],
    { x: 20 },
  );
  assert.deepEqual(zero.rates, { idle: 0, busy: 20 });
  const dead = allocate([{ id: 'f', demand: 50, res: ['x'] }], { x: 0 });
  assert.deepEqual(dead.rates, { f: 0 });
  assert.equal(dead.limitedBy.f, 'x');
});

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('分配：随机实例满足容量约束、加权公平条件，且与输入顺序无关', () => {
  const rand = prng(20260412);
  for (let round = 0; round < 300; round++) {
    const resCount = 1 + Math.floor(rand() * 6);
    const caps = {};
    for (let r = 0; r < resCount; r++) caps[`r${r}`] = Math.floor(rand() * 200_000_000);
    const flows = [];
    const flowCount = 1 + Math.floor(rand() * 40);
    for (let f = 0; f < flowCount; f++) {
      const res = Object.keys(caps).filter(() => rand() < 0.45);
      flows.push({ id: `f${f}`, demand: Math.floor(rand() * 9_000_000), res });
    }
    const { rates, limitedBy } = allocate(flows, caps);

    const load = {};
    for (const flow of flows) {
      const rate = rates[flow.id];
      assert.ok(Number.isInteger(rate) && rate >= 0 && rate <= flow.demand, '速率应为不超过需求的非负整数');
      for (const r of flow.res) load[r] = (load[r] ?? 0) + rate;
    }
    for (const [r, total] of Object.entries(load)) assert.ok(total <= caps[r], `${r} 超过容量`);

    // 加权最大最小公平：没拿满的流必然卡在一个已占满的资源上，
    // 且它在该资源上的满足比例不低于同资源的其他流（允许取整带来的 1kbps 误差）。
    for (const flow of flows) {
      if (rates[flow.id] === flow.demand) continue;
      const r = limitedBy[flow.id];
      assert.ok(r && flow.res.includes(r), `${flow.id} 没拿满却没有瓶颈`);
      const users = flows.filter((f) => f.res.includes(r) && f.demand > 0);
      assert.ok(caps[r] - load[r] < users.length, `${flow.id} 的瓶颈 ${r} 并没有占满`);
      for (const other of users) {
        // rate_other / demand_other ≤ (rate_flow + 1) / demand_flow
        assert.ok(
          BigInt(rates[other.id]) * BigInt(flow.demand) <= BigInt(rates[flow.id] + 1) * BigInt(other.demand),
          `${other.id} 在 ${r} 上的满足比例高于受限的 ${flow.id}`,
        );
      }
    }

    // 打乱流和资源的顺序，结果不变
    const shuffled = [...flows].sort(() => rand() - 0.5).map((f) => ({ ...f, res: [...f.res].reverse() }));
    const reversedCaps = Object.fromEntries(Object.entries(caps).reverse());
    assert.deepEqual(allocate(shuffled, reversedCaps).rates, rates);
  }
});

// —— 流散列 ——

test('散列：已知向量，保证任何 JS 引擎上结果一致', () => {
  assert.equal(fnv1a32(''), 0x811c9dc5);
  assert.equal(fnv1a32('a'), 0xe40c292c);
  assert.equal(fnv1a32('foobar'), 0xbf9cf968);
  assert.equal(fmix32(0), 0);
  assert.equal(fmix32(1), 0x514e28b7);
  assert.equal(hrwScore(7, 'f', 'n', 'p'), fmix32((fnv1a32('f@n/p') ^ 7) >>> 0));
});

test('散列：同一条流在下一跳集合不变时永远选同一条路，与候选顺序无关', () => {
  const ports = ['eth1', 'eth2', 'eth3', 'eth4'];
  for (let i = 0; i < 200; i++) {
    const flow = `flow-${i}`;
    const first = hrwChoose(99, flow, 'node', ports);
    assert.equal(hrwChoose(99, flow, 'node', [...ports].reverse()), first);
    assert.equal(hrwChoose(99, flow, 'node', ports), first);
  }
  assert.equal(hrwChoose(1, 'f', 'n', []), null);
  assert.equal(hrwChoose(1, 'f', 'n', ['only']), 'only');
});

test('散列：下一跳集合变化时只做最小改道', () => {
  const all = ['eth1', 'eth2', 'eth3'];
  let moved = 0;
  for (let i = 0; i < 600; i++) {
    const flow = `flow-${i}`;
    const before = hrwChoose(5, flow, 'node', all);
    const after = hrwChoose(5, flow, 'node', ['eth1', 'eth2']);
    if (before === 'eth3') {
      moved++;
      assert.notEqual(after, 'eth3');
    } else {
      assert.equal(after, before, '没走被移除下一跳的流不应改道');
    }
    // 增加一个下一跳：只有迁往新下一跳的流会变
    const grown = hrwChoose(5, flow, 'node', [...all, 'eth4']);
    assert.ok(grown === before || grown === 'eth4');
  }
  // 大致三分之一的流原先走 eth3
  assert.ok(moved > 150 && moved < 250, `改道的流数 ${moved} 偏离预期`);
});

// —— 地址 ——

test('地址：解析、格式化与非法输入', () => {
  assert.equal(parseIp('10.20.0.1'), 0x0a140001);
  assert.equal(formatIp(0x0a140001), '10.20.0.1');
  assert.equal(formatIp(parseIp('255.255.255.255')), '255.255.255.255');
  for (const bad of ['10.20.0', '10.20.0.256', '10.20.0.-1', 'a.b.c.d', '', '1.2.3.4.5', null, 42]) {
    assert.equal(parseIp(bad), null, `${bad} 应被拒绝`);
  }
});

test('网段：必须写成网络地址；包含、重叠、可用地址数', () => {
  const a = parseCidr('10.30.0.0/26');
  assert.deepEqual([a.base, a.len, a.size, a.text], [parseIp('10.30.0.0'), 26, 64, '10.30.0.0/26']);
  assert.equal(usableHosts(a), 62);
  assert.equal(formatIp(hostAt(a, 1)), '10.30.0.1');
  assert.ok(cidrContains(a, parseIp('10.30.0.63')));
  assert.ok(!cidrContains(a, parseIp('10.30.0.64')));

  assert.match(parseCidr('10.30.0.5/26').error, /应写成网络地址：10\.30\.0\.0\/26/);
  assert.ok(parseCidr('10.30.0.0').error);
  assert.ok(parseCidr('10.30.0.0/33').error);
  assert.ok(parseCidr('300.1.1.0/24').error);
  assert.ok(parseCidr(undefined).error);

  const b = parseCidr('10.30.0.64/26');
  const whole = parseCidr('10.30.0.0/24');
  assert.ok(!cidrOverlaps(a, b));
  assert.ok(cidrOverlaps(a, whole) && cidrOverlaps(whole, b));
  assert.ok(cidrOverlaps(parseCidr('0.0.0.0/0'), a));
  assert.equal(usableHosts(parseCidr('10.0.0.0/31')), 0);
  assert.equal(usableHosts(parseCidr('10.0.0.0/30')), 2);

  assert.ok(isPrivate(a));
  assert.ok(isPrivate(parseCidr('172.16.5.0/24')) && isPrivate(parseCidr('192.168.1.0/24')));
  assert.ok(!isPrivate(parseCidr('8.8.8.0/24')));
  assert.ok(!isPrivate(parseCidr('10.0.0.0/7')), '比私有地址块更大的网段不算私有');
});

// —— 格式化与单位 ——

test('格式化：时间、时长、速率、数据量', () => {
  assert.equal(fmtT(0), 'T00:00');
  assert.equal(fmtT(minutes(47.5)), 'T47:30');
  assert.equal(fmtT(minutes(20) + 300), 'T20:00.3');
  assert.equal(fmtT(null), 'T--:--');
  assert.equal(fmtDuration(minutes(4)), '4 分钟');
  assert.equal(fmtDuration(150_000), '2 分 30 秒');
  assert.equal(fmtDuration(5100), '5.1 秒');
  assert.equal(fmtDuration(300), '0.3 秒');
  assert.equal(fmtDuration(0), '0 秒');
  assert.equal(fmtRate(gbps(62.5)), '62.5G');
  assert.equal(fmtRate(gbps(100)), '100G');
  assert.equal(fmtRate(null), '—');
  assert.equal(fmtData(tb(5.25)), '5.25 TB');
  assert.equal(fmtPower(2200), '2.2 kW');
  assert.equal(fmtPct(0.625), '62.5%');
});

test('格式化：游戏时间的几种写法都能解析', () => {
  assert.equal(parseT('07:30'), minutes(7.5));
  assert.equal(parseT('T7:30'), minutes(7.5));
  assert.equal(parseT('t20:00.3'), minutes(20) + 300);
  assert.equal(parseT('7.5'), minutes(7.5));
  assert.equal(parseT('20'), minutes(20));
  for (const bad of ['', 'T', '7:61', 'abc', '-3', '1:2:3', null]) {
    assert.equal(parseT(bad), null, `${bad} 应解析失败`);
  }
  // 往返：整百毫秒的时间格式化后可以原样解析回来
  for (const ms of [0, 100, 59_900, 60_000, minutes(41.25), minutes(49) + 59_900]) {
    assert.equal(parseT(fmtT(ms)), ms);
  }
});

test('单位：速率 × 时长恰好是整数 bit，设计文档中的完成时间可精确得到', () => {
  assert.equal(gbps(1.25), 1_250_000);
  assert.equal(tb(12), 96_000_000_000_000);
  // 12TB 以 40G 传输：2400 秒
  assert.equal(ceilDiv(tb(12), gbps(40)), minutes(40));
  // 方案一：20 分钟 40G + 10 分钟 10G + 剩余 40G → T47:30
  const left = tb(12) - gbps(40) * minutes(20) - gbps(10) * minutes(10);
  assert.equal(minutes(30) + ceilDiv(left, gbps(40)), minutes(47.5));
  // 方案二、三：维护期 35G → T41:15
  const left35 = tb(12) - gbps(40) * minutes(20) - gbps(35) * minutes(10);
  assert.equal(minutes(30) + ceilDiv(left35, gbps(40)), minutes(41.25));
  assert.equal(floorDiv(7, 2), 3);
  assert.equal(ceilDiv(7, 2), 4);
  assert.equal(ceilDiv(8, 2), 4);
});
