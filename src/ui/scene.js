// 场景容器：可缩放、可拖动的 SVG 画布（设计文档 5.1 “可缩放的主视图”）。

import { html, Component } from './h.js';
import { Icon } from './kit.js';

const K_MIN = 1;
const K_MAX = 3.2;

/**
 * 画布与容器同宽高比，布局函数拿到的就是可用的宽和高：
 * 容器够大时接近 1:1 像素（文字不缩小），容器过小时才整体缩小。
 */
export class PanZoom extends Component {
  constructor(props) {
    super(props);
    this.state = { k: 1, x: 0, y: 0, cw: 0, ch: 0 };
    this.drag = null;
    this.moved = false;
  }

  componentDidMount() {
    this.measure = () => {
      if (!this.host) return;
      const cw = Math.round(this.host.clientWidth);
      const ch = Math.round(this.host.clientHeight);
      if (cw > 0 && ch > 0 && (cw !== this.state.cw || ch !== this.state.ch)) this.setState({ cw, ch });
    };
    this.measure();
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(this.measure);
      this.observer.observe(this.host);
    } else {
      addEventListener('resize', this.measure);
    }
  }

  componentWillUnmount() {
    this.observer?.disconnect();
    removeEventListener('resize', this.measure);
  }

  dims() {
    const { minW, minH, maxScale = 1.3 } = this.props;
    const { cw, ch } = this.state;
    if (!cw || !ch) return { w: minW, h: minH, s: 1 };
    const s = Math.min(maxScale, cw / minW, ch / minH);
    return { w: cw / s, h: ch / s, s };
  }

  /** 指针位置换算到画布坐标。 */
  toView(e) {
    const r = this.svg.getBoundingClientRect();
    const { s } = this.dims();
    return { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s, s };
  }

  clamp(k, x, y) {
    const { w, h } = this.dims();
    return {
      k,
      x: Math.min(0, Math.max(w - w * k, x)),
      y: Math.min(0, Math.max(h - h * k, y)),
    };
  }

  zoomAt(px, py, factor) {
    const { k: k0, x, y } = this.state;
    const k = Math.min(K_MAX, Math.max(K_MIN, k0 * factor));
    this.setState(this.clamp(k, px - (px - x) * (k / k0), py - (py - y) * (k / k0)));
  }

  onWheel = (e) => {
    e.preventDefault();
    const p = this.toView(e);
    this.zoomAt(p.x, p.y, e.deltaY < 0 ? 1.18 : 1 / 1.18);
  };

  onPointerDown = (e) => {
    if (e.button !== 0) return;
    this.drag = { px: e.clientX, py: e.clientY, x: this.state.x, y: this.state.y, s: this.toView(e).s };
    this.moved = false;
  };

  onPointerMove = (e) => {
    if (!this.drag) return;
    const dx = e.clientX - this.drag.px;
    const dy = e.clientY - this.drag.py;
    if (!this.moved && Math.hypot(dx, dy) < 5) return;
    if (!this.moved) {
      this.moved = true;
      try {
        this.svg.setPointerCapture(e.pointerId);
      } catch {
        // 指针捕获只是锦上添花
      }
    }
    this.setState(this.clamp(this.state.k, this.drag.x + dx / this.drag.s, this.drag.y + dy / this.drag.s));
  };

  onPointerUp = () => {
    this.drag = null;
  };

  // 拖动结束时不要把这次松手当成对设备的点击
  onClickCapture = (e) => {
    if (this.moved) {
      e.stopPropagation();
      this.moved = false;
    }
  };

  render({ label, draw, onBackground }) {
    const { w, h } = this.dims();
    // 容器尺寸变了以后，原来的平移量可能越界，画之前再夹一次
    const { k, x, y } = this.clamp(this.state.k, this.state.x, this.state.y);
    const cx = w / 2;
    const cy = h / 2;
    return html`<div class="scene" ref=${(el) => (this.host = el)}>
      <svg ref=${(el) => (this.svg = el)} viewBox=${`0 0 ${w} ${h}`} role="img" aria-label=${label}
        class=${k > 1 ? 'is-zoomed' : ''}
        onWheel=${this.onWheel} onPointerDown=${this.onPointerDown} onPointerMove=${this.onPointerMove}
        onPointerUp=${this.onPointerUp} onPointerCancel=${this.onPointerUp} onClickCapture=${this.onClickCapture}>
        <rect class="scene-bg" x="0" y="0" width=${w} height=${h} onClick=${onBackground} />
        <g transform=${`translate(${x} ${y}) scale(${k})`}>${draw(w, h)}</g>
      </svg>
      <div class="zoom-ctl" role="group" aria-label="缩放">
        <button type="button" title="放大" onClick=${() => this.zoomAt(cx, cy, 1.35)}><${Icon} name="plus" /></button>
        <button type="button" title="缩小" onClick=${() => this.zoomAt(cx, cy, 1 / 1.35)}><span class="minus"></span></button>
        <button type="button" title="还原" class="zoom-reset" disabled=${k === 1}
          onClick=${() => this.setState({ k: 1, x: 0, y: 0 })}>1:1</button>
      </div>
    </div>`;
  }
}

/** 斜线填充：表示尚未生效（草案、施工中）或退出承载的对象。 */
export function Hatch({ id, color = 'var(--ghost)', opacity = 0.28 }) {
  return html`<pattern id=${id} patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)">
    <line x1="0" y1="0" x2="0" y2="7" stroke=${color} stroke-width="2.4" stroke-opacity=${opacity} />
  </pattern>`;
}
