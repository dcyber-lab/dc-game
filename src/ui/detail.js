// 右侧详情面板：当前设备、端口、链路、业务、作业或目标的详情与相关操作（设计文档 5.1 / 5.3）。

import { html, cx } from './h.js';
import {
  S, level, select, openModal, draftPut, dispatch, runWhatIf, setView,
} from './store.js';
import {
  WL, WL_ORDER, Icon, Mark, SegBar, Meter, Button, WlDot, Fold, shortDev, pctText, STATUS_NAME,
} from './kit.js';
import { goalStates } from './chrome.js';
import {
  fmtT, fmtDuration, fmtRate, fmtRateLong, fmtData, fmtPower,
} from '../sim/format.js';
import { describePath } from '../sim/network.js';
import { resourceLabel } from '../sim/solve.js';
import { DEVICE_STATE_NAME, LINK_STATE_NAME, JOB_STATE_NAME } from '../sim/log.js';
import { comparePortId, isNetDev, zoneOfDevice } from '../sim/model.js';

const KIND_NAME = { spine: '核心交换机', leaf: '接入交换机', server: '服务器', storage: '存储', passive: '无源设备' };

function Section({ title, aside, children }) {
  return html`<section class="d-sec">
    ${title && html`<h3><span>${title}</span>${aside && html`<small>${aside}</small>`}</h3>`}
    ${children}
  </section>`;
}

function KV({ rows }) {
  return html`<dl class="kv">
    ${rows.filter(Boolean).map(([k, v]) => html`<div key=${k}><dt>${k}</dt><dd>${v}</dd></div>`)}
  </dl>`;
}

function Head({ kicker, title, mark, onClose = () => select(null) }) {
  return html`<header class="d-head">
    <div>
      <span class="d-kicker">${kicker}</span>
      <h2>${title}</h2>
    </div>
    ${mark}
    <button type="button" class="d-close" aria-label="关闭详情" onClick=${onClose}><${Icon} name="x" /></button>
  </header>`;
}

const deviceTone = (state) => (state === 'running' ? 'good' : state === 'maintenance' || state === 'fault' ? 'warn' : 'idle');

function WhatIfBlock({ wkey, ids, snap }) {
  const w = S.whatIf && S.whatIf.key === wkey && S.whatIf.rev === snap.rev ? S.whatIf : null;
  return html`<${Section} title="故障依赖">
    ${!w && html`<${Button} small icon="eye" onClick=${() => runWhatIf(wkey, ids)}>假设它失效，哪些业务受影响<//>`}
    ${w && (w.affected.length === 0
      ? html`<p class="d-note"><${Mark} tone="good">没有业务受影响<//> 其余路径和容量足以承载当前需求。</p>`
      : html`<ul class="d-list">
          ${w.affected.map((a) => html`<li key=${a.id}>
            <${WlDot} id=${a.id} /><span>${snap.workloads[a.id].name}</span>
            <${Mark} tone="bad">${a.down ? '中断' : `${fmtRate(a.beforeKbps)} → ${fmtRate(a.afterKbps)}`}<//>
            <small>${a.cause || '剩余容量不足'}</small>
          </li>`)}
        </ul>
        <p class="d-note">按完整依赖重新求解；尚未交付的业务按已上线计算。</p>`)}
  <//>`;
}

// —— 概览 ——

function Overview({ snap }) {
  const stock = Object.values(snap.devices).filter((d) => d.state === 'stock').length;
  const delivered = snap.workloads['wl-new'].active;
  return html`<div class="detail-body">
    <header class="d-head">
      <div><span class="d-kicker">当班概览</span><h2>${level.title}</h2></div>
    </header>
    <${Section} title="规划变更" aside="先进草案，预演后提交">
      <div class="d-group">
        <h4>交付新客户</h4>
        <div class="d-actions">
          <${Button} icon="plus" guide="act-place" onClick=${() => openModal({ type: 'place' })} disabled=${stock === 0}
            title=${stock === 0 ? '新服务器已全部领用' : ''}>放置服务器<//>
          <${Button} icon="plus" guide="act-netcfg" onClick=${() => openModal({ type: 'netcfg' })}>新客户网络配置<//>
          <${Button} icon="plus" guide="act-validate" onClick=${() => draftPut({ type: 'RunValidation', workloadId: 'wl-new' })}
            disabled=${delivered}>交付验证<//>
        </div>
      </div>
      <div class="d-group">
        <h4>维护与备份</h4>
        <div class="d-actions">
          <${Button} icon="plus" guide="act-maint" onClick=${() => openModal({ type: 'maint' })}>安排维护<//>
          <${Button} icon="plus" guide="act-rate" onClick=${() => openModal({ type: 'rate' })}>备份限速<//>
        </div>
      </div>
      <div class="d-group">
        <h4>扩容</h4>
        <div class="d-actions">
          <${Button} icon="plus" guide="act-link" onClick=${() => openModal({ type: 'link' })}>新增上联<//>
        </div>
      </div>
    <//>
    <${Section} title="业务">
      <ul class="d-list is-click">
        ${WL_ORDER.map((id) => {
          const wl = snap.workloads[id];
          const agg = snap.net.workloads[id];
          const state = !agg.active ? ['idle', '尚未交付'] : agg.done ? ['good', '已完成']
            : wl.kind === 'backup' ? ['idle', agg.demandKbps === 0 ? '已暂停' : '传输中']
              : agg.ok ? ['good', '达标'] : ['bad', `受影响 ${agg.ratioPct}%`];
          return html`<li key=${id} onClick=${() => select('workload', id)}>
            <${WlDot} id=${id} /><span>${wl.name}</span>
            <b class="num">${agg.active ? `${fmtRate(agg.rateKbps)} / ${fmtRate(agg.demandKbps)}` : '—'}</b>
            <${Mark} tone=${state[0]}>${state[1]}<//>
          </li>`;
        })}
      </ul>
    <//>
    <${Fold} cls="d-fold" title="机柜余量" aside="机位、电力和端口">
      <table class="d-table">
        <thead><tr><th>机柜</th><th>机位</th><th>电力</th><th>接入口</th><th>上联口</th></tr></thead>
        <tbody>
          ${Object.values(snap.racks).map((rack) => {
            const r = snap.perf.racks[rack.id];
            return html`<tr key=${rack.id} class="is-click" onClick=${() => { select('rack', rack.id); setView('room'); }}>
              <td>${rack.label}</td><td>${r.uFree}U</td><td>${fmtPower(r.powerFreeW)}</td>
              <td>${rack.leafId ? r.accessFree : '—'}</td><td>${rack.leafId ? r.uplinkFree : '—'}</td>
            </tr>`;
          })}
        </tbody>
      </table>
    <//>
    <p class="d-note">点场景里的设备、链路或业务，可以看它的详情。</p>
  </div>`;
}

// —— 设备 ——

function portGroups(snap, dev) {
  const ports = [...dev.ports].sort((a, b) => comparePortId(a.id, b.id));
  const rows = [];
  let i = 0;
  while (i < ports.length) {
    const port = ports[i];
    let j = i;
    if (port.role === 'access') {
      while (j + 1 < ports.length && ports[j + 1].role === 'access' && ports[j + 1].admin === port.admin &&
        JSON.stringify(ports[j + 1].use) === JSON.stringify(port.use)) j++;
    }
    rows.push({ port, name: j > i ? `${port.id}–${ports[j].id.replace(/\D+/g, '')}` : port.id, count: j - i + 1 });
    i = j + 1;
  }
  return rows;
}

function PortTable({ snap, dev }) {
  return html`<table class="d-table">
    <thead><tr><th>端口</th><th>对端</th><th>状态</th><th>发</th><th>收</th><th></th></tr></thead>
    <tbody>
      ${portGroups(snap, dev).map(({ port, name }) => {
        let peer = html`<span class="dim">空闲</span>`;
        let state = '—';
        let tx = '—';
        let rx = '—';
        let action = null;
        if (port.use?.kind === 'link') {
          const link = snap.links[port.use.id];
          const other = link.a.dev === dev.id ? link.b : link.a;
          const out = link.a.dev === dev.id ? 'ab' : 'ba';
          const view = snap.net.links[link.id];
          peer = html`<a role="button" tabindex="0" onClick=${() => select('link', link.id)}>${snap.devices[other.dev].name} ${other.port}</a>`;
          state = port.admin === 'down' ? '已关闭' : view.forwarding ? '可转发' : LINK_STATE_NAME[link.state];
          tx = fmtRate(view[out].loadKbps);
          rx = fmtRate(view[out === 'ab' ? 'ba' : 'ab'].loadKbps);
          const next = port.admin === 'up' ? 'down' : 'up';
          action = html`<button type="button" class="link-btn" title="加入草案；提交后立即生效"
            onClick=${() => draftPut({ type: 'SetInterface', deviceId: dev.id, portId: port.id, admin: next })}>
            ${next === 'down' ? '关闭' : '打开'}</button>`;
        } else if (port.use?.kind === 'device') {
          const peerDev = snap.devices[port.use.id];
          peer = html`<a role="button" tabindex="0" onClick=${() => select('device', peerDev.id)}>${shortDev(peerDev)}</a>`;
          state = DEVICE_STATE_NAME[peerDev.state];
          const nic = snap.net.res[`nic:${peerDev.id}`];
          rx = fmtRate(nic?.loadKbps ?? 0);
        }
        return html`<tr key=${name}><td class="mono">${name}</td><td>${peer}</td><td>${state}</td>
          <td class="num">${tx}</td><td class="num">${rx}</td><td>${action}</td></tr>`;
      })}
    </tbody>
  </table>`;
}

function RouteTable({ snap, dev }) {
  const rib = snap.net.ribs[dev.id] ?? [];
  if (rib.length === 0) return html`<p class="d-note">当前不参与转发，没有路由。</p>`;
  return html`<table class="d-table">
    <thead><tr><th>前缀</th><th>类型</th><th>下一跳</th></tr></thead>
    <tbody>
      ${rib.map((r) => html`<tr key=${r.cidr}>
        <td class="mono">${r.cidr}</td>
        <td>${r.kind === 'connected' ? '直连' : 'Fabric'}</td>
        <td>${r.kind === 'connected' ? '本地网关' : r.nextHops.map((n) => `${n.port}→${snap.devices[n.peer].name}`).join('，')}</td>
      </tr>`)}
    </tbody>
  </table>`;
}

function NicLoad({ snap, dev }) {
  const nic = snap.net.res[`nic:${dev.id}`];
  const parts = WL_ORDER.map((id) => ({ id, value: nic?.byWl[id] ?? 0, label: snap.workloads[id].name }));
  const load = nic?.loadKbps ?? 0;
  return html`<div class="d-load">
    <div class="d-load-head"><span>接入流量</span><b>${fmtRate(load)} / ${fmtRate(dev.nicKbps)}</b></div>
    <${SegBar} parts=${parts} total=${dev.nicKbps} title="接入流量构成" />
    ${dev.ingestKbps > 0 && html`
      <div class="d-load-head"><span>处理能力</span><b>${fmtRate(load)} / ${fmtRate(dev.ingestKbps)}</b></div>
      <${SegBar} parts=${parts} total=${dev.ingestKbps} title="处理能力占用" />`}
  </div>`;
}

function DeviceDetail({ snap, dev }) {
  const rack = dev.rackId ? snap.racks[dev.rackId] : null;
  const where = rack ? `${rack.name} · U${dev.uPos}${dev.uSize > 1 ? `–${dev.uPos + dev.uSize - 1}` : ''}` : '库存，待领用';
  const mark = html`<${Mark} tone=${deviceTone(dev.state)}>${DEVICE_STATE_NAME[dev.state]}<//>`;

  if (isNetDev(dev)) {
    const plan = level.maintenancePlans.find((p) => p.deviceId === dev.id);
    const maint = Object.values(snap.jobs).find((j) => j.kind === 'maintenance' && j.data.deviceId === dev.id && j.state !== 'cancelled' && j.state !== 'failed');
    const freeUplinks = dev.ports.filter((p) => p.role === 'uplink' && !p.use).length;
    return html`<div class="detail-body">
      <${Head} kicker=${KIND_NAME[dev.kind]} title=${dev.name} mark=${mark} />
      <${KV} rows=${[
        ['型号', dev.model],
        ['位置', where],
        ['空闲 100G 口', `${freeUplinks} 个`],
      ]} />
      ${(plan || freeUplinks > 0) && html`<div class="d-actions">
        ${plan && html`<${Button} icon="plus" guide="act-maint" disabled=${Boolean(maint)} onClick=${() => openModal({ type: 'maint' })}
          title=${maint ? `已有维护安排（${JOB_STATE_NAME[maint.state]}）` : ''}>安排维护<//>`}
        ${freeUplinks > 0 && snap.inventory.uplinkKits > 0 && html`<${Button} icon="plus" guide="act-link" onClick=${() => openModal({ type: 'link' })}>新增上联<//>`}
      </div>`}
      ${maint && html`<p class="d-note">维护：${JOB_STATE_NAME[maint.state]} · <a role="button" tabindex="0"
        onClick=${() => select('job', maint.id)}>查看作业</a></p>`}
      <${Section} title="端口"><${PortTable} snap=${snap} dev=${dev} /><//>
      <${Section} title="路由表" aside="已安装的前缀与下一跳"><${RouteTable} snap=${snap} dev=${dev} /><//>
      <${WhatIfBlock} wkey=${`dev:${dev.id}`} ids=${[dev.id]} snap=${snap} />
    </div>`;
  }

  const zone = zoneOfDevice(snap, dev);
  const wl = Object.values(snap.workloads).find((w) => w.sources.includes(dev.id));
  const served = Object.values(snap.workloads).filter((w) => w.dst === dev.id);
  const leaf = dev.attach ? snap.devices[dev.attach.leafId] : null;
  const ports = dev.attach ? dev.attach.ports : [];
  return html`<div class="detail-body">
    <${Head} kicker=${KIND_NAME[dev.kind]} title=${dev.name} mark=${mark} />
    <${KV} rows=${[
      ['型号', dev.model],
      ['位置', where],
      ['规格', `${dev.uSize}U · ${fmtPower(dev.powerW)}`],
      leaf && ['接入', html`<a role="button" tabindex="0" onClick=${() => select('device', leaf.id)}>${leaf.name}</a> ${ports.length > 1 ? `${ports[0]}–${ports[ports.length - 1].replace(/\D+/g, '')}` : ports[0]}`],
      ['地址', dev.ip ? html`<span class="mono">${dev.ip}</span>` : '尚未配置'],
      ['分区', zone ? snap.net.zones[zone].name : '—'],
      ['提供服务', dev.services.map((s) => snap.net.services[s].name).join('、') || '—'],
      dev.cost ? ['费用', `${dev.cost} 点`] : null,
    ]} />
    ${dev.state === 'stock' && html`<div class="d-actions">
      <${Button} icon="plus" guide="act-place" onClick=${() => openModal({ type: 'place' })}>规划放置<//></div>`}
    ${dev.state !== 'stock' && html`<${Section} title="流量"><${NicLoad} snap=${snap} dev=${dev} /><//>`}
    ${(wl || served.length > 0) && html`<${Section} title="相关业务">
      <ul class="d-list is-click">
        ${[...(wl ? [wl] : []), ...served].map((w) => html`<li key=${w.id} onClick=${() => select('workload', w.id)}>
          <${WlDot} id=${w.id} /><span>${w.name}</span><small>${w.dst === dev.id ? '写入这里' : '从这里发出'}</small>
        </li>`)}
      </ul>
    <//>`}
    ${dev.state !== 'stock' && html`<${WhatIfBlock} wkey=${`dev:${dev.id}`} ids=${[dev.id]} snap=${snap} />`}
  </div>`;
}

// —— 链路 ——

function Direction({ snap, link, dir }) {
  const view = snap.net.links[link.id][dir];
  const from = snap.devices[dir === 'ab' ? link.a.dev : link.b.dev].name;
  const to = snap.devices[dir === 'ab' ? link.b.dev : link.a.dev].name;
  const parts = WL_ORDER.map((id) => ({ id, value: view.byWl[id] ?? 0, label: snap.workloads[id].name }));
  const over = view.offeredKbps > view.capKbps;
  return html`<div class="d-dir">
    <div class="d-load-head"><span>${from} → ${to}</span>
      <b>${fmtRate(view.loadKbps)} / ${fmtRate(view.capKbps)} · ${pctText(view.loadKbps, view.capKbps)}</b></div>
    <${SegBar} parts=${parts} total=${view.capKbps} tall title=${`${from} 到 ${to} 的负载构成`} />
    ${over && html`<p class="d-alert"><${Mark} tone="bad">需求 ${fmtRate(view.offeredKbps)} 超过容量<//>
      各条流按需求比例缩放，实际只通过 ${fmtRate(view.loadKbps)}。</p>`}
    ${parts.some((p) => p.value > 0) && html`<ul class="d-legend">
      ${parts.filter((p) => p.value > 0).map((p) => html`<li key=${p.id}><${WlDot} id=${p.id} /><span>${p.label}</span><b class="num">${fmtRate(p.value)}</b></li>`)}
      <li class="dim"><span>${view.flows} 条流 · 累计 ${fmtData(link.bits[dir])}</span></li>
    </ul>`}
  </div>`;
}

function LinkDetail({ snap, link }) {
  const view = snap.net.links[link.id];
  const a = snap.devices[link.a.dev];
  const b = snap.devices[link.b.dev];
  const pa = a.ports.find((p) => p.id === link.a.port);
  const pb = b.ports.find((p) => p.id === link.b.port);
  const state = view.forwarding ? '可转发' : link.state === 'forwarding' ? '端口关闭' : LINK_STATE_NAME[link.state];
  const tone = view.forwarding ? 'good' : link.state === 'drained' ? 'warn' : 'idle';
  const job = link.createdBy ? snap.jobs[link.createdBy] : null;
  return html`<div class="detail-body">
    <${Head} kicker="链路" title=${`${a.name} ↔ ${b.name}`} mark=${html`<${Mark} tone=${tone}>${state}<//>`} />
    <${KV} rows=${[
      ['标识', html`<span class="mono">${link.id}</span>`],
      ['端口', html`<a role="button" tabindex="0" onClick=${() => select('device', a.id)}>${a.name}</a> ${link.a.port}${pa.admin === 'down' ? '（已关闭）' : ''} ↔ <a role="button" tabindex="0" onClick=${() => select('device', b.id)}>${b.name}</a> ${link.b.port}${pb.admin === 'down' ? '（已关闭）' : ''}`],
      ['容量', `${fmtRateLong(link.capKbps)}，两个方向各自独立`],
      ['互联地址', html`<span class="mono">${link.p2p}</span>`],
    ]} />
    ${!view.forwarding && html`<p class="d-note">
      ${link.state === 'planned' && '已规划，等待施工。'}
      ${link.state === 'cabled' && '已接线，尚未配置，不能转发。'}
      ${link.state === 'configured' && '已配置，正在验证；验证完成前不承载业务。'}
      ${link.state === 'drained' && '一端设备正在维护，这条链路退出承载。'}
      ${link.state === 'forwarding' && '有端口被关闭，这条链路不承载业务。'}
      ${job && html` <a role="button" tabindex="0" onClick=${() => select('job', job.id)}>查看施工作业</a>`}
    </p>`}
    <${Section} title="负载" aside="按业务拆分">
      <${Direction} snap=${snap} link=${link} dir="ab" />
      <${Direction} snap=${snap} link=${link} dir="ba" />
    <//>
    <div class="d-actions">
      ${[[a, pa], [b, pb]].map(([dev, port]) => html`<${Button} key=${dev.id} small
        onClick=${() => draftPut({ type: 'SetInterface', deviceId: dev.id, portId: port.id, admin: port.admin === 'up' ? 'down' : 'up' })}>
        ${port.admin === 'up' ? '关闭' : '打开'} ${dev.name} ${port.id}<//>`)}
    </div>
  </div>`;
}

// —— 机柜 ——

function RackDetail({ snap, rack }) {
  const now = snap.perf.racks[rack.id];
  const after = S.plan ? S.plan.after.perf.racks[rack.id] : now;
  const leaf = rack.leafId ? snap.devices[rack.leafId] : null;
  const count = { access: 0, uplink: 0 };
  if (leaf) for (const p of leaf.ports) count[p.role] += 1;
  const devices = Object.values(snap.devices).filter((d) => d.rackId === rack.id && d.state !== 'stock').sort((x, y) => y.uPos - x.uPos);
  const stock = Object.values(snap.devices).filter((d) => d.state === 'stock').length;
  const dst = snap.devices[snap.workloads['wl-new'].dst];
  const route = leaf ? S.game.routeFromLeaf(leaf.id, dst.ip) : null;
  return html`<div class="detail-body">
    <${Head} kicker="机柜" title=${rack.name} />
    <${Section} title="资源" aside=${S.plan ? '虚线部分为草案占用' : ''}>
      <${Meter} label="机位" used=${rack.uTotal - now.uFree} planned=${now.uFree - after.uFree} total=${rack.uTotal}
        value=${`空闲 ${after.uFree}U / ${rack.uTotal}U`} />
      <${Meter} label="电力" used=${rack.powerCapW - now.powerFreeW} planned=${now.powerFreeW - after.powerFreeW} total=${rack.powerCapW}
        value=${`余量 ${fmtPower(after.powerFreeW)} / ${fmtPower(rack.powerCapW)}`} />
      ${leaf && html`
        <${Meter} label="25G 接入口" used=${count.access - now.accessFree} planned=${now.accessFree - after.accessFree}
          total=${count.access} value=${`空闲 ${after.accessFree} / ${count.access}`} />
        <${Meter} label="100G 上联口" used=${count.uplink - now.uplinkFree} planned=${now.uplinkFree - after.uplinkFree}
          total=${count.uplink} value=${`空闲 ${after.uplinkFree} / ${count.uplink}`} />`}
    <//>
    ${leaf && html`<${Section} title="放在这里的新业务">
      <p class="d-note">
        ${route.kind === 'local' && `${dst.name}就在本柜：数据留在柜内，不占用任何上联。`}
        ${route.kind === 'fabric' && `去往${dst.name}要经 ${route.via.map((id) => snap.devices[id].name).join('、')}：占用本柜上联和存储所在机柜的上联。`}
        ${route.kind === 'none' && `目前没有去往${dst.name}的路由。`}
      </p>
      <div class="d-actions"><${Button} icon="plus" guide="act-place" disabled=${stock === 0} onClick=${() => openModal({ type: 'place', rackId: rack.id })}>规划放置<//></div>
    <//>`}
    <${Section} title="设备" aside="自上而下">
      <ul class="d-list is-click">
        ${devices.map((d) => html`<li key=${d.id} onClick=${() => select('device', d.id)}>
          <span class="mono dim">U${d.uPos}${d.uSize > 1 ? `–${d.uPos + d.uSize - 1}` : ''}</span><span>${d.name}</span>
          <small>${DEVICE_STATE_NAME[d.state]}</small>
        </li>`)}
      </ul>
    <//>
    <${WhatIfBlock} wkey=${`rack:${rack.id}`} ids=${devices.filter((d) => d.kind !== 'passive').map((d) => d.id)} snap=${snap} />
  </div>`;
}

// —— 业务 ——

function pathGroups(snap, wlId) {
  const groups = new Map();
  for (const flow of Object.values(snap.net.flows)) {
    if (flow.wl !== wlId) continue;
    let key;
    let full = '';
    if (!flow.active) key = '尚未激活';
    else if (!flow.reachable) key = `不可达：${flow.why.text}`;
    else {
      const names = [snap.devices[flow.hops[0].to].name];
      for (const h of flow.hops) {
        if (!h.linkId) continue;
        const parallel = Object.values(snap.links).filter((l) => l.a.dev === snap.links[h.linkId].a.dev && l.b.dev === snap.links[h.linkId].b.dev).length > 1;
        names.push(`${parallel ? `(${h.port}) ` : ''}${snap.devices[h.to].name}`);
      }
      key = names.join(' → ');
      full = describePath(snap, flow.hops);
    }
    const g = groups.get(key) ?? { key, full, count: 0, rate: 0, demand: 0 };
    g.count++;
    g.rate += flow.rateKbps;
    g.demand += flow.demandKbps;
    groups.set(key, g);
  }
  return [...groups.values()];
}

function BackupBlock({ snap, wl }) {
  const job = snap.jobs[wl.jobId];
  const agg = snap.net.workloads[wl.id];
  const done = job.totalBits - job.remainingBits;
  const eta = job.state === 'running' && agg.rateKbps > 0 ? snap.timeMs + Math.ceil(job.remainingBits / agg.rateKbps) : null;
  const deadline = snap.objectives.backup.deadlineMs;
  return html`<${Section} title="传输进度">
    <${Meter} label="已传" used=${done} total=${job.totalBits} value=${`${fmtData(done)} / ${fmtData(job.totalBits)}`} />
    <${KV} rows=${[
      ['限速', job.limitKbps === 0 ? '0（已暂停）' : fmtRateLong(job.limitKbps)],
      ['实际速率', fmtRateLong(agg.rateKbps)],
      ['期限', fmtT(deadline)],
      job.state === 'done' ? ['完成时间', fmtT(job.finishedAtMs)]
        : ['按当前速率', eta === null ? '没有在传输' : html`${fmtT(eta)} 传完 ${eta > deadline ? html`<${Mark} tone="warn">晚于期限<//>` : ''}`],
    ]} />
    ${job.state === 'running' && html`<div class="d-actions">
      <${Button} icon="edit" guide="act-rate" onClick=${() => openModal({ type: 'rate' })}>调整限速<//></div>
      <p class="d-note">“按当前速率”只是把剩余量除以现在的速率；之后的限速和路径变化请用预演评估。</p>`}
  <//>`;
}

function WorkloadDetail({ snap, wl }) {
  const agg = snap.net.workloads[wl.id];
  const impact = snap.objectives.impact.workloads[wl.id];
  const dst = snap.devices[wl.dst];
  let mark;
  if (!agg.active) mark = html`<${Mark} tone="idle">尚未交付<//>`;
  else if (agg.done) mark = html`<${Mark} tone="good">已完成<//>`;
  else if (wl.kind === 'backup') mark = html`<${Mark} tone="idle">${agg.demandKbps === 0 ? '已暂停' : '传输中'}<//>`;
  else mark = agg.ok ? html`<${Mark} tone="good">达标<//>` : html`<${Mark} tone="bad">受影响 ${agg.ratioPct}%<//>`;
  const sources = wl.sources.map((id) => snap.devices[id]);
  const planned = snap.flows.filter((f) => f.wl === wl.id).reduce((n, f) => n + (f.demandKbps ?? 0), 0);
  const groups = pathGroups(snap, wl.id);
  const lastCheck = [...snap.validations].reverse().find((v) => v.workloadId === wl.id);

  return html`<div class="detail-body">
    <${Head} kicker="业务" title=${html`<${WlDot} id=${wl.id} /> ${wl.name}`} mark=${mark} />
    <${KV} rows=${[
      ['需求', agg.active ? fmtRateLong(agg.demandKbps) : `上线后 ${fmtRateLong(planned)}`],
      ['实际', agg.active ? fmtRateLong(agg.rateKbps) : '—'],
      ['写入', html`<a role="button" tabindex="0" onClick=${() => select('device', dst.id)}>${dst.name}</a> 的${snap.net.services[wl.service].name}`],
      ['部署', sources.length > 1
        ? sources.map((d) => html`<a key=${d.id} role="button" tabindex="0" onClick=${() => select('device', d.id)}>${shortDev(d)}</a> `)
        : html`<a role="button" tabindex="0" onClick=${() => select('device', sources[0].id)}>${sources[0].name}</a>`],
    ]} />
    ${agg.active && !agg.ok && wl.kind !== 'backup' && html`<p class="d-alert"><${Mark} tone="bad">低于需求的 ${level.rules.okRatioPct}%<//> ${agg.cause}</p>`}
    ${agg.active && agg.bottlenecks.length > 0 && wl.kind === 'backup' && html`<p class="d-note">受限于 ${agg.bottlenecks.map((r) => resourceLabel(snap, r)).join('；')}</p>`}
    ${wl.kind === 'backup' && html`<${BackupBlock} snap=${snap} wl=${wl} />`}
    ${impact && html`<${Section} title="受影响时间" aside=${`上限 ${fmtDuration(snap.objectives.impact.limitMs)}`}>
      <${Meter} label="累计" used=${Math.min(impact.ms, snap.objectives.impact.limitMs)} total=${snap.objectives.impact.limitMs}
        value=${fmtDuration(impact.ms)} full=${impact.ms > snap.objectives.impact.limitMs} />
      ${impact.intervals.length > 0 && html`<ul class="d-list">
        ${impact.intervals.map((it, i) => html`<li key=${i}><span class="mono">${fmtT(it.t0)}–${fmtT(it.t1)}</span>
          <span>实际 ${it.ratioPct}%</span><small>${it.cause}</small></li>`)}
      </ul>`}
    <//>`}
    ${wl.zoneId && html`<${Section} title="交付条件" aside=${lastCheck ? `最近一次验证 ${fmtT(lastCheck.t)}` : '尚未验证，以下为当前状态'}>
      <ul class="d-checks">
        ${(lastCheck ? lastCheck.checks : snap.net.access.map((r) => ({ id: r.id, name: `${r.kind === 'allow' ? '允许' : '禁止'}：${r.label}`, ok: r.ok, text: r.summary })))
          .map((c) => html`<li key=${c.id} class=${c.ok ? 'is-ok' : 'is-bad'}>
            <${Icon} name=${c.ok ? 'check' : 'x'} size=${12} /><div><b>${c.name}</b><small>${c.text}</small></div></li>`)}
      </ul>
      ${!agg.active && html`<div class="d-actions">
        <${Button} icon="plus" guide="act-place" onClick=${() => openModal({ type: 'place' })}>放置服务器<//>
        <${Button} icon="plus" guide="act-netcfg" onClick=${() => openModal({ type: 'netcfg' })}>网络配置<//>
        <${Button} icon="plus" guide="act-validate" onClick=${() => draftPut({ type: 'RunValidation', workloadId: wl.id })}>交付验证<//>
      </div>`}
    <//>`}
    <${Section} title="路径分布" aside=${`${agg.flows} 条流，逐流散列选路`}>
      <table class="d-table">
        <thead><tr><th>路径</th><th>流</th><th>实际</th></tr></thead>
        <tbody>
          ${groups.map((g) => html`<tr key=${g.key} title=${g.full}><td>${g.key}</td><td class="num">${g.count}</td>
            <td class="num">${fmtRate(g.rate)}</td></tr>`)}
        </tbody>
      </table>
    <//>
  </div>`;
}

// —— 作业 ——

function JobDetail({ snap, job }) {
  const total = job.phases.reduce((n, p) => n + p.ms, 0);
  const predicted = S.forecast?.jobs[job.id];
  const tone = job.state === 'done' ? 'good' : job.state === 'failed' ? 'bad' : job.state === 'cancelled' ? 'warn' : 'idle';
  const start = job.startedAtMs ?? predicted?.startedAtMs ?? job.startAtMs;
  const end = job.finishedAtMs ?? (start !== null && start !== undefined ? start + total : null);
  return html`<div class="detail-body">
    <${Head} kicker="作业" title=${job.title} mark=${html`<${Mark} tone=${tone}>${JOB_STATE_NAME[job.state]}<//>`} />
    <${KV} rows=${[
      ['编号', html`<span class="mono">${job.id}</span>`],
      ['提交时间', fmtT(job.createdAtMs)],
      ['工期', fmtDuration(total)],
      [job.startedAtMs === null ? '预计开始' : '开始', start === null || start === undefined ? '条件满足后' : fmtT(start)],
      [job.finishedAtMs === null ? '预计结束' : '结束', end === null ? '—' : fmtT(end)],
      ['占用施工队', job.needsCrew ? '是，同一时间只能进行一项施工' : '否'],
      job.dependsOn.length ? ['前置作业', job.dependsOn.map((id) => html`<a key=${id} role="button" tabindex="0" onClick=${() => select('job', id)}>${snap.jobs[id]?.title ?? id} </a>`)] : null,
      job.note ? ['说明', job.note] : null,
    ]} />
    ${job.phases.length > 1 && html`<${Section} title="阶段">
      <ol class="d-phases">
        ${job.phases.map((p, i) => {
          const st = job.state === 'done' || (job.state === 'running' && i < job.phase) ? 'done' : job.state === 'running' && i === job.phase ? 'now' : 'todo';
          return html`<li key=${p.id} class=${`is-${st}`}><span>${p.name}</span><small>${fmtDuration(p.ms)}${st === 'now' ? ` · ${fmtT(job.phaseEndsAtMs)} 结束` : ''}</small></li>`;
        })}
      </ol>
    <//>`}
    ${job.result && html`<${Section} title="验证结果">
      <ul class="d-checks">
        ${job.result.checks.map((c) => html`<li key=${c.id} class=${c.ok ? 'is-ok' : 'is-bad'}>
          <${Icon} name=${c.ok ? 'check' : 'x'} size=${12} /><div><b>${c.name}</b><small>${c.text}</small></div></li>`)}
      </ul>
    <//>`}
    ${job.state === 'waiting' && job.cancellable && html`<div class="d-actions">
      <${Button} icon="trash" onClick=${() => { dispatch({ type: 'CancelJob', jobId: job.id }); }}>取消并释放预留<//></div>
      <p class="d-note">尚未开始的作业可以取消；依赖它的作业会一并取消。</p>`}
    ${job.state === 'running' && html`<p class="d-note">作业已经开始，不能撤销；已发生的费用和影响会保留。</p>`}
  </div>`;
}

// —— 目标 ——

function ObjectiveDetail({ snap, id }) {
  const goal = goalStates(snap).find((g) => g.id === id);
  const o = snap.objectives;
  const mark = html`<${Mark} tone=${goal.tone}>${goal.tone === 'good' ? '已达成' : goal.tone === 'bad' ? '未达成'
    : goal.tone === 'warn' ? '注意' : goal.hold ? '目前成立' : '进行中'}<//>`;
  let body;
  if (id === 'delivery') {
    const servers = snap.workloads['wl-new'].sources.map((s) => snap.devices[s]);
    const placed = servers.filter((d) => d.state !== 'stock').length;
    const running = servers.filter((d) => d.state === 'running').length;
    const last = snap.validations[snap.validations.length - 1];
    body = html`
      <p class="d-note">在 ${fmtT(o.delivery.deadlineMs)} 或之前，四台服务器完成安装、启动、网络配置，并通过交付验证。验证通过的那一刻业务正式激活；恰好在期限完成算按期。</p>
      <ul class="d-checks">
        <li class=${placed === servers.length ? 'is-ok' : 'is-todo'}><${Icon} name=${placed === servers.length ? 'check' : 'dot'} size=${12} />
          <div><b>放置与安装</b><small>已领用 ${placed} / ${servers.length} 台</small></div></li>
        <li class=${running === servers.length ? 'is-ok' : 'is-todo'}><${Icon} name=${running === servers.length ? 'check' : 'dot'} size=${12} />
          <div><b>启动与网络配置</b><small>${running} / ${servers.length} 台已获得地址并运行</small></div></li>
        <li class=${o.delivery.atMs !== null ? 'is-ok' : last && !last.passed ? 'is-bad' : 'is-todo'}>
          <${Icon} name=${o.delivery.atMs !== null ? 'check' : last && !last.passed ? 'x' : 'dot'} size=${12} />
          <div><b>交付验证</b><small>${o.delivery.atMs !== null ? `${fmtT(o.delivery.atMs)} 通过并激活` : last ? `${fmtT(last.t)} 未通过，见验证记录` : '尚未进行'}</small></div></li>
      </ul>
      <div class="d-actions"><${Button} onClick=${() => select('workload', 'wl-new')}>查看新客户业务<//></div>`;
  } else if (id === 'maintenance') {
    const m = o.maintenance;
    const job = Object.values(snap.jobs).find((j) => j.kind === 'maintenance');
    body = html`
      <p class="d-note">${snap.devices[m.deviceId].name} 的维护约定 ${fmtT(m.windowStartMs)} 开始、${fmtT(m.windowEndMs)} 结束，期间它完全退出承载。
        维护由你提交的作业驱动，场景不会代为执行；可以提前提交，到点自动开始。晚于窗口开始会被记为未按期。</p>
      <${KV} rows=${[
        ['实际开始', m.startedAtMs === null ? '—' : fmtT(m.startedAtMs)],
        ['实际结束', m.endedAtMs === null ? '—' : fmtT(m.endedAtMs)],
        m.note ? ['说明', m.note] : null,
      ]} />
      <div class="d-actions">
        ${job ? html`<${Button} onClick=${() => select('job', job.id)}>查看维护作业<//>` : html`<${Button} icon="plus" guide="act-maint" onClick=${() => openModal({ type: 'maint' })}>安排维护<//>`}
        <${Button} onClick=${() => select('device', m.deviceId)}>查看 ${snap.devices[m.deviceId].name}<//>
      </div>`;
  } else if (id === 'backup') {
    body = html`
      <p class="d-note">在 ${fmtT(o.backup.deadlineMs)} 或之前传完全部备份数据。备份按实际分配到的速率累计，不是按限速值。</p>
      <${BackupBlock} snap=${snap} wl=${snap.workloads['wl-backup']} />`;
  } else if (id === 'impact') {
    body = html`
      <p class="d-note">在线业务的实际速率不低于需求的 ${level.rules.okRatioPct}% 视为达标。每项业务累计受影响时间不得超过 ${fmtDuration(o.impact.limitMs)}。
        备份不计入此项。</p>
      <ul class="d-list is-click">
        ${Object.entries(o.impact.workloads).map(([wlId, rec]) => html`<li key=${wlId} onClick=${() => select('workload', wlId)}>
          <${WlDot} id=${wlId} /><span>${snap.workloads[wlId].name}</span><b class="num">${fmtDuration(rec.ms)}</b>
          <${Mark} tone=${rec.ms > o.impact.limitMs ? 'bad' : rec.impacted ? 'warn' : 'good'}>${rec.ms > o.impact.limitMs ? '超限' : rec.impacted ? '正在受影响' : '在上限内'}<//>
        </li>`)}
      </ul>`;
  } else {
    body = html`
      <p class="d-note">新客户只能访问指定的共享存储服务，不能访问原有客户业务网络和管理网络；管理网络可以访问新客户的运维服务。
        拓扑连通不等于可达：一条连接要端点就绪、策略允许、去程和回程路由都存在才算成立。交付后持续检查。</p>
      <ul class="d-checks">
        ${snap.net.access.map((r) => html`<li key=${r.id} class=${r.ok ? 'is-ok' : 'is-bad'}>
          <${Icon} name=${r.ok ? 'check' : 'x'} size=${12} />
          <div><b>${r.kind === 'allow' ? '允许' : '禁止'}：${r.label}</b><small>${r.summary}</small></div></li>`)}
      </ul>
      ${o.access.exposures.length > 0 && html`<${Section} title="隔离被破坏的时段">
        <ul class="d-list">${o.access.exposures.map((e, i) => html`<li key=${i}><span class="mono">${fmtT(e.t0)}–${fmtT(e.t1)}</span><small>${e.label}：${e.text}</small></li>`)}</ul>
      <//>`}
      ${o.access.note && html`<p class="d-alert">${o.access.note}</p>`}`;
  }
  return html`<div class="detail-body">
    <${Head} kicker="目标" title=${goal.label} mark=${mark} />
    <p class="d-state">${STATUS_NAME[o[id].status]} · ${goal.text}</p>
    ${body}
  </div>`;
}

export function Detail() {
  const snap = S.snap;
  const sel = S.sel;
  let content = null;
  if (sel?.kind === 'device' && snap.devices[sel.id]) content = html`<${DeviceDetail} snap=${snap} dev=${snap.devices[sel.id]} />`;
  else if (sel?.kind === 'link' && snap.links[sel.id]) content = html`<${LinkDetail} snap=${snap} link=${snap.links[sel.id]} />`;
  else if (sel?.kind === 'rack' && snap.racks[sel.id]) content = html`<${RackDetail} snap=${snap} rack=${snap.racks[sel.id]} />`;
  else if (sel?.kind === 'workload' && snap.workloads[sel.id]) content = html`<${WorkloadDetail} snap=${snap} wl=${snap.workloads[sel.id]} />`;
  else if (sel?.kind === 'job' && snap.jobs[sel.id]) content = html`<${JobDetail} snap=${snap} job=${snap.jobs[sel.id]} />`;
  else if (sel?.kind === 'objective') content = html`<${ObjectiveDetail} snap=${snap} id=${sel.id} />`;
  else content = html`<${Overview} snap=${snap} />`;
  return html`<aside class="detail" aria-label="详情">${content}</aside>`;
}
