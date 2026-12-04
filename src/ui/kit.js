// 界面里反复用到的小零件：图标、状态标记、分段条、业务配色。

import { html, cx } from './h.js';
import { guideClass } from './store.js';
import { fmtRate } from '../sim/format.js';

/** 业务的固定配色与简称。颜色只表示“是哪项业务”，状态另用图标和文字表达。 */
export const WL = {
  'wl-online': { cls: 'online', short: '在线', color: 'var(--wl-online)' },
  'wl-backup': { cls: 'backup', short: '备份', color: 'var(--wl-backup)' },
  'wl-new': { cls: 'new', short: '新客户', color: 'var(--wl-new)' },
};
export const WL_ORDER = ['wl-online', 'wl-backup', 'wl-new'];

export const STATUS_NAME = { pending: '未完成', ontrack: '进行中', met: '已达成', failed: '未达成' };
export const STATUS_TONE = { pending: 'idle', ontrack: 'idle', met: 'good', failed: 'bad' };

const PATHS = {
  check: 'M3.5 8.5l3 3 6-7',
  x: 'M4 4l8 8M12 4l-8 8',
  warn: 'M8 2.2l6.3 11H1.7L8 2.2zM8 6.5v3.2M8 11.6v.1',
  dot: 'M8 5.2a2.8 2.8 0 100 5.6 2.8 2.8 0 000-5.6z',
  clock: 'M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM8 5v3.2l2.2 1.4',
  pause: 'M5 3.5v9M11 3.5v9',
  play: 'M5 3.2l7.5 4.8L5 12.8z',
  next: 'M3.5 3.5l6 4.5-6 4.5zM12 3.5v9',
  plus: 'M8 3v10M3 8h10',
  up: 'M8 12.5v-9M4 7l4-4 4 4',
  down: 'M8 3.5v9M4 9l4 4 4-4',
  trash: 'M3.5 4.5h9M6.5 4.5v-2h3v2M4.8 4.5l.6 8.5h5.2l.6-8.5',
  edit: 'M3 13l.6-2.8L10.9 3l2.1 2.1-7.3 7.3L3 13z',
  eye: 'M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8zM8 6.2a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z',
  save: 'M3 3h8.2L13 4.8V13H3zM5.2 3v3.4h4.6V3M5.2 13V9.2h5.6V13',
  help: 'M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM6.3 6.4a1.8 1.8 0 113 1.3c-.7.5-1.2.9-1.2 1.7M8.1 11.4v.1',
  doc: 'M4 2.5h5.2L12 5.3v8.2H4zM9 2.5v3h3M6 8h4M6 10.3h4',
  retry: 'M12.8 8a4.8 4.8 0 11-1.5-3.5M12.8 3v2.6h-2.6',
  flag: 'M4 13.5v-11M4 3h7.5l-1.6 2.6L11.5 8H4',
  lock: 'M4.5 7.2h7v5.6h-7zM6 7.2V5.4a2 2 0 014 0v1.8',
  term: 'M2.5 3.5h11v9h-11zM5 6.5l2 1.6-2 1.6M8.6 10h2.4',
  guide: 'M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM10.4 5.6L9.1 9.1l-3.5 1.3 1.3-3.5z',
  chev: 'M6 3.5L10.5 8 6 12.5',
};

/** 16px 的线条图标。 */
export function Icon({ name, size = 14, title }) {
  const fill = name === 'play' || name === 'dot' ? 'currentColor' : 'none';
  return html`<svg class="icon" width=${size} height=${size} viewBox="0 0 16 16" fill=${fill}
    stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"
    role=${title ? 'img' : 'presentation'} aria-label=${title} aria-hidden=${title ? null : 'true'}>
    <path d=${PATHS[name]} />
  </svg>`;
}

/**
 * 可展开的小节：平时只露一行标题，细节点开再看。
 * open 只管初始状态，以及“出了问题时自动展开”；玩家自己开合过之后，重绘不会把它改回去。
 */
export function Fold({ title, aside, open = false, cls, children }) {
  return html`<details class=${cx('fold', cls)} open=${open}>
    <summary><${Icon} name="chev" size=${12} /><span class="fold-title">${title}</span>${aside && html`<small>${aside}</small>`}</summary>
    <div class="fold-body">${children}</div>
  </details>`;
}

const TONE_ICON = { good: 'check', bad: 'x', warn: 'warn', idle: 'dot', info: 'dot' };

/** 状态标记：图标 + 文字，不只靠颜色。 */
export function Mark({ tone = 'idle', children, title }) {
  return html`<span class=${cx('mark', `tone-${tone}`)} title=${title}>
    <${Icon} name=${TONE_ICON[tone] ?? 'dot'} size=${12} /><span>${children}</span>
  </span>`;
}

export function WlDot({ id }) {
  return html`<i class=${cx('wl-dot', WL[id]?.cls)} aria-hidden="true"></i>`;
}

/**
 * 分段条：一个总量按业务拆分。
 * @param {{parts: {id: string, value: number, label: string}[], total: number, tall?: boolean, ghost?: number}} props
 *   total 为整条的满刻度；ghost 为规划中的增量（用虚线样式）。
 */
export function SegBar({ parts, total, tall, ghost = 0, title }) {
  const visible = parts.filter((p) => p.value > 0);
  const pct = (v) => `${Math.max(0, Math.min(100, (v / total) * 100))}%`;
  return html`<div class=${cx('segbar', tall && 'tall')} role="img" aria-label=${title}>
    ${visible.map((p) => html`<i key=${p.id} class=${cx('seg', WL[p.id]?.cls ?? p.cls)} style=${{ width: pct(p.value) }}
      title=${`${p.label} ${fmtRate(p.value)}`}></i>`)}
    ${ghost > 0 && html`<i class="seg ghost" style=${{ width: pct(ghost) }}></i>`}
  </div>`;
}

/** 资源计量条：已用 / 规划中 / 总量。 */
export function Meter({ used, planned = 0, total, label, value, full }) {
  const pct = (v) => `${Math.max(0, Math.min(100, (v / total) * 100))}%`;
  return html`<div class="meter">
    <div class="meter-head"><span>${label}</span><b>${value}</b></div>
    <div class=${cx('meter-track', full && 'is-full')}>
      <i class="meter-fill" style=${{ width: pct(used) }}></i>
      ${planned > 0 && html`<i class="meter-plan" style=${{ width: pct(planned) }}></i>`}
    </div>
  </div>`;
}

/**
 * @param {object} props
 * @param {string} [props.guide] 新手引导用来指认这个按钮的名字（见 guide-steps.js 里各步骤的 target）
 * @param {boolean} [props.pulse] 对话框里由引导标出的“下一步点这里”
 */
export function Button({ kind = 'ghost', icon, onClick, disabled, title, children, small, guide, pulse }) {
  return html`<button type="button" class=${cx('btn', `btn-${kind}`, small && 'btn-sm', guide && guideClass(guide), pulse && 'is-guide-on')}
    onClick=${onClick} disabled=${disabled} title=${title} data-guide=${guide}>
    ${icon && html`<${Icon} name=${icon} />`}${children && html`<span>${children}</span>`}
  </button>`;
}

/** 新客户服务器的简称：N1～N4。 */
export function shortDev(dev) {
  return dev.owner ? dev.name.replace('新客户服务器 ', 'N') : dev.name;
}

/** 把 0～1 的比值写成整数或一位小数的百分比。 */
export function pctText(num, den) {
  if (!den) return '—';
  return `${Math.round((num * 1000) / den) / 10}%`;
}
