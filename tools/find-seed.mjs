#!/usr/bin/env node
// 为首关搜索路径选择种子，使设计文档 8.3 节的固定流分布成立。
//
// 用法：
//   node tools/find-seed.mjs            搜索并打印第一个满足条件的种子
//   node tools/find-seed.mjs --check    只检查关卡当前的 ecmpSeed 是否满足条件
//
// 流标识是自然命名（ol-01、bk-01、nc-1-1 …），散列算法是内核的 HRW 选路
// （src/sim/hash.js）。这里只是在种子空间里找一个让基准分布恰好成立的值，
// 找到后把它写进 src/levels/first-night.js 的 ecmpSeed。
// 散列算法、流标识或端口命名变化后，需要重新运行并确认测试期望。

import { firstNight as level } from '../src/levels/first-night.js';
import { fnv1a32, fmix32, hopKey, hrwScore } from '../src/sim/hash.js';

// —— 从关卡定义中取出夹具涉及的节点与端口 ——
function uplinksOf(leafId) {
  // [到 spine-1 的出端口, 到 spine-2 的出端口]
  const find = (spine) =>
    level.links.find((l) => l.a.dev === leafId && l.b.dev === spine).a.port;
  return [find('spine-1'), find('spine-2')];
}

const SPINE2_TO_B_EXISTING = level.links.find(
  (l) => l.a.dev === 'leaf-b' && l.b.dev === 'spine-2',
).b.port;
// 可选上联在 Spine-2 上使用的端口：Spine-2 唯一的空闲端口。
const usedOnSpine2 = new Set(level.links.filter((l) => l.b.dev === 'spine-2').map((l) => l.b.port));
const SPINE2_TO_B_EXTRA = level.devices
  .find((d) => d.id === 'spine-2')
  .ports.map((p) => p.id)
  .find((id) => !usedOnSpine2.has(id));

function flowIds(source) {
  const width = String(source.flows).length;
  const ids = [];
  for (let k = 1; k <= source.flows; k++) {
    ids.push(`${source.flowPrefix}-${String(k).padStart(width, '0')}`);
  }
  return ids;
}

// 每组流：首跳所在 Leaf，以及每个源（服务器）包含的流。
const groups = level.workloads.map((wl) => ({
  id: wl.id,
  // 新客户的基准分布按“全部放在机柜 C”定义；其余两组在机柜 A。
  leaf: wl.id === 'wl-new' ? 'leaf-c' : 'leaf-a',
  sources: wl.sources.map((s) => flowIds(s)),
}));

// 期望分布（设计文档 8.3）：
//   firstS1      首跳经 Spine-1 的流数
//   s1Existing   首跳经 S1 的流里，在 S2 双链路上选原有链路的流数
//   s2Existing   首跳经 S2 的流里，在 S2 双链路上选原有链路的流数
const expect = {
  'wl-online': { firstS1: 10, s1Existing: 5, s2Existing: 5 },
  'wl-backup': { firstS1: 10, s1Existing: 5, s2Existing: 5 },
  'wl-new': { firstS1: 10, s1Existing: 6, s2Existing: 6 },
};

// 预先算好与种子无关的部分，搜索时每个种子只做异或与终混。
const prepared = groups.map((g) => {
  const [p1, p2] = uplinksOf(g.leaf);
  return {
    id: g.id,
    want: expect[g.id],
    sources: g.sources.map((ids) =>
      ids.map((id) => ({
        id,
        a1: fnv1a32(hopKey(id, g.leaf, p1)),
        a2: fnv1a32(hopKey(id, g.leaf, p2)),
        b1: fnv1a32(hopKey(id, 'spine-2', SPINE2_TO_B_EXISTING)),
        b2: fnv1a32(hopKey(id, 'spine-2', SPINE2_TO_B_EXTRA)),
      })),
    ),
  };
});

function evaluate(seed) {
  const result = {};
  for (const g of prepared) {
    let firstS1 = 0;
    let s1Existing = 0;
    let s2Existing = 0;
    const perSource = [];
    for (const flows of g.sources) {
      let srcS1 = 0;
      let srcExisting = 0;
      for (const f of flows) {
        const viaS1 = fmix32((f.a1 ^ seed) >>> 0) >= fmix32((f.a2 ^ seed) >>> 0);
        const existing = fmix32((f.b1 ^ seed) >>> 0) >= fmix32((f.b2 ^ seed) >>> 0);
        if (viaS1) {
          firstS1++;
          srcS1++;
          if (existing) s1Existing++;
        } else if (existing) {
          s2Existing++;
        }
        if (existing) srcExisting++;
      }
      perSource.push({ flows: flows.length, viaS1: srcS1, existing: srcExisting });
    }
    result[g.id] = { firstS1, s1Existing, s2Existing, perSource };
  }
  return result;
}

function satisfies(r) {
  for (const g of prepared) {
    const got = r[g.id];
    const want = g.want;
    if (got.firstS1 !== want.firstS1) return false;
    if (got.s1Existing !== want.s1Existing) return false;
    if (got.s2Existing !== want.s2Existing) return false;
  }
  // 额外的整齐性要求：每台新服务器的 5 条流在两台 Spine 之间按 3/2 或 2/3 分布，
  // 在 S2 双链路上按 3/2 分布，这样混合部署时每台服务器的行为也均匀、好解释。
  for (const s of r['wl-new'].perSource) {
    if (s.viaS1 !== 2 && s.viaS1 !== 3) return false;
    if (s.existing !== 3) return false;
  }
  return true;
}

function report(seed, r) {
  console.log(`种子 ${seed} (0x${seed.toString(16)})`);
  console.log(`  Spine-2 → Leaf-B：原有链路端口 ${SPINE2_TO_B_EXISTING}，可选上联端口 ${SPINE2_TO_B_EXTRA}`);
  for (const g of prepared) {
    const x = r[g.id];
    const total = g.sources.reduce((n, s) => n + s.length, 0);
    console.log(
      `  ${g.id.padEnd(10)} 首跳 S1/S2 = ${x.firstS1}/${total - x.firstS1}` +
        `；全部经 S2 时双链路 = ${x.s1Existing + x.s2Existing}/${total - x.s1Existing - x.s2Existing}` +
        `；原先经 S2 的子集 = ${x.s2Existing}/${total - x.firstS1 - x.s2Existing}`,
    );
    if (g.sources.length > 1) {
      console.log(
        '    每台服务器 (经S1, 选原有链路)：' +
          x.perSource.map((s) => `(${s.viaS1},${s.existing})`).join(' '),
      );
    }
  }
}

// 自检：预计算路径与内核的 hrwScore 必须一致。
{
  const f = prepared[0].sources[0][0];
  const [p1] = uplinksOf('leaf-a');
  if (fmix32((f.a1 ^ 12345) >>> 0) !== hrwScore(12345, f.id, 'leaf-a', p1)) {
    throw new Error('预计算与内核散列不一致');
  }
}

if (process.argv.includes('--check')) {
  const seed = level.ecmpSeed >>> 0;
  const r = evaluate(seed);
  report(seed, r);
  if (!satisfies(r)) {
    console.error('✗ 当前种子不满足 8.3 节的基准分布');
    process.exit(1);
  }
  console.log('✓ 当前种子满足 8.3 节的基准分布');
} else {
  const started = Date.now();
  let found = null;
  for (let seed = 1; seed < 0xffffffff; seed++) {
    const r = evaluate(seed);
    if (satisfies(r)) {
      found = { seed, r };
      break;
    }
    if (seed % 20_000_000 === 0) {
      console.error(`  已尝试 ${seed} 个种子（${((Date.now() - started) / 1000).toFixed(0)}s）…`);
    }
  }
  if (!found) {
    console.error('没有找到满足条件的种子');
    process.exit(1);
  }
  report(found.seed, found.r);
  console.log(`\n把 src/levels/first-night.js 中的 ecmpSeed 设为 ${found.seed}`);
  console.error(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
}
