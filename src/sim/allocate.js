// 共享容量的统一分配：按需求比例增长的渐进填充（设计文档 10.4）。
//
// 每条流有需求 d 和它经过的资源集合。所有流从 0 开始，以各自需求为权重一起增长，
// 即第 f 条流的速率为 λ·d_f，λ 从 0 向 1 增大：
//   · 某个资源先被占满 → 经过它的流冻结在当前速率，其余流继续增长；
//   · λ 到达 1 → 剩下的流全部得到完整需求。
// 单个共同瓶颈时，结果就是按需求比例缩放（例如 125G 需求挤 100G 容量 → 每条流得 80%）。
// 多个瓶颈时统一求解，不会让流各自独占链路，也不会在第一个瓶颈之后浪费剩余容量。
//
// 这是公开的游戏模型，不代表任何真实交换机的队列调度。
//
// 全程使用整数 kbps 与 BigInt 精确比较，因此：
//   · 每条流速率 ≤ 需求；每个资源上的速率之和 ≤ 容量（向下取整只会更保守）；
//   · 结果与流、资源的遍历顺序无关；同样的输入永远得到同样的分配。

/**
 * @param {{id: string, demand: number, res: string[]}[]} flows 可达的流；demand 为整数 kbps
 * @param {Record<string, number>} caps 资源容量（整数 kbps）；未列出的资源视为不限
 * @returns {{rates: Record<string, number>, limitedBy: Record<string, string|null>}}
 */
export function allocate(flows, caps) {
  const rates = {};
  const limitedBy = {};
  const frozenLoad = {}; // 资源上已冻结的流占用的速率

  let active = [];
  for (const flow of flows) {
    if (flow.demand > 0) {
      active.push(flow);
    } else {
      // 零需求的流单独处理，避免除零
      rates[flow.id] = 0;
      limitedBy[flow.id] = null;
    }
  }
  active.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  while (active.length) {
    // 各资源上仍在增长的需求之和
    const growing = {};
    for (const flow of active) {
      for (const r of flow.res) {
        if (caps[r] === undefined) continue;
        growing[r] = (growing[r] ?? 0) + flow.demand;
      }
    }

    // 找到最先被占满的资源：λ_r = (容量 − 已冻结占用) / 增长中的需求，取最小值
    let num = null; // BigInt 分子
    let den = null; // BigInt 分母
    const resIds = Object.keys(growing).sort();
    const avail = {};
    for (const r of resIds) {
      avail[r] = Math.max(0, caps[r] - (frozenLoad[r] ?? 0));
      const n = BigInt(avail[r]);
      const d = BigInt(growing[r]);
      if (num === null || n * den < num * d) {
        num = n;
        den = d;
      }
    }

    // 没有资源约束，或最紧的资源也容得下全部需求：剩余的流全部满足
    if (num === null || num >= den) {
      for (const flow of active) {
        rates[flow.id] = flow.demand;
        limitedBy[flow.id] = null;
      }
      break;
    }

    // 同时达到最小 λ 的资源都是本轮瓶颈
    const bottlenecks = new Set(resIds.filter((r) => BigInt(avail[r]) * den === num * BigInt(growing[r])));

    const rest = [];
    for (const flow of active) {
      const hit = flow.res.filter((r) => bottlenecks.has(r)).sort()[0];
      if (hit === undefined) {
        rest.push(flow);
        continue;
      }
      const rate = Number((BigInt(flow.demand) * num) / den); // 向下取整
      rates[flow.id] = rate;
      limitedBy[flow.id] = hit;
      for (const r of flow.res) {
        if (caps[r] === undefined) continue;
        frozenLoad[r] = (frozenLoad[r] ?? 0) + rate;
      }
    }
    active = rest;
  }

  return { rates, limitedBy };
}
