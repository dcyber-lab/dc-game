// 网络视图：连接、路径与负载（设计文档 5.1）。
//
// 每条上联画成两条车道（左：Leaf→Spine，右：Spine→Leaf），车道宽度代表容量；
// 车道里的色带按业务分色，粗细与实际速率成正比。所有数字都直接取自内核快照。

import { html, cx } from './h.js';
import { PanZoom, Hatch } from './scene.js';
import { S, select, openModal, set } from './store.js';
import { WL, WL_ORDER, shortDev, Icon } from './kit.js';
import { fmtRate, fmtT } from '../sim/format.js';
import { LINK_STATE_NAME, DEVICE_STATE_NAME } from '../sim/log.js';

const MIN_W = 880;
const MIN_H = 384;
const LANE = 10; // 一条车道的宽度，对应链路容量
const GAP = 1.5; // 两条车道之间的缝
const NODE_W = 150;
const SPINE_H = 50;
const LEAF_H = 46;
const EP_H = 44;
const TRAY_H = 46;
const LEFT = 46; // 左侧留给行标题

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 计算节点、链路锚点和端点的位置。真实对象来自快照，草案对象来自规划后的世界。 */
function layout(snap, plan, W, H) {
  const devs = Object.values(snap.devices);
  const spines = devs.filter((d) => d.kind === 'spine').sort(byId);
  const leaves = devs.filter((d) => d.kind === 'leaf').sort(byId);

  // 纵向：核心在上，端点在下，库存托盘贴底；上联车道拿走大部分余下的高度
  const SPINE_Y = 32 + SPINE_H / 2;
  const TRAY_Y = H - TRAY_H - 10;
  const EP_Y = TRAY_Y - 14 - EP_H / 2;
  const free = EP_Y - EP_H / 2 - (SPINE_Y + SPINE_H / 2) - LEAF_H;
  const LEAF_Y = SPINE_Y + SPINE_H / 2 + free * 0.64 + LEAF_H / 2;
  const Y = { SPINE_Y, LEAF_Y, EP_Y, TRAY_Y };

  const pos = {};
  const span = W - LEFT - 16;
  const mid = LEFT + span / 2;
  const spineGap = Math.max(260, Math.min(440, span * 0.32));
  leaves.forEach((d, i) => (pos[d.id] = { x: LEFT + (span * (i + 0.5)) / leaves.length, y: LEAF_Y }));
  spines.forEach((d, i) => (pos[d.id] = { x: mid + (i - (spines.length - 1) / 2) * spineGap, y: SPINE_Y }));

  const links = Object.values(snap.links).map((link) => ({ link, ghost: false }));
  if (plan) {
    for (const link of Object.values(plan.after.links)) {
      if (!snap.links[link.id]) links.push({ link, ghost: true });
    }
  }
  const spread = (list, keyX, width) => {
    const sorted = [...list].sort((a, b) => keyX(a) - keyX(b) || byId(a.link, b.link));
    const step = sorted.length > 1 ? Math.min(46, width / (sorted.length - 1)) : 0;
    return new Map(sorted.map((item, i) => [item.link.id, (i - (sorted.length - 1) / 2) * step]));
  };
  const leafOff = {};
  const spineOff = {};
  for (const d of leaves) {
    leafOff[d.id] = spread(links.filter((l) => l.link.a.dev === d.id), (l) => pos[l.link.b.dev].x, NODE_W - 50);
  }
  for (const d of spines) {
    spineOff[d.id] = spread(links.filter((l) => l.link.b.dev === d.id), (l) => pos[l.link.a.dev].x, NODE_W - 36);
  }
  const edges = links.map(({ link, ghost }, n) => ({
    link,
    ghost,
    P: { x: pos[link.a.dev].x + leafOff[link.a.dev].get(link.id), y: LEAF_Y - LEAF_H / 2 },
    Q: { x: pos[link.b.dev].x + spineOff[link.b.dev].get(link.id), y: SPINE_Y + SPINE_H / 2 },
    labelT: 0.2 + 0.15 * ([...leafOff[link.a.dev].keys()].indexOf(link.id) % 2),
    n,
  }));

  // 各 Leaf 下方的端点：已有设备在左，新客户服务器在右
  const rows = {};
  for (const leaf of leaves) {
    const fixed = devs
      .filter((d) => (d.kind === 'server' || d.kind === 'storage') && !d.owner && d.attach?.leafId === leaf.id)
      .sort((a, b) => b.uPos - a.uPos)
      .map((dev) => ({ dev, w: dev.kind === 'storage' ? 124 : dev.uSize > 2 ? 116 : 84, ghost: false }));
    const fresh = devs
      .filter((d) => d.owner && d.attach?.leafId === leaf.id)
      .map((dev) => ({ dev, w: 34, ghost: false }));
    if (plan) {
      for (const d of Object.values(plan.after.devices)) {
        if (d.owner && snap.devices[d.id].state === 'stock' && d.attach?.leafId === leaf.id) {
          fresh.push({ dev: snap.devices[d.id], w: 34, ghost: true });
        }
      }
    }
    fresh.sort((a, b) => byId(a.dev, b.dev));
    const boxes = [...fixed, ...fresh];
    let total = 0;
    boxes.forEach((b, i) => {
      b.gap = i === 0 ? 0 : b.dev.owner && boxes[i - 1].dev.owner ? 5 : b.dev.owner ? 16 : 10;
      total += b.w + b.gap;
    });
    let x = Math.max(LEFT, Math.min(W - 8 - total, pos[leaf.id].x - total / 2));
    for (const b of boxes) {
      x += b.gap;
      b.x = x;
      b.cx = x + b.w / 2;
      x += b.w;
    }
    rows[leaf.id] = boxes;
  }
  return { spines, leaves, pos, edges, rows, Y };
}

/** 一组平行色带：从 start 起沿法线方向依次排开。 */
function ribbons(A, B, parts, start, sign, dim) {
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * sign;
  const ny = (dx / len) * sign;
  let off = start;
  return parts.map((p) => {
    const c = off + p.w / 2;
    off += p.w;
    return html`<line key=${p.id} class=${cx('ribbon', WL[p.id].cls, dim && dim !== p.id && 'is-dim')}
      x1=${A.x + nx * c} y1=${A.y + ny * c} x2=${B.x + nx * c} y2=${B.y + ny * c} stroke-width=${p.w} />`;
  });
}

function offsetLine(A, B, c, sign) {
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * sign * c;
  const ny = (dx / len) * sign * c;
  return { x1: A.x + nx, y1: A.y + ny, x2: B.x + nx, y2: B.y + ny };
}

/** 把某个方向上各业务的速率换算成色带粗细。 */
function partsOf(byWl, capKbps) {
  return WL_ORDER.filter((id) => byWl[id] > 0).map((id) => ({
    id,
    w: Math.max(0.9, (byWl[id] / capKbps) * LANE),
  }));
}

function LinkEdge({ edge, snap, focusWl, selected }) {
  const { link, ghost, P, Q } = edge;
  const view = ghost ? null : snap.net.links[link.id];
  const forwarding = Boolean(view?.forwarding);
  const mid = { x: P.x + (Q.x - P.x) * edge.labelT, y: P.y + (Q.y - P.y) * edge.labelT };

  let label = null;
  let tone = '';
  if (ghost) {
    label = '草案';
    tone = 'ghost';
  } else if (!forwarding) {
    label = link.state === 'forwarding' ? '端口关闭' : LINK_STATE_NAME[link.state];
    tone = link.state === 'drained' ? 'off' : 'pending';
  } else {
    const up = view.ab.loadKbps;
    const down = view.ba.loadKbps;
    const texts = [];
    if (up > 0) texts.push(`↑${fmtRate(up)}`);
    if (down > 0) texts.push(`↓${fmtRate(down)}`);
    label = texts.join(' ') || '0G';
    const over = view.ab.offeredKbps > link.capKbps || view.ba.offeredKbps > link.capKbps;
    if (over) {
      const offered = Math.max(view.ab.offeredKbps, view.ba.offeredKbps);
      label = `${label} · 需求 ${fmtRate(offered)}`;
      tone = 'bad';
    }
  }
  const labelW = Math.max(34, label.length * 6.6 + (tone === 'bad' ? 26 : 12));

  return html`<g class=${cx('edge', ghost && 'is-ghost', !forwarding && 'is-off', selected && 'is-selected')}
    onClick=${ghost ? null : (e) => { e.stopPropagation(); select('link', link.id); }}>
    ${selected && html`<line class="edge-halo" x1=${P.x} y1=${P.y} x2=${Q.x} y2=${Q.y} />`}
    ${forwarding
      ? html`
        <line class="lane" ...${offsetLine(P, Q, GAP / 2 + LANE / 2, -1)} stroke-width=${LANE} />
        <line class="lane" ...${offsetLine(P, Q, GAP / 2 + LANE / 2, 1)} stroke-width=${LANE} />
        ${ribbons(P, Q, partsOf(view.ab.byWl, link.capKbps), GAP / 2, -1, focusWl)}
        ${ribbons(P, Q, partsOf(view.ba.byWl, link.capKbps), GAP / 2, 1, focusWl)}
        ${view.ab.loadKbps > 0 && html`<line class="flow" ...${offsetLine(P, Q, GAP / 2 + LANE / 2, -1)} />`}
        ${view.ba.loadKbps > 0 && html`<line class="flow" ...${offsetLine(Q, P, GAP / 2 + LANE / 2, -1)} />`}`
      : html`<line class="edge-off" x1=${P.x} y1=${P.y} x2=${Q.x} y2=${Q.y} />`}
    <line class="edge-hit" x1=${P.x} y1=${P.y} x2=${Q.x} y2=${Q.y} />
    <g class=${cx('edge-label', tone && `is-${tone}`)} transform=${`translate(${mid.x} ${mid.y})`}>
      <rect x=${-labelW / 2} y="-9" width=${labelW} height="18" rx="9" />
      ${tone === 'bad' && html`<path class="warn-glyph" d="M0 -5l5 9h-10z" transform=${`translate(${-labelW / 2 + 11} 0)`} />`}
      <text x=${tone === 'bad' ? 7 : 0} y="3.6" text-anchor="middle">${label}</text>
    </g>
    <title>${ghost ? `草案：新增上联 ${link.id}` : `${link.id}（点击查看详情）`}</title>
  </g>`;
}

function maintenanceNote(snap, devId) {
  const job = Object.values(snap.jobs).find(
    (j) => j.kind === 'maintenance' && j.data.deviceId === devId && (j.state === 'running' || j.state === 'waiting'),
  );
  if (job?.state === 'running') return { text: `维护中 · ${job.phases[job.phase].name}`, kind: 'live' };
  if (job) return { text: `已安排 ${fmtT(job.startAtMs)} 维护`, kind: 'set' };
  const draft = S.draft.find((d) => d.cmd.type === 'ScheduleMaintenance' && d.cmd.deviceId === devId);
  if (draft) return { text: `草案：${fmtT(draft.cmd.startAtMs)} 维护`, kind: 'ghost' };
  return null;
}

function NetNode({ dev, at, snap, selected }) {
  const h = dev.kind === 'spine' ? SPINE_H : LEAF_H;
  const rack = snap.racks[dev.rackId];
  const note = dev.kind === 'spine' ? maintenanceNote(snap, dev.id) : null;
  const sub = dev.state !== 'running'
    ? DEVICE_STATE_NAME[dev.state]
    : dev.kind === 'leaf' ? `机柜 ${rack.label} 接入` : '核心';
  return html`<g class=${cx('node', `kind-${dev.kind}`, `state-${dev.state}`, selected && 'is-selected')}
    transform=${`translate(${at.x - NODE_W / 2} ${at.y - h / 2})`}
    onClick=${(e) => { e.stopPropagation(); select('device', dev.id); }}>
    <rect class="node-box" width=${NODE_W} height=${h} rx="7" />
    ${dev.state === 'maintenance' && html`<rect class="node-hatch" width=${NODE_W} height=${h} rx="7" fill="url(#hatch-net)" />`}
    <text class="node-name" x=${NODE_W / 2} y=${h / 2 - 2} text-anchor="middle">${dev.name}</text>
    <text class="node-sub" x=${NODE_W / 2} y=${h / 2 + 13} text-anchor="middle">${sub}</text>
    ${note && html`<g class=${cx('node-tag', `is-${note.kind}`)} transform=${`translate(${NODE_W / 2} ${-13})`}>
      <rect x=${-(note.text.length * 6 + 14) / 2} y="-9" width=${note.text.length * 6 + 14} height="18" rx="4" />
      <text y="3.6" text-anchor="middle">${note.text}</text>
    </g>`}
    <title>${dev.name}：${DEVICE_STATE_NAME[dev.state]}</title>
  </g>`;
}

function endpointSub(snap, dev) {
  if (dev.owner) {
    if (dev.state !== 'running') return DEVICE_STATE_NAME[dev.state].slice(0, 2);
    const nic = snap.net.res[`nic:${dev.id}`];
    return nic ? fmtRate(nic.loadKbps) : '运行';
  }
  const nic = snap.net.res[`nic:${dev.id}`];
  if (dev.kind === 'storage') return `写入 ${fmtRate(nic?.loadKbps ?? 0)} / ${fmtRate(dev.ingestKbps)}`;
  const wl = Object.values(snap.workloads).find((w) => w.sources.includes(dev.id));
  if (!wl) return '运维';
  if (wl.kind === 'backup') {
    const job = snap.jobs[wl.jobId];
    if (job.state === 'done') return '已传完';
    if (job.limitKbps === 0) return '已暂停';
  }
  return fmtRate(nic?.loadKbps ?? 0);
}

function Endpoint({ box, snap, leafAt, Y, focusWl, selected, highlighted }) {
  const { dev, ghost } = box;
  const EP_Y = Y.EP_Y;
  const top = EP_Y - EP_H / 2;
  const A = { x: box.cx, y: top };
  const B = { x: leafAt.x + (box.cx - leafAt.x) * 0.3, y: Y.LEAF_Y + LEAF_H / 2 };
  const nic = ghost ? null : snap.net.res[`nic:${dev.id}`];
  const parts = nic ? partsOf(nic.byWl, 100e6) : [];
  const total = parts.reduce((n, p) => n + p.w, 0);
  const name = dev.owner ? shortDev(dev) : dev.name.replace('服务器组', '').replace('运维', '').replace('集群', '');
  const wl = Object.values(snap.workloads).find((w) => w.sources.includes(dev.id));
  return html`<g class=${cx('ep', ghost && 'is-ghost', `state-${ghost ? 'draft' : dev.state}`, dev.owner && 'is-new',
      selected && 'is-selected', highlighted && 'is-hl')}
    onClick=${(e) => { e.stopPropagation(); ghost ? openModal({ type: 'place' }) : select('device', dev.id); }}>
    <line class=${cx('access', ghost && 'is-ghost')} x1=${A.x} y1=${A.y} x2=${B.x} y2=${B.y} />
    ${ribbons(A, B, parts, -total / 2, 1, focusWl)}
    <rect class="ep-box" x=${box.x} y=${top} width=${box.w} height=${EP_H} rx="5" />
    ${(ghost || (dev.owner && dev.state !== 'running')) && html`<rect class="ep-hatch" x=${box.x} y=${top} width=${box.w}
      height=${EP_H} rx="5" fill="url(#hatch-net)" />`}
    ${wl && !ghost && html`<rect class=${cx('ep-stripe', WL[wl.id].cls)} x=${box.x} y=${top + EP_H - 4} width=${box.w} height="4" />`}
    <text class="ep-name" x=${box.cx} y=${EP_Y - 3} text-anchor="middle">${name}</text>
    <text class="ep-sub" x=${box.cx} y=${EP_Y + 11} text-anchor="middle">${ghost ? '草案' : endpointSub(snap, dev)}</text>
    <title>${ghost ? `草案：${dev.name} 计划放在这里` : `${dev.name}：${DEVICE_STATE_NAME[dev.state]}`}</title>
  </g>`;
}

function StockTray({ snap, plan, y }) {
  const stock = Object.values(snap.devices).filter(
    (d) => d.state === 'stock' && !(plan && plan.after.devices[d.id].state !== 'stock'),
  );
  const kits = plan ? plan.after.inventory.uplinkKits : snap.inventory.uplinkKits;
  if (stock.length === 0 && kits === 0) return null;
  const w = 86 + stock.length * 38 + (kits ? 128 : 0);
  return html`<g class="tray" transform=${`translate(14 ${y})`}>
    <rect class="tray-box" width=${w} height=${TRAY_H} rx="8" />
    <text class="tray-title" x="12" y="19">库存</text>
    <text class="tray-sub" x="12" y="34">待领用</text>
    ${stock.map((d, i) => html`<g key=${d.id} class="tray-item" transform=${`translate(${64 + i * 38} 8)`}
      onClick=${(e) => { e.stopPropagation(); openModal({ type: 'place' }); }}>
      <rect width="32" height="30" rx="4" /><text x="16" y="20" text-anchor="middle">${shortDev(d)}</text>
      <title>${d.name}：点击规划放置</title>
    </g>`)}
    ${kits > 0 && html`<g class="tray-item" transform=${`translate(${68 + stock.length * 38} 8)`}
      onClick=${(e) => { e.stopPropagation(); openModal({ type: 'link' }); }}>
      <rect width="116" height="30" rx="4" /><text x="58" y="20" text-anchor="middle">100G 上联组件 ×${kits}</text>
      <title>点击规划新增上联</title>
    </g>`}
  </g>`;
}

function Legend({ snap }) {
  // 怎么读图只在悬停时说（帮助和引导里也有），不常驻在画面上
  return html`<div class="legend" role="list" title="色带的粗细是实际速率，深色车道的宽度是链路容量">
    ${WL_ORDER.map((id) => {
      const wl = snap.workloads[id];
      const agg = snap.net.workloads[id];
      let text;
      let tone = '';
      if (!agg.active) text = '尚未交付';
      else if (agg.done) text = '已完成';
      else if (wl.kind === 'backup' && agg.demandKbps === 0) text = '已暂停';
      else if (!agg.ok && wl.kind !== 'backup') {
        text = `${fmtRate(agg.rateKbps)} / ${fmtRate(agg.demandKbps)}`;
        tone = 'bad';
      } else if (agg.rateKbps < agg.demandKbps) text = `${fmtRate(agg.rateKbps)} / ${fmtRate(agg.demandKbps)}`;
      else text = fmtRate(agg.rateKbps);
      const on = S.sel?.kind === 'workload' && S.sel.id === id;
      return html`<button type="button" role="listitem" key=${id} class=${cx('legend-item', on && 'is-on', tone && `is-${tone}`)}
        onClick=${() => select('workload', on ? null : id)}
        onPointerEnter=${() => set({ hoverWl: id })} onPointerLeave=${() => set({ hoverWl: null })}>
        <i class=${cx('wl-dot', WL[id].cls)}></i><span>${wl.name}</span>
        ${tone === 'bad' && html`<${Icon} name="warn" size=${12} />`}<b>${text}</b>
      </button>`;
    })}
  </div>`;
}

export function NetView() {
  const snap = S.snap;
  const plan = S.plan;
  const sel = S.sel;
  const focusWl = S.hoverWl ?? (sel?.kind === 'workload' ? sel.id : null);
  const focus = focusWl ? snap.workloads[focusWl] : null;
  const isSel = (kind, id) => sel?.kind === kind && sel.id === id;

  const draw = (W, H) => {
    const { spines, leaves, pos, edges, rows, Y } = layout(snap, plan, W, H);
    return html`
      <defs><${Hatch} id="hatch-net" /></defs>
      <g class="row-labels">
        <text x="14" y=${Y.SPINE_Y + 4}>核心</text>
        <text x="14" y=${Y.LEAF_Y + 4}>接入</text>
        <text x="14" y=${Y.EP_Y + 4}>端点</text>
      </g>
      ${edges.map((edge) => html`<${LinkEdge} key=${edge.link.id} edge=${edge} snap=${snap} focusWl=${focusWl}
        selected=${isSel('link', edge.link.id)} />`)}
      ${leaves.map((leaf) => rows[leaf.id].map((box) => html`<${Endpoint} key=${box.dev.id} box=${box} snap=${snap}
        leafAt=${pos[leaf.id]} Y=${Y} focusWl=${focusWl} selected=${isSel('device', box.dev.id)}
        highlighted=${focus && (focus.sources.includes(box.dev.id) || focus.dst === box.dev.id)} />`))}
      ${[...spines, ...leaves].map((dev) => html`<${NetNode} key=${dev.id} dev=${dev} at=${pos[dev.id]} snap=${snap}
        selected=${isSel('device', dev.id) || (sel?.kind === 'rack' && dev.rackId === sel.id)} />`)}
      <${StockTray} snap=${snap} plan=${plan} y=${Y.TRAY_Y} />`;
  };

  return html`<div class="view view-net">
    <${Legend} snap=${snap} />
    <${PanZoom} minW=${MIN_W} minH=${MIN_H} label="网络拓扑" onBackground=${() => select(null)} draw=${draw} />
  </div>`;
}
