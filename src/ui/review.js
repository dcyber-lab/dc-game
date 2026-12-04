// 预演报告与结算复盘（设计文档 5.5 / 9.1 / 9.2）。
//
// 两者读的是同一种东西：内核的快照。预演读“世界副本推演到结束”的快照，复盘读正式世界的快照。
// 这里不保存任何方案名或预设结论，所有数字都从快照里的记录、目标和日志取出。

import { html, cx, Component } from './h.js';
import {
  S, level, closeModal, runPreview, previewStale, commitDraft, newGame, loadCheckpoint,
} from './store.js';
import {
  WL, WL_ORDER, Icon, Mark, Button, WlDot, Fold, STATUS_NAME, STATUS_TONE,
} from './kit.js';
import { goalStates } from './chrome.js';
import { Shell } from './shell.js';
import { guideTip } from './guide.js';
import {
  fmtT, fmtDuration, fmtRate, fmtData, fmtPower,
} from '../sim/format.js';
import { describeCommand } from '../sim/commands.js';

// —— 记录的读取 ——

/** 事件边界之间的流量记录（每段内所有速率都是常数）。 */
function recordSegments(snap) {
  const segs = [...snap.record.segments];
  const open = snap.record.open;
  if (open && open.t1 > open.t0) segs.push(open);
  return segs;
}

function segAt(segs, t) {
  for (const s of segs) if (t >= s.t0 && t < s.t1) return s;
  const last = segs[segs.length - 1];
  return last && t >= last.t1 ? last : null;
}

const NICE = [5, 10, 20, 25, 40, 50, 60, 80, 100, 125, 150, 200, 250, 300, 400].map((g) => g * 1e6);
const niceMax = (kbps) => NICE.find((n) => n >= kbps) ?? Math.ceil(kbps / 1e8) * 1e8;

/** 把相邻的时间段合并。 */
function mergeSpans(spans) {
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && last.t1 === s.t0) last.t1 = s.t1;
    else out.push({ ...s });
  }
  return out;
}

function chartData(snap) {
  const segs = recordSegments(snap);
  const tEnd = level.durationMs;
  const m = snap.objectives.maintenance;
  const maint = m.startedAtMs === null ? [] : [{ kind: 'maint', t0: m.startedAtMs, t1: m.endedAtMs ?? tEnd }];

  const workloads = WL_ORDER.map((id) => {
    const steps = segs.map((s) => ({ t0: s.t0, t1: s.t1, v: { demand: s.wl[id]?.[0] ?? 0, rate: s.wl[id]?.[1] ?? 0 }, ok: s.wl[id]?.[2] ?? -1 }));
    const peak = Math.max(0, ...steps.map((s) => Math.max(s.v.demand, s.v.rate)));
    const impact = snap.objectives.impact.workloads[id];
    const wl = snap.workloads[id];
    let aside;
    if (impact) aside = impact.ms > 0 ? `受影响 ${fmtDuration(impact.ms)}` : wl.activatedAtMs === null ? '没有上线' : '全程达标';
    else {
      const job = snap.jobs[wl.jobId];
      aside = job.finishedAtMs !== null ? `${fmtT(job.finishedAtMs)} 传完` : `还剩 ${fmtData(job.remainingBits)}`;
    }
    return {
      key: id, id, title: wl.name, aside, cls: WL[id].cls, steps, yMax: niceMax(Math.max(peak, 1e6)),
      bands: [...maint, ...(impact?.intervals ?? []).map((it) => ({ kind: 'impact', t0: it.t0, t1: it.t1 }))],
    };
  });

  const links = [];
  for (const [dir, li, oi] of [['ab', 0, 2], ['ba', 1, 3]]) {
    for (const link of Object.values(snap.links)) {
      const steps = segs.map((s) => ({ t0: s.t0, t1: s.t1, v: { load: s.links[link.id]?.[li] ?? 0, offered: s.links[link.id]?.[oi] ?? 0 } }));
      const peakLoad = Math.max(0, ...steps.map((s) => s.v.load));
      const peakOffered = Math.max(0, ...steps.map((s) => s.v.offered));
      if (peakOffered === 0) continue;
      const from = snap.devices[dir === 'ab' ? link.a.dev : link.b.dev];
      const to = snap.devices[dir === 'ab' ? link.b.dev : link.a.dev];
      const over = mergeSpans(steps.filter((s) => s.v.offered > link.capKbps).map((s) => ({ kind: 'impact', t0: s.t0, t1: s.t1 })));
      links.push({
        key: `${link.id}:${dir}`, linkId: link.id, title: `${from.name} → ${to.name}`,
        aside: `${link.id} · 峰值 ${Math.round((peakLoad * 1000) / link.capKbps) / 10}%`,
        steps, cap: link.capKbps, yMax: niceMax(Math.max(link.capKbps, peakOffered)), bands: [...maint, ...over],
        overMs: over.reduce((n, s) => n + s.t1 - s.t0, 0),
      });
    }
  }
  return { segs, tEnd, workloads, links };
}

// —— 图表 ——

const PW = 320;
const PH = 128;
const PM = { l: 38, r: 8, t: 12, b: 20 };
const PLOT_W = PW - PM.l - PM.r;
const PLOT_H = PH - PM.t - PM.b;

/** 一个小面板：阶梯线（速率在事件之间不变），共用同一条时间轴。 */
function Panel({ panel, tEnd, series, hoverT, onHover }) {
  const { steps, yMax } = panel;
  const x = (t) => PM.l + (t / tEnd) * PLOT_W;
  const y = (v) => PM.t + PLOT_H - (Math.min(v, yMax) / yMax) * PLOT_H;
  const f = (n) => Number(n.toFixed(1));
  const line = (key) => {
    let d = '';
    let prev = null;
    for (const s of steps) {
      const v = s.v[key];
      if (prev === null || s.t0 !== prev.t1) d += `M${f(x(s.t0))} ${f(y(v))}`;
      else if (v !== prev.v) d += `V${f(y(v))}`;
      d += `H${f(x(s.t1))}`;
      prev = { t1: s.t1, v };
    }
    return d;
  };
  const area = (key) => (steps.length ? `${line(key)}V${f(y(0))}H${f(x(steps[0].t0))}Z` : '');
  const move = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * PW;
    onHover(Math.max(0, Math.min(1, (px - PM.l) / PLOT_W)) * tEnd, e.clientX, e.clientY, panel.key);
  };
  const at = hoverT === null ? null : segAt(steps, hoverT);

  return html`<figure class="panel">
    <figcaption><b>${panel.id && html`<${WlDot} id=${panel.id} />`}${panel.title}</b><span>${panel.aside}</span></figcaption>
    <svg viewBox=${`0 0 ${PW} ${PH}`} role="img" aria-label=${`${panel.title}：${panel.aside}`}
      onPointerMove=${move} onPointerLeave=${() => onHover(null)}>
      ${[0, yMax / 2, yMax].map((v) => html`<g key=${v}>
        <line class=${cx('c-grid', v === 0 && 'is-base')} x1=${PM.l} x2=${PW - PM.r} y1=${y(v)} y2=${y(v)} />
        <text class="c-tick" x=${PM.l - 5} y=${y(v) + 3} text-anchor="end">${fmtRate(v)}</text>
      </g>`)}
      ${Array.from({ length: Math.floor(tEnd / 600000) + 1 }, (_, i) => i * 600000).map((t) => html`<text key=${t} class="c-tick"
        x=${x(t)} y=${PH - 6} text-anchor=${t === 0 ? 'start' : t === tEnd ? 'end' : 'middle'}>T${t / 60000}</text>`)}
      ${panel.bands.map((b, i) => (b.kind === 'maint'
        ? html`<rect key=${i} class="c-maint" x=${x(b.t0)} y=${PM.t} width=${x(b.t1) - x(b.t0)} height=${PLOT_H} />`
        : html`<g key=${i} class="c-impact">
            <rect x=${x(b.t0)} y=${PM.t} width=${Math.max(2.5, x(b.t1) - x(b.t0))} height=${PLOT_H} />
            <path d=${`M${f(x(b.t0) - 4)} ${PM.t - 9}h8l-4 7z`} />
          </g>`))}
      ${panel.cap && html`<line class="c-cap" x1=${PM.l} x2=${PW - PM.r} y1=${y(panel.cap)} y2=${y(panel.cap)} />`}
      ${series.filter((s) => s.area).map((s) => html`<path key=${`a${s.key}`} class=${cx('c-area', s.cls ?? panel.cls)} d=${area(s.key)} />`)}
      ${[...series.filter((s) => s.dash), ...series.filter((s) => !s.dash)].map((s) => html`<path key=${s.key}
        class=${cx('c-line', s.dash && 'is-dash', s.cls ?? panel.cls)} d=${line(s.key)} />`)}
      ${at && html`<g class="c-cross">
        <line x1=${x(hoverT)} x2=${x(hoverT)} y1=${PM.t} y2=${PM.t + PLOT_H} />
        ${series.filter((s) => !s.dash).map((s) => html`<circle key=${s.key} class=${s.cls ?? panel.cls} cx=${x(hoverT)} cy=${y(at.v[s.key])} r="3.5" />`)}
      </g>`}
    </svg>
  </figure>`;
}

const WL_SERIES = [{ key: 'rate', area: true }, { key: 'demand', dash: true, cls: 'ink' }];
const LINK_SERIES = [{ key: 'load', area: true, cls: 'ink' }, { key: 'offered', dash: true, cls: 'ink' }];

/** 两组小面板：业务的实际速率与需求、链路的负载与容量。所有面板共用一条十字线。 */
class Charts extends Component {
  constructor() {
    super();
    this.state = { t: null, x: 0, y: 0, group: null };
  }

  hover = (group) => (t, x, y) => {
    if (t === null) this.setState({ t: null });
    else this.setState({ t, x, y, group });
  };

  tip(data) {
    const { t, x, y, group } = this.state;
    if (t === null) return null;
    const left = x > window.innerWidth - 300 ? x - 276 : x + 16;
    const top = y > window.innerHeight - 220 ? y - 180 : y + 16;
    return html`<div class="chart-tip" style=${{ left: `${left}px`, top: `${top}px` }} role="status">
      <b class="mono">${fmtT(Math.floor(t / 1000) * 1000)}</b>
      <ul>
        ${group === 'wl' && data.workloads.map((p) => {
          const s = segAt(p.steps, t);
          if (!s) return null;
          return html`<li key=${p.key}><${WlDot} id=${p.id} /><span>${p.title}</span>
            <b class="num">${s.ok === -1 ? '未上线' : `${fmtRate(s.v.rate)} / ${fmtRate(s.v.demand)}`}</b>
            ${s.ok === 0 && p.id !== 'wl-backup' && html`<${Mark} tone="bad">受影响<//>`}</li>`;
        })}
        ${group === 'link' && data.links.map((p) => {
          const s = segAt(p.steps, t);
          if (!s) return null;
          return html`<li key=${p.key}><span>${p.title}<small class="mono"> ${p.linkId}</small></span>
            <b class="num">${fmtRate(s.v.load)} / ${fmtRate(p.cap)}</b>
            ${s.v.offered > p.cap && html`<${Mark} tone="bad">需求 ${fmtRate(s.v.offered)}<//>`}</li>`;
        })}
      </ul>
      <small>${group === 'wl' ? '实际 / 需求' : '负载 / 容量'}</small>
    </div>`;
  }

  render({ snap }) {
    const data = chartData(snap);
    const { t } = this.state;
    const span = (s) => `${fmtT(s.t0)}–${fmtT(s.t1)}`;
    return html`<div class="charts">
      <section class="chart-group">
        <header>
          <h4>业务：实际速率与需求</h4>
          <div class="chart-legend">
            <span><i class="key key-area"></i>实际速率</span>
            <span><i class="key key-dash"></i>需求（备份为限速值）</span>
            <span><i class="key key-impact"></i>受影响时段</span>
            <span><i class="key key-maint"></i>维护区间</span>
          </div>
        </header>
        <div class="panels">
          ${data.workloads.map((p) => html`<${Panel} key=${p.key} panel=${p} tEnd=${data.tEnd} series=${WL_SERIES}
            hoverT=${t} onHover=${this.hover('wl')} />`)}
        </div>
        <details class="chart-table">
          <summary>查看数据表</summary>
          <table class="d-table">
            <thead><tr><th>时间段</th>${data.workloads.map((p) => html`<th key=${p.key} class="num">${p.title}（实际 / 需求）</th>`)}<th class="num">改道的流</th></tr></thead>
            <tbody>
              ${data.segs.map((s, i) => html`<tr key=${i}>
                <td class="mono">${span(s)}</td>
                ${data.workloads.map((p) => html`<td key=${p.key} class="num">
                  ${p.steps[i].ok === -1 ? '未上线' : `${fmtRate(p.steps[i].v.rate)} / ${fmtRate(p.steps[i].v.demand)}`}
                  ${p.steps[i].ok === 0 && p.id !== 'wl-backup' ? ' ⚠' : ''}</td>`)}
                <td class="num">${s.rerouted || '—'}</td>
              </tr>`)}
            </tbody>
          </table>
        </details>
      </section>

      <section class="chart-group">
        <header>
          <h4>链路：负载与容量</h4>
          <div class="chart-legend">
            <span><i class="key key-line"></i>实际负载</span>
            <span><i class="key key-dash"></i>需求（超过容量时被按比例缩放）</span>
            <span><i class="key key-cap"></i>容量</span>
            <span><i class="key key-impact"></i>需求超过容量</span>
          </div>
        </header>
        ${data.links.length === 0
          ? html`<p class="d-note">没有链路承载过流量。</p>`
          : html`<div class="panels">
              ${data.links.map((p) => html`<${Panel} key=${p.key} panel=${p} tEnd=${data.tEnd} series=${LINK_SERIES}
                hoverT=${t} onHover=${this.hover('link')} />`)}
            </div>
            <details class="chart-table">
              <summary>查看数据表</summary>
              <table class="d-table">
                <thead><tr><th>时间段</th>${data.links.map((p) => html`<th key=${p.key} class="num">${p.title}<small class="mono"> ${p.linkId}</small></th>`)}</tr></thead>
                <tbody>
                  ${data.segs.map((s, i) => html`<tr key=${i}>
                    <td class="mono">${span(s)}</td>
                    ${data.links.map((p) => html`<td key=${p.key} class="num">${fmtRate(p.steps[i].v.load)}${p.steps[i].v.offered > p.cap ? `（需求 ${fmtRate(p.steps[i].v.offered)}）⚠` : ''}</td>`)}
                  </tr>`)}
                </tbody>
              </table>
            </details>`}
      </section>
      ${this.tip(data)}
    </div>`;
  }
}

// —— 报告的各个部分 ——

/** 每项交付条件：状态、一句话结果、证据。 */
function objectiveRows(snap) {
  const o = snap.objectives;
  const goals = Object.fromEntries(goalStates(snap).map((g) => [g.id, g]));
  const job = snap.jobs[level.objectives.backup.jobId];
  const lastCheck = snap.validations[snap.validations.length - 1];
  const p = snap.perf;

  let delivery = '';
  if (o.delivery.status === 'met') delivery = p.deliveryMarginMs === 0 ? '恰好在期限完成，算按期' : `比期限早 ${fmtDuration(p.deliveryMarginMs)}`;
  else if (lastCheck && !lastCheck.passed) {
    delivery = `最近一次验证（${fmtT(lastCheck.t)}）未通过：${lastCheck.checks.filter((c) => !c.ok).map((c) => `${c.name}：${c.text}`).join('；')}`;
  } else if (!lastCheck) delivery = '没有进行过交付验证';

  let backup = '';
  if (o.backup.doneAtMs !== null) {
    backup = p.backupMarginMs === 0 ? '恰好在期限完成，算按期' : p.backupMarginMs > 0 ? `比期限早 ${fmtDuration(p.backupMarginMs)}` : `比期限晚 ${fmtDuration(-p.backupMarginMs)}`;
  } else if (o.backup.status === 'failed') backup = `到期时还剩 ${fmtData(job.remainingBits)}`;

  const impact = Object.entries(o.impact.workloads)
    .map(([id, r]) => `${snap.workloads[id].name} ${fmtDuration(r.ms)}`).join('；');

  return [
    { id: 'delivery', label: goals.delivery.label, status: o.delivery.status, text: goals.delivery.text, more: delivery },
    { id: 'access', label: goals.access.label, status: o.access.status, text: goals.access.text, more: o.access.note ?? '' },
    { id: 'maintenance', label: goals.maintenance.label, status: o.maintenance.status, text: goals.maintenance.text, more: o.maintenance.note },
    { id: 'impact', label: goals.impact.label, status: o.impact.status, text: `上限 ${fmtDuration(o.impact.limitMs)}`, more: impact },
    { id: 'backup', label: goals.backup.label, status: o.backup.status, text: goals.backup.text, more: backup },
    {
      id: 'budget', label: '预算', status: o.budget.status,
      text: `支出 ${p.spent + p.reserved} / ${p.budgetTotal} 点`, more: p.reserved ? `其中 ${p.reserved} 点为已预留、尚未开工` : '',
    },
  ];
}

function Objectives({ snap }) {
  return html`<table class="r-table">
    <thead><tr><th>交付条件</th><th>结果</th><th>依据</th></tr></thead>
    <tbody>
      ${objectiveRows(snap).map((r) => html`<tr key=${r.id}>
        <th scope="row">${r.label}</th>
        <td><${Mark} tone=${STATUS_TONE[r.status]}>${STATUS_NAME[r.status]}<//></td>
        <td>${r.text}${r.more && html`<small>${r.more}</small>`}</td>
      </tr>`)}
    </tbody>
  </table>`;
}

/** 方案表现：分项展示，不合成单一总分（设计文档 9.1）。 */
function Tiles({ snap }) {
  const p = snap.perf;
  const o = snap.objectives;
  const job = snap.jobs[level.objectives.backup.jobId];
  const worst = Math.max(...Object.values(p.impactMs));
  const dirName = (peak) => {
    const link = snap.links[peak.linkId];
    if (!link) return '';
    const from = snap.devices[peak.dir === 'ab' ? link.a.dev : link.b.dev].name;
    const to = snap.devices[peak.dir === 'ab' ? link.b.dev : link.a.dev].name;
    return `${from} → ${to}（${link.id}）· ${fmtT(peak.atMs)} 起`;
  };
  const margin = (ms) => (ms === 0 ? '恰好在期限' : ms > 0 ? `余量 ${fmtDuration(ms)}` : `超期 ${fmtDuration(-ms)}`);
  const tiles = [
    { label: '支出', value: `${p.spent + p.reserved} 点`, sub: `预算 ${p.budgetTotal} 点，余 ${p.budgetLeft} 点` },
    {
      label: '新客户交付', value: p.deliveredAtMs === null ? '未交付' : fmtT(p.deliveredAtMs),
      sub: p.deliveredAtMs === null ? `期限 ${fmtT(o.delivery.deadlineMs)}` : margin(p.deliveryMarginMs),
    },
    {
      label: '备份完成', value: p.backupDoneAtMs === null ? '未完成' : fmtT(p.backupDoneAtMs),
      sub: p.backupDoneAtMs === null ? `还剩 ${fmtData(job.remainingBits)}` : margin(p.backupMarginMs),
    },
    {
      label: '在线业务受影响', value: fmtDuration(worst),
      sub: `${Object.entries(p.impactMs).map(([id, ms]) => `${WL[id].short} ${fmtDuration(ms)}`).join(' · ')} · 上限 ${fmtDuration(o.impact.limitMs)}`,
    },
    {
      label: '链路峰值利用率', value: `${p.peakLoad.pct}%`,
      sub: p.peakLoad.linkId ? dirName(p.peakLoad) : '没有流量',
    },
    {
      label: '需求峰值 / 容量', value: `${p.peakOffered.pct}%`,
      sub: p.peakOffered.pct > 100 ? `${dirName(p.peakOffered)}：超出部分被按比例缩放` : '需求从未超过任何链路的容量',
    },
  ];
  const racks = Object.values(snap.racks).filter((r) => r.leafId);
  return html`
    <div class="tiles">
      ${tiles.map((t) => html`<div key=${t.label} class="tile">
        <span class="tile-label">${t.label}</span><b class="tile-value">${t.value}</b><span class="tile-sub">${t.sub}</span>
      </div>`)}
    </div>
    <table class="r-table r-compact">
      <thead><tr><th>剩余资源</th><th>新服务器</th><th>空闲机位</th><th>电力余量</th><th>空闲 25G 接入口</th><th>空闲 100G 上联口</th></tr></thead>
      <tbody>
        ${racks.map((r) => {
          const u = p.racks[r.id];
          return html`<tr key=${r.id}><th scope="row">机柜 ${r.label}</th><td class="num">${p.placement[r.id]} 台</td>
            <td class="num">${u.uFree}U</td><td class="num">${fmtPower(u.powerFreeW)}</td><td class="num">${u.accessFree}</td><td class="num">${u.uplinkFree}</td></tr>`;
        })}
      </tbody>
    </table>
    <p class="d-note">新增上联 ${p.linksAdded} 条。这些余量会留给以后的扩容；本关不为它们额外加分或扣分。</p>`;
}

/** 某个时刻之前不久发生的操作和作业事件。 */
function relatedOps(snap, t) {
  return snap.log.filter((e) => (e.kind === 'cmd' || e.kind === 'job') && e.t <= t && e.t > t - 90000).slice(-4);
}

/** 复盘要回答的问题：哪些业务受影响、何时开始、持续多久、当时有哪些操作（设计文档 9.2）。 */
function incidents(snap) {
  const o = snap.objectives;
  const list = [];
  for (const [wlId, rec] of Object.entries(o.impact.workloads)) {
    for (const it of rec.intervals) {
      list.push({
        t: it.t0, wlId,
        title: `${snap.workloads[wlId].name}受影响 ${fmtDuration(it.t1 - it.t0)}（${fmtT(it.t0)}–${fmtT(it.t1)}，实际只有需求的 ${it.ratioPct}%）`,
        cause: it.cause,
      });
    }
  }
  for (const v of snap.validations) {
    if (v.passed) continue;
    list.push({
      t: v.t, title: `${snap.workloads[v.workloadId].name}交付验证未通过`,
      cause: v.checks.filter((c) => !c.ok).map((c) => `${c.name}：${c.text}`).join('；'),
    });
  }
  for (const e of o.access.exposures) {
    list.push({ t: e.t0, title: `访问隔离被破坏 ${fmtDuration(e.t1 - e.t0)}（${fmtT(e.t0)}–${fmtT(e.t1)}）`, cause: `${e.label}：${e.text}` });
  }
  if (o.maintenance.status === 'failed') {
    list.push({ t: o.maintenance.startedAtMs ?? o.maintenance.windowStartMs, title: `${snap.devices[o.maintenance.deviceId].name} 维护没有按窗口完成`, cause: o.maintenance.note });
  }
  if (o.delivery.status === 'failed' && o.delivery.atMs !== null) {
    list.push({ t: o.delivery.atMs, title: `新客户在 ${fmtT(o.delivery.atMs)} 才交付，晚于 ${fmtT(o.delivery.deadlineMs)} 的期限`, cause: '安装、启动、配置和验证的总工期排到了期限之后' });
  }
  if (o.backup.status === 'failed') {
    const job = snap.jobs[level.objectives.backup.jobId];
    list.push({
      t: o.backup.deadlineMs,
      title: o.backup.doneAtMs === null ? `备份到 ${fmtT(o.backup.deadlineMs)} 还剩 ${fmtData(job.remainingBits)}` : `备份在 ${fmtT(o.backup.doneAtMs)} 才传完`,
      cause: '进度按实际分配到的速率累计：限速、暂停和链路拥塞都会拖慢它',
      ops: snap.commandLog.filter((c) => c.ok && c.cmd.type === 'SetBackupRate' && c.status === 'applied')
        .map((c) => ({ t: c.t, msg: describeCommand(snap, c.cmd) })),
    });
  }
  return list.sort((a, b) => a.t - b.t).map((x) => ({ ...x, ops: x.ops ?? relatedOps(snap, x.t).map((e) => ({ t: e.t, msg: e.msg })) }));
}

function Incidents({ snap }) {
  const list = incidents(snap);
  if (list.length === 0) {
    return html`<p class="d-note"><${Mark} tone="good">平稳<//> 没有业务受影响，也没有出现验证失败或条件未达成的情况。</p>`;
  }
  return html`<ol class="incidents">
    ${list.map((x, i) => html`<li key=${i}>
      <span class="mono">${fmtT(x.t)}</span>
      <div>
        <b>${x.wlId && html`<${WlDot} id=${x.wlId} />`}${x.title}</b>
        <p>原因：${x.cause}</p>
        ${x.ops.length > 0 && html`<p class="dim">当时的操作：${x.ops.map((e) => `${fmtT(e.t)} ${e.msg}`).join('；')}</p>`}
      </div>
    </li>`)}
  </ol>`;
}

/** 维护前、中、后的流量对比（设计文档 9.2）。 */
function MaintCompare({ snap }) {
  const m = snap.objectives.maintenance;
  if (m.startedAtMs === null) return html`<p class="d-note">这一局没有进行维护，无从比较。</p>`;
  const data = chartData(snap);
  const cols = [
    m.startedAtMs > 0 ? { name: '维护前', when: `${fmtT(m.startedAtMs)} 之前`, t: m.startedAtMs - 1 } : null,
    { name: '维护中', when: `${fmtT(m.startedAtMs)} 起`, t: m.startedAtMs },
    m.endedAtMs !== null && m.endedAtMs < data.tEnd ? { name: '维护后', when: `${fmtT(m.endedAtMs)} 起`, t: m.endedAtMs } : null,
  ].filter(Boolean);
  return html`<table class="r-table r-compact">
    <thead><tr><th></th>${cols.map((c) => html`<th key=${c.name}>${c.name}<small>${c.when}</small></th>`)}</tr></thead>
    <tbody>
      ${data.workloads.map((p) => html`<tr key=${p.key}>
        <th scope="row"><${WlDot} id=${p.id} />${p.title}<small>实际 / 需求</small></th>
        ${cols.map((c) => {
          const s = segAt(p.steps, c.t);
          if (!s || s.ok === -1) return html`<td key=${c.name} class="num dim">未上线</td>`;
          return html`<td key=${c.name} class="num">${fmtRate(s.v.rate)} / ${fmtRate(s.v.demand)}
            ${s.ok === 0 && p.id !== 'wl-backup' && html` <${Mark} tone="bad">受影响<//>`}</td>`;
        })}
      </tr>`)}
      ${data.links.map((p) => html`<tr key=${p.key}>
        <th scope="row">${p.title}<small class="mono">${p.linkId} · 负载 / 容量</small></th>
        ${cols.map((c) => {
          const s = segAt(p.steps, c.t);
          if (!s) return html`<td key=${c.name} class="num dim">—</td>`;
          return html`<td key=${c.name} class="num">${fmtRate(s.v.load)} / ${fmtRate(p.cap)}
            ${s.v.offered > p.cap && html` <${Mark} tone="bad">需求 ${fmtRate(s.v.offered)}<//>`}</td>`;
        })}
      </tr>`)}
    </tbody>
  </table>
  <p class="d-note">取的是各时刻所在的那一段记录；维护期间如果又调整过限速或端口，完整过程见上面的图表和数据表。</p>`;
}

function CommandLog({ snap }) {
  const log = snap.commandLog;
  if (log.length === 0) return html`<p class="d-note">这一局没有提交过任何命令。</p>`;
  return html`<div class="chart-table">
    <table class="d-table">
      <thead><tr><th>时间</th><th>命令</th><th>结果</th></tr></thead>
      <tbody>
        ${log.map((c, i) => html`<tr key=${i}>
          <td class="mono">${fmtT(c.t)}</td>
          <td>${describeCommand(snap, c.cmd)}${c.auto ? '（定时执行）' : ''}</td>
          <td>${c.ok ? c.message : html`<${Mark} tone="bad">已拒绝<//> ${c.message}`}</td>
        </tr>`)}
      </tbody>
    </table>
  </div>`;
}

/**
 * 报告里的一节。fold 的小节平时只露标题：报告的第一屏只放结论和逐项条件，
 * 依据、图表和对比都还在，想看再展开；open 让出了问题的那一节自己打开。
 */
function Section({ title, aside, children, fold = false, open = false }) {
  if (fold) return html`<${Fold} cls="r-fold" title=${title} aside=${aside} open=${open}>${children}<//>`;
  return html`<section class="r-sec">
    <h3><span>${title}</span>${aside && html`<small>${aside}</small>`}</h3>
    ${children}
  </section>`;
}

// —— 预演报告 ——

export function PreviewModal() {
  const p = S.preview;
  if (!p) return null;
  const { result } = p;
  const final = result.final;
  const stale = previewStale();
  const rows = objectiveRows(final);
  const failed = rows.filter((r) => r.status === 'failed');
  const rejected = result.commands.filter((c) => !c.result.ok);
  const failedJobs = Object.values(final.jobs).filter((j) => j.state === 'failed');
  const future = final.log.slice(p.logLen).filter((e) => e.kind !== 'cmd' && (e.tone !== 'info' || e.kind === 'job'));
  const reroutes = recordSegments(final).filter((s) => s.rerouted > 0 && s.t0 >= result.base.timeMs);
  const icon = { good: 'check', bad: 'x', warn: 'warn', info: 'dot' };
  const commit = () => {
    commitDraft();
    closeModal();
  };
  const tip = guideTip('preview', { stale, final, count: p.draft.length });

  return html`<${Shell} title="预演报告" kicker=${`从 ${fmtT(result.base.timeMs)} 推演到 ${fmtT(final.timeMs)}`} size="xl" tip=${tip}
    foot=${html`
      ${!stale && failed.length > 0 && p.draft.length > 0 && html`<span class="foot-note"><${Mark} tone="warn">预演里有条件没有达成<//> 你仍然可以提交，结果按实际执行评价。</span>`}
      <${Button} onClick=${closeModal}>关闭<//>
      <${Button} kind="solid" icon="retry" onClick=${runPreview}>重新预演<//>
      ${p.draft.length > 0 && html`<${Button} kind="primary" icon="check" disabled=${stale} pulse=${tip?.focus === 'commit'} onClick=${commit}
        title=${stale ? '预演已过期，请先重新预演' : ''}>提交草案 ${p.draft.length} 项<//>`}`}>
    ${stale && html`<p class="stale-banner"><${Mark} tone="warn">预演已过期<//>
      <span>正式世界或草案在这次预演之后发生了变化，下面的结果不再对应现在的计划。</span>
      <${Button} small icon="retry" onClick=${runPreview}>重新预演<//></p>`}

    <div class=${cx('hero', failed.length === 0 && rejected.length === 0 ? 'is-pass' : 'is-fail')}>
      <${Icon} name=${failed.length === 0 && rejected.length === 0 ? 'check' : 'warn'} size=${22} />
      <div>
        <h3>${failed.length === 0 ? '按这个计划，全部交付条件都能达成' : `按这个计划，有 ${failed.length} 项条件达不成：${failed.map((r) => r.label).join('、')}`}</h3>
        <p>预演在世界副本上用同一套内核执行，不改动正式世界，也不扣预算。需求是确定的，条件不变时，执行结果会和预演一致。</p>
      </div>
    </div>

    <${Section} title="预计结果"><${Objectives} snap=${final} /><//>

    <${Section} fold open=${rejected.length > 0 || failedJobs.length > 0} title="计划动作"
      aside=${result.commands.length === 0 ? '草案是空的' : rejected.length > 0 ? `草案 ${result.commands.length} 项，其中 ${rejected.length} 项会被拒绝`
        : `草案 ${result.commands.length} 项，都能受理`}>
      ${result.commands.length === 0
        ? html`<p class="d-note">草案是空的：这次预演的是“什么都不再做，已提交的队列照常跑完”的结果。</p>`
        : html`<ol class="plan-cmds">
            ${result.commands.map((c, i) => html`<li key=${i} class=${c.result.ok ? 'is-ok' : 'is-bad'}>
              <span class="q-num">${i + 1}</span>
              <div><b>${describeCommand(final, c.cmd)}</b><small>${c.result.message}</small></div>
              <${Mark} tone=${c.result.ok ? 'good' : 'bad'}>${c.result.ok ? '可受理' : '会被拒绝'}<//>
            </li>`)}
          </ol>`}
      ${(rejected.length > 0 || failedJobs.length > 0) && html`<ul class="d-checks">
        ${failedJobs.map((j) => html`<li key=${j.id} class="is-bad"><${Icon} name="x" size=${12} />
          <div><b>${j.title}</b><small>${j.note}</small></div></li>`)}
      </ul>`}
      ${rejected.length === 0 && failedJobs.length === 0 && result.commands.length > 0 && html`<p class="d-note">前置条件：计划里的命令都能被受理，作业都能按依赖顺序开始。</p>`}
    <//>

    <${Section} fold open=${failed.length > 0} title="路径变化与关键时刻" aside=${`之后会发生的 ${future.length} 件事`}>
      ${reroutes.length > 0 && html`<p class="d-note">路径变化：${reroutes.map((s) => `${fmtT(s.t0)} 有 ${s.rerouted} 条流改道`).join('；')}。</p>`}
      ${future.length === 0
        ? html`<p class="d-note">到结束为止没有新的事件。</p>`
        : html`<ol class="ev-list is-static">
            ${future.map((e) => html`<li key=${e.seq} class=${cx('ev', `tone-${e.tone}`)}>
              <span class="mono ev-t">${fmtT(e.t)}</span><${Icon} name=${icon[e.tone]} size=${12} /><span class="ev-msg">${e.msg}</span>
            </li>`)}
          </ol>`}
    <//>

    <${Section} fold title="方案表现" aside="支出、余量和链路峰值，分项列出"><${Tiles} snap=${final} /><//>
    <${Section} fold title="流量与时间线" aside="快照之前是已经发生的，之后是预测"><${Charts} snap=${final} /><//>
    <${Section} fold title="维护前、中、后" aside="各项业务和链路的对比"><${MaintCompare} snap=${final} /><//>

    <${Section} fold title="依据" aside=${`内核 ${result.base.kernelVersion} · 关卡 ${result.base.levelId} v${result.base.levelVersion} · 已受理命令 ${result.base.rev} 条`}>
      <ul class="basis">
        <li>快照时间 <b class="mono">${fmtT(result.base.timeMs)}</b>：已提交的作业和定时命令照常执行。</li>
        ${result.assumptions.map((a, i) => html`<li key=${i}>${a}</li>`)}
      </ul>
    <//>
  <//>`;
}

// —— 结算与复盘 ——

export class ReviewModal extends Component {
  constructor() {
    super();
    // 故障依赖：按完整依赖图重新求解，而不是按“放在哪个机柜”打分（设计文档 6.4 / 8.5）
    const snap = S.snap;
    const cases = [
      ...Object.values(snap.racks).filter((r) => r.leafId).map((r) => ({
        label: `机柜 ${r.label} 整柜失效`,
        ids: Object.values(snap.devices).filter((d) => d.rackId === r.id && d.kind !== 'passive').map((d) => d.id),
      })),
      ...Object.values(snap.devices).filter((d) => d.kind === 'spine').map((d) => ({ label: `${d.name} 失效`, ids: [d.id] })),
    ];
    this.cases = cases.map((c) => ({ ...c, affected: S.game.whatIfFailed(c.ids) }));
  }

  render() {
    const snap = S.snap;
    const settled = snap.settled;
    if (!settled) return null;
    const rows = objectiveRows(snap);
    const failed = rows.filter((r) => r.status === 'failed');
    const cp = S.checkpoints['pre-maint'];
    const tip = guideTip('review', { checkpoint: Boolean(cp) });

    return html`<${Shell} title=${settled.passed ? '本关通过' : '本关未通过'} kicker=${`《${level.title}》结算与复盘`} size="xl" tip=${tip}
      foot=${html`
        <${Button} onClick=${closeModal}>继续查看现场<//>
        ${cp && html`<${Button} kind="solid" icon="retry" pulse=${tip?.focus === 'checkpoint'} onClick=${() => loadCheckpoint('pre-maint')}
          title="保留此前已完成的部署，重新安排维护和备份">回到${cp.name}（${fmtT(cp.timeMs)}）<//>`}
        <${Button} kind=${settled.passed ? 'solid' : 'primary'} icon="retry" pulse=${tip?.focus === 'retry'} onClick=${newGame}>整关重试<//>`}>
      <div class=${cx('hero', settled.passed ? 'is-pass' : 'is-fail')}>
        <${Icon} name=${settled.passed ? 'check' : 'x'} size=${22} />
        <div>
          <h3>${settled.passed ? `${rows.length} 项交付条件全部达成` : `${failed.length} 项条件没有达成：${failed.map((r) => r.label).join('、')}`}</h3>
          <p>${settled.passed
            ? '下面是这套方案的实际表现。换一种部署、容量或时间安排，会得到不同的成本和余量。'
            : '任务失败不等于白干：下面列出实际原因、影响时间和当时的操作，可以回到检查点或整关重试。'}</p>
        </div>
      </div>

      <${Section} title="交付条件"><${Objectives} snap=${snap} /><//>
      <${Section} title="发生了什么" aside="受影响的业务、起止时间、原因和当时的操作"><${Incidents} snap=${snap} /><//>
      <${Section} title="成就" aside="只描述方案特点，不影响是否通关">
        <ul class="ach-list">
          ${level.achievements.map((a) => {
            const got = settled.achievements.includes(a.id);
            return html`<li key=${a.id} class=${cx('ach', got && 'is-got')}>
              <${Icon} name=${got ? 'check' : 'lock'} size=${14} /><div><b>${a.name}</b><small>${a.desc}</small></div>
              <span>${got ? '已达成' : '未达成'}</span>
            </li>`;
          })}
        </ul>
      <//>

      <${Section} fold title="方案表现" aside="支出、余量和链路峰值，分项列出，不合成总分"><${Tiles} snap=${snap} /><//>
      <${Section} fold title="流量与时间线" aside="整个夜班的实际记录"><${Charts} snap=${snap} /><//>
      <${Section} fold title="维护前、中、后" aside="各项业务和链路的对比"><${MaintCompare} snap=${snap} /><//>

      <${Section} fold title="故障依赖" aside="按结束时的部署和依赖重新求解">
        <table class="r-table r-compact">
          <thead><tr><th>假设</th><th>受影响的业务</th></tr></thead>
          <tbody>
            ${this.cases.map((c) => html`<tr key=${c.label}>
              <th scope="row">${c.label}</th>
              <td>${c.affected.length === 0
                ? html`<${Mark} tone="good">没有业务受影响<//>`
                : c.affected.map((a) => html`<span key=${a.id} class="dep"><${WlDot} id=${a.id} />${snap.workloads[a.id].name}
                    <${Mark} tone="bad">${a.down ? '中断' : `${fmtRate(a.beforeKbps)} → ${fmtRate(a.afterKbps)}`}<//></span>`)}</td>
            </tr>`)}
          </tbody>
        </table>
        <p class="d-note">只统计当时仍在传输的业务。影响来自实际依赖：只要数据要写进同一套存储，放在哪个机柜都躲不开它的故障。</p>
      <//>

      <${Section} fold title="操作记录" aside=${`共 ${snap.commandLog.length} 条命令`}><${CommandLog} snap=${snap} /><//>
    <//>`;
  }
}
