/* The pitch in three dimensions: turf, goals, figures, ball and overlays.
 *
 * World space is metres with the centre spot at the origin: X runs along the
 * pitch, Y is up, and Z points at the main stand, so pitch y (which grows away
 * from it) is negated. Figures are drawn larger than life — at true scale a
 * player is two pixels wide on a phone.
 */

import { el } from '../ui.js';
import { diverging, sequential } from '../charts.js';
import {
  Stage, attributes, gestures, multiply, orbit, perspective, program, project,
  reducedMotion, rgb,
} from './core.js';

const L = 105; const W = 68; const APRON = 5;
const FOV = 0.55;
const FIGURE = 3.7;                    // drawn height over true height
const HEAD = 1.85 * FIGURE;
const RAD = Math.PI / 180;

/** Elevation and yaw per camera. `portrait` turns the pitch to run up a phone. */
export const CAMERAS = {
  broadcast: { label: 'Broadcast', elevation: 50 * RAD, yaw: 0, portrait: [60 * RAD, -90 * RAD] },
  tactical: { label: 'Top', elevation: 89.5 * RAD, yaw: 0, portrait: [89.5 * RAD, -90 * RAD] },
  goal: { label: 'Goal', elevation: 24 * RAD, yaw: -90 * RAD, portrait: [24 * RAD, -90 * RAD] },
};

const LIGHT = `
const vec3 SUN = normalize(vec3(0.35, 0.85, 0.45));
vec3 lit(vec3 base, vec3 n) {
  return base * (0.58 + 0.12 * n.y + 0.42 * max(dot(normalize(n), SUN), 0.0));
}`;

/* --- Meshes ----------------------------------------------------------------- */

/** A figure as [x,y,z, nx,ny,nz, part] vertices. Parts: 0 shirt, 1/2 legs,
 *  3 shorts, 4/5 arms, 6 head. The shader swings 1, 2, 4 and 5. */
function figureMesh() {
  const out = [];
  const tube = (rings, part, cx = 0, cz = 0, sides = 10, flat = 1) => {
    const point = ([y, r], a) => [cx + Math.sin(a) * r, y, cz + Math.cos(a) * r * flat];
    for (let i = 0; i + 1 < rings.length; i += 1) {
      const slope = (rings[i][1] - rings[i + 1][1]) / (rings[i + 1][0] - rings[i][0] || 1e-3);
      for (let s = 0; s < sides; s += 1) {
        const a = (s / sides) * Math.PI * 2; const b = ((s + 1) / sides) * Math.PI * 2;
        const n = (t) => [Math.sin(t), slope, Math.cos(t)];
        const quad = [[rings[i], a], [rings[i], b], [rings[i + 1], b],
          [rings[i], a], [rings[i + 1], b], [rings[i + 1], a]];
        for (const [ring, t] of quad) out.push(...point(ring, t), ...n(t), part);
      }
    }
  };
  // Facing +X: shoulders spread along Z, so the torso is flattened along X.
  const torso = [[1.0, 0.17], [1.25, 0.21], [1.5, 0.26], [1.56, 0.1], [1.57, 0.001]];
  tube(torso, 0, 0, 0, 12, 1.0);
  tube([[0.02, 0.09], [0.12, 0.07], [0.82, 0.1]], 1, 0, 0.1, 8);
  tube([[0.02, 0.09], [0.12, 0.07], [0.82, 0.1]], 2, 0, -0.1, 8);
  tube([[0.68, 0.2], [1.02, 0.18]], 3, 0, 0, 12);
  tube([[0.98, 0.045], [1.5, 0.075], [1.53, 0.001]], 4, 0, 0.3, 7);
  tube([[0.98, 0.045], [1.5, 0.075], [1.53, 0.001]], 5, 0, -0.3, 7);
  const head = [];
  for (let i = 0; i <= 7; i += 1) {
    const t = (i / 7) * Math.PI;
    head.push([1.72 - Math.cos(t) * 0.13, Math.max(0.001, Math.sin(t) * 0.12)]);
  }
  tube(head, 6, 0, 0, 10);
  return new Float32Array(out);
}

function sphereMesh(radius) {
  const out = []; const rows = 8; const cols = 12;
  const v = (i, j) => {
    const t = (i / rows) * Math.PI; const p = (j / cols) * Math.PI * 2;
    return [Math.sin(t) * Math.cos(p), Math.cos(t), Math.sin(t) * Math.sin(p)];
  };
  for (let i = 0; i < rows; i += 1) {
    for (let j = 0; j < cols; j += 1) {
      for (const [a, b] of [[i, j], [i + 1, j], [i + 1, j + 1], [i, j], [i + 1, j + 1], [i, j + 1]]) {
        const n = v(a, b);
        out.push(n[0] * radius, n[1] * radius, n[2] * radius, ...n);
      }
    }
  }
  return out;
}

/** Posts, bar and the frame behind, as thin boxes, at both ends. */
function goalMesh() {
  const out = [];
  const box = (x0, y0, z0, x1, y1, z1) => {
    const face = (n, a, b, c, d) => {
      for (const p of [a, b, c, a, c, d]) out.push(...p, ...n);
    };
    const p = (i, j, k) => [i ? x1 : x0, j ? y1 : y0, k ? z1 : z0];
    face([0, 0, 1], p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1));
    face([0, 0, -1], p(1, 0, 0), p(0, 0, 0), p(0, 1, 0), p(1, 1, 0));
    face([1, 0, 0], p(1, 0, 1), p(1, 0, 0), p(1, 1, 0), p(1, 1, 1));
    face([-1, 0, 0], p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0));
    face([0, 1, 0], p(0, 1, 1), p(1, 1, 1), p(1, 1, 0), p(0, 1, 0));
  };
  const t = 0.14; const half = 3.66; const high = 2.44;
  for (const side of [-1, 1]) {
    const line = side * (L / 2); const back = side * (L / 2 + 2);
    const [a, b] = side > 0 ? [line, back] : [back, line];
    for (const z of [-half, half]) {
      box(line - t, 0, z - t, line + t, high, z + t);
      box(back - t / 3, 0, z - t / 3, back + t / 3, high * 0.75, z + t / 3);
      box(a, 0, z - t / 3, b, t / 1.5, z + t / 3);
    }
    box(line - t, high - t, -half, line + t, high + t, half);
    box(back - t / 3, high * 0.75, -half, back + t / 3, high * 0.75 + t, half);
  }
  return out;
}

/** Turf and markings painted once into a texture; mipmaps do the smoothing. */
function turfCanvas(palette, plain) {
  const scale = 18;
  const c = document.createElement('canvas');
  c.width = (L + APRON * 2) * scale; c.height = (W + APRON * 2) * scale;
  const g = c.getContext('2d');
  g.fillStyle = plain ? palette.plain : palette.apron;
  g.fillRect(0, 0, c.width, c.height);
  g.scale(scale, scale); g.translate(APRON, APRON);
  if (!plain) {
    const bands = 18;
    for (let i = 0; i < bands; i += 1) {
      g.fillStyle = i % 2 ? palette.turfA : palette.turfB;
      g.fillRect((i * L) / bands, 0, L / bands + 0.05, W);
    }
  }
  g.strokeStyle = plain ? palette.plainLine : palette.line;
  g.fillStyle = g.strokeStyle;
  g.lineWidth = 0.24;
  const arc = (x, y, r, from = 0, to = Math.PI * 2) => {
    g.beginPath(); g.arc(x, y, r, from, to); g.stroke();
  };
  const spot = (x, y) => { g.beginPath(); g.arc(x, y, 0.35, 0, Math.PI * 2); g.fill(); };
  g.strokeRect(0, 0, L, W);
  g.beginPath(); g.moveTo(L / 2, 0); g.lineTo(L / 2, W); g.stroke();
  arc(L / 2, W / 2, 9.15); spot(L / 2, W / 2);
  const angle = Math.acos(5.5 / 9.15);
  for (const [x, dir] of [[0, 1], [L, -1]]) {
    for (const [deep, wide] of [[16.5, 40.32], [5.5, 18.32]]) {
      g.strokeRect(dir > 0 ? x : x - deep, (W - wide) / 2, deep, wide);
    }
    spot(x + dir * 11, W / 2);
    if (dir > 0) arc(x + 11, W / 2, 9.15, -angle, angle);
    else arc(x - 11, W / 2, 9.15, Math.PI - angle, Math.PI + angle);
    arc(x, 0, 1, dir > 0 ? 0 : Math.PI / 2, dir > 0 ? Math.PI / 2 : Math.PI);
    arc(x, W, 1, dir > 0 ? -Math.PI / 2 : Math.PI, dir > 0 ? 0 : Math.PI * 1.5);
  }
  return c;
}

/* --- Scene --------------------------------------------------------------------- */

export class Pitch3D {
  constructor({ label = 'Pitch', onSelect = null, onHover = null, followBall = false } = {}) {
    this.players = []; this.ball = null; this.overlay = null; this.chips = [];
    this.onSelect = onSelect; this.onHover = onHover; this.followBall = followBall;
    this.camera = 'broadcast'; this.turned = null; this.zoom = 1; this.pan = [0, 0];
    this.phase = 0; this.follow = [0, 0];
    this.stage = new Stage({ scene: this, label, className: 'gl-pitch' });
    this.node = this.stage.node;
    this.setCamera('broadcast');

    gestures(this.stage, {
      onDrag: (dx, dy, { pan, touch }) => {
        if (pan) this.slide(dx, dy);
        else this.turn(-dx * 0.006, touch ? 0 : dy * 0.005);
      },
      onZoom: (factor) => this.zoomBy(factor),
      onTap: (at) => { const hit = this.pick(at); if (hit) this.onSelect?.(hit); },
      onHover: (at, ev) => {
        const hit = at && this.pick(at);
        this.stage.canvas.style.cursor = hit ? 'pointer' : 'grab';
        this.onHover?.(hit || null, ev);
      },
      onKey: (key) => this.key(key),
    });
  }

  /* --- Camera --- */

  preset() {
    const c = CAMERAS[this.camera];
    return this.stage.aspect < 1 ? { elevation: c.portrait[0], yaw: c.portrait[1] } : c;
  }

  setCamera(name) {
    this.camera = name; this.turned = null; this.zoom = 1; this.pan = [0, 0];
    this.stage.invalidate();
  }

  /** The preset is re-read every frame until the user turns the camera, so
   *  rotating a phone re-frames the pitch but never undoes a chosen angle. */
  angle() { return this.turned || this.preset(); }

  turn(yaw, elevation) {
    const now = this.angle();
    this.turned = {
      yaw: now.yaw + yaw,
      elevation: Math.min(89.5 * RAD, Math.max(10 * RAD, now.elevation + elevation)),
    };
    this.stage.invalidate();
  }

  zoomBy(factor) {
    this.zoom = Math.min(5, Math.max(1, this.zoom * factor));
    if (this.zoom === 1) this.pan = [0, 0];
    this.stage.invalidate();
  }

  slide(dx, dy) {
    const { yaw } = this.angle();
    const metres = (L / this.stage.width) / this.zoom * 1.2;
    const right = -dx * metres; const toward = -dy * metres;
    this.pan[0] += right * Math.cos(yaw) + toward * Math.sin(yaw);
    this.pan[1] += -right * Math.sin(yaw) + toward * Math.cos(yaw);
    this.pan = [Math.max(-L / 2, Math.min(L / 2, this.pan[0])),
      Math.max(-W / 2, Math.min(W / 2, this.pan[1]))];
    this.stage.invalidate();
  }

  key(key) {
    const step = 0.09;
    const moves = {
      ArrowLeft: () => this.turn(-step, 0), ArrowRight: () => this.turn(step, 0),
      ArrowUp: () => this.turn(0, step), ArrowDown: () => this.turn(0, -step),
      '+': () => this.zoomBy(1.25), '=': () => this.zoomBy(1.25),
      '-': () => this.zoomBy(0.8), 0: () => this.setCamera(this.camera),
    };
    moves[key]?.();
    return key in moves;
  }

  /** Pull back until the whole pitch fits, then centre it: a perspective view
   *  of a rectangle is not symmetric about the point the camera looks at. */
  matrix() {
    const { yaw, elevation } = this.angle();
    const { aspect } = this.stage;
    const corners = [];
    for (const x of [-L / 2 - 2.5, L / 2 + 2.5]) {
      for (const z of [-W / 2 - 1, W / 2 + 1]) corners.push([x, 0, z], [x, HEAD, z]);
    }
    const bounds = (distance) => {
      const m = multiply(perspective(FOV, aspect, 1, 900), orbit([0, 0, 0], yaw, elevation, distance));
      const box = [Infinity, -Infinity, Infinity, -Infinity];
      for (const c of corners) {
        const [x, y, w] = project(m, ...c);
        if (w < 1) return null;
        box[0] = Math.min(box[0], x); box[1] = Math.max(box[1], x);
        box[2] = Math.min(box[2], y); box[3] = Math.max(box[3], y);
      }
      return box;
    };
    let near = 20; let far = 800;
    for (let i = 0; i < 22; i += 1) {
      const mid = (near + far) / 2; const b = bounds(mid);
      if (b && b[1] - b[0] < 1.94 && b[3] - b[2] < 1.84) far = mid; else near = mid;
    }
    const b = bounds(far);
    const ease = 1 / this.zoom;            // fully centred at rest, on target when close
    const shift = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0,
      -((b[0] + b[1]) / 2) * ease, -((b[2] + b[3]) / 2 + 0.03) * ease, 0, 1]);
    const t = 1 - ease;
    const target = [this.pan[0] + this.follow[0] * t, 0, this.pan[1] + this.follow[1] * t];
    return multiply(shift, multiply(perspective(FOV, aspect, 1, 900),
      orbit(target, yaw, elevation, far * ease)));
  }

  /* --- Content --- */

  /** `players`: [{id, x, y (metres), color, name, sub, heading, pace, flagged,
   *  selected}]. `pace` 0-1 swings the limbs; `flagged` dashes the ring. */
  setPlayers(players) {
    this.players = players;
    while (this.chips.length < players.length) {
      const chip = el('span', { class: 'gl-chip' });
      this.stage.labels.appendChild(chip);
      this.chips.push(chip);
    }
    this.chips.forEach((chip, i) => {
      const p = players[i];
      const text = p?.name || ''; const sub = p?.sub || '';
      if (chip.dataset.key !== `${text}|${sub}`) {
        chip.dataset.key = `${text}|${sub}`;
        chip.replaceChildren(text, ...(sub ? [el('small', { text: sub })] : []));
        chip.gw = 0;                                // measure again
      }
      chip.classList.toggle('selected', Boolean(p?.selected));
    });
    this.stage.invalidate();
  }

  setBall(x, y) { this.ball = [x - L / 2, W / 2 - y]; this.stage.invalidate(); }

  /** A [rows][cols] grid, row 0 at y=0. `heat` is presence, drawn as relief;
   *  `zones` is signed control, drawn flat with its value printed on it. */
  setOverlay(kind, grid) {
    this.overlay = grid?.length ? { kind, grid } : null;
    this.zoneChips?.forEach((c) => c.remove());
    this.zoneChips = [];
    if (this.overlay && kind === 'zones') {
      this.zoneChips = grid.flat().map((v) => {
        const chip = el('span', { class: 'gl-chip gl-zone',
          text: Math.abs(v) < 0.08 ? '' : `${v > 0 ? '+' : ''}${Math.round(v * 100)}` });
        this.stage.labels.appendChild(chip);
        return chip;
      });
    }
    if (this.stage.ready) this.uploadSurface();     // otherwise setup() will
    this.stage.invalidate();
  }

  pick([px, py]) {
    if (!this.lastMatrix) return null;
    let best = null; let bestD = 26;
    for (const p of this.players) {
      const [x, y] = project(this.lastMatrix, p.x - L / 2, HEAD * 0.5, W / 2 - p.y);
      const d = Math.hypot((x * 0.5 + 0.5) * this.stage.width - px,
        (0.5 - y * 0.5) * this.stage.height - py);
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }

  /* --- GPU --- */

  setup(gl) {
    this.gl = gl;                    // `this.stage` does not exist yet on first run
    const dark = rgb('var(--page)')[0] < 0.5;
    this.palette = {
      turfA: dark ? '#245535' : '#4f9152', turfB: dark ? '#2a5f3c' : '#5a9d5b',
      apron: dark ? '#1c4229' : '#437d47', line: 'rgba(255,255,255,.88)',
      plain: getComputedStyle(document.documentElement).getPropertyValue('--pitch-fill').trim(),
      plainLine: getComputedStyle(document.documentElement).getPropertyValue('--pitch-line').trim(),
    };

    this.turf = program(gl, `
      in vec2 p; uniform mat4 m; out vec2 uv;
      void main() {
        uv = p * 0.5 + 0.5;
        gl_Position = m * vec4(p.x * ${(L / 2 + APRON).toFixed(1)}, 0.0, p.y * ${(W / 2 + APRON).toFixed(1)}, 1.0);
      }`, `
      in vec2 uv; uniform sampler2D map; out vec4 c;
      void main() { c = vec4(texture(map, uv).rgb, 1.0); }`);
    this.solid = program(gl, `
      in vec3 p; in vec3 n; uniform mat4 m; uniform vec3 at; out vec3 vn;
      void main() { vn = n; gl_Position = m * vec4(p + at, 1.0); }`, `
      in vec3 vn; out vec4 c; ${LIGHT}
      void main() { c = vec4(lit(vec3(0.97), vn), 1.0); }`);
    this.disc = program(gl, `
      in vec2 p; in vec4 place; in vec4 ring; uniform mat4 m; out vec2 uv; out vec4 vr;
      void main() {
        uv = p; vr = ring;
        gl_Position = m * vec4(place.x + p.x * place.z, place.w, place.y + p.y * place.z, 1.0);
      }`, `
      in vec2 uv; in vec4 vr; out vec4 c;
      void main() {
        float r = length(uv);
        if (vr.a < 0.5) { c = vec4(0.0, 0.0, 0.0, 0.38 * smoothstep(0.62, 0.1, r)); return; }
        float w = fwidth(r);
        float band = smoothstep(0.78 - w, 0.78, r) * smoothstep(1.0, 1.0 - w, r);
        if (vr.a < 1.5) band *= step(0.0, sin(atan(uv.y, uv.x) * 9.0));
        c = vec4(vr.rgb, band);
      }`);
    this.figure = program(gl, `
      in vec3 p; in vec3 n; in float part;
      in vec4 place; in vec4 kit;
      uniform mat4 m; uniform float phase; uniform float size;
      out vec3 vn; out vec3 base;
      void main() {
        vec3 q = p; vec3 k = n;
        float leg = part == 1.0 || part == 5.0 ? 1.0 : part == 2.0 || part == 4.0 ? -1.0 : 0.0;
        if (leg != 0.0) {
          float hinge = part < 3.0 ? 0.85 : 1.48;
          float a = leg * sin(phase + place.x * 3.0 + place.y) * 0.75 * place.w;
          float s = sin(a), c = cos(a); float y = q.y - hinge;
          q = vec3(q.x * c - y * s, hinge + q.x * s + y * c, q.z);
          k = vec3(k.x * c - k.y * s, k.x * s + k.y * c, k.z);
        }
        q.x += (q.y * 0.10) * place.w;                 // lean into the run
        float s = sin(place.z), c = cos(place.z);
        q = vec3(q.x * c + q.z * s, q.y, -q.x * s + q.z * c) * size;
        vn = vec3(k.x * c + k.z * s, k.y, -k.x * s + k.z * c);
        base = part == 6.0 ? vec3(0.80, 0.77, 0.73)
             : part == 3.0 ? kit.rgb * 0.55
             : part == 1.0 || part == 2.0 ? mix(vec3(0.80, 0.77, 0.73), kit.rgb, step(p.y, 0.42))
             : kit.rgb;
        gl_Position = m * vec4(q.x + place.x, q.y, q.z + place.y, 1.0);
      }`, `
      in vec3 vn; in vec3 base; out vec4 c; ${LIGHT}
      void main() { c = vec4(lit(base, vn), 1.0); }`);
    this.sheet = program(gl, `
      in vec3 p; in vec4 tint; uniform mat4 m; out vec4 v;
      void main() { v = tint; gl_Position = m * vec4(p, 1.0); }`,
    'in vec4 v; out vec4 c; void main() { c = v; }');

    const buffer = (data) => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      if (data) gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
      return b;
    };
    const array = (bind) => {
      const v = gl.createVertexArray();
      gl.bindVertexArray(v); bind(); gl.bindVertexArray(null);
      return v;
    };

    const quad = buffer([-1, -1, 1, -1, -1, 1, 1, 1]);
    this.turfArray = array(() => attributes(gl, quad, [[this.turf.at('p'), 2]]));

    const goals = goalMesh(); const ball = sphereMesh(0.62);
    this.goalCount = goals.length / 6; this.ballCount = ball.length / 6;
    const solids = buffer([...goals, ...ball]);
    this.solidArray = array(() => attributes(gl, solids,
      [[this.solid.at('p'), 3], [this.solid.at('n'), 3]]));

    const mesh = figureMesh();
    this.figureCount = mesh.length / 7;
    const body = buffer(mesh);
    this.instances = buffer(null);
    this.figureArray = array(() => {
      attributes(gl, body, [[this.figure.at('p'), 3], [this.figure.at('n'), 3], [this.figure.at('part'), 1]]);
      attributes(gl, this.instances, [[this.figure.at('place'), 4], [this.figure.at('kit'), 4]], 1);
    });

    this.discs = buffer(null);
    this.discArray = array(() => {
      attributes(gl, quad, [[this.disc.at('p'), 2]]);
      attributes(gl, this.discs, [[this.disc.at('place'), 4], [this.disc.at('ring'), 4]], 1);
    });

    this.sheetBuffer = buffer(null);
    this.sheetArray = array(() => attributes(gl, this.sheetBuffer,
      [[this.sheet.at('p'), 3], [this.sheet.at('tint'), 4]]));
    this.texture = gl.createTexture();
    this.uploadSurface();
  }

  /** Turf texture plus the overlay mesh; both change only with the overlay. */
  uploadSurface() {
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE,
      turfCanvas(this.palette, Boolean(this.overlay)));
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, 8);

    const data = this.overlay
      ? (this.overlay.kind === 'heat' ? heatSheet(this.overlay.grid) : zoneSheet(this.overlay.grid))
      : [];
    this.sheetCount = data.length / 7;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sheetBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
  }

  draw(gl, stage, dt) {
    if (this.followBall && this.ball) {
      const k = 1 - Math.exp(-dt * 4);
      this.follow = this.follow.map((v, i) => v + (this.ball[i] - v) * k);
    }
    const m = this.lastMatrix = this.matrix();
    const moving = !reducedMotion() && this.players.some((p) => p.pace > 0.02);
    if (moving) this.phase += dt * 11;

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.turf.id);
    gl.uniformMatrix4fv(this.turf.u.m, false, m);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.bindVertexArray(this.turfArray);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (this.sheetCount) {
      gl.useProgram(this.sheet.id);
      gl.uniformMatrix4fv(this.sheet.u.m, false, m);
      gl.bindVertexArray(this.sheetArray);
      gl.drawArrays(gl.TRIANGLES, 0, this.sheetCount);
    }

    const discs = []; const figures = [];
    for (const p of this.players) {
      const x = p.x - L / 2; const z = W / 2 - p.y;
      const colour = p.rgb || (p.rgb = rgb(p.color));
      discs.push(x + 0.5, z - 0.3, 3.2, 0.04, 0, 0, 0, 0);
      if (p.selected) discs.push(x, z, 3.2, 0.07, 1, 1, 1, 2);
      else if (p.flagged) discs.push(x, z, 3.0, 0.07, ...rgb('var(--warning)'), 1);
      figures.push(x, z, p.heading ?? 0, moving ? p.pace || 0 : 0, ...colour, 1);
    }
    if (this.ball) discs.push(this.ball[0] + 0.15, this.ball[1], 1.3, 0.05, 0, 0, 0, 0);

    gl.depthMask(false);
    gl.useProgram(this.disc.id);
    gl.uniformMatrix4fv(this.disc.u.m, false, m);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.discs);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(discs), gl.DYNAMIC_DRAW);
    gl.bindVertexArray(this.discArray);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, discs.length / 8);
    gl.depthMask(true);

    gl.useProgram(this.figure.id);
    gl.uniformMatrix4fv(this.figure.u.m, false, m);
    gl.uniform1f(this.figure.u.phase, this.phase);
    gl.uniform1f(this.figure.u.size, FIGURE);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(figures), gl.DYNAMIC_DRAW);
    gl.bindVertexArray(this.figureArray);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, this.figureCount, figures.length / 8);

    gl.useProgram(this.solid.id);
    gl.uniformMatrix4fv(this.solid.u.m, false, m);
    gl.bindVertexArray(this.solidArray);
    gl.uniform3f(this.solid.u.at, 0, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, this.goalCount);
    if (this.ball) {
      gl.uniform3f(this.solid.u.at, this.ball[0], 0.62, this.ball[1]);
      gl.drawArrays(gl.TRIANGLES, this.goalCount, this.ballCount);
    }
    gl.bindVertexArray(null);

    this.drawLabels(m, stage);
    return moving;
  }

  drawLabels(m, stage) {
    const items = this.chips.map((node, i) => {
      const p = this.players[i];
      if (!p?.name) return { node, x: null };
      const [x, y, depth] = project(m, p.x - L / 2, 0, W / 2 - p.y);
      return { node, x, y: y - 0.012, depth, force: p.selected };
    }).sort((a, b) => (b.force || 0) - (a.force || 0) || (a.depth || 0) - (b.depth || 0));
    if (this.zoneChips?.length) {
      const { grid } = this.overlay; const cols = grid[0].length;
      this.zoneChips.forEach((node, i) => {
        const r = Math.floor(i / cols); const c = i % cols;
        const [x, y] = project(m, ((c + 0.5) / cols - 0.5) * L, 0, (0.5 - (r + 0.5) / grid.length) * W);
        items.push({ node, x, y: y + 9 / stage.height * 2 });
      });
    }
    stage.placeLabels(items);
  }
}

/* --- Overlay meshes -------------------------------------------------------------- */

function heatSheet(grid) {
  const rows = grid.length; const cols = grid[0].length;
  const max = Math.max(...grid.flat()) || 1;
  const value = (u, v) => {                       // bilinear between cell centres
    const c = Math.min(cols - 1, Math.max(0, u * cols - 0.5));
    const r = Math.min(rows - 1, Math.max(0, v * rows - 0.5));
    const c0 = Math.floor(c); const r0 = Math.floor(r);
    const c1 = Math.min(cols - 1, c0 + 1); const r1 = Math.min(rows - 1, r0 + 1);
    const a = grid[r0][c0] + (grid[r0][c1] - grid[r0][c0]) * (c - c0);
    const b = grid[r1][c0] + (grid[r1][c1] - grid[r1][c0]) * (c - c0);
    return (a + (b - a) * (r - r0)) / max;
  };
  // The chart ramp is stepped for legends; a surface needs it continuous.
  const stops = [0, 1, 2, 3, 4, 5, 6].map((i) => rgb(sequential((i + 0.5) / 7)));
  const ramp = Array.from({ length: 33 }, (_, i) => {
    const at = (i / 32) * 6; const k = Math.min(5, Math.floor(at));
    return stops[k].map((v, ch) => v + (stops[k + 1][ch] - v) * (at - k));
  });
  const vertex = (u, v) => {
    const t = value(u, v);
    return [(u - 0.5) * L, 0.06 + t * 7, (0.5 - v) * W,
      ...ramp[Math.round(t * 32)], Math.min(0.92, t * 5)];
  };
  return surface(84, 54, vertex);
}

function zoneSheet(grid) {
  const rows = grid.length; const cols = grid[0].length;
  const out = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const tint = [...rgb(diverging(grid[r][c])), 0.85];
      const x0 = (c / cols - 0.5) * L + 0.3; const x1 = ((c + 1) / cols - 0.5) * L - 0.3;
      const z0 = (0.5 - r / rows) * W - 0.3; const z1 = (0.5 - (r + 1) / rows) * W + 0.3;
      for (const [x, z] of [[x0, z0], [x1, z0], [x1, z1], [x0, z0], [x1, z1], [x0, z1]]) {
        out.push(x, 0.05, z, ...tint);
      }
    }
  }
  return out;
}

function surface(nx, ny, vertex) {
  const out = [];
  const points = [];
  for (let j = 0; j <= ny; j += 1) for (let i = 0; i <= nx; i += 1) points.push(vertex(i / nx, j / ny));
  const at = (i, j) => points[j * (nx + 1) + i];
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      for (const p of [at(i, j), at(i + 1, j), at(i + 1, j + 1),
        at(i, j), at(i + 1, j + 1), at(i, j + 1)]) out.push(...p);
    }
  }
  return out;
}
