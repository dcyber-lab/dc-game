// IPv4 地址与网段的最小工具集：解析、包含、重叠、主机地址枚举。
// 地址用无符号 32 位整数表示。

/** "10.20.0.1" → 无符号整数；格式不合法返回 null。 */
export function parseIp(text) {
  if (typeof text !== 'string') return null;
  const parts = text.trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

/** 无符号整数 → "a.b.c.d"。 */
export function formatIp(value) {
  const v = value >>> 0;
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.');
}

function maskOf(len) {
  return len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
}

/**
 * 解析 CIDR。成功返回 { base, len, size, text }，失败返回 { error }。
 * 要求写成网络地址（主机位全 0），避免“10.30.0.5/26”这类含糊写法。
 */
export function parseCidr(text) {
  if (typeof text !== 'string') return { error: '网段格式应为 a.b.c.d/长度' };
  const m = text.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) return { error: '网段格式应为 a.b.c.d/长度，例如 10.30.0.0/26' };
  const ip = parseIp(m[1]);
  const len = Number(m[2]);
  if (ip === null) return { error: '网段中的地址不合法' };
  if (len > 32) return { error: '前缀长度应在 0～32 之间' };
  const mask = maskOf(len);
  const base = (ip & mask) >>> 0;
  if (base !== ip) {
    return { error: `网段应写成网络地址：${formatIp(base)}/${len}` };
  }
  return { base, len, size: 2 ** (32 - len), text: `${formatIp(base)}/${len}` };
}

/** 网段是否包含某地址。 */
export function cidrContains(cidr, ip) {
  return ((ip & maskOf(cidr.len)) >>> 0) === cidr.base;
}

/** 两个网段是否重叠。 */
export function cidrOverlaps(a, b) {
  const len = Math.min(a.len, b.len);
  const mask = maskOf(len);
  return ((a.base & mask) >>> 0) === ((b.base & mask) >>> 0);
}

/** 可分配给主机的地址数量（去掉网络地址与广播地址）。 */
export function usableHosts(cidr) {
  return cidr.len >= 31 ? 0 : cidr.size - 2;
}

/** 网段内第 index 个主机地址（从 1 开始，1 通常留给网关）。 */
export function hostAt(cidr, index) {
  return (cidr.base + index) >>> 0;
}

/** 是否位于 RFC 1918 私有地址空间内。 */
export function isPrivate(cidr) {
  const blocks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map(parseCidr);
  return blocks.some((b) => cidr.len >= b.len && cidrContains(b, cidr.base));
}
