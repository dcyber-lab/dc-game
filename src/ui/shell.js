// 对话框外壳。按 Esc 或右上角关闭；打开期间游戏时钟暂停。

import { html, cx, Component } from './h.js';
import { closeModal } from './store.js';
import { Icon } from './kit.js';
import { GuideTip } from './guide.js';

export class Shell extends Component {
  componentDidMount() {
    this.el?.focus();
  }

  render({ title, kicker, size = 'md', children, foot, onClose = closeModal, tip, tipAction }) {
    return html`<div class="modal-host">
      <div class=${cx('modal', `modal-${size}`)} role="dialog" aria-modal="true" aria-label=${title} tabindex="-1"
        ref=${(el) => (this.el = el)}>
        <header class="modal-head">
          <div>${kicker && html`<span class="d-kicker">${kicker}</span>`}<h2>${title}</h2></div>
          <button type="button" class="d-close" aria-label="关闭" title="关闭（Esc）" onClick=${onClose}><${Icon} name="x" /></button>
        </header>
        <div class="modal-body"><${GuideTip} tip=${tip} action=${tipAction} />${children}</div>
        ${foot && html`<footer class="modal-foot">${foot}</footer>`}
      </div>
    </div>`;
  }
}
