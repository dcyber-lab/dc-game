// 根组件：顶栏 / 主视图 + 详情 / 时间线 / 底部面板（设计文档 5.1）。

import { html, cx, Component } from './h.js';
import { S, subscribe, setView, setSpeed, set, guideClass } from './store.js';
import { TopBar, Timeline, Toasts } from './chrome.js';
import { NetView } from './view-net.js';
import { RoomView } from './view-room.js';
import { BizView } from './view-biz.js';
import { Detail } from './detail.js';
import { Bottom } from './bottom.js';
import { ModalHost } from './modals.js';
import { GuideBar } from './guide.js';
import { Icon, Button } from './kit.js';
import { fmtT } from '../sim/format.js';

const VIEWS = [
  ['net', '网络', '连接、路径与负载'],
  ['room', '机房', '放置与资源'],
  ['biz', '业务', '部署、依赖与交付'],
];

/** 切到后台时自动暂停，回来后提示（设计文档 3.2）。 */
function AutoPauseNotice() {
  if (!S.autoPaused || S.modal) return null;
  return html`<div class="notice" role="status">
    <${Icon} name="pause" />
    <span>页面切到后台时已自动暂停，游戏时间停在 <b class="mono">${fmtT(S.snap.timeMs)}</b>。</span>
    <${Button} small kind="solid" icon="play" onClick=${() => setSpeed(S.resumeSpeed || 1)}>继续<//>
    <${Button} small onClick=${() => set({ autoPaused: false })}>保持暂停<//>
  </div>`;
}

export class App extends Component {
  componentDidMount() {
    this.off = subscribe(() => this.forceUpdate());
  }

  componentWillUnmount() {
    this.off?.();
  }

  render() {
    if (!S.snap) return html`<div class="boot">正在准备机房…</div>`;
    const view = S.view;
    return html`<div class=${cx('app', !S.speed && 'is-paused', S.snap.settled && 'is-settled', S.modal && 'has-modal', S.guide.on && 'has-guide')}>
      <${TopBar} />
      ${S.guide.on && html`<${GuideBar} />`}
      <${AutoPauseNotice} />
      <main class="main">
        <section class="stage" aria-label="主视图">
          <div class=${cx('view-tabs', guideClass('views'))} role="tablist" aria-label="视图" data-guide="views">
            ${VIEWS.map(([id, name, hint]) => html`<button type="button" role="tab" key=${id} aria-selected=${view === id}
              class=${cx('view-tab', view === id && 'is-on')} onClick=${() => setView(id)} title=${hint}>
              <b>${name}</b><span>${hint}</span></button>`)}
          </div>
          ${view === 'net' ? html`<${NetView} />` : view === 'room' ? html`<${RoomView} />` : html`<${BizView} />`}
        </section>
        <${Detail} />
      </main>
      <${Timeline} />
      <${Bottom} />
      <${ModalHost} />
      <${Toasts} />
    </div>`;
  }
}
