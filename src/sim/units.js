// 仿真内核使用的单位与整数运算。
//
// 约定（设计文档 7.4 / 10.5）：
//   时间   整数毫秒（游戏时间）
//   速率   整数 kbps          1 Gbps = 10^9 bit/s = 10^6 kbps
//   数据量 整数 bit           1 TB   = 10^12 字节 = 8×10^12 bit
// 1 kbps × 1 ms 恰好等于 1 bit，所以“速率 × 时长”的累计全程是整数，
// 倍速、分片推进和存读档都不会带来浮点误差。

export const KERNEL_VERSION = '0.1.0';

export const SEC = 1000;
export const MIN = 60 * SEC;

export const KBPS_PER_GBPS = 1_000_000;
export const KBPS_PER_MBPS = 1_000;
export const BITS_PER_TB = 8e12;

/** Gbps → 整数 kbps（按 Mbps 取整，避免小数速率带来的不可整除）。 */
export function gbps(g) {
  return Math.round(g * 1000) * KBPS_PER_MBPS;
}

/** 整数 kbps → Gbps（仅用于展示与测试断言）。 */
export function toGbps(kbps) {
  return kbps / KBPS_PER_GBPS;
}

/** TB → 整数 bit。 */
export function tb(t) {
  return Math.round(t * BITS_PER_TB);
}

/** bit → TB（仅用于展示）。 */
export function toTb(bits) {
  return bits / BITS_PER_TB;
}

/** 游戏分钟 → 毫秒。 */
export function minutes(m) {
  return Math.round(m * MIN);
}

/** 精确的整数下取整除法（a、b 为非负安全整数）。 */
export function floorDiv(a, b) {
  return Number(BigInt(a) / BigInt(b));
}

/** 精确的整数上取整除法（a、b 为非负安全整数，b > 0）。 */
export function ceilDiv(a, b) {
  const A = BigInt(a);
  const B = BigInt(b);
  return Number((A + B - 1n) / B);
}

/** 断言一个数是非负安全整数；内核内部用于尽早发现单位错误。 */
export function assertInt(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} 必须是非负整数，实际为 ${value}`);
  }
  return value;
}
