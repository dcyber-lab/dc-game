// 机房视图：机柜立面、放置与资源（设计文档 5.1 / 6.3）。

import { html, cx } from './h.js';
import { PanZoom, Hatch } from './scene.js';
import { S, select, openModal } from './store.js';
import { WL, shortDev, Icon } from './kit.js';
import { fmtPower } from '../sim/format.js';
import { DEVICE_STATE_NAME } from '../sim/log.js';

const MIN_W = 960;
const MIN_H = 400;
const TOP = 52; // 机柜标题占的高度
const GUTTER = 24; // 机柜左侧的 U 位刻度
const METER_GAP = 12;

function portTotals(snap, leafId) {
  const totals = { access: 0, uplink: 0 };
  if (!leafId) return totals;
  for (const p of snap.devices[leafId].ports) totals[p.role] += 1;
  return totals;
}

function RackMeter({ x, y, w, label, used, planned, total, text }) {
  const scale = w / total;
  return html`<g class="rmeter" transform=${`translate(${x} ${y})`}>
    <text class="rmeter-label" y="9">${label}</text>
    <text class="rmeter-value" x=${w} y="9" text-anchor="end">${text}</text>
    <rect class="rmeter-track" y="14" width=${w} height="5" rx="2.5" />
    <rect class="rmeter-fill" y="14" width=${Math.max(0, used * scale)} height="5" rx="2.5" />
    ${planned > 0 && html`<rect class="rmeter-plan" x=${used * scale + 1} y="14" width=${Math.max(2, planned * scale - 1)}
      height="5" rx="2.5" />`}
  </g>`;
}

function Rack({ rack, x, geo, snap, plan, sel }) {
  const { RACK_W, METER_W, UH } = geo;
  const height = rack.uTotal * UH;
  const slotX = x + GUTTER;
  const slotW = RACK_W - GUTTER - 10;
  const yOf = (uPos, uSize) => TOP + (rack.uTotal - (uPos + uSize - 1)) * UH;
  const now = snap.perf.racks[rack.id];
  const after = plan ? plan.after.perf.racks[rack.id] : now;
  const ports = portTotals(snap, rack.leafId);
  const usedW = rack.powerCapW - now.powerFreeW;

  const real = Object.values(snap.devices).filter((d) => d.rackId === rack.id && d.state !== 'stock');
  const ghosts = plan
    ? Object.values(plan.after.devices).filter((d) => d.rackId === rack.id && snap.devices[d.id].state === 'stock')
    : [];
  const selected = sel?.kind === 'rack' && sel.id === rack.id;
  const focusWl = sel?.kind === 'workload' ? snap.workloads[sel.id] : null;

  const block = (dev, ghost) => {
    const y = yOf(dev.uPos, dev.uSize);
    const h = dev.uSize * UH - 1.2;
    const thin = h < 12; // 1U 设备放不下状态文字：状态由虚线和斜纹表达，文字只留名字
    const fs = Math.max(7, Math.min(10.5, h * 0.86));
    const wl = Object.values(snap.workloads).find((w) => w.sources.includes(dev.id));
    const pending = !ghost && dev.owner && dev.state !== 'running';
    const name = dev.owner
      ? `${shortDev(dev)} · ${ghost ? '草案' : DEVICE_STATE_NAME[dev.state]}`
      : dev.name;
    return html`<g key=${dev.id} class=${cx('rdev', `kind-${dev.kind}`, ghost && 'is-ghost', pending && 'is-pending',
        `state-${dev.state}`, sel?.kind === 'device' && sel.id === dev.id && 'is-selected',
        focusWl && (focusWl.sources.includes(dev.id) || focusWl.dst === dev.id) && 'is-hl')}
      onClick=${(e) => { e.stopPropagation(); ghost ? openModal({ type: 'place' }) : select('device', dev.id); }}>
      <rect class="rdev-box" x=${slotX} y=${y} width=${slotW} height=${h} rx="1.6" />
      ${(ghost || pending || dev.state === 'maintenance') && html`<rect class="rdev-hatch" x=${slotX} y=${y} width=${slotW}
        height=${h} rx="1.6" fill="url(#hatch-room)" />`}
      ${wl && !ghost && html`<rect class=${cx('rdev-stripe', WL[wl.id].cls)} x=${slotX} y=${y} width="3.5" height=${h} />`}
      <text class="rdev-name" x=${slotX + slotW / 2} y=${y + h / 2 + fs * 0.36} font-size=${fs}
        text-anchor="middle">${thin && dev.owner ? shortDev(dev) : name}</text>
      ${dev.uSize > 6 && html`<text class="rdev-sub" x=${slotX + slotW / 2} y=${y + h / 2 + 19} text-anchor="middle">
        ${dev.uSize}U · ${fmtPower(dev.powerW)}</text>`}
      <title>${ghost ? `草案：${dev.name} 计划放在 U${dev.uPos}` : `${dev.name} · U${dev.uPos}${dev.uSize > 1 ? `–${dev.uPos + dev.uSize - 1}` : ''} · ${DEVICE_STATE_NAME[dev.state]}`}</title>
    </g>`;
  };

  const meters = [
    { label: '机位', used: rack.uTotal - now.uFree, planned: now.uFree - after.uFree, total: rack.uTotal, text: `空闲 ${after.uFree}U` },
    { label: '电力', used: usedW, planned: now.powerFreeW - after.powerFreeW, total: rack.powerCapW, text: `余量 ${fmtPower(after.powerFreeW)}` },
  ];
  if (rack.leafId) {
    meters.push(
      { label: '25G 接入口', used: ports.access - now.accessFree, planned: now.accessFree - after.accessFree, total: ports.access, text: `空闲 ${after.accessFree}` },
      { label: '100G 上联口', used: ports.uplink - now.uplinkFree, planned: now.uplinkFree - after.uplinkFree, total: ports.uplink, text: `空闲 ${after.uplinkFree}` },
    );
  }

  return html`<g class=${cx('rack', selected && 'is-selected')}>
    <g class="rack-head" onClick=${(e) => { e.stopPropagation(); select('rack', rack.id); }}>
      <rect class="rack-hit" x=${x} y="6" width=${RACK_W + METER_GAP + METER_W} height=${TOP - 14} rx="6" />
      <text class="rack-letter" x=${x + 4} y="36">${rack.label}</text>
      <text class="rack-name" x=${x + 32} y="26">${rack.name}</text>
      <text class="rack-sub" x=${x + 32} y="40">${rack.uTotal}U · ${fmtPower(rack.powerCapW)}${rack.leafId ? ` · ${snap.devices[rack.leafId].name}` : ''}</text>
    </g>
    <rect class="rack-frame" x=${x} y=${TOP - 5} width=${RACK_W} height=${height + 10} rx="5"
      onClick=${(e) => { e.stopPropagation(); select('rack', rack.id); }} />
    ${Array.from({ length: rack.uTotal }, (_, i) => i + 1).map((u) => html`<g key=${u}>
      <line class="rack-u" x1=${slotX} x2=${slotX + slotW} y1=${yOf(u, 1) + UH - 0.65} y2=${yOf(u, 1) + UH - 0.65} />
      ${(u === 1 || u % 5 === 0) && html`<text class="rack-unum" x=${slotX - 5} y=${yOf(u, 1) + UH - 2} text-anchor="end">${u}</text>`}
    </g>`)}
    ${real.map((d) => block(d, false))}
    ${ghosts.map((d) => block(d, true))}
    ${meters.map((m, i) => html`<${RackMeter} key=${m.label} x=${x + RACK_W + METER_GAP} y=${TOP + 2 + i * 38} w=${METER_W} ...${m} />`)}
  </g>`;
}

function RoomBar({ snap, plan }) {
  const stock = Object.values(snap.devices).filter((d) => d.state === 'stock');
  const planned = stock.filter((d) => plan && plan.after.devices[d.id].state !== 'stock');
  // 虚线和斜纹怎么读，只在画面上真有草案或施工中的设备时才说
  const hatched = planned.length > 0 || Object.values(snap.devices).some((d) => d.state === 'maintenance' ||
    (d.owner && d.state !== 'stock' && d.state !== 'running'));
  return html`<div class="legend">
    <span class="legend-title">库存</span>
    ${stock.length === 0 && html`<span class="legend-note">新服务器已全部领用</span>`}
    ${stock.map((d) => html`<span key=${d.id} class=${cx('chip', planned.includes(d) && 'is-ghost')}>
      ${shortDev(d)}${planned.includes(d) ? ' · 草案' : ''}</span>`)}
    ${stock.length > 0 && html`<button type="button" class="btn btn-ghost btn-sm" onClick=${() => openModal({ type: 'place' })}>
      <${Icon} name="edit" /><span>规划放置</span></button>`}
    ${hatched && html`<span class="legend-note">虚线 = 草案，尚未提交；斜纹 = 已提交，施工中</span>`}
  </div>`;
}

export function RoomView() {
  const snap = S.snap;
  const plan = S.plan;
  const racks = Object.values(snap.racks);
  const uMax = Math.max(...racks.map((r) => r.uTotal));
  // 每个机柜占一格：左边是立面，右边是这个机柜的余量
  const draw = (W, H) => {
    const cell = (W - 28) / racks.length;
    const METER_W = Math.max(84, Math.min(120, cell * 0.36));
    const RACK_W = Math.max(128, Math.min(210, cell - METER_W - METER_GAP - 26));
    const UH = Math.max(6, Math.min(13, (H - TOP - 18) / uMax));
    const geo = { RACK_W, METER_W, UH };
    const used = RACK_W + METER_GAP + METER_W;
    return html`
      <defs><${Hatch} id="hatch-room" /></defs>
      ${racks.map((rack, i) => html`<${Rack} key=${rack.id} rack=${rack} geo=${geo}
        x=${14 + i * cell + Math.max(0, (cell - used) / 2)} snap=${snap} plan=${plan} sel=${S.sel} />`)}`;
  };
  return html`<div class="view view-room">
    <${RoomBar} snap=${snap} plan=${plan} />
    <${PanZoom} minW=${MIN_W} minH=${MIN_H} label="机房立面" onBackground=${() => select(null)} draw=${draw} />
  </div>`;
}
