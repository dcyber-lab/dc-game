// 入口：启动游戏、驱动时钟、接键盘和页面可见性事件。

import { html, render } from './ui/h.js';
import { App } from './ui/app.js';
import {
  S, boot, tick, onHidden, togglePause, stepNext, closeModal, select, hotState,
} from './ui/store.js';

const root = document.getElementById('app');
render(html`<${App} />`, root);

// 托管页面换新版本时（宿主提供 claude.hot）把这一局带过去：
// snapshot 登记“现在的状态”，ready 把上一版留下的快照交给 start；直接打开时没有这个接口。
const hot = globalThis.claude?.hot;
let started = false;
function start(carried) {
  if (started) return;
  started = true;
  boot(carried && typeof carried === 'object' ? carried : null);
}

try {
  hot?.snapshot?.(() => hotState());
} catch {
  // 宿主不接受登记时照常运行
}

if (typeof hot?.ready === 'function') {
  try {
    hot.ready(start);
  } catch {
    start(null);
  }
  // 宿主迟迟不交回快照时不让页面一直停在启动画面
  setTimeout(() => start(null), 3000);
} else {
  start(hot?.data ?? null);
}

function frame(now) {
  tick(now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) onHidden();
});
window.addEventListener('pagehide', onHidden);

// 记住最近一次被鼠标或触摸点中的控件：用键盘（Tab）移过去的焦点不算。
// 不能用 :focus-visible 判断——按下任何键之后它都会成立。
let pointerFocused = null;
window.addEventListener('pointerdown', (e) => {
  pointerFocused = e.target instanceof Element ? e.target.closest('button, a') : null;
}, true);

const typing = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

window.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') pointerFocused = null;
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') {
    if (S.modal) closeModal();
    else if (typing(document.activeElement)) document.activeElement.blur();
    else if (S.sel) select(null);
    return;
  }
  // 没有 href 的链接按钮：回车或空格等同点击
  if (e.target instanceof HTMLAnchorElement && e.target.getAttribute('role') === 'button'
    && (e.key === 'Enter' || (e.key === ' ' && e.target !== pointerFocused))) {
    e.preventDefault();
    e.target.click();
    return;
  }
  if (S.modal || typing(e.target) || !S.snap) return;
  if (e.key === ' ' || e.code === 'Space') {
    // 用键盘把焦点移到某个按钮上时，空格是“按下这个按钮”；
    // 鼠标点过的按钮（比如刚点了倍速）不算，空格照常暂停/继续。
    const el = e.target;
    const onControl = el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement;
    if (onControl && el !== pointerFocused) return;
    e.preventDefault();
    if (onControl) el.blur();
    togglePause();
  } else if (e.key === 'n' || e.key === 'N') {
    stepNext();
  }
});
