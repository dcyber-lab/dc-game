// 新手引导的界面：顶栏下面的引导条、对话框里的提示，以及“替我做这一步”。
//
// 该做哪一步、每一步怎么说，都在 guide-steps.js 里由世界状态推出来；这里只负责把它摆到界面上。
// “替我做这一步”走的也是玩家自己会走的入口：把建议的命令放进草案、点预演、点提交、让时钟走。

import { html, cx, Component } from './h.js';
import {
  S, guideNow, guideAck, guideSkip, guideStop, guideFlash, select, setTab, set, setSpeed,
  draftPut, tryCommand, runPreview, commitDraft, toast, newGame, loadCheckpoint, isBottomCollapsed,
} from './store.js';
import { Icon, Button } from './kit.js';
import { SUGGEST, ruleText, sameRate } from './guide-steps.js';
import { fmtT, fmtClock } from '../sim/format.js';

const AUTO_TITLE = {
  preview: '打开预演报告',
  commit: '提交草案',
  run: '用 4 倍速让时钟走起来',
};

/** “替我做这一步”。 */
function runAuto(auto) {
  if (auto.kind === 'draft') {
    for (const cmd of auto.commands) {
      const { result } = tryCommand(cmd);
      if (!result.ok) {
        toast(`这一步没法代做：${result.message}`, 'bad');
        return;
      }
      draftPut(cmd);
    }
    toast(`引导替你做了：${auto.note}。它在草案里，可以随时改。`, 'good', 'guide');
  } else if (auto.kind === 'preview') runPreview();
  else if (auto.kind === 'commit') commitDraft();
  else if (auto.kind === 'run') setSpeed(4);
}

/** “指给我看”：把目标所在的面板露出来，滚到它那里，再闪一下。 */
function reveal(target) {
  if (!target) return;
  if (target.startsWith('act-') && S.sel) select(null); // 规划按钮在“当班概览”里，选中了别的东西时看不到
  if (target === 'preview' || target === 'commit') {
    if (S.tab !== 'queue') setTab('queue');
    if (isBottomCollapsed()) set({ bottomCollapsed: false });
  }
  guideFlash(target);
  // 等这一轮重绘完成，目标才在页面上
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const el = document.querySelector(`[data-guide="${target}"]`);
    if (!el) return;
    const calm = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: calm ? 'auto' : 'smooth' });
  }));
}

/** 要点两次才生效的按钮：重来会丢掉这一局的进度。 */
class ConfirmButton extends Component {
  constructor() {
    super();
    this.state = { armed: false };
  }

  componentWillUnmount() {
    clearTimeout(this.timer);
  }

  click = () => {
    if (!this.state.armed) {
      this.setState({ armed: true });
      this.timer = setTimeout(() => this.setState({ armed: false }), 4000);
      return;
    }
    clearTimeout(this.timer);
    this.setState({ armed: false });
    this.props.onConfirm();
  };

  render({ children, icon }, { armed }) {
    return html`<${Button} small kind=${armed ? 'primary' : 'solid'} icon=${icon} onClick=${this.click}>${armed ? '再点一次确认' : children}<//>`;
  }
}

/** 顶栏下面的引导条。 */
export class GuideBar extends Component {
  constructor() {
    super();
    this.state = { away: false };
  }

  componentDidMount() {
    this.measure();
    this.probe();
    if (typeof ResizeObserver === 'function' && this.el) {
      this.observer = new ResizeObserver(() => this.measure());
      this.observer.observe(this.el);
    }
  }

  componentDidUpdate() {
    if (!this.observer) this.measure();
    this.probe();
  }

  /**
   * 这一步要点的东西现在在不在页面上。比如选中了一台设备，右侧的“规划变更”就被它的详情换掉了；
   * 这时候不替玩家切走（他可能正在看），只把“指给我看”标出来。
   */
  probe() {
    const target = S.modal ? null : guideNow()?.target;
    const away = Boolean(target) && !document.querySelector(`[data-guide="${target}"]`);
    if (away !== this.state.away) this.setState({ away });
  }

  componentWillUnmount() {
    this.observer?.disconnect();
    document.documentElement.style.removeProperty('--guide-h');
  }

  /** 把自己的高度告诉样式表：提示条要让到引导条下面去。 */
  measure() {
    if (this.el) document.documentElement.style.setProperty('--guide-h', `${Math.ceil(this.el.getBoundingClientRect().height)}px`);
  }

  render() {
    const g = guideNow();
    if (!g) return null;
    const { step, item, warning } = g;
    const cp = S.checkpoints['pre-maint'];
    const canGoBack = warning?.kind === 'lost' && cp && S.snap.timeMs > cp.timeMs && !warning.lost.includes('delivery');
    const last = step.id === 'finish';
    const away = this.state.away;

    return html`<aside class="guide" aria-label="新手引导" ref=${(el) => (this.el = el)}>
      <div class="guide-step">
        <span class="guide-badge">引导</span>
        <span class="guide-count" aria-label=${`第 ${g.index + 1} 步，共 ${g.total} 步`}>${g.index + 1} / ${g.total}</span>
        <span class="guide-dots" aria-hidden="true">
          ${g.steps.map((s, i) => html`<i key=${s.id} class=${cx(s.done && 'is-done', i === g.index && 'is-now')}></i>`)}
        </span>
      </div>
      <div class="guide-main">
        <div class="guide-head">
          <h2>${step.title}</h2>
          ${step.items.length > 1 && html`<ol class="guide-items">
            ${step.items.map((it, i) => html`<li key=${it.id} class=${cx(it.done && 'is-done', it === item && 'is-now')}>
              ${it.done ? html`<${Icon} name="check" size=${11} />` : html`<i>${i + 1}</i>`}<span>${it.label}</span>
            </li>`)}
          </ol>`}
        </div>
        <p class="guide-hint" aria-live="polite">${item ? item.hint : step.body}${away && html`
          <b class="guide-away">这一步要点的按钮现在不在屏幕上——点“指给我看”。</b>`}</p>
        ${warning && html`<div class="guide-warn" role="status">
          <${Icon} name="warn" size=${13} /><span>${warning.text}</span>
          ${canGoBack && html`<${ConfirmButton} icon="retry" onConfirm=${() => loadCheckpoint('pre-maint')}>回到检查点 ${fmtT(cp.timeMs)}<//>`}
          ${(warning.kind === 'lost' || warning.kind === 'late') && html`<${ConfirmButton} icon="retry" onConfirm=${newGame}>整关重试<//>`}
        </div>`}
      </div>
      <div class="guide-acts">
        ${step.ack && html`<${Button} small kind="primary" icon=${last ? 'check' : 'next'}
          onClick=${() => (last ? guideStop() : guideAck(step.id))}>${step.ack}<//>`}
        ${item?.auto && html`<${Button} small kind="solid" icon="play" onClick=${() => runAuto(item.auto)}
          title=${`引导替你${item.auto.note ?? AUTO_TITLE[item.auto.kind]}`}>替我做这一步<//>`}
        ${g.target && !(last && !S.snap.settled) && html`<${Button} small icon="eye" kind=${away ? 'solid' : 'ghost'} pulse=${away}
          onClick=${() => reveal(g.target)} title="把这一步要点的地方指出来">指给我看<//>`}
        ${!last && html`<${Button} small onClick=${() => guideSkip(step.id)} title="不做这一步，直接看下一步">跳过<//>`}
        ${!last && html`<${Button} small icon="x" onClick=${guideStop} title="关闭引导（顶栏的“引导”可以再打开）">结束引导<//>`}
      </div>
    </aside>`;
  }
}

// —— 对话框里的提示 ——

/**
 * 某个对话框里该提示什么。
 * @param {string} type 对话框类型
 * @param {object} [local] 对话框自己的状态里引导关心的部分
 * @returns {{text: string, focus?: string, fill?: object}|null}
 *   focus 是这时候该点的控件（由对话框决定怎么标出来）；fill 是可以替玩家填好的内容
 */
export function guideTip(type, local = {}) {
  const g = guideNow();
  if (!g) return null;
  const snap = S.snap;
  const o = snap.objectives;
  const dev = snap.devices[o.maintenance.deviceId];

  switch (type) {
    case 'place': {
      if (local.empty) return null;
      const label = snap.racks[SUGGEST.rackId].label;
      if (local.ok) return { text: '选好了。点右下角的“加入草案”——草案不占用任何资源，之后还能改。', focus: 'save' };
      return {
        text: `第一次玩建议点表格最后一行的“全放 ${label}”：机柜 ${label} 是空的，机位、电力和接入口都够。` +
          '下面的卡片会算出放进去之后各机柜的余量，以及新业务的数据要走哪条路。',
        focus: 'all',
      };
    }
    case 'netcfg': {
      if (local.empty) return { text: '网段和网关是配在服务器所在的接入交换机上的：先规划“放置服务器”，再回来配置网络。' };
      if (local.ok && local.failing === 0) return { text: '“访问关系检查”已经全部通过。点右下角的“加入草案”。', focus: 'save' };
      if (local.failing === 0) {
        return { text: '访问关系没问题，但这份配置会被拒绝：原因在最下面一行，多半是网段写错了或者和别的网段冲突。点“重新自动分配”可以恢复。' };
      }
      const rules = SUGGEST.policies.map((p, i) => `${'①②'[i]} ${ruleText(snap, p)}`).join('；');
      const fill = SUGGEST.policies.map((p) => ({ ...p }));
      if (local.rules > 0) {
        return {
          text: `“访问关系检查”里还有 ${local.failing} 项没通过，每一项下面写着原因。建议的规则是 ${rules}；` +
            '另外每个网段都要勾上“向 Fabric 宣告这段路由”，否则回包无路可走。也可以让引导替你改好。',
          fill,
        };
      }
      return {
        text: `网段已经自动分好，不用改。访问规则需要两条：${rules}。` +
          '可以点“添加规则”自己选，也可以让引导替你填好。下面的“访问关系检查”全部打勾就对了。',
        fill,
      };
    }
    case 'maint': {
      if (local.late) return { text: `开始时间要正好是 ${fmtClock(o.maintenance.windowStartMs)}（约定的窗口），晚了会被记为没有按窗口执行。` };
      return {
        text: `开始时间保持 ${fmtClock(o.maintenance.windowStartMs)} 就是约定的窗口，直接点“加入草案”。提交之后到点自动开始。`,
        focus: local.ok ? 'save' : null,
      };
    }
    case 'rate': {
      // 引导条上“让每一项都达成”建议的限速里，还没安排上的第一条（一次对话框加一条）
      const cmd = g.item?.id === 'fix' && g.item.modal === 'rate' ? g.item.auto?.commands[0] : null;
      if (!cmd || local.editing) return null;
      if (local.cmd && sameRate(local.cmd, cmd)) return { text: '就是这样。点“加入草案”。', focus: 'save' };
      const restore = Number(cmd.gbps) !== SUGGEST.throttleGbps; // 第二条：维护结束后恢复
      const when = cmd.executeAtMs === undefined
        ? '选“提交后立即生效”'
        : `选“定时”，时间填 ${fmtClock(cmd.executeAtMs)}（维护${restore ? '结束' : '开始'}）`;
      return {
        text: `${restore ? '再加第二条' : '先加第一条'}：点“${cmd.gbps}G”，${when}，再点“加入草案”。` +
          `${restore ? '这样备份只在维护的那一段时间里让路。' : '然后再打开一次“备份限速”，加第二条把速度恢复回来。'}`,
        fill: cmd,
      };
    }
    case 'preview': {
      if (local.stale) return null;
      const commit = local.count > 0 ? 'commit' : null;
      if (g.step.id === 'commit') {
        if (local.final.objectives.delivery.status !== 'met') {
          return { text: '预演显示新客户不能按期交付。关掉报告看引导条上的说明：能改就先改；已经来不及的话，可以接着练手，也可以重来。' };
        }
        return {
          text: `先看最上面的结论和“预计结果”。现在只规划了交付，所以“${dev.name} 维护”那一项打叉是正常的，下一步就安排它。` +
            '确认“新客户交付”能按期，就点右下角的“提交草案”。',
          focus: commit,
        };
      }
      if (g.step.id === 'maint' || g.step.id === 'go') {
        if (local.final.settled?.passed) {
          return { text: '这一次每个条件都能达成。点右下角的“提交草案”，然后让时钟一路跑到结算。', focus: commit };
        }
        return {
          text: '看“预计结果”里哪一项打了叉；下面已经展开的“路径变化与关键时刻”会告诉你是什么时候、因为什么，想看曲线再点开“流量与时间线”。' +
            '关掉报告，引导条上有修正的办法；改完再预演一次。',
        };
      }
      return null;
    }
    case 'review': {
      if (!snap.settled) return null;
      if (snap.settled.passed) {
        return {
          text: '通关了！下面是逐项结果和拿到的成就，方案表现和图表可以点开细看。这只是其中一种解法：点“整关重试”，试试把服务器放进机柜 B，或者新增一条上联。',
        };
      }
      return {
        text: `这一局没过，原因都写在“发生了什么”里。${local.checkpoint ? '点“回到维护前检查点”可以保留已经完成的交付，只重新安排维护和备份；' : ''}` +
          '也可以“整关重试”，引导会接着陪你走。',
        focus: local.checkpoint ? 'checkpoint' : 'retry',
      };
    }
    default:
      return null;
  }
}

/** 对话框顶部的提示条。action 是“替我填好”一类的快捷按钮。 */
export function GuideTip({ tip, action }) {
  if (!tip) return null;
  return html`<div class="guide-tip" role="note">
    <span class="guide-badge">引导</span>
    <p>${tip.text}</p>
    ${action && html`<${Button} small kind="solid" icon="edit" onClick=${action.run}>${action.label}<//>`}
  </div>`;
}
