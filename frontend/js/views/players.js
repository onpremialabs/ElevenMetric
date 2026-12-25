/* PLAYERS — the whole EA FC catalogue: map it, filter it, take players out. */

import { ApiError, api, auth } from '../api.js';
import { legend } from '../charts.js';
import { badge, barRow, el, empty, fmt, loading, mount, note, table, tile, tooltip } from '../ui.js';
import { reducedMotion, webglSupported } from '../gl/core.js';
import { PlayerMap } from '../gl/playermap.js';

const PAGE = 40;
const FACES = ['pace', 'shooting', 'passing', 'dribbling', 'defending', 'physical'];

/* Three hues at most: goalkeepers are the fourth group and take the neutral. */
const LINES = [
  { key: 'ATT', label: 'Attack', color: 'var(--series-2)', of: ['RW', 'LW', 'CF', 'ST', 'SS'] },
  { key: 'MID', label: 'Midfield', color: 'var(--series-1)', of: ['DM', 'CM', 'AM', 'RM', 'LM'] },
  { key: 'DEF', label: 'Defence', color: 'var(--series-3)', of: ['RB', 'RCB', 'CB', 'LCB', 'LB', 'RWB', 'LWB'] },
  { key: 'GK', label: 'Goalkeepers', color: 'var(--text-muted)', of: ['GK'] },
];

const VALUE_KIND = {
  transfermarkt: { label: 'Transfermarkt', title: 'Estimate of the real price' },
  ea_fc: { label: 'In-game', title: 'Set by the video game, one edition old' },
};

/** Same folding as the server's `fold`, so both find the same people. */
const LETTERS = { ø: 'o', ł: 'l', đ: 'd', ı: 'i', ß: 'ss', æ: 'ae', œ: 'oe', ð: 'd', þ: 'th' };
const fold = (s) => s.toLowerCase().replace(/[øłđıßæœðþ]/g, (c) => LETTERS[c])
  .normalize('NFKD').replace(/[\u0300-\u036f']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

let cached = {};

export async function render(root, state) {
  mount(root, loading('Loading the player catalogue'));
  const status = await api.get('/catalogue/status');
  if (!status.players) {
    mount(root, loaderCard(status, () => render(root, state)));
    return;
  }
  // Two megabytes that only change when a snapshot is loaded: keep the last one.
  const key = `${auth.club?.id}|${status.retrieved_at}`;
  if (cached.key !== key) cached = { key, data: await api.get('/catalogue/map') };
  const { data } = cached;
  mount(root, explorer(data, status, state, () => render(root, state)));
}

/* --- Loading a snapshot --------------------------------------------------------- */

function loaderCard(status, done) {
  const message = el('div', {});
  const files = {};
  let busy = false;

  async function run(job) {
    if (busy) return;
    busy = true;
    mount(message, loading('Reading and joining the sources — a few seconds'));
    try {
      const r = await job();
      mount(message, note(`Loaded ${fmt.int(r.players)} players. `
        + `${fmt.int(r.value_from_transfermarkt + r.value_from_ea_fc)} have a value.`));
      await done();
    } catch (err) {
      const d = err.detail;
      mount(message, note(typeof d === 'string' ? d
        : [d?.message, d?.reason, d?.expected && `Expected ${d.expected}.`, d?.detail, d?.remedy]
          .filter(Boolean).join(' ') || err.message, 'critical'));
    } finally { busy = false; }
  }

  async function upload() {
    if (!files.ratings) { mount(message, note('The ratings file is required.', 'warn')); return; }
    await run(async () => {
      const form = new FormData();
      for (const [k, f] of Object.entries(files)) if (f) form.append(k, f);
      const res = await fetch('/api/v1/catalogue/load-files', {
        method: 'POST', headers: { Authorization: `Bearer ${auth.token}` }, body: form,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new ApiError(res.status, body?.detail || res.statusText);
      return body;
    });
  }

  return el('section', { class: 'card' },
    el('header', {}, el('h2', { text: status.players ? 'Replace the snapshot' : 'Load the player catalogue' })),
    el('p', { class: 'lede', text: 'Three sources, joined player by player. Only the first is required; '
      + 'without the others, value, wage and potential stay blank rather than guessed.' }),
    el('div', { class: 'source-grid' }, ...status.sources.map((s) => el('div', { class: 'source' },
      el('h3', {}, s.label, ' ', badge(s.required ? 'Required' : 'Optional', s.required ? 'good' : null)),
      el('p', { text: s.what_it_is }),
      el('p', { class: 'fine', text: s.terms }),
      el('a', { href: s.homepage, target: '_blank', rel: 'noreferrer', text: 'Where it comes from' }),
      el('div', { class: 'field' },
        el('label', { text: 'Or use your own file' }),
        el('input', { type: 'file', accept: '.csv,.gz', 'aria-label': `${s.label} file`,
          onChange: (e) => { [files[s.key]] = e.target.files; } }))))),
    el('div', { class: 'toolbar', style: 'margin-top:1rem' },
      el('button', { class: 'primary', text: 'Download and load', disabled: !status.fetch.enabled,
        onClick: () => run(() => api.post('/catalogue/load')) }),
      el('button', { text: 'Load my files', onClick: upload })),
    status.fetch.enabled ? null : note('Downloading is off on this server. Its operator can run '
      + '"python -m app.services.catalogue.load --club <slug> --fetch" from backend/, or set '
      + 'ELEVENMETRIC_EXTERNAL_FETCH_ENABLED=true. Files work either way.', 'warn'),
    message);
}

/* --- Axes -------------------------------------------------------------------------- */

function buildAxes(data) {
  const linear = (label, values, min, max, step, text = String) => ({
    label, values,
    scale: (v) => (Math.min(max, Math.max(min, v)) - min) / (max - min),
    ticks: Array.from({ length: Math.floor((max - min) / step) + 1 },
      (_, i) => ({ at: min + i * step, text: text(min + i * step) })),
  });
  const low = Math.log10(1e4); const high = Math.log10(2.5e8);
  const c = data.columns;
  const axes = {
    age: linear('Age', c.age, 15, 45, 5),
    overall: linear('Overall', c.overall, 40, 95, 10),
    potential: linear('Potential', c.potential, 40, 95, 10),
    value: {
      label: 'Value (log)', values: c.value,
      scale: (v) => (Math.min(high, Math.max(low, Math.log10(v))) - low) / (high - low),
      ticks: [1e4, 1e5, 1e6, 1e7, 1e8].map((v) => ({ at: v, text: v < 1e6 ? `€${v / 1e3}k` : `€${v / 1e6}M` })),
    },
  };
  for (const f of FACES) axes[f] = linear(fmt.title(f), data.faces[f], 10, 100, 10);
  return axes;
}

/* --- Explorer ------------------------------------------------------------------------ */

function explorer(data, status, state, reload) {
  const c = data.columns; const n = data.count;
  const lineOf = data.tables.position.map((p) => LINES.findIndex((l) => l.of.includes(p)));
  const groups = Uint8Array.from(c.position, (p) => lineOf[p]);
  const index = c.name.map((name, i) => fold(`${name} ${c.full[i] || ''} ${data.tables.club[c.club[i]]} `
    + `${data.tables.nation[c.nation[i]]}`));
  const axes = buildAxes(data);

  const ui = {
    q: '', line: '', women: '', league: '', club: '', nation: '',
    minRating: '', maxAge: '', maxValue: '',
    x: 'age', y: 'value', z: '', sort: 'overall', page: 0, chosen: -1,
  };
  let hits = [];
  const matches = new Uint8Array(n);

  /* --- Filtering: every row, in the browser, on each keystroke --- */

  const wanted = (v) => (v === '' ? null : Number(v));
  function apply() {
    const words = fold(ui.q).split(' ').filter(Boolean);
    const line = ui.line === '' ? null : LINES.findIndex((l) => l.key === ui.line);
    const league = wanted(ui.league); const club = wanted(ui.club); const nation = wanted(ui.nation);
    const women = wanted(ui.women); const minRating = wanted(ui.minRating);
    const maxAge = wanted(ui.maxAge);
    const maxValue = ui.maxValue === '' ? null : Number(ui.maxValue) * 1e6;
    hits = [];
    for (let i = 0; i < n; i += 1) {
      const ok = (line === null || groups[i] === line)
        && (women === null || c.women[i] === women)
        && (league === null || c.league[i] === league)
        && (club === null || c.club[i] === club)
        && (nation === null || c.nation[i] === nation)
        && (minRating === null || c.overall[i] >= minRating)
        && (maxAge === null || (c.age[i] !== null && c.age[i] <= maxAge))
        && (maxValue === null || (c.value[i] !== null && c.value[i] <= maxValue))
        && words.every((w) => index[i].includes(w));
      matches[i] = ok ? 1 : 0;
      if (ok) hits.push(i);
    }
    ui.page = 0;
    sortHits(); paintMap(); paintCount(); paintTable();
  }

  const SORTS = {
    overall: ['Rating', (i) => c.overall[i], -1], potential: ['Potential', (i) => c.potential[i], -1],
    value: ['Value, high to low', (i) => c.value[i], -1], cheap: ['Value, low to high', (i) => c.value[i], 1],
    young: ['Youngest', (i) => c.age[i], 1],
  };
  function sortHits() {
    const [, get, dir] = SORTS[ui.sort];
    hits.sort((a, b) => {
      const va = get(a); const vb = get(b);
      if (va === null || vb === null) return (va === null) - (vb === null) || a - b;
      return (va - vb) * dir || a - b;             // ties keep rating order
    });
  }

  /* --- Map --- */

  let map = null;
  const caption = el('p', { class: 'fine' });
  const mapSlot = el('div', {});

  function openMap() {
    if (!webglSupported()) {
      mount(mapSlot, note('This browser has no WebGL2, so the map is off. The table below holds the same players.', 'warn'));
      return;
    }
    map = new PlayerMap({
      count: n, colors: LINES.map((l) => l.color),
      label: 'Map of every player. The table below lists the same players.',
      onPick: (i) => { if (i >= 0) choose(i); },
      onHover: (i, ev) => {
        if (i < 0) { tooltip.hide(); return; }
        tooltip.show(ev.clientX, ev.clientY, c.name[i], [
          ['Club', data.tables.club[c.club[i]]], ['Position', data.tables.position[c.position[i]]],
          ['Rating', c.overall[i]], ['Age', c.age[i] ?? '—'],
          ['Value', c.value[i] === null ? 'not published' : fmt.money(c.value[i])]]);
      },
    });
    mount(mapSlot, map.node);
    setAxes();
  }

  function setAxes() { map?.setAxes([ui.x, ui.y, ui.z].filter(Boolean).map((k) => axes[k])); paintMap(); }

  function paintMap() {
    const used = [ui.x, ui.y, ui.z].filter(Boolean).map((k) => axes[k]);
    if (!used.length) return;
    const missing = hits.reduce((sum, i) => sum + used.some((a) => a.values[i] === null), 0);
    caption.textContent = `${fmt.int(hits.length - missing)} plotted`
      + (missing ? `; ${fmt.int(missing)} left off because no source publishes ${used
        .filter((a) => hits.some((i) => a.values[i] === null)).map((a) => a.label.replace(' (log)', '').toLowerCase())
        .join(' or ')} for them.` : '.')
      + (ui.z ? ' Drag to turn, pinch or +/− to zoom.' : ' Drag to move, pinch or +/− to zoom.');
    if (!map) return;
    map.setPoints(groups, matches, hits.length < n);
    // Name the most valuable of what is on show, whatever the sort.
    const top = [...hits].filter((i) => used.every((a) => a.values[i] !== null))
      .sort((a, b) => (c.value[b] ?? 0) - (c.value[a] ?? 0)).slice(0, 14);
    map.setNames(top.map((i) => [i, c.name[i]]));
  }

  /* --- One player --- */

  const detail = el('section', { class: 'card player-card' });
  async function choose(i, scroll = true) {
    ui.chosen = i; map?.choose(i);
    detail.classList.add('stale');
    try {
      const p = await api.get(`/catalogue/players/${c.id[i]}`);
      if (ui.chosen !== i) return;                 // a later tap won
      mount(detail, ...playerCard(p));
      if (scroll && window.innerWidth <= 1080) {
        detail.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
      }
    } catch (err) {
      mount(detail, note(String(err.detail || err.message), 'critical'));
    } finally { detail.classList.remove('stale'); }
  }

  function playerCard(p) {
    const keeper = p.primary_position === 'GK';
    const a = p.attributes; const kind = VALUE_KIND[p.value_source];
    const shown = keeper ? Object.keys(a).filter((k) => k.startsWith('gk_')) : FACES.filter((f) => a[f] !== undefined);
    const rest = Object.keys(a).filter((k) => !shown.includes(k) && !FACES.includes(k)
      && (keeper || !k.startsWith('gk_')));
    const result = el('div', {});
    const act = (job, say) => async (ev) => {
      const button = ev.currentTarget;
      button.disabled = true;
      try { mount(result, note(say(await job()))); } catch (err) {
        mount(result, note(String(err.detail || err.message), 'critical'));
      } finally { button.disabled = false; }
    };
    return [
      el('header', {},
        el('div', {}, el('h2', { text: p.display_name }),
          el('span', { class: 'hint', text: [p.name !== p.display_name && p.name, p.nationality,
            p.age !== null && `${Math.floor(p.age)} years`].filter(Boolean).join(' · ') }))),
      el('p', { class: 'fine', text: `${p.club} · ${p.league} · ${[p.primary_position, ...p.secondary_positions].join(', ')}` }),
      el('div', { class: 'tiles compact' },
        tile('Overall', Math.round(p.overall_rating)),
        tile('Potential', p.potential_rating, { na: p.potential_rating === null,
          note: p.provenance.potential_from }),
        tile('Value', fmt.money(p.market_value_eur), { na: p.market_value_eur === null,
          note: kind && `${kind.label}, ${p.value_as_of}` }),
        tile('Wage', fmt.money(p.wage_eur_per_year), { na: p.wage_eur_per_year === null, unit: '/yr',
          note: p.provenance.wage_from && `${p.provenance.wage_from}, in-game` })),
      el('div', { class: 'bars', style: 'margin:.9rem 0' },
        ...shown.map((k) => barRow(fmt.title(k.replace('gk_', '')), a[k], { max: 99 }))),
      rest.length ? el('details', {}, el('summary', { text: `All ${rest.length} detail attributes` }),
        el('dl', { class: 'kv attr' }, ...rest.sort().flatMap((k) => [
          el('dt', { text: fmt.title(k) }), el('dd', { text: Math.round(a[k]) })]))) : null,
      p.playstyles.length ? el('div', { class: 'pill-row', style: 'margin-top:.7rem' },
        ...p.playstyles.map((s) => badge(s))) : null,
      el('div', { class: 'toolbar', style: 'margin:1rem 0 .6rem' },
        el('button', { class: 'primary', text: 'Add to market pool',
          onClick: act(() => api.post('/catalogue/to-market', { source_ids: [p.source_id] }), marketMessage) }),
        el('button', { text: `Import ${p.club} as ${state.teams.length ? 'an opponent' : 'your team'}`,
          onClick: act(() => api.post('/catalogue/import-club',
            {
              club: p.club, league: p.league, division: p.division,
              kind: state.teams.length ? 'opponent' : 'first_team',
            }).then(async (r) => {
            if (state.teams.length) state.teams = await api.get('/teams');
            else await state.reload();
            return r;
          }), (r) => `${r.team} is on file with ${r.created + r.updated} players. Pick it in Match sim.`) })),
      result,
      el('p', { class: 'fine', text: `Ratings: ${p.provenance.edition}, ${p.provenance.snapshot_date || 'undated'}. `
        + 'A games studio\'s opinion, not a measurement.' }),
    ];
  }

  function marketMessage(r) {
    const parts = [];
    if (r.created) parts.push(`${fmt.int(r.created)} added to the market pool.`);
    if (r.updated) parts.push(`${fmt.int(r.updated)} already there, refreshed.`);
    for (const [why, s] of Object.entries(r.skipped)) {
      parts.push(`${fmt.int(s.count)} left out: ${why} (${s.examples.slice(0, 3).join(', ')}).`);
    }
    return parts.join(' ');
  }

  /* --- Table --- */

  const count = el('h2', {});
  const bulk = el('div', {});
  const bulkButton = el('button', {});
  const list = el('div', {});
  function paintCount() {
    count.textContent = `${fmt.int(hits.length)} of ${fmt.int(n)} players`;
    bulkButton.textContent = hits.length > 500 ? 'Add to market pool (narrow to 500)' : `Add these ${hits.length} to market pool`;
    bulkButton.disabled = !hits.length || hits.length > 500;
    mount(bulk);
  }
  bulkButton.addEventListener('click', async () => {
    bulkButton.disabled = true;
    try {
      mount(bulk, note(marketMessage(await api.post('/catalogue/to-market',
        { source_ids: hits.map((i) => c.id[i]) }))));
    } catch (err) { mount(bulk, note(String(err.detail || err.message), 'critical')); }
    bulkButton.disabled = false;
  });

  function paintTable() {
    const pages = Math.max(1, Math.ceil(hits.length / PAGE));
    const rows = hits.slice(ui.page * PAGE, (ui.page + 1) * PAGE);
    mount(list, rows.length ? table([
      { label: 'Player', get: (i) => el('button', { class: 'link', text: c.name[i], onClick: () => choose(i) }) },
      { label: 'Pos', get: (i) => data.tables.position[c.position[i]] },
      { label: 'OVR', num: true, get: (i) => c.overall[i] },
      { label: 'POT', num: true, get: (i) => c.potential[i] ?? '—' },
      { label: 'Value', num: true, get: (i) => fmt.money(c.value[i]) },
      { label: 'Basis', get: (i) => (c.value[i] === null ? '—'
        : VALUE_KIND[c.real_value[i] ? 'transfermarkt' : 'ea_fc'].label) },
      { label: 'Age', num: true, get: (i) => (c.age[i] === null ? '—' : Math.floor(c.age[i])) },
      { label: 'Club', get: (i) => data.tables.club[c.club[i]] },
      { label: 'League', get: (i) => data.tables.league[c.league[i]] },
      { label: 'Nation', get: (i) => data.tables.nation[c.nation[i]] },
    ], rows) : empty('Nobody matches these filters.'),
    pages > 1 ? el('div', { class: 'pager' },
      el('button', { text: 'Previous', disabled: ui.page === 0, onClick: () => { ui.page -= 1; paintTable(); } }),
      el('span', { text: `Page ${ui.page + 1} of ${fmt.int(pages)}` }),
      el('button', { text: 'Next', disabled: ui.page >= pages - 1, onClick: () => { ui.page += 1; paintTable(); } })) : null);
  }

  /* --- Controls --- */

  const select = (label, key, options, after = apply) => el('div', { class: 'field' },
    el('label', { text: label }),
    el('select', { 'aria-label': label, onChange: (e) => { ui[key] = e.target.value; after(key); } },
      ...options.map(([value, text]) => el('option', { value, text, selected: String(value) === String(ui[key]) }))));
  const number = (label, key, attrs) => el('div', { class: 'field narrow' },
    el('label', { text: label }),
    el('input', { type: 'number', inputmode: 'numeric', placeholder: 'any', 'aria-label': label, value: ui[key], ...attrs,
      onInput: (e) => { ui[key] = e.target.value; apply(); } }));
  const names = (key) => data.tables[key].map((t, i) => [i, t]).filter(([, t]) => t)
    .sort((a, b) => a[1].localeCompare(b[1]));

  /** Clubs of the chosen league only; eight hundred at once is not a menu. */
  const clubSlot = el('div', { class: 'slot' });
  function clubs() {
    const inLeague = new Set();
    for (let i = 0; i < n; i += 1) if (c.league[i] === Number(ui.league)) inLeague.add(c.club[i]);
    ui.club = '';
    mount(clubSlot, select('Club', 'club', ui.league === '' ? [['', 'Choose a league first']]
      : [['', 'All clubs'], ...names('club').filter(([i]) => inLeague.has(i))]));
  }
  clubs();

  const filters = el('details', { class: 'filters', open: window.innerWidth > 700 },
    el('summary', { text: 'Filters' }),
    el('div', { class: 'toolbar' },
      select('Line', 'line', [['', 'All positions'], ...LINES.map((l) => [l.key, l.label])]),
      select('Division', 'women', [['', 'Men and women'], [0, 'Men'], [1, 'Women']]),
      select('League', 'league', [['', 'All leagues'], ...names('league')], () => { clubs(); apply(); }),
      clubSlot,
      select('Nationality', 'nation', [['', 'All nations'], ...names('nation')]),
      number('Min rating', 'minRating', { min: 40, max: 99 }),
      number('Max age', 'maxAge', { min: 15, max: 50 }),
      number('Max value (€M)', 'maxValue', { min: 0, step: 1 })));

  const axisOptions = Object.entries(axes).map(([k, a]) => [k, a.label]);
  const replace = el('details', {}, el('summary', { text: 'Load a newer snapshot' }));
  replace.addEventListener('toggle', () => {
    if (replace.open && replace.childElementCount === 1) replace.appendChild(loaderCard(status, reload));
  });

  const valued = status.value_from_transfermarkt + status.value_from_ea_fc;
  mount(detail, empty('Tap a point or a name to see a player.'));
  const view = el('div', {},
    el('div', { class: 'search-row' },
      el('input', { type: 'search', placeholder: 'Search a player, club or country', 'aria-label': 'Search players',
        onInput: (e) => { ui.q = e.target.value; apply(); } })),
    filters,
    el('div', { class: 'grid map-grid' },
      el('section', { class: 'card' },
        el('div', { class: 'toolbar axes' },
          select('Across', 'x', axisOptions, setAxes),
          select('Up', 'y', axisOptions, setAxes),
          select('Depth', 'z', [['', 'None (flat)'], ...axisOptions], setAxes),
          el('div', { class: 'view-toggle' },
            el('button', { text: '−', 'aria-label': 'Zoom out', onClick: () => map?.zoomBy(0.7) }),
            el('button', { text: '+', 'aria-label': 'Zoom in', onClick: () => map?.zoomBy(1.45) }),
            el('button', { text: 'Reset', onClick: () => map?.reset() }))),
        mapSlot,
        legend(LINES), caption),
      detail),
    el('section', { class: 'card', style: 'margin-top:1rem' },
      el('header', { style: 'align-items:center' }, count, el('span', { style: 'flex:1' }),
        select('Sort by', 'sort', Object.entries(SORTS).map(([k, [label]]) => [k, label]),
          () => { ui.page = 0; sortHits(); paintTable(); }),
        bulkButton),
      bulk, list),
    el('section', { class: 'card', style: 'margin-top:1rem' },
      el('header', {}, el('h2', { text: 'Where these numbers come from' })),
      el('div', { class: 'tiles' },
        tile(`${status.edition}, ${status.snapshot_date || 'undated'}`, fmt.int(status.players),
          { note: `${fmt.int(status.men)} men, ${fmt.int(status.women)} women` }),
        tile('Real market value', fmt.int(status.value_from_transfermarkt), { note: 'Transfermarkt estimate' }),
        tile('In-game value only', fmt.int(status.value_from_ea_fc), { note: 'Set by the video game' }),
        tile('No published value', fmt.int(status.players - valued), { note: 'Left blank, never estimated' })),
      el('p', { class: 'fine', style: 'margin:.8rem 0', text: status.note }),
      replace));

  apply();
  // The canvas needs its place in the page before it can measure itself.
  requestAnimationFrame(openMap);
  return view;
}
