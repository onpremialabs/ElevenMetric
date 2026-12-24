/* A pitch panel: the 3D scene, its camera buttons, and the flat SVG twin.
 *
 * The SVG version is not a legacy path. It is what someone gets without WebGL2,
 * it is what prints, and some people simply read a plan view faster — so it
 * stays one tap away and the choice is remembered.
 */

import { el, fmt, mount, tooltip } from './ui.js';
import { webglSupported } from './gl/core.js';
import { CAMERAS, Pitch3D } from './gl/pitch3d.js';

const KEY = 'elevenmetric.pitch';

/**
 * `flat()` builds the SVG twin and is called whenever it is on show.
 * Returns { node, scene, refresh }, where `scene` is a Pitch3D or null.
 */
export function pitchPanel({ label, flat, onSelect, tipRows, followBall = false }) {
  const node = el('div', { class: 'pitch-panel' });
  let mode = webglSupported() && localStorage.getItem(KEY) !== 'flat' ? '3d' : 'flat';
  const panel = {
    node, scene: null, refresh,
    /** Rebuild the SVG twin, if that is what is showing. */
    refreshFlat: () => { if (mode === 'flat') mount(body, flat()); },
  };
  const body = el('div', { class: 'pitch-wrap' });
  const bar = el('div', { class: 'pitch-bar' });

  function ensureScene() {
    if (panel.scene) return;
    try {
      panel.scene = new Pitch3D({
        label, onSelect, followBall,
        onHover: (p, ev) => {
          if (p && p.name) tooltip.show(ev.clientX, ev.clientY, p.name, tipRows ? tipRows(p) : []);
          else tooltip.hide();
        },
      });
    } catch (err) {
      console.warn('3D pitch unavailable, showing the flat one.', err);
      mode = 'flat';
    }
  }

  function buttons() {
    const toggle = (text, pressed, onClick) => el('button', {
      text, 'aria-pressed': String(pressed), onClick,
    });
    const { scene } = panel;
    mount(bar,
      webglSupported() ? el('div', { class: 'view-toggle' },
        toggle('3D', mode === '3d', () => choose('3d')),
        toggle('Flat', mode === 'flat', () => choose('flat')))
        : el('span', { class: 'hint', text: 'This browser has no WebGL2 — showing the flat pitch.' }),
      mode === '3d' && scene ? el('div', { class: 'view-toggle' },
        ...Object.entries(CAMERAS).map(([key, c]) => toggle(c.label, scene.camera === key,
          () => { scene.setCamera(key); buttons(); }))) : null,
      mode === '3d' && scene ? el('div', { class: 'view-toggle' },
        el('button', { text: '−', 'aria-label': 'Zoom out', onClick: () => scene.zoomBy(0.75) }),
        el('button', { text: '+', 'aria-label': 'Zoom in', onClick: () => scene.zoomBy(1.33) })) : null);
  }

  function choose(next) {
    mode = next;
    localStorage.setItem(KEY, next);
    refresh();
  }

  function refresh() {
    if (mode === '3d') ensureScene();
    mount(body, mode === '3d' ? panel.scene.node : flat());
    buttons();
    panel.onMode?.(mode);
  }

  mount(node, body, bar);
  refresh();
  return panel;
}

/** Teamsheet slots (normalised 0-1) → figures standing in formation. */
export function slotsToPlayers(slots, { color, selectedId }) {
  return slots.map((s) => ({
    id: s.player_id, slot: s,
    x: (s.x ?? 0.5) * 105, y: (s.y ?? 0.5) * 68, color,
    name: s.player || '—',
    sub: s.overall_rating ? `${Math.round(s.overall_rating)} · ${s.position}` : '',
    flagged: s.out_of_position,
    selected: Boolean(selectedId) && selectedId === s.player_id,
  }));
}

export function slotTip({ slot: s }) {
  const rows = [['Position', s.position]];
  if (s.overall_rating) rows.push(['Rating', Math.round(s.overall_rating)]);
  if (s.position_fit != null) rows.push(['Positional fit', fmt.pct(s.position_fit * 100, 0)]);
  if (s.effective_level) rows.push(['Effective level', fmt.num(s.effective_level, 1)]);
  if (s.natural_position && s.natural_position !== s.position) rows.push(['Natural', s.natural_position]);
  return rows;
}
