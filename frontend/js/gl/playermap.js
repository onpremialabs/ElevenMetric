/* Every player in the catalogue as a point: two axes flat, three in depth.
 *
 * Twenty thousand marks is past what SVG can hold at sixty frames a second,
 * which is the reason this one is WebGL rather than a chart primitive. Axes,
 * ticks and names stay in the DOM so they are sharp, themed and selectable.
 */

import { el } from '../ui.js';
import {
  Stage, attributes, gestures, multiply, orbit, perspective, program, project,
  reducedMotion, rgb,
} from './core.js';

const HIDDEN = -9;                            // marks a point with no value on an axis
const MARGIN = { left: 46, right: 12, top: 12, bottom: 36 };

export class PlayerMap {
  /** `colors` maps a group index to a CSS colour. */
  constructor({ count, colors, label, onPick, onHover }) {
    this.count = count; this.colors = colors;
    this.from = new Float32Array(count * 3).fill(HIDDEN);
    this.to = new Float32Array(count * 3).fill(HIDDEN);
    this.style = new Float32Array(count * 4);  // r, g, b, state (0 dim, 1 on, 2 off)
    this.mix = 1; this.axes = []; this.names = []; this.dirty = true;
    this.view = { x: 0, y: 0, zoom: 1 };       // flat mode: pan and zoom
    this.camera = { yaw: -0.6, elevation: 0.35, zoom: 1 };
    this.ticks = []; this.tags = []; this.chosen = -1; this.on = 0;
    this.stage = new Stage({ scene: this, label, className: 'gl-map' });
    this.node = this.stage.node;
    this.ring = el('span', { class: 'gl-ring' });
    this.stage.labels.appendChild(this.ring);

    gestures(this.stage, {
      onDrag: (dx, dy, { pan, touch }) => {
        if (this.depth && !pan) this.turn(-dx * 0.007, touch ? 0 : dy * 0.006);
        else if (!this.depth) this.slide(dx, dy);
      },
      onZoom: (factor, at) => this.zoomBy(factor, at),
      onTap: (at) => onPick(this.pick(at)),
      onHover: (at, ev) => {
        const i = at ? this.pick(at) : -1;
        this.stage.canvas.style.cursor = i >= 0 ? 'pointer' : 'grab';
        onHover(i, ev);
      },
      onKey: (key) => this.key(key),
    });
  }

  get depth() { return this.axes.length === 3; }

  /** `axes`: two or three of { label, values, min, max, ticks: [{at, text}],
   *  scale } where `scale` maps a value to 0-1 and null means "not plotted". */
  setAxes(axes) {
    const swap = this.axes.length === axes.length && this.axes.length > 0;
    this.axes = axes;
    this.from = swap && !reducedMotion() ? this.to : null;
    this.to = new Float32Array(this.count * 3);
    for (let i = 0; i < this.count; i += 1) {
      let ok = true;
      for (let a = 0; a < 3; a += 1) {
        const axis = axes[a];
        const v = axis ? axis.values[i] : null;
        if (axis && (v === null || v === undefined)) ok = false;
        this.to[i * 3 + a] = axis && ok ? axis.scale(v) * 2 - 1 : 0;
      }
      if (!ok) this.to[i * 3] = HIDDEN;
    }
    if (!this.from) this.from = this.to;
    this.mix = this.from === this.to ? 1 : 0;
    this.view = { x: 0, y: 0, zoom: 1 };
    this.dirty = true;
    this.buildTicks();
    this.stage.invalidate();
  }

  /** `groups[i]` picks the colour, `matches[i]` whether a filter kept it. */
  setPoints(groups, matches, filtered) {
    const palette = this.colors.map((c) => rgb(c));
    this.on = 0;
    for (let i = 0; i < this.count; i += 1) {
      this.style.set(palette[groups[i]], i * 4);
      this.style[i * 4 + 3] = matches[i] ? 1 : 0;
      this.on += matches[i];
    }
    this.filtered = filtered;
    this.dirty = true;
    this.stage.invalidate();
  }

  /** Name a handful of points: [[index, text], …], most important first. */
  setNames(names) {
    this.names = names;
    this.tags.forEach((t) => t.remove());
    this.tags = names.map(([, text]) => {
      const tag = el('span', { class: 'gl-chip gl-name', text });
      this.stage.labels.appendChild(tag);
      return tag;
    });
    this.stage.invalidate();
  }

  choose(i) { this.chosen = i; this.stage.invalidate(); }

  /* --- Camera --- */

  turn(yaw, elevation) {
    const c = this.camera;
    c.yaw += yaw;
    c.elevation = Math.max(-0.2, Math.min(1.5, c.elevation + elevation));
    this.stage.invalidate();
  }

  slide(dx, dy) {
    const { v } = this.frameBox();
    this.view.x -= (dx / (v.w / 2)) / this.view.zoom;
    this.view.y += (dy / (v.h / 2)) / this.view.zoom;
    this.clamp();
  }

  clamp() {
    const room = 1 - 1 / this.view.zoom;
    this.view.x = Math.max(-room, Math.min(room, this.view.x));
    this.view.y = Math.max(-room, Math.min(room, this.view.y));
    this.stage.invalidate();
  }

  zoomBy(factor, at) {
    if (this.depth) {
      this.camera.zoom = Math.max(0.7, Math.min(6, this.camera.zoom * factor));
      this.stage.invalidate();
      return;
    }
    const { v } = this.frameBox();
    const next = Math.max(1, Math.min(40, this.view.zoom * factor));
    if (at) {                                  // keep the point under the cursor still
      const nx = ((at[0] - v.x) / v.w) * 2 - 1; const ny = 1 - ((at[1] - v.y) / v.h) * 2;
      this.view.x += nx / this.view.zoom - nx / next;
      this.view.y += ny / this.view.zoom - ny / next;
    }
    this.view.zoom = next;
    this.clamp();
  }

  reset() {
    this.view = { x: 0, y: 0, zoom: 1 };
    this.camera = { yaw: -0.6, elevation: 0.35, zoom: 1 };
    this.stage.invalidate();
  }

  key(key) {
    const move = (dx, dy) => (this.depth ? this.turn(dx * 0.004, -dy * 0.004) : this.slide(-dx, -dy));
    const keys = {
      ArrowLeft: () => move(-30, 0), ArrowRight: () => move(30, 0),
      ArrowUp: () => move(0, -30), ArrowDown: () => move(0, 30),
      '+': () => this.zoomBy(1.3), '=': () => this.zoomBy(1.3),
      '-': () => this.zoomBy(0.77), 0: () => this.reset(),
    };
    keys[key]?.();
    return key in keys;
  }

  /** The plot area in CSS pixels; depth mode uses the whole canvas. */
  frameBox() {
    const { width, height } = this.stage;
    const v = this.depth ? { x: 0, y: 0, w: width, h: height } : {
      x: MARGIN.left, y: MARGIN.top,
      w: Math.max(10, width - MARGIN.left - MARGIN.right),
      h: Math.max(10, height - MARGIN.top - MARGIN.bottom),
    };
    return { v, width, height };
  }

  matrix() {
    const { width, height } = this.stage;
    if (this.depth) {
      const c = this.camera; const aspect = width / height;
      const distance = (5.1 / Math.min(1, aspect * 0.95)) / c.zoom;
      return multiply(perspective(0.72, aspect, 0.1, 60),
        orbit([0, -0.12, 0], c.yaw, c.elevation, distance));
    }
    const { v } = this.frameBox();
    const sx = (v.w / width) * this.view.zoom; const sy = (v.h / height) * this.view.zoom;
    const cx = ((v.x + v.w / 2) / width) * 2 - 1; const cy = 1 - ((v.y + v.h / 2) / height) * 2;
    return new Float32Array([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, -0.01, 0,
      cx - this.view.x * sx, cy - this.view.y * sy, 0, 1]);
  }

  pick([px, py]) {
    const m = this.lastMatrix;
    if (!m) return -1;
    const { v } = this.frameBox();
    if (px < v.x || px > v.x + v.w || py < v.y || py > v.y + v.h) return -1;
    let best = -1; let bestD = 14 * 14;
    for (let i = 0; i < this.count; i += 1) {
      const x = this.to[i * 3];
      if (x === HIDDEN || !this.style[i * 4 + 3]) continue;
      const p = project(m, x, this.to[i * 3 + 1], this.to[i * 3 + 2]);
      const dx = (p[0] * 0.5 + 0.5) * this.stage.width - px;
      const dy = (0.5 - p[1] * 0.5) * this.stage.height - py;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /* --- GPU --- */

  setup(gl) {
    this.points = program(gl, `
      in vec3 a; in vec3 b; in vec4 style;
      uniform mat4 m; uniform float mixer; uniform float size; uniform float pass; uniform float depth;
      out vec4 v;
      void main() {
        bool gone = b.x < -5.0 || style.a != pass;
        vec3 p = a.x < -5.0 ? b : mix(a, b, mixer);
        gl_Position = gone ? vec4(2.0, 2.0, 2.0, 1.0) : m * vec4(p, 1.0);
        gl_PointSize = size * (depth > 0.5 ? 5.4 / gl_Position.w : 1.0);
        v = style;
      }`, `
      in vec4 v; uniform float alpha; uniform vec3 dim; out vec4 c;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        float edge = smoothstep(1.0, 1.0 - fwidth(r) * 1.5, r);
        if (edge <= 0.0) discard;
        c = vec4(v.a > 0.5 ? v.rgb : dim, edge * alpha);
      }`);
    this.lines = program(gl, 'in vec3 p; uniform mat4 m; void main() { gl_Position = m * vec4(p, 1.0); }',
      'uniform vec4 ink; out vec4 c; void main() { c = ink; }');
    this.buffers = ['from', 'to', 'style'].map(() => gl.createBuffer());
    this.pointArray = gl.createVertexArray();
    gl.bindVertexArray(this.pointArray);
    attributes(gl, this.buffers[0], [[this.points.at('a'), 3]]);
    attributes(gl, this.buffers[1], [[this.points.at('b'), 3]]);
    attributes(gl, this.buffers[2], [[this.points.at('style'), 4]]);
    this.gridBuffer = gl.createBuffer();
    this.gridArray = gl.createVertexArray();
    gl.bindVertexArray(this.gridArray);
    attributes(gl, this.gridBuffer, [[this.lines.at('p'), 3]]);
    gl.bindVertexArray(null);
    this.dirty = true;
  }

  upload(gl) {
    [this.from, this.to, this.style].forEach((data, i) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[i]);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuffer);
    const grid = this.gridLines();
    this.gridCount = grid.length / 3;
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(grid), gl.STATIC_DRAW);
    this.dirty = false;
  }

  gridLines() {
    const at = (axis) => axis.ticks.map((t) => axis.scale(t.at) * 2 - 1);
    const [x, y, z] = this.axes;
    if (!x) return [];
    if (!z) {
      return [...at(x).flatMap((t) => [t, -1, 0, t, 1, 0]), ...at(y).flatMap((t) => [-1, t, 0, 1, t, 0])];
    }
    // Three faces meeting at the far-bottom-left corner, like graph paper in a box.
    return [
      ...at(x).flatMap((t) => [t, -1, -1, t, -1, 1, t, -1, -1, t, 1, -1]),
      ...at(z).flatMap((t) => [-1, -1, t, 1, -1, t, -1, -1, t, -1, 1, t]),
      ...at(y).flatMap((t) => [-1, t, -1, 1, t, -1, -1, t, -1, -1, t, 1]),
    ];
  }

  draw(gl, stage, dt) {
    if (this.dirty) this.upload(gl);
    if (this.mix < 1) this.mix = Math.min(1, this.mix + dt * 2.2);
    const m = this.lastMatrix = this.matrix();
    const { v, height } = this.frameBox();
    const eased = 1 - (1 - this.mix) ** 3;

    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(v.x * stage.ratio, (height - v.y - v.h) * stage.ratio, v.w * stage.ratio, v.h * stage.ratio);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.lines.id);
    gl.uniformMatrix4fv(this.lines.u.m, false, m);
    gl.uniform4f(this.lines.u.ink, ...rgb('var(--axis)'), 0.55);
    gl.bindVertexArray(this.gridArray);
    gl.drawArrays(gl.LINES, 0, this.gridCount);

    gl.useProgram(this.points.id);
    gl.uniformMatrix4fv(this.points.u.m, false, m);
    gl.uniform1f(this.points.u.mixer, eased);
    gl.uniform1f(this.points.u.depth, this.depth ? 1 : 0);
    gl.uniform3f(this.points.u.dim, ...rgb('var(--text-muted)'));
    gl.bindVertexArray(this.pointArray);
    const grow = this.depth ? Math.sqrt(this.camera.zoom) : Math.min(2.2, this.view.zoom ** 0.35);
    const base = (stage.width < 560 ? 3.4 : 4.6) * grow * stage.ratio;
    // Fewer survivors of a filter can afford to be bigger and more solid.
    const sparse = this.on < 400;
    if (this.filtered) {
      gl.uniform1f(this.points.u.pass, 0);
      gl.uniform1f(this.points.u.alpha, 0.10);
      gl.uniform1f(this.points.u.size, base * 0.8);
      gl.drawArrays(gl.POINTS, 0, this.count);
    }
    gl.uniform1f(this.points.u.pass, 1);
    gl.uniform1f(this.points.u.alpha, sparse ? 0.95 : 0.6);
    gl.uniform1f(this.points.u.size, base * (sparse ? 1.7 : 1));
    gl.drawArrays(gl.POINTS, 0, this.count);
    gl.bindVertexArray(null);

    this.drawLabels(m, stage, v);
    return this.mix < 1;
  }

  /* --- DOM labels --- */

  buildTicks() {
    this.ticks.forEach((t) => t.node.remove());
    this.ticks = this.axes.flatMap((axis, a) => [
      ...axis.ticks.map((t) => ({ a, at: axis.scale(t.at) * 2 - 1, text: t.text, title: false })),
      { a, at: null, text: axis.label, title: true },
    ]).map((t) => {
      const node = el('span', { class: `gl-tick${t.title ? ' title' : ''}`, text: t.text });
      this.stage.labels.appendChild(node);
      return { ...t, node };
    });
  }

  drawLabels(m, stage, v) {
    const items = []; const { width, height } = stage;
    const ndc = (px, py) => [(px / width) * 2 - 1, 1 - (py / height) * 2];
    for (const t of this.ticks) {
      let x = null; let y = null;
      if (this.depth) {
        const at = t.at ?? 0; const out = t.title ? 1.3 : 1.1;
        const spot = [[at, -out, 1.1], [-1.1, t.at ?? 1.15, 1.1], [out, -1.1, at]][t.a];
        [x, y] = project(m, ...spot);
      } else if (t.title) {
        [x, y] = t.a === 0 ? ndc(v.x + v.w - 40, v.y + v.h + 17) : ndc(v.x + 30, v.y + 2);
      } else {
        const p = project(m, t.a === 0 ? t.at : 0, t.a === 1 ? t.at : 0, 0);
        const px = (p[0] * 0.5 + 0.5) * width; const py = (0.5 - p[1] * 0.5) * height;
        const inside = t.a === 0 ? px >= v.x - 1 && px <= v.x + v.w + 1
          : py >= v.y - 1 && py <= v.y + v.h + 1;
        if (inside) [x, y] = t.a === 0 ? ndc(px, v.y + v.h + 3) : ndc(v.x - 22, py - 7);
      }
      items.push({ node: t.node, x, y, force: t.title });
    }
    this.names.forEach(([i], k) => {
      let x = null; let y = null;
      if (this.to[i * 3] !== HIDDEN) {
        [x, y] = project(m, this.to[i * 3], this.to[i * 3 + 1], this.to[i * 3 + 2]);
        const px = (x * 0.5 + 0.5) * width; const py = (0.5 - y * 0.5) * height;
        if (px < v.x || px > v.x + v.w || py < v.y || py > v.y + v.h - 14) x = null;
        else [, y] = ndc(px, py + 5);
      }
      items.push({ node: this.tags[k], x, y });
    });
    stage.placeLabels(this.mix < 1 ? items.map((t) => (this.tags.includes(t.node) ? { ...t, x: null } : t)) : items);

    const c = this.chosen;
    const show = c >= 0 && this.to[c * 3] !== HIDDEN && this.mix === 1;
    if (show) {
      const [x, y] = project(m, this.to[c * 3], this.to[c * 3 + 1], this.to[c * 3 + 2]);
      this.ring.style.transform = `translate(${((x * 0.5 + 0.5) * width - 9).toFixed(1)}px,${((0.5 - y * 0.5) * height - 9).toFixed(1)}px)`;
      this.ring.style.visibility = Math.abs(x) < 1 && Math.abs(y) < 1 ? 'visible' : 'hidden';
    } else this.ring.style.visibility = 'hidden';
  }
}
