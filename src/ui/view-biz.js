// 业务视图：部署、依赖与交付（设计文档 5.1 / 4.3）。
//
// 从左到右画出每项业务的数据去向：业务 → 部署位置 → 接入 → 核心 → 目的接入 → 共享资源。
// 色带的粗细是实际速率，直接由内核给出的逐流路径汇总而成，所以哪些资源被几项业务共享一目了然。

import { html, cx } from './h.js';
import { PanZoom, Hatch } from './scene.js';
import { S, select, set, runWhatIf } from './store.js';
import { WL, WL_ORDER, shortDev, Icon, Mark } from './kit.js';
import { fmtRate } from '../sim/format.js';
import { DEVICE_STATE_NAME } from '../sim/log.js';

const MIN_W = 900;
const MIN_H = 390;
const COL_FRAC = [0, 0.2, 0.41, 0.61, 0.81, 1];
const COL_NAME = ['业务', '部署位置', '接入', '核心', '目的接入', '共享资源'];
const BAR = 12;
const NODE_MIN = 20; // 没有流量的节点也要看得见
const GAP = 28; // 同一列相邻节点之间留给文字的空隙
const TOP = 62;
const BOTTOM = 40; // 底边留给一行说明
const K_MAX = 2.1 / 1e6; // 每 kbps 最多画多少像素
const K_MIN = 0.6 / 1e6;

function buildGraph(snap) {
  const nodes = new Map();
  const edges = new Map();
  const node = (id, col, props) => {
    if (!nodes.has(id)) nodes.set(id, { id, col, inE: [], outE: [], seq: nodes.size, ...props });
    return nodes.get(id);
  };
  const edge = (wl, from, to, linkId, rate) => {
    const key = `${wl}|${from}|${to}|${linkId ?? ''}`;
    if (!edges.has(key)) edges.set(key, { key, wl, from, to, linkId: linkId ?? null, rate: 0 });
    edges.get(key).rate += rate;
  };
  const dashed = [];

  for (const dev of Object.values(snap.devices)) {
    if (dev.kind === 'spine') node(`spine:${dev.id}`, 3, { ref: { kind: 'device', id: dev.id }, dev });
  }
  for (const wlId of WL_ORDER) {
    const wl = snap.workloads[wlId];
    const dst = snap.devices[wl.dst];
    const dstLeaf = dst.attach.leafId;
    node(`wl:${wlId}`, 0, { ref: { kind: 'workload', id: wlId }, wl });
    node(`dstleaf:${dstLeaf}`, 4, { ref: { kind: 'device', id: dstLeaf }, dev: snap.devices[dstLeaf] });
    node(`dev:${wl.dst}`, 5, { ref: { kind: 'device', id: wl.dst }, dev: dst });
    for (const srcId of wl.sources) {
      const src = snap.devices[srcId];
      node(`dev:${srcId}`, 1, { ref: { kind: 'device', id: srcId }, dev: src, wlId });
      const flowing = Object.values(snap.net.flows).some((f) => f.src === srcId && f.rateKbps > 0);
      if (!flowing) {
        dashed.push({ wl: wlId, from: `wl:${wlId}`, to: `dev:${srcId}` });
        if (src.attach) {
          const leafNode = src.attach.leafId === dstLeaf ? `dstleaf:${dstLeaf}` : `leaf:${src.attach.leafId}`;
          if (src.attach.leafId !== dstLeaf) {
            node(leafNode, 2, { ref: { kind: 'device', id: src.attach.leafId }, dev: snap.devices[src.attach.leafId] });
          }
          dashed.push({ wl: wlId, from: `dev:${srcId}`, to: leafNode });
        }
      }
    }
  }

  for (const flow of Object.values(snap.net.flows)) {
    if (!flow.active || !flow.reachable || flow.rateKbps <= 0) continue;
    const dstLeaf = snap.devices[flow.dst].attach.leafId;
    const r = flow.rateKbps;
    edge(flow.wl, `wl:${flow.wl}`, `dev:${flow.src}`, null, r);
    let prev = `dev:${flow.src}`;
    for (const hop of flow.hops) {
      const to = snap.devices[hop.to];
      let id;
      if (to.kind === 'leaf') {
        id = to.id === dstLeaf ? `dstleaf:${to.id}` : `leaf:${to.id}`;
        if (to.id !== dstLeaf) node(id, 2, { ref: { kind: 'device', id: to.id }, dev: to });
      } else if (to.kind === 'spine') {
        id = `spine:${to.id}`;
      } else {
        id = `dev:${to.id}`;
      }
      edge(flow.wl, prev, id, hop.linkId, r);
      prev = id;
    }
  }

  for (const e of edges.values()) {
    nodes.get(e.from).outE.push(e);
    nodes.get(e.to).inE.push(e);
  }
  return { nodes, edges: [...edges.values()], dashed };
}

function place(graph, W, H) {
  const sum = (list) => list.reduce((n, e) => n + e.rate, 0);
  const cols = COL_FRAC.map(() => []);
  for (const n of graph.nodes.values()) {
    n.value = Math.max(sum(n.inE), sum(n.outE));
    cols[n.col].push(n);
  }
  for (const col of cols) col.sort((a, b) => a.seq - b.seq);

  // 所有列共用一个比例尺：取能让最高的一列放进画布的最大值
  const avail = H - TOP - BOTTOM;
  const heightAt = (col, k) => col.reduce((t, n) => t + Math.max(NODE_MIN, n.value * k), 0) + GAP * Math.max(0, col.length - 1);
  let k = K_MAX;
  while (k > K_MIN && cols.some((col) => heightAt(col, k) > avail)) k *= 0.95;
  graph.k = k;
  const PX_PER_KBPS = k;

  const x0 = 136;
  const x1 = W - 34 - BAR;
  graph.colX = COL_FRAC.map((f) => x0 + (x1 - x0) * f);
  for (const col of cols) {
    let y = TOP + Math.max(0, (avail - heightAt(col, k)) / 2);
    for (const n of col) {
      n.h = Math.max(NODE_MIN, n.value * k);
      n.x = graph.colX[n.col];
      n.y = y;
      y += n.h + GAP;
    }
  }
  const order = (a, b) => WL_ORDER.indexOf(a.wl) - WL_ORDER.indexOf(b.wl) || (a.linkId ?? '').localeCompare(b.linkId ?? '');
  for (const n of graph.nodes.values()) {
    n.outE.sort((a, b) => graph.nodes.get(a.to).y - graph.nodes.get(b.to).y || order(a, b));
    n.inE.sort((a, b) => graph.nodes.get(a.from).y - graph.nodes.get(b.from).y || order(a, b));
    let y = n.y;
    for (const e of n.outE) {
      e.y0 = y;
      y += e.rate * PX_PER_KBPS;
    }
    y = n.y;
    for (const e of n.inE) {
      e.y1 = y;
      y += e.rate * PX_PER_KBPS;
    }
  }
}

function ribbonPath(e, graph) {
  const { nodes } = graph;
  const x0 = nodes.get(e.from).x + BAR;
  const x1 = nodes.get(e.to).x;
  const t = Math.max(0.8, e.rate * graph.k);
  const mx = (x0 + x1) / 2;
  return `M${x0} ${e.y0}C${mx} ${e.y0} ${mx} ${e.y1} ${x1} ${e.y1}L${x1} ${e.y1 + t}C${mx} ${e.y1 + t} ${mx} ${e.y0 + t} ${x0} ${e.y0 + t}Z`;
}

function nodeText(snap, n) {
  if (n.wl) {
    const agg = snap.net.workloads[n.wl.id];
    let sub;
    if (!agg.active) sub = '尚未交付';
    else if (agg.done) sub = '已完成';
    else if (agg.demandKbps === 0) sub = '已暂停';
    else sub = agg.rateKbps < agg.demandKbps ? `实际 ${fmtRate(agg.rateKbps)} / 需求 ${fmtRate(agg.demandKbps)}` : `${fmtRate(agg.rateKbps)}，达标`;
    return { name: n.wl.name, sub, bad: agg.active && !agg.ok && n.wl.kind !== 'backup' };
  }
  const dev = n.dev;
  const rack = dev.rackId ? snap.racks[dev.rackId] : null;
  if (n.col === 1) {
    const where = rack ? `机柜 ${rack.label}` : '库存';
    return { name: shortDev(dev), sub: dev.owner ? `${where} · ${DEVICE_STATE_NAME[dev.state]}` : where };
  }
  if (n.col === 5) return { name: dev.name, sub: `机柜 ${rack.label} · 写入 ${fmtRate(n.value)} / ${fmtRate(dev.ingestKbps)}` };
  if (dev.state !== 'running') return { name: dev.name, sub: DEVICE_STATE_NAME[dev.state] };
  return { name: dev.name, sub: n.col === 4 ? `入向 ${fmtRate(n.value)}` : fmtRate(n.value) };
}

function whatIfOptions(snap) {
  return [
    { key: 'rack-b', label: '机柜 B', ids: Object.values(snap.devices).filter((d) => d.rackId === 'rack-b' && d.kind !== 'passive').map((d) => d.id) },
    ...Object.values(snap.devices).filter((d) => d.kind === 'leaf' || d.kind === 'spine').map((d) => ({ key: d.id, label: d.name, ids: [d.id] })),
  ];
}

/** 故障依赖：假设某个对象失效，由内核在克隆的世界里重新求解（设计文档 4.3）。 */
function WhatIf({ snap, current }) {
  return html`<span class="whatif" role="group" aria-label="故障依赖">
    <span class="whatif-title">假设失效</span>
    ${whatIfOptions(snap).map((o) => html`<button type="button" key=${o.key} class=${cx('chip', 'chip-btn', current?.key === o.key && 'is-on')}
      aria-pressed=${current?.key === o.key}
      onClick=${() => (current?.key === o.key ? set({ whatIf: null }) : runWhatIf(o.key, o.ids))}>${o.label}</button>`)}
  </span>`;
}

function Strip({ snap, current, shared }) {
  if (current) {
    const label = whatIfOptions(snap).find((o) => o.key === current.key)?.label ?? '';
    return html`<div class="scene-strip" role="status">
      <b>假设 ${label} 失效</b>
      ${current.affected.length === 0
        ? html`<${Mark} tone="good">没有业务受影响<//>`
        : current.affected.map((a) => html`<${Mark} key=${a.id} tone="bad" title=${a.cause}>
            ${snap.workloads[a.id].name}${a.down ? '中断' : ` ${fmtRate(a.beforeKbps)} → ${fmtRate(a.afterKbps)}`}<//>`)}
      <span class="whatif-note">尚未交付的业务按已上线计算</span>
      <button type="button" class="strip-x" aria-label="关闭" onClick=${() => set({ whatIf: null })}><${Icon} name="x" size=${11} /></button>
    </div>`;
  }
  return html`<div class="scene-strip is-plain">
    <span class="whatif-note">${shared.length
      ? `${shared.map((n) => n.dev.name).join('、')} 被多项业务共用：它们是共同的硬依赖`
      : '色带粗细 = 实际速率'}</span>
  </div>`;
}

/** 文字放在哪：业务名在色条左侧，共享资源在色条下方，其余在色条上方。 */
function labelAt(n) {
  if (n.col === 0) return { x: n.x - 9, y: n.y + n.h / 2 - 3, anchor: 'end', hit: { x: n.x - 132, y: n.y + n.h / 2 - 20, w: 132 + BAR + 6, h: 40 } };
  if (n.col === COL_FRAC.length - 1) {
    return { x: n.x + BAR, y: n.y + n.h + 16, anchor: 'end', hit: { x: n.x - 170, y: n.y + n.h, w: 170 + BAR + 6, h: 34 } };
  }
  return { x: n.x, y: n.y - 15, anchor: 'start', hit: { x: n.x - 6, y: n.y - 28, w: 150, h: 28 } };
}

export function BizView() {
  const snap = S.snap;
  const graph = buildGraph(snap);
  const sel = S.sel;
  const focusWl = S.hoverWl ?? (sel?.kind === 'workload' ? sel.id : null);
  const shared = [...graph.nodes.values()].filter((n) => n.col >= 4 && new Set(n.inE.map((e) => e.wl)).size > 1);

  const current = S.whatIf && S.whatIf.rev === snap.rev ? S.whatIf : null;

  return html`<div class="view view-biz">
    <div class="legend">
      ${WL_ORDER.map((id) => html`<span key=${id} class="legend-key"><i class=${cx('wl-dot', WL[id].cls)}></i>${snap.workloads[id].name}</span>`)}
      <${WhatIf} snap=${snap} current=${current} />
    </div>
    <${PanZoom} minW=${MIN_W} minH=${MIN_H} label="业务依赖" onBackground=${() => select(null)} draw=${(W, H) => {
      place(graph, W, H);
      return html`
      <defs><${Hatch} id="hatch-biz" /></defs>
      ${graph.colX.map((x, i) => html`<text key=${i} class="col-name" x=${i === 0 ? x + BAR : i === COL_NAME.length - 1 ? x + BAR : x}
        y="26" text-anchor=${i === 0 || i === COL_NAME.length - 1 ? 'end' : 'start'}>${COL_NAME[i]}</text>`)}
      ${graph.dashed.map((d, i) => {
        const a = graph.nodes.get(d.from);
        const b = graph.nodes.get(d.to);
        const mx = (a.x + BAR + b.x) / 2;
        return html`<path key=${i} class=${cx('dep-line', WL[d.wl].cls)}
          d=${`M${a.x + BAR} ${a.y + a.h / 2}C${mx} ${a.y + a.h / 2} ${mx} ${b.y + b.h / 2} ${b.x} ${b.y + b.h / 2}`} />`;
      })}
      ${graph.edges.map((e) => html`<path key=${e.key} class=${cx('sankey', WL[e.wl].cls, focusWl && focusWl !== e.wl && 'is-dim',
          sel?.kind === 'link' && sel.id === e.linkId && 'is-selected')}
        d=${ribbonPath(e, graph)}
        onClick=${(ev) => { ev.stopPropagation(); e.linkId ? select('link', e.linkId) : select('workload', e.wl); }}>
        <title>${snap.workloads[e.wl].name} ${fmtRate(e.rate)}${e.linkId ? ` · 链路 ${e.linkId}` : ''}</title>
      </path>`)}
      ${[...graph.nodes.values()].map((n) => {
        const t = nodeText(snap, n);
        const on = sel && sel.kind === n.ref.kind && sel.id === n.ref.id;
        const idle = n.value === 0;
        const at = labelAt(n);
        return html`<g key=${n.id} class=${cx('snode', n.wl && WL[n.wl.id].cls, on && 'is-selected', idle && 'is-idle',
            n.dev?.state === 'maintenance' && 'is-maint')}
          onClick=${(ev) => { ev.stopPropagation(); select(n.ref.kind, n.ref.id); }}>
          <rect class="snode-hit" x=${at.hit.x} y=${at.hit.y} width=${at.hit.w} height=${at.hit.h} />
          <rect class="snode-hit" x=${n.x - 5} y=${n.y - 2} width=${BAR + 10} height=${n.h + 4} />
          <rect class="snode-bar" x=${n.x} y=${n.y} width=${BAR} height=${n.h} rx="2" />
          ${n.dev?.state === 'maintenance' && html`<rect x=${n.x} y=${n.y} width=${BAR} height=${n.h} rx="2" fill="url(#hatch-biz)" />`}
          <text class="snode-name" x=${at.x} y=${at.y} text-anchor=${at.anchor}>${t.name}</text>
          <text class=${cx('snode-sub', t.bad && 'is-bad')} x=${at.x} y=${at.y + 12.5}
            text-anchor=${at.anchor}>${t.bad ? '⚠ ' : ''}${t.sub}</text>
        </g>`;
      })}`;
    }} />
    <${Strip} snap=${snap} current=${current} shared=${shared} />
  </div>`;
}
