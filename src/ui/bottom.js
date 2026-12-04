// 底部面板：变更草案与队列、事件记录、验证记录、仿真 CLI（设计文档 5.1 / 5.2 / 5.4）。

import { html, cx, Component } from './h.js';
import {
  S, level, set, setTab, select, openModal, dispatch, draftRemove, draftMove, draftClear, commitDraft,
  runPreview, previewStale, cliRun, isBottomCollapsed,
} from './store.js';
import { Icon, Mark, Button } from './kit.js';
import { draftText } from './plan.js';
import { fmtT, fmtDuration } from '../sim/format.js';
import { describeCommand } from '../sim/commands.js';
import { JOB_STATE_NAME } from '../sim/log.js';
import { completeCli, CLI_COMMANDS } from '../cli/cli.js';

const EDIT_MODAL = {
  PlaceServers: 'place',
  AddLink: 'link',
  ApplyNetworkConfig: 'netcfg',
  ScheduleMaintenance: 'maint',
  SetBackupRate: 'rate',
};

const STATUS_TEXT = { queued: '可提交，将进入队列', applied: '可提交，立即生效', scheduled: '可提交，到点执行' };

// —— 变更：草案 + 已提交队列 ——

function DraftList({ snap }) {
  const results = S.plan?.results ?? [];
  const stale = previewStale();
  const hasPreview = Boolean(S.preview) && S.preview.gameId === S.gameId;
  return html`<div class="q-col q-draft">
    <div class="q-head">
      <h3>草案 <small>尚未提交，不占用任何资源</small></h3>
      <div class="q-tools">
        ${hasPreview && html`<button type="button" class=${cx('q-preview', stale && 'is-stale')} onClick=${() => openModal({ type: 'preview' })}
          title="打开上一次预演报告">
          <${Icon} name=${stale ? 'warn' : 'check'} size=${12} />
          ${stale ? '预演已过期' : `预演有效（${fmtT(S.preview.result.base.timeMs)}）`}
        </button>`}
        ${S.draft.length > 0 && html`<${Button} small icon="trash" onClick=${draftClear}>清空<//>`}
        <${Button} small kind="solid" icon="eye" guide="preview" disabled=${Boolean(snap.settled)} onClick=${runPreview}
          title="在世界副本上把草案和已提交的队列一起推演到本关结束">预演<//>
        <${Button} small kind="primary" icon="check" guide="commit" disabled=${S.draft.length === 0 || Boolean(snap.settled)} onClick=${commitDraft}>
          提交${S.draft.length ? ` ${S.draft.length} 项` : ''}<//>
      </div>
    </div>
    ${S.draft.length === 0
      ? html`<div class="q-empty">
          <p>还没有草案。在右侧“规划变更”里添加的变更会先出现在这里，提交之前随时能改。</p>
        </div>`
      : html`<ol class="q-list">
          ${S.draft.map((item, i) => {
            const t = draftText(snap, level, item.cmd);
            const r = results[i];
            const modal = EDIT_MODAL[item.cmd.type];
            return html`<li key=${item.id} class=${cx('q-item', 'is-draft', r && !r.ok && 'is-bad')}>
              <span class="q-num">${i + 1}</span>
              <div class="q-main">
                <b>${t.title}</b>
                <small>${t.detail}</small>
                ${r && html`<${Mark} tone=${r.ok ? 'good' : 'bad'} title=${r.message}>
                  ${r.ok ? STATUS_TEXT[r.status] : `会被拒绝：${r.message}`}<//>`}
              </div>
              <div class="q-btns">
                ${modal && html`<button type="button" title="修改" onClick=${() => openModal({ type: modal, editId: item.id })}><${Icon} name="edit" /></button>`}
                <button type="button" title="上移（提交顺序决定施工顺序）" disabled=${i === 0} onClick=${() => draftMove(item.id, -1)}><${Icon} name="up" /></button>
                <button type="button" title="下移" disabled=${i === S.draft.length - 1} onClick=${() => draftMove(item.id, 1)}><${Icon} name="down" /></button>
                <button type="button" title="从草案移除" onClick=${() => draftRemove(item.id)}><${Icon} name="trash" /></button>
              </div>
            </li>`;
          })}
        </ol>`}
  </div>`;
}

function jobTiming(snap, job) {
  const total = job.phases.reduce((n, p) => n + p.ms, 0);
  if (job.state === 'running') {
    return `${fmtT(job.startedAtMs)}–${fmtT(job.startedAtMs + total)}${job.phases.length > 1 ? ` · ${job.phases[job.phase].name}` : ''}`;
  }
  if (job.state === 'waiting') {
    const p = S.forecast?.jobs[job.id];
    if (p && p.startedAtMs !== null) return `预计 ${fmtT(p.startedAtMs)}–${fmtT(p.finishedAtMs ?? p.startedAtMs + total)}`;
    if (job.startAtMs !== null) return `定于 ${fmtT(job.startAtMs)}`;
    return '等待前置作业';
  }
  if (job.startedAtMs === null) return job.note || '未开始';
  return `${fmtT(job.startedAtMs)}–${fmtT(job.finishedAtMs)}`;
}

function QueueList({ snap }) {
  const jobs = Object.values(snap.jobs).filter((j) => j.kind !== 'backup').sort((a, b) => a.seq - b.seq);
  const active = jobs.filter((j) => j.state === 'waiting' || j.state === 'running');
  const finished = jobs.filter((j) => j.state !== 'waiting' && j.state !== 'running').reverse();
  const tone = { waiting: 'idle', running: 'idle', done: 'good', failed: 'bad', cancelled: 'warn' };
  const row = (job) => {
    const total = job.phases.reduce((n, p) => n + p.ms, 0);
    const progress = job.state === 'running' ? Math.min(1, (snap.timeMs - job.startedAtMs) / total) : null;
    return html`<li key=${job.id} class=${cx('q-item', `is-${job.state}`, S.sel?.kind === 'job' && S.sel.id === job.id && 'is-selected')}
      onClick=${() => select('job', job.id)}>
      <span class="q-num mono">${job.id.replace('job-', '#')}</span>
      <div class="q-main">
        <b>${job.title}</b>
        <small>${jobTiming(snap, job)}${job.note && job.state !== 'waiting' ? ` · ${job.note}` : ''}</small>
        ${progress !== null && html`<i class="q-progress"><i style=${{ width: `${progress * 100}%` }}></i></i>`}
      </div>
      <${Mark} tone=${tone[job.state]}>${JOB_STATE_NAME[job.state]}<//>
      <div class="q-btns">
        ${job.state === 'waiting' && job.cancellable && html`<button type="button" title="取消并释放预留"
          onClick=${(e) => { e.stopPropagation(); dispatch({ type: 'CancelJob', jobId: job.id }); }}><${Icon} name="trash" /></button>`}
      </div>
    </li>`;
  };
  return html`<div class="q-col q-queue">
    <div class="q-head"><h3>已提交 <small>按游戏时间执行</small></h3></div>
    ${active.length === 0 && finished.length === 0 && snap.timed.length === 0
      ? html`<div class="q-empty"><p>队列是空的。提交草案后，作业会按顺序在这里执行。</p></div>`
      : html`<ol class="q-list">
          ${snap.timed.map((t) => html`<li key=${t.id} class="q-item is-timed">
            <span class="q-num mono">${fmtT(t.atMs)}</span>
            <div class="q-main"><b>${describeCommand(snap, t.cmd)}</b><small>定时命令 ${t.id}</small></div>
            <${Mark} tone="idle">已定时<//>
            <div class="q-btns"><button type="button" title="取消定时命令"
              onClick=${() => dispatch({ type: 'CancelTimed', id: t.id })}><${Icon} name="trash" /></button></div>
          </li>`)}
          ${active.map(row)}
          ${finished.map(row)}
        </ol>`}
  </div>`;
}

function QueueTab({ snap }) {
  return html`<div class="tab-body tab-queue">
    <${DraftList} snap=${snap} />
    <${QueueList} snap=${snap} />
  </div>`;
}

// —— 事件 ——

const FILTERS = [
  ['all', '全部'],
  ['cmd', '命令'],
  ['job', '作业'],
  ['obj', '目标与影响'],
  ['verify', '验证'],
];

function selectRef(snap, ref) {
  if (!ref) return;
  if (snap.devices[ref]) select('device', ref);
  else if (snap.links[ref]) select('link', ref);
  else if (snap.jobs[ref]) select(ref === 'backup-01' ? 'workload' : 'job', ref === 'backup-01' ? 'wl-backup' : ref);
  else if (snap.workloads[ref]) select('workload', ref);
}

function EventsTab({ snap }) {
  const f = S.eventFilter;
  const items = snap.log
    .filter((e) => f === 'all' || e.kind === f || (f === 'obj' && e.kind === 'impact'))
    .slice(-250)
    .reverse();
  const icon = { good: 'check', bad: 'x', warn: 'warn', info: 'dot' };
  return html`<div class="tab-body tab-events">
    <div class="ev-filters" role="group" aria-label="筛选事件">
      ${FILTERS.map(([id, name]) => html`<button type="button" key=${id} class=${cx('chip', 'chip-btn', f === id && 'is-on')}
        onClick=${() => set({ eventFilter: id })}>${name}</button>`)}
      <span class="dim">最新的在上</span>
    </div>
    ${items.length === 0
      ? html`<div class="q-empty"><p>还没有事件。时钟走起来以后，作业、命令和目标的变化都会记在这里。</p></div>`
      : html`<ol class="ev-list">
          ${items.map((e) => html`<li key=${e.seq} class=${cx('ev', `tone-${e.tone}`, e.ref && 'is-click')} onClick=${() => selectRef(snap, e.ref)}>
            <span class="mono ev-t">${fmtT(e.t)}</span>
            <${Icon} name=${icon[e.tone]} size=${12} />
            <span class="ev-msg">${e.msg}</span>
          </li>`)}
        </ol>`}
  </div>`;
}

// —— 验证 ——

function Checks({ checks }) {
  return html`<ul class="d-checks">
    ${checks.map((c) => html`<li key=${c.id} class=${c.ok ? 'is-ok' : 'is-bad'}>
      <${Icon} name=${c.ok ? 'check' : 'x'} size=${12} /><div><b>${c.name}</b><small>${c.text}</small></div></li>`)}
  </ul>`;
}

function VerifyTab({ snap }) {
  const records = [...snap.validations].reverse();
  return html`<div class="tab-body tab-verify">
    <div class="q-col">
      <div class="q-head"><h3>访问关系 <small>按当前世界实时计算</small></h3></div>
      <${Checks} checks=${snap.net.access.map((r) => ({ id: r.id, ok: r.ok, name: `${r.kind === 'allow' ? '允许' : '禁止'}：${r.label}`, text: r.summary }))} />
    </div>
    <div class="q-col">
      <div class="q-head"><h3>交付验证记录 <small>每次验证留一条</small></h3></div>
      ${records.length === 0
        ? html`<div class="q-empty"><p>还没有进行过交付验证。</p>
            <p class="dim">验证会检查节点状态、地址、允许与禁止的访问关系，以及上线后的吞吐。</p></div>`
        : records.map((v) => html`<details key=${v.jobId} class="verify-rec" open=${v === records[0]}>
            <summary><span class="mono">${fmtT(v.t)}</span>
              <${Mark} tone=${v.passed ? 'good' : 'bad'}>${v.passed ? '通过' : `未通过 ${v.checks.filter((c) => !c.ok).length} 项`}<//></summary>
            <${Checks} checks=${v.checks} />
          </details>`)}
    </div>
  </div>`;
}

// —— CLI ——

class CliTab extends Component {
  constructor() {
    super();
    this.state = { value: '' };
  }

  componentDidMount() {
    this.scroll();
  }

  componentDidUpdate() {
    if (this.lastLen !== S.cli.out.length) this.scroll();
  }

  scroll() {
    this.lastLen = S.cli.out.length;
    if (this.out) this.out.scrollTop = this.out.scrollHeight;
  }

  onKey = (e) => {
    const cli = S.cli;
    if (e.key === 'Enter') {
      cliRun(this.state.value);
      this.setState({ value: '' });
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (cli.history.length === 0) return;
      const max = cli.history.length;
      cli.cursor = e.key === 'ArrowUp' ? Math.min(max - 1, cli.cursor + 1) : Math.max(-1, cli.cursor - 1);
      this.setState({ value: cli.cursor < 0 ? '' : cli.history[max - 1 - cli.cursor] });
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const options = completeCli(S.game, this.state.value);
      if (options.length === 1) {
        this.setState({ value: this.state.value.replace(/\S*$/, options[0]) + ' ' });
      } else if (options.length > 1) {
        cli.out = [...cli.out, { kind: 'text', tone: 'dim', text: options.join('  ') }];
        this.forceUpdate();
      }
    }
    e.stopPropagation();
  };

  render() {
    const out = S.cli.out;
    return html`<div class="tab-body tab-cli" onClick=${() => this.input?.focus()}>
      <div class="cli-out" ref=${(el) => (this.out = el)} tabindex="0" aria-label="CLI 输出">
        ${out.length === 0 && html`<div class="cli-hello">
          <p>仿真 CLI：与界面读取同一份世界状态，变更走同一个命令入口。输入 <b>help</b> 查看全部命令，Tab 补全，↑↓ 翻历史。</p>
          <p class="dim">试试：<a role="button" tabindex="0" onClick=${() => cliRun('show links')}>show links</a> ·
            <a role="button" tabindex="0" onClick=${() => cliRun('show flows wl-online')}>show flows wl-online</a> ·
            <a role="button" tabindex="0" onClick=${() => cliRun('show route leaf-a')}>show route leaf-a</a> ·
            <a role="button" tabindex="0" onClick=${() => cliRun('preview')}>preview</a></p>
          <p class="dim">在这里输入的变更命令会直接提交，不经过草案。</p>
        </div>`}
        ${out.map((b, i) => {
          if (b.kind === 'input') return html`<div key=${i} class="cli-in"><span>${fmtT(b.t)} dc></span> ${b.text}</div>`;
          if (b.kind === 'table') {
            return html`<table key=${i} class="cli-table">
              <thead><tr>${b.head.map((h, k) => html`<th key=${k}>${h}</th>`)}</tr></thead>
              <tbody>${b.rows.map((r, k) => html`<tr key=${k}>${r.map((c, m) => html`<td key=${m}>${c}</td>`)}</tr>`)}</tbody>
            </table>`;
          }
          return html`<div key=${i} class=${cx('cli-line', `tone-${b.tone}`)}>${b.text}</div>`;
        })}
      </div>
      <div class="cli-prompt">
        <label for="cli-input">dc></label>
        <input id="cli-input" ref=${(el) => (this.input = el)} type="text" autocomplete="off" spellcheck=${false}
          placeholder="输入命令，例如 show links" value=${this.state.value}
          onInput=${(e) => this.setState({ value: e.target.value })} onKeyDown=${this.onKey} />
        <${Button} small icon="doc" onClick=${() => cliRun('help')}>命令列表（${CLI_COMMANDS.length}）<//>
      </div>
    </div>`;
  }
}

// —— 容器 ——

const TABS = [
  ['queue', '变更', 'edit'],
  ['events', '事件', 'clock'],
  ['verify', '验证', 'check'],
  ['cli', 'CLI', 'term'],
];

const TICK_ICON = { good: 'check', bad: 'x', warn: 'warn' };

/** 标签栏里的一行：最近发生的一件事。点它打开事件记录并选中相关对象。 */
function Ticker({ snap, collapsed }) {
  let last = null;
  for (let i = snap.log.length - 1; i >= 0; i -= 1) {
    if (snap.log[i].kind !== 'cmd') {
      last = snap.log[i];
      break;
    }
  }
  if (!last || (S.tab === 'events' && !collapsed)) return html`<span class="tabs-space"></span>`;
  return html`<button type="button" class=${cx('ticker', `tone-${last.tone}`)} title="最近的事件：点击查看全部记录"
    onClick=${() => { setTab('events'); set({ bottomCollapsed: false }); }}>
    <${Icon} name=${TICK_ICON[last.tone] ?? 'dot'} size=${12} />
    <span class="mono">${fmtT(last.t)}</span><span class="ticker-text">${last.msg}</span>
  </button>`;
}

export function Bottom() {
  const snap = S.snap;
  const pending = Object.values(snap.jobs).filter((j) => j.kind !== 'backup' && (j.state === 'waiting' || j.state === 'running')).length;
  const badge = { queue: S.draft.length ? `草案 ${S.draft.length}` : pending ? `${pending}` : '', events: '', verify: '', cli: '' };
  // 没有草案也没有队列时面板先收着；玩家点过标签或开合按钮之后就听玩家的。收着的时候哪个标签都不算“当前”
  const collapsed = isBottomCollapsed();
  return html`<section class=${cx('bottom', collapsed && 'is-collapsed')}>
    <div class="tabs" role="tablist">
      ${TABS.map(([id, name, icon]) => html`<button type="button" role="tab" key=${id} aria-selected=${!collapsed && S.tab === id}
        class=${cx('tab', !collapsed && S.tab === id && 'is-on')} onClick=${() => { setTab(id); set({ bottomCollapsed: false }); }}>
        <${Icon} name=${icon} /><span>${name}</span>${badge[id] && html`<em>${badge[id]}</em>`}
      </button>`)}
      <${Ticker} snap=${snap} collapsed=${collapsed} />
      <button type="button" class="tab tab-toggle" aria-expanded=${!collapsed} onClick=${() => set({ bottomCollapsed: !collapsed })}
        title=${collapsed ? '展开面板' : '收起面板，给场景留出更多空间'}>
        <${Icon} name=${collapsed ? 'up' : 'down'} /><span>${collapsed ? '展开' : '收起'}</span>
      </button>
    </div>
    ${!collapsed && (S.tab === 'queue' ? html`<${QueueTab} snap=${snap} />`
      : S.tab === 'events' ? html`<${EventsTab} snap=${snap} />`
        : S.tab === 'verify' ? html`<${VerifyTab} snap=${snap} />`
          : html`<${CliTab} />`)}
  </section>`;
}
