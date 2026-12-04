// 确定性的流散列与等价多路径选择（设计文档 10.3）。
//
// 选路采用最高随机权重（HRW，见 RFC 2992 的讨论）：对每个候选下一跳计算
//   score = fmix32( fnv1a32("流ID@节点ID/出端口") XOR 种子 )
// 取分值最高者。它的性质正好是关卡需要的：
//   · 下一跳集合不变时，同一条流永远选同一条路径，不会每帧换路；
//   · 去掉一个下一跳，只有原先走它的流会改道；
//   · 增加一个下一跳，只有“更偏好新下一跳”的流会迁过去。
// 只用 32 位整数运算，不依赖浮点或平台实现，任何 JS 引擎结果一致。

/** FNV-1a 32 位字符串散列。 */
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** MurmurHash3 的 32 位终混函数（双射，雪崩性好）。 */
export function fmix32(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** 选路键：流、节点、候选出端口三者共同决定。 */
export function hopKey(flowId, nodeId, portId) {
  return `${flowId}@${nodeId}/${portId}`;
}

/** 某条流在某节点上对某个候选出端口的 HRW 分值。 */
export function hrwScore(seed, flowId, nodeId, portId) {
  return fmix32((fnv1a32(hopKey(flowId, nodeId, portId)) ^ seed) >>> 0);
}

/**
 * 在候选出端口中为一条流选出下一跳。
 * @param {number} seed     关卡的路径选择种子
 * @param {string} flowId   稳定流标识
 * @param {string} nodeId   当前节点
 * @param {string[]} portIds 候选出端口（顺序不影响结果）
 * @returns {string|null}
 */
export function hrwChoose(seed, flowId, nodeId, portIds) {
  let best = null;
  let bestScore = -1;
  for (const portId of portIds) {
    const score = hrwScore(seed, flowId, nodeId, portId);
    // 分值相同（概率约 2^-32）时取端口名较小者，保证与遍历顺序无关。
    if (score > bestScore || (score === bestScore && portId < best)) {
      best = portId;
      bestScore = score;
    }
  }
  return best;
}
