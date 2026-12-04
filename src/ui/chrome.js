// 顶栏（时间、倍速、预算、目标）、时间线与提示条（设计文档 5.1）。

import { html, cx } from './h.js';
import {
  S, level, SPEEDS, setSpeed, stepNext, select, openModal, dismissToast, guideClass, guideStart, guideStop,
} from './store.js';
import { Icon } from './kit.js';
import { fmtT, fmtDuration, fmtRate } from '../sim/format.js';
import { describeCommand } from '../sim/commands.js';
import { JOB_STATE_NAME } from '../sim/log.js';

const TONE_ICON = { good: 'check', bad: 'x', warn: 'warn', idle: 'clock' };

/**
 * 各项目标当前的一句话状态；short 是顶栏里放得下的说法。
 * 前三项是今晚要办的事；后两项是约束，quiet 表示“目前没什么可说的”，顶栏只留一个小标签，出了状况再展开。
 */
export function goalStates(snap) {
  const o = snap.objectives;
  const jobs = Object.values(snap.jobs);
  const goals = [];

  const d = o.delivery;
  goals.push({
    id: 'delivery', label: '新客户交付',
    tone: d.status === 'met' ? 'good' : d.status === 'failed' ? 'bad' : 'idle',
    text: d.status === 'met' ? `${fmtT(d.atMs)} 已交付`
      : d.status === 'failed' ? (d.atMs === null ? `已过 ${fmtT(d.deadlineMs)}，未交付` : `${fmtT(d.atMs)} 逾期交付`)
        : `期限 ${fmtT(d.deadlineMs)}`,
    short: d.status === 'failed' ? (d.atMs === null ? '逾期未交付' : `${fmtT(d.atMs)} 逾期`) : null,
  });

  const m = o.maintenance;
  const mj = jobs.find((j) => j.kind === 'maintenance' && (j.state === 'running' || j.state === 'waiting'));
  goals.push({
    id: 'maintenance', label: `${snap.devices[m.deviceId].name} 维护`,
    tone: m.status === 'met' ? 'good' : m.status === 'failed' ? 'bad' : 'idle',
    text: m.status === 'met' ? `${fmtT(m.startedAtMs)}–${fmtT(m.endedAtMs)} 已完成`
      : m.status === 'failed' ? '没有按窗口执行'
        : mj?.state === 'running' ? `进行中 · ${mj.phases[mj.phase].name}`
          : mj ? `已安排 ${fmtT(mj.startAtMs)}`
            : `窗口 ${fmtT(m.windowStartMs)} · 未安排`,
    short: m.status === 'met' ? `${fmtT(m.startedAtMs)}–${fmtT(m.endedAtMs)}`
      : m.status === 'failed' ? '未按窗口执行'
        : mj?.state === 'running' ? '进行中'
          : mj ? `定于 ${fmtT(mj.startAtMs)}`
            : '未安排',
  });

  const b = o.backup;
  const job = snap.jobs['backup-01'];
  const pct = Math.floor(((job.totalBits - job.remainingBits) / job.totalBits) * 100);
  goals.push({
    id: 'backup', label: '备份',
    tone: b.status === 'met' ? 'good' : b.status === 'failed' ? 'bad' : 'idle',
    text: b.status === 'met' ? `${fmtT(b.doneAtMs)} 完成`
      : b.status === 'failed' ? `已过 ${fmtT(b.deadlineMs)}，完成 ${pct}%`
        : `${pct}% · ${job.limitKbps === 0 ? '已暂停' : `限速 ${fmtRate(job.limitKbps)}`}`,
    short: b.status === 'failed' ? `只完成 ${pct}%`
      : b.status === 'pending' ? `${pct}% · ${job.limitKbps === 0 ? '暂停' : fmtRate(job.limitKbps)}` : null,
    progress: b.status === 'pending' ? pct : null,
  });

  const im = o.impact;
  const worst = Math.max(...Object.values(im.workloads).map((r) => r.ms));
  const impacted = Object.values(im.workloads).some((r) => r.impacted);
  goals.push({
    id: 'impact', label: '在线业务影响',
    tone: im.status === 'failed' ? 'bad' : impacted || worst > 0 ? 'warn' : im.status === 'met' ? 'good' : 'idle',
    text: im.status === 'failed' ? `超过上限（最长 ${fmtDuration(worst)}）`
      : impacted ? `正在受影响 · 已 ${fmtDuration(worst)}`
        : worst > 0 ? `累计 ${fmtDuration(worst)} / 上限 ${fmtDuration(im.limitMs)}`
          : `无影响 · 上限 ${fmtDuration(im.limitMs)}`,
    short: im.status === 'failed' ? `超限 ${fmtDuration(worst)}`
      : impacted ? `受影响 ${fmtDuration(worst)}`
        : worst > 0 ? `累计 ${fmtDuration(worst)}`
          : '无影响',
    // 到目前为止成立，结算时才算数
    hold: im.status === 'ontrack' && !impacted && worst === 0,
    quiet: im.status === 'ontrack' && !impacted && worst === 0,
  });

  const a = o.access;
  goals.push({
    id: 'access', label: '访问隔离',
    tone: a.status === 'met' ? 'good' : a.status === 'failed' ? 'bad' : 'idle',
    text: a.status === 'failed' ? (snap.settled && o.delivery.atMs === null ? '未交付，无从确认' : '访问关系不符合要求')
      : a.status === 'pending' ? '交付时验证' : '访问关系成立',
    short: a.status === 'failed' ? '不符合要求' : a.status === 'pending' ? null : a.status === 'met' ? '已成立' : '目前成立',
    hold: a.status === 'ontrack',
    quiet: a.status === 'pending' || a.status === 'ontrack',
  });
  return goals;
}

function Budget({ snap }) {
  const b = snap.budget;
  const planned = S.plan ? S.plan.after.budget.spent + S.plan.after.budget.reserved - b.spent - b.reserved : 0;
  const left = b.total - b.spent - b.reserved;
  const pct = (v) => `${(v / b.total) * 100}%`;
  return html`<div class="budget" title=${`已用 ${b.spent} 点，已预留 ${b.reserved} 点${planned ? `，草案 ${planned} 点` : ''}，共 ${b.total} 点`}>
    <div class="budget-text"><span>预算</span><b>余 ${left}</b>
      ${planned > 0 ? html`<em>草案 −${planned}</em>` : html`<span>/ ${b.total} 点</span>`}</div>
    <div class="budget-bar">
      <i class="budget-spent" style=${{ width: pct(b.spent) }}></i>
      <i class="budget-reserved" style=${{ width: pct(b.reserved) }}></i>
      ${planned > 0 && html`<i class="budget-plan" style=${{ width: pct(Math.min(planned, left)) }}></i>`}
    </div>
  </div>`;
}

export function TopBar() {
  const snap = S.snap;
  const goals = goalStates(snap);
  return html`<header class="topbar">
    <div class="brand">
      <b>DC Game</b>
      <span>${level.title}</span>
    </div>
    <div class=${cx('clock', !S.speed && !snap.settled && 'is-paused')}>
      <span class="clock-now">${fmtT(snap.timeMs)}</span>
      <span class="clock-end">/ ${fmtT(level.durationMs)}${snap.settled ? ' · 已结算' : !S.speed ? ' · 暂停' : ''}</span>
    </div>
    <div class=${cx('speed', guideClass('clock'))} role="group" aria-label="时钟控制" data-guide="clock">
      <button type="button" class=${cx('speed-btn', !S.speed && 'is-on')} aria-pressed=${!S.speed}
        onClick=${() => setSpeed(0)} title="暂停（空格键）"><${Icon} name="pause" /></button>
      ${SPEEDS.map((n) => html`<button type="button" key=${n} class=${cx('speed-btn', S.speed === n && 'is-on')}
        aria-pressed=${S.speed === n} disabled=${Boolean(snap.settled)} onClick=${() => setSpeed(n)}
        title=${`${n} 倍速`}>${n}×</button>`)}
      <button type="button" class="speed-btn speed-next" disabled=${Boolean(snap.settled)} onClick=${stepNext}
        title="暂停并跳到下一个事件（N 键）"><${Icon} name="next" /><span>下一事件</span></button>
    </div>
    <${Budget} snap=${snap} />
    <div class=${cx('goals', guideClass('goals'))} role="list" data-guide="goals">
      ${goals.map((g) => html`<button type="button" role="listitem" key=${g.id}
        class=${cx('goal', `tone-${g.tone}`, g.hold && 'is-hold', g.quiet && 'is-quiet', S.sel?.kind === 'objective' && S.sel.id === g.id && 'is-on')}
        onClick=${() => select('objective', g.id)} title=${`${g.label}：${g.text}`}>
        <span class="goal-icon"><${Icon} name=${g.hold ? 'check' : TONE_ICON[g.tone]} size=${13} /></span>
        <span class="goal-body"><span class="goal-label">${g.label}</span>${!g.quiet && html`<span class="goal-text">${g.short ?? g.text}</span>`}</span>
        ${g.progress !== null && g.progress !== undefined && html`<i class="goal-progress" style=${{ width: `${g.progress}%` }}></i>`}
      </button>`)}
    </div>
    <div class="top-actions">
      ${snap.settled && html`<button type="button" class=${cx('btn btn-primary btn-sm', guideClass('review'))} data-guide="review"
        onClick=${() => openModal({ type: 'review' })} title="查看结算与复盘"><${Icon} name="flag" /><span>复盘</span></button>`}
      <button type="button" class=${cx('btn btn-ghost btn-sm', S.guide.on && 'is-on')} aria-pressed=${S.guide.on}
        onClick=${() => (S.guide.on ? guideStop() : guideStart())}
        title=${S.guide.on ? '关闭新手引导' : '打开新手引导：一步步告诉你现在该做什么'}>
        <${Icon} name="guide" /><span>引导</span></button>
      <button type="button" class="btn btn-ghost btn-sm" onClick=${() => openModal({ type: 'brief' })} title="任务简报">
        <${Icon} name="doc" /><span>简报</span></button>
      <button type="button" class="btn btn-ghost btn-sm" onClick=${() => openModal({ type: 'saves' })} title="存档与读档">
        <${Icon} name="save" /><span>存档</span></button>
      <button type="button" class="btn btn-ghost btn-sm" onClick=${() => openModal({ type: 'help' })} title="帮助">
        <${Icon} name="help" /><span>帮助</span></button>
    </div>
  </header>`;
}

// —— 时间线 ——

const JOB_SHORT = {
  'install-servers': '安装服务器',
  'boot-servers': '启动',
  'apply-config': '下发配置',
  validate: '交付验证',
  'install-link': '安装上联',
  'config-link': '上联配置与验证',
  maintenance: '维护',
};

function jobSpan(job, predicted) {
  const total = job.phases.reduce((n, p) => n + p.ms, 0);
  if (job.startedAtMs !== null) return { t0: job.startedAtMs, t1: job.finishedAtMs ?? job.startedAtMs + total };
  const p = predicted?.[job.id];
  if (p && p.startedAtMs !== null) return { t0: p.startedAtMs, t1: p.finishedAtMs ?? p.startedAtMs + total };
  if (job.state === 'waiting' && job.startAtMs !== null) return { t0: job.startAtMs, t1: job.startAtMs + total };
  return null;
}

function collectBars(snap) {
  const bars = [];
  for (const job of Object.values(snap.jobs)) {
    if (job.kind === 'backup') continue;
    const span = jobSpan(job, S.forecast?.jobs);
    if (span) bars.push({ job, ...span, ghost: false });
  }
  if (S.plan) {
    for (const job of Object.values(S.plan.jobs)) {
      if (job.kind === 'backup' || snap.jobs[job.id]) continue;
      const span = jobSpan(job, null);
      if (span) bars.push({ job, ...span, ghost: true });
    }
  }
  return bars;
}

export function Timeline() {
  const snap = S.snap;
  const total = level.durationMs;
  const pos = (t) => `${(t / total) * 100}%`;
  const width = (t0, t1) => `${Math.max(0.35, ((t1 - t0) / total) * 100)}%`;
  const o = snap.objectives;
  const bars = collectBars(snap);

  // 自动接续的作业可能重叠，分两行摆放
  const rowOf = { crew: [], auto1: [], auto2: [], maint: [] };
  for (const bar of bars.sort((a, b) => a.t0 - b.t0 || a.job.seq - b.job.seq)) {
    if (bar.job.kind === 'maintenance') rowOf.maint.push(bar);
    else if (bar.job.needsCrew) rowOf.crew.push(bar);
    else if (rowOf.auto1.every((x) => x.t1 <= bar.t0 || x.t0 >= bar.t1)) rowOf.auto1.push(bar);
    else rowOf.auto2.push(bar);
  }

  const marks = [];
  for (const item of snap.timed) marks.push({ key: item.id, t: item.atMs, text: describeCommand(snap, item.cmd), kind: 'set' });
  for (const d of S.draft) {
    if (d.cmd.type === 'SetBackupRate' || d.cmd.type === 'SetInterface') {
      marks.push({ key: `d${d.id}`, t: d.cmd.executeAtMs ?? snap.timeMs, text: `草案：${describeCommand(snap, d.cmd)}`, kind: 'ghost' });
    }
  }
  for (const [i, e] of snap.commandLog.entries()) {
    if (e.ok && (e.auto || e.status === 'applied') && (e.cmd.type === 'SetBackupRate' || e.cmd.type === 'SetInterface')) {
      marks.push({ key: `c${i}`, t: e.t, text: describeCommand(snap, e.cmd), kind: 'done' });
    }
  }
  const impacts = [];
  for (const [wlId, rec] of Object.entries(o.impact.workloads)) {
    for (const it of rec.intervals) impacts.push({ wlId, ...it });
  }

  const bar = (b) => {
    const label = b.job.kind === 'maintenance' ? `${snap.devices[b.job.data.deviceId].name} 维护` : JOB_SHORT[b.job.kind];
    return html`<button type="button" key=${b.job.id} class=${cx('tl-bar', `is-${b.ghost ? 'ghost' : b.job.state}`,
        S.sel?.kind === 'job' && S.sel.id === b.job.id && 'is-selected')}
      style=${{ left: pos(b.t0), width: width(b.t0, b.t1) }} disabled=${b.ghost}
      onClick=${() => select('job', b.job.id)}
      title=${`${b.ghost ? '草案 · ' : ''}${b.job.title}：${fmtT(b.t0)}–${fmtT(b.t1)}${b.ghost ? '' : ` · ${JOB_STATE_NAME[b.job.state]}`}`}>
      <span>${label}</span>
    </button>`;
  };
  // 只画有内容的行：开局只有“期限”一行，排了施工、维护或限速之后对应的行才出现
  const row = (name, items, extra) => html`<div class="tl-row">
    <div class="tl-name">${name}</div>
    <div class="tl-track">${extra}${items.map(bar)}</div>
  </div>`;

  return html`<section class="timeline" aria-label="时间线">
    <div class="tl-row tl-axis">
      <div class="tl-name"></div>
      <div class="tl-track">
        ${Array.from({ length: total / 300000 + 1 }, (_, i) => i * 300000).map((t) => html`<span key=${t} class="tl-tick"
          style=${{ left: pos(t) }}>T${t / 60000}</span>`)}
      </div>
    </div>
    <div class="tl-rows">
      <div class="tl-row">
        <div class="tl-name">期限</div>
        <div class="tl-track">
          <span class="tl-window" style=${{ left: pos(o.maintenance.windowStartMs), width: width(o.maintenance.windowStartMs, o.maintenance.windowEndMs) }}
            title=${`约定的维护窗口 ${fmtT(o.maintenance.windowStartMs)}–${fmtT(o.maintenance.windowEndMs)}`}>维护窗口</span>
          <span class="tl-flag is-end" style=${{ left: pos(o.delivery.deadlineMs) }} title=${`新客户交付期限 ${fmtT(o.delivery.deadlineMs)}`}>
            交付期限<${Icon} name="flag" size=${11} /></span>
          <span class="tl-flag is-end" style=${{ left: pos(o.backup.deadlineMs) }} title=${`备份期限 ${fmtT(o.backup.deadlineMs)}`}>
            备份期限<${Icon} name="flag" size=${11} /></span>
          ${impacts.map((it, i) => html`<span key=${i} class="tl-impact" style=${{ left: pos(it.t0), width: width(it.t0, it.t1) }}
            title=${`${snap.workloads[it.wlId].name}受影响 ${fmtT(it.t0)}–${fmtT(it.t1)}（实际 ${it.ratioPct}%）`}></span>`)}
        </div>
      </div>
      ${rowOf.crew.length > 0 && row('施工队', rowOf.crew)}
      ${rowOf.auto1.length > 0 && row('自动接续', rowOf.auto1)}
      ${rowOf.auto2.length > 0 && row('', rowOf.auto2)}
      ${rowOf.maint.length > 0 && row('维护', rowOf.maint)}
      ${marks.length > 0 && html`<div class="tl-row">
        <div class="tl-name">限速与端口</div>
        <div class="tl-track">
          ${marks.map((m) => html`<span key=${m.key} class=${cx('tl-mark', `is-${m.kind}`)} style=${{ left: pos(m.t) }}
            title=${`${fmtT(m.t)} ${m.text}`}><i></i><em>${m.text.replace('草案：', '').replace('备份限速设为 ', '备份 ')}</em></span>`)}
        </div>
      </div>`}
      <div class="tl-now" style=${{ '--now': snap.timeMs / total }}><i></i></div>
    </div>
  </section>`;
}

export function Toasts() {
  return html`<div class="toasts" aria-live="polite">
    ${S.toasts.map((t) => html`<div key=${t.id} class=${cx('toast', `tone-${t.tone}`)}>
      <${Icon} name=${t.tone === 'good' ? 'check' : t.tone === 'bad' ? 'x' : t.tone === 'warn' ? 'warn' : 'dot'} />
      <span>${t.text}</span>
      <button type="button" class="toast-x" aria-label="关闭" onClick=${() => dismissToast(t.id)}><${Icon} name="x" size=${11} /></button>
    </div>`)}
  </div>`;
}
