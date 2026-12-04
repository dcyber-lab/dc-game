// 界面层的渲染入口：Preact 负责 DOM 更新，htm 让模板直接写在 JS 里，不需要构建步骤。

import { h, render, Component, Fragment } from '../vendor/preact.js';
import htm from '../vendor/htm.js';

export const html = htm.bind(h);
export { h, render, Component, Fragment };

/** 拼接 class：cx('a', cond && 'b') → "a b"。 */
export function cx(...parts) {
  return parts.filter(Boolean).join(' ');
}
