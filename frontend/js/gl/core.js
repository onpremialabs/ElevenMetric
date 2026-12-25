/* WebGL2 plumbing shared by the pitch and the player map.
 *
 * No library: the product ships without a build step or runtime dependencies,
 * and two scenes do not justify changing that. What lives here is what both
 * need — matrices, shader compilation, and a canvas that survives being
 * resized, rotated, backgrounded and having its context taken away.
 */

import { el } from '../ui.js';

/* --- Matrices (column-major, as WebGL wants them) ------------------------- */

export function multiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1]
        + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

export function perspective(fovY, aspect, near, far) {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0]);
}

/** View matrix for a camera orbiting `target`. Yaw 0 looks along -Z. */
export function orbit(target, yaw, elevation, distance) {
  const ce = Math.cos(elevation); const se = Math.sin(elevation);
  const cy = Math.cos(yaw); const sy = Math.sin(yaw);
  const back = [sy * ce, se, cy * ce];             // target → camera
  const right = [cy, 0, -sy];
  const up = [-sy * se, ce, -cy * se];
  const eye = target.map((t, i) => t + back[i] * distance);
  const dot = (v) => v[0] * eye[0] + v[1] * eye[1] + v[2] * eye[2];
  return new Float32Array([
    right[0], up[0], back[0], 0,
    right[1], up[1], back[1], 0,
    right[2], up[2], back[2], 0,
    -dot(right), -dot(up), -dot(back), 1]);
}

/** World point → [ndcX, ndcY, w]. */
export function project(m, x, y, z) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [(m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w, w];
}

/* --- Colour ---------------------------------------------------------------- */

const swatch = document.createElement('canvas').getContext('2d');

/** Any CSS colour, custom properties included, as [r, g, b] in 0-1. */
export function rgb(css) {
  const name = /^var\((--[\w-]+)\)$/.exec(css);
  const value = name
    ? getComputedStyle(document.documentElement).getPropertyValue(name[1]).trim() : css;
  swatch.fillStyle = '#888';
  swatch.fillStyle = value;                        // ignored if unparseable
  const hex = swatch.fillStyle;
  if (hex[0] === '#') return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return hex.match(/[\d.]+/g).slice(0, 3).map((v) => v / 255);
}

/* --- Programs --------------------------------------------------------------- */

export function program(gl, vertex, fragment) {
  const p = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, `#version 300 es\nprecision highp float;\n${source}`);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error(`Shader: ${gl.getShaderInfoLog(shader)}`);
    }
    gl.attachShader(p, shader);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`Program: ${gl.getProgramInfoLog(p)}`);
  }
  const uniforms = {};
  const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
  for (let i = 0; i < count; i += 1) {
    const { name } = gl.getActiveUniform(p, i);
    uniforms[name] = gl.getUniformLocation(p, name);
  }
  return { id: p, u: uniforms, at: (name) => gl.getAttribLocation(p, name) };
}

/** Describe an interleaved float buffer: `layout` is [[location, size], …]. */
export function attributes(gl, buffer, layout, divisor = 0) {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = layout.reduce((sum, [, size]) => sum + size, 0) * 4;
  let offset = 0;
  for (const [location, size] of layout) {
    if (location >= 0) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
      gl.vertexAttribDivisor(location, divisor);
    }
    offset += size * 4;
  }
}

/* --- Support ---------------------------------------------------------------- */

let supported = null;

export function webglSupported() {
  if (supported === null) {
    const gl = document.createElement('canvas').getContext('webgl2');
    supported = Boolean(gl);
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  return supported;
}

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* --- Stage -------------------------------------------------------------------- */

/* Browsers allow around sixteen live contexts and drop the oldest without
 * asking, so every stage is released when its tab goes away. */
const live = new Set();

export function disposeStages() { for (const stage of [...live]) stage.dispose(); }

/**
 * A responsive canvas with a DOM label layer over it.
 *
 * `scene.setup(gl)` creates GPU resources and runs again after a lost context;
 * `scene.draw(gl, stage, dt)` paints one frame and returns true to ask for
 * another. Nothing is drawn while nothing changes, so an idle tab costs nothing.
 */
export class Stage {
  constructor({ scene, label, className = '' }) {
    this.scene = scene;
    this.canvas = el('canvas', { tabindex: 0, role: 'img', 'aria-label': label });
    this.labels = el('div', { class: 'gl-labels', 'aria-hidden': 'true' });
    this.node = el('div', { class: `gl-stage ${className}` }, this.canvas, this.labels);
    this.width = 0; this.height = 0;
    this.frame = null; this.last = null; this.ready = false; this.disposed = false;

    this.gl = this.canvas.getContext('webgl2', { antialias: true, alpha: true });
    if (!this.gl) throw new Error('WebGL2 is not available');

    this.canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();                        // without this it never comes back
      this.ready = false;
      cancelAnimationFrame(this.frame); this.frame = null;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      if (!this.disposed) this.start();
    });

    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.node);
    live.add(this);
    this.start();
  }

  start() {
    this.scene.setup(this.gl);
    this.ready = true;
    this.invalidate();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.node;
    if (!w || !h) return;
    // Beyond 2x the eye gains nothing and a phone's GPU pays for it.
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    this.width = w; this.height = h; this.ratio = ratio;
    this.canvas.width = Math.round(w * ratio);
    this.canvas.height = Math.round(h * ratio);
    // Resizing clears the canvas: paint now rather than flash a blank frame.
    this.paint(0);
  }

  get aspect() { return this.width / this.height || 1; }

  invalidate() {
    if (this.frame !== null || this.disposed) return;
    this.frame = requestAnimationFrame((ts) => {
      this.frame = null;
      const dt = this.last === null ? 0 : Math.min(0.1, (ts - this.last) / 1000);
      const again = this.paint(dt);
      this.last = again ? ts : null;
      if (again) this.invalidate();
    });
  }

  paint(dt) {
    if (!this.ready || !this.width || this.disposed) return false;
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    return this.scene.draw(this.gl, this, dt);
  }

  /** Place DOM labels, dropping any that would sit on one already placed.
   *  `items`: [{node, x, y, w}] with ndc x/y (null hides), most important first. */
  placeLabels(items) {
    const taken = [];
    for (const item of items) {
      const { node } = item;
      let show = item.x !== null && Math.abs(item.x) < 1.05 && Math.abs(item.y) < 1.05;
      if (show) {
        if (!node.gw) { node.gw = node.offsetWidth || 40; node.gh = node.offsetHeight || 14; }
        const half = node.gw / 2;
        const px = Math.min(this.width - half - 2,
          Math.max(half + 2, (item.x * 0.5 + 0.5) * this.width));
        const py = (0.5 - item.y * 0.5) * this.height;
        const box = [px - half, py, px + half, py + node.gh];
        show = item.force || !taken.some((t) => box[0] < t[2] && box[2] > t[0]
          && box[1] < t[3] && box[3] > t[1]);
        if (show) {
          taken.push(box);
          node.style.transform = `translate(${(px - half).toFixed(1)}px,${py.toFixed(1)}px)`;
        }
      }
      node.style.visibility = show ? 'visible' : 'hidden';
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    live.delete(this);
    cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/* --- Gestures ------------------------------------------------------------------ */

/**
 * Drag, pinch, wheel, keys and taps on a stage, in CSS pixels.
 *
 * Two decisions keep a scene from trapping the page it sits in: vertical
 * one-finger swipes still scroll (`touch-action` in app.css), and the wheel
 * zooms only once the scene has focus or with ctrl held.
 */
export function gestures(stage, { onDrag, onZoom, onTap, onHover, onKey }) {
  const { canvas } = stage;
  const active = new Map();
  let travelled = 0; let spread = null;

  const at = (ev) => {
    const box = canvas.getBoundingClientRect();
    return [ev.clientX - box.left, ev.clientY - box.top];
  };
  const release = (ev) => { active.delete(ev.pointerId); spread = null; };

  canvas.addEventListener('pointerdown', (ev) => {
    if (!active.size) travelled = 0;
    active.set(ev.pointerId, at(ev));
    canvas.setPointerCapture(ev.pointerId);
  });
  canvas.addEventListener('pointermove', (ev) => {
    const now = at(ev);
    const before = active.get(ev.pointerId);
    if (!before) { onHover?.(now, ev); return; }
    active.set(ev.pointerId, now);
    const dx = now[0] - before[0]; const dy = now[1] - before[1];
    travelled += Math.abs(dx) + Math.abs(dy);
    if (active.size === 1) {
      onDrag?.(dx, dy, { pan: ev.shiftKey || (ev.buttons & 2) === 2, touch: ev.pointerType === 'touch' });
      return;
    }
    const [a, b] = [...active.values()];
    const wide = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (spread) onZoom?.(wide / spread, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    spread = wide;
    onDrag?.(dx / 2, dy / 2, { pan: true, touch: true });
  });
  canvas.addEventListener('pointerup', (ev) => {
    const single = active.size === 1;
    release(ev);
    if (single && travelled < 8) onTap?.(at(ev), ev);
  });
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', () => { if (!active.size) onHover?.(null); });
  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
  canvas.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey && document.activeElement !== canvas) return;
    ev.preventDefault();
    onZoom?.(Math.exp(-ev.deltaY * 0.0015), at(ev));
  }, { passive: false });
  canvas.addEventListener('keydown', (ev) => { if (onKey?.(ev.key)) ev.preventDefault(); });
}
