// 界面、CLI 与内核日志共用的格式化函数。只做展示，不参与任何判定。

import { KBPS_PER_GBPS, BITS_PER_TB, MIN, SEC } from './units.js';

function trimNumber(value, digits) {
  return Number(value.toFixed(digits)).toString();
}

/** 游戏时间 → "T07:42"；不足整秒时带一位小数，如 "T20:00.3"。 */
export function fmtT(ms) {
  return `T${fmtClock(ms)}`;
}

/** 游戏时间 → "07:42"。 */
export function fmtClock(ms) {
  if (ms === null || ms === undefined) return '--:--';
  const m = Math.floor(ms / MIN);
  const rest = ms - m * MIN;
  const s = Math.floor(rest / SEC);
  const frac = rest - s * SEC;
  const base = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return frac === 0 ? base : `${base}.${String(Math.floor(frac / 100))}`;
}

/** 时长 → "4 分钟" / "2 分 30 秒" / "0.3 秒"。 */
export function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);
  if (abs < SEC) return abs === 0 ? '0 秒' : `${sign}${trimNumber(abs / SEC, 1)} 秒`;
  const m = Math.floor(abs / MIN);
  const s = (abs - m * MIN) / SEC;
  if (m === 0) return `${sign}${trimNumber(s, 1)} 秒`;
  if (s === 0) return `${sign}${m} 分钟`;
  return `${sign}${m} 分 ${trimNumber(s, 1)} 秒`;
}

/** kbps → "62.5G"。 */
export function fmtRate(kbps) {
  if (kbps === null || kbps === undefined) return '—';
  return `${trimNumber(kbps / KBPS_PER_GBPS, 2)}G`;
}

/** kbps → "62.5 Gbps"。 */
export function fmtRateLong(kbps) {
  if (kbps === null || kbps === undefined) return '—';
  return `${trimNumber(kbps / KBPS_PER_GBPS, 2)} Gbps`;
}

/** bit → "5.25 TB"。 */
export function fmtData(bits) {
  if (bits === null || bits === undefined) return '—';
  return `${trimNumber(bits / BITS_PER_TB, 3)} TB`;
}

/** 瓦 → "2.2 kW"。 */
export function fmtPower(w) {
  return `${trimNumber(w / 1000, 2)} kW`;
}

/** 0～1 的比值 → "62.5%"。 */
export function fmtPct(ratio, digits = 1) {
  if (!Number.isFinite(ratio)) return '—';
  return `${trimNumber(ratio * 100, digits)}%`;
}

/** "07:30" / "T7:30" / "7.5" / "7" → 毫秒；解析失败返回 null。 */
export function parseT(text) {
  if (typeof text !== 'string') return null;
  const raw = text.trim().replace(/^[Tt]/, '');
  if (raw === '') return null;
  let m = raw.match(/^(\d{1,3}):(\d{1,2})(?:\.(\d))?$/);
  if (m) {
    const sec = Number(m[2]);
    if (sec > 59) return null;
    return Number(m[1]) * MIN + sec * SEC + (m[3] ? Number(m[3]) * 100 : 0);
  }
  m = raw.match(/^\d+(?:\.\d+)?$/);
  if (m) return Math.round(Number(raw) * MIN);
  return null;
}
