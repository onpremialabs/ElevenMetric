/* Recorded backend for the published demo: answers /api/v1 from data/*.json.
 * It never invents a result. Anything that was not recorded returns an error
 * that says so. The full product needs the FastAPI server.
 * demo/build.py copies this file next to the frontend. */
const files = new Map();
const load = (name) => {
  if (!files.has(name)) {
    files.set(name, realFetch(new URL(`../data/${name}`, import.meta.url)).then((r) => {
      if (!r.ok) throw new Error(`Could not load ${name}`);
      return r.json();
    }));
  }
  return files.get(name);
};
const realFetch = window.fetch.bind(window);
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const missing = (what) => reply({ detail: `${what} The full version needs the ElevenMetric server.` }, 501);
const turns = {};

function form(value) {
  if (value === undefined) return null;
  return value.__error ? reply({ detail: value.__error }, 422) : reply(value);
}

async function answer(method, path, params, body) {
  const rec = await load('api.json');
  if (method === 'GET') {
    if (path === '/catalogue/map') return reply(await load('map.json'));
    const player = path.match(/^\/catalogue\/players\/(\d+)$/);
    if (player) {
      const row = (await load(`players${Number(player[1]) % 8}.json`)).find((p) => p.source_id === player[1]);
      if (!row) return reply({ detail: 'Player not found' }, 404);
      return reply(row);
    }
    const query = [...params].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
    const hit = rec[`GET ${path}${query ? `?${query}` : ''}`];
    if (hit !== undefined) return form(hit);
    return missing('This was not recorded for the demo.');
  }
  if (path === '/auth/login') return reply(rec.LOGIN);
  if (path === '/lineups/best-xi') {
    const hit = form(rec[`XI ${body.team_id} ${body.formation} ${body.ignore_load}`]);
    if (hit) return hit;
  }
  if (path === '/analysis/match') {
    const hit = form(rec[`AN ${body.match_id} ${body.minute} ${body.score_difference} ${body.subs_used}`]);
    return hit || missing('The demo recorded minutes 60, 70 and 80, a score difference of -1, 0 or 1, and no substitutions used.');
  }
  if (path === '/academy/review') {
    const hit = form(rec[`AC ${body.team_id}`]);
    if (hit) return hit;
  }
  if (path === '/transfers/scan') {
    const [budget, wages] = rec.TSDEF;
    const same = body.budget_eur === budget && body.wage_budget_eur_per_year === wages && body.max_signings === 3
      && body.min_severity === 0.18 && body.max_age === null;
    const hit = same && form(rec[`TS ${body.team_id} ${body.report_id || ''}`]);
    return hit || missing('The demo recorded the market scan with its starting budget and filters only.');
  }
  if (path === '/simulation/run') {
    const away = body.away_team_id || '';
    if (away === body.home_team_id) return reply({ detail: 'A team cannot play itself' }, 422);
    const games = rec.SIMS.filter(([h, a]) => h === body.home_team_id && a === away);
    const usual = games.length && body.home_formation === games[0][2] && body.away_formation === '4-4-2'
      && body.minutes === 90 && body.auto_subs && (away || body.away_strength === 80);
    if (!usual) {
      return missing('The demo plays recorded fixtures: 90 minutes, the starting shapes, automatic substitutions and a generated side of strength 80.');
    }
    const key = `${body.home_team_id}|${away}`;
    turns[key] = (turns[key] ?? -1) + 1;
    const game = games[turns[key] % games.length];
    const result = structuredClone(await load(game[4]));
    result.note = `Recorded fixture ${turns[key] % games.length + 1} of ${games.length}, played with seed ${game[3]}. The seed above is not used in this demo. ${result.note || ''}`;
    return reply(result);
  }
  if (path === '/catalogue/import-club') {
    const team = rec['GET /teams'].find((t) => t.name === body.club && body.division === 'men');
    if (team) {
      const squad = rec[`GET /players?limit=300&team_id=${team.id}`].length;
      return reply({ team: team.name, team_id: team.id, created: 0, updated: squad });
    }
    return missing('Three clubs are already imported here, listed in Match sim. Others cannot be imported in the demo.');
  }
  return missing('This action changes data, so it is off in the demo.');
}

window.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url || input, 'https://demo.invalid');
  if (!url.pathname.startsWith('/api/v1')) return realFetch(input, options);
  const body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
  try {
    return await answer(options.method || 'GET', url.pathname.slice(7), url.searchParams, body);
  } catch (err) { return reply({ detail: err.message }, 503); }
};

/* Signed in from the start; signing out and back in works too. */
const { LOGIN } = await load('api.json');
sessionStorage.setItem('elevenmetric.token', LOGIN.access_token);
sessionStorage.setItem('elevenmetric.club', JSON.stringify(LOGIN.tenant));

const banner = document.createElement('p');
banner.textContent = 'Demo with invented players and recorded answers. Importing and saving are off.';
banner.style.cssText = 'margin:0;padding:.5rem 1.1rem;font-size:.82rem;color:var(--text-muted)';
document.body.prepend(banner);

await import('./app.js');
