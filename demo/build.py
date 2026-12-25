"""Build the static public demo into ``dist/demo``.

    python demo/build.py

Runs the real API against a throwaway database full of invented players, records
its answers, and copies the frontend next to them. Nothing is imported from EA,
SoFIFA or Transfermarkt, and your own database is never opened.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "dist" / "demo"
SHARDS = 8
sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "demo")]

#: Interface text that names a real data source, and what the demo says instead.
#: A missing anchor stops the build, so a reworded screen cannot slip through.
RELABEL = [
    ("  ea_fc: { label:", "  invented: { label: 'Invented', title: 'Made up for this demo' },\n  ea_fc: { label:"),
    ("VALUE_KIND[c.real_value[i] ? 'transfermarkt' : 'ea_fc']", "VALUE_KIND.invented"),
    ("? 'transfermarkt' : 'ea_fc'", None),
    ("}, ${p.value_as_of}`", "}`"),
    ("${p.provenance.wage_from}, in-game", "${p.provenance.wage_from}"),
    ("`Ratings: ${p.provenance.edition}, ${p.provenance.snapshot_date || 'undated'}. `\n"
     "        + 'A games studio\\'s opinion, not a measurement.'", "'This player and every figure are invented.'"),
    ("status.value_from_transfermarkt + status.value_from_ea_fc;", "status.players - status.value_unknown;"),
    ("tile(`${status.edition}, ${status.snapshot_date || 'undated'}`", "tile('Players'"),
    ("        tile('Real market value', fmt.int(status.value_from_transfermarkt), { note: 'Transfermarkt estimate' }),\n"
     "        tile('In-game value only', fmt.int(status.value_from_ea_fc), { note: 'Set by the video game' }),\n"
     "        tile('No published value', fmt.int(status.players - valued)",
     "        tile('With an invented value', fmt.int(valued)),\n"
     "        tile('No value', fmt.int(status.players - valued)"),
]


def dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def client():
    from fastapi.testclient import TestClient

    from app.main import app

    c = TestClient(app)
    login = c.post("/api/v1/auth/login",
                   json={"email": "owner@demo.fc", "password": "elevenmetric"}).json()
    c.headers["Authorization"] = f"Bearer {login['access_token']}"
    return c, login


def play(job: tuple) -> str:
    home, away, shape, seed = job
    r = client()[0].post("/api/v1/simulation/run", json={
        "home_team_id": home, "away_team_id": away or None, "away_name": "Opposition",
        "away_strength": 80, "home_formation": shape, "away_formation": "4-4-2",
        "minutes": 90, "seed": seed, "auto_subs": True, "persist": False})
    r.raise_for_status()
    body = r.json()
    body["note"] = "Both sides are invented."
    body["opponent_provenance"] = {}
    return dumps(body)


def fill_database() -> list[str]:
    """Seed, then replace every person, club and competition with invented ones.

    Returns the names that were replaced, so the build can prove none survived.
    """
    import invented
    from sqlalchemy import insert, select

    from app.db import seed
    from app.db.base_class import new_id
    from app.db.session import SessionLocal
    from app.models.academy import AcademyPlayer
    from app.models.catalog import Player, Team
    from app.models.catalogue import CataloguePlayer
    from app.models.match import Match
    from app.models.tenant import Tenant
    from app.models.transfer import MarketPlayer

    seed.seed(reset=True)
    replaced: set[str] = set()
    with SessionLocal() as db:
        for model in (Player, AcademyPlayer, MarketPlayer):
            for row in db.scalars(select(model)):
                replaced.add(row.name)
                row.name = invented.person()
                if model is Player:
                    row.known_as = row.name.split()[-1]
                if model is MarketPlayer:
                    replaced |= {row.current_club, row.league}
                    row.current_club = invented.club()
                    row.league = invented.LEAGUES[(row.league_tier - 1) * 2][0]
        for row in [*db.scalars(select(Team)), *db.scalars(select(Match))]:
            replaced.add(row.competition)
            row.competition = "Demo League"
        tenant = db.scalars(select(Tenant).where(Tenant.slug == "demo-fc")).one()
        rows = [{**r, "id": new_id(), "tenant_id": tenant.id} for r in invented.catalogue_rows()]
        for start in range(0, len(rows), 1000):
            db.execute(insert(CataloguePlayer), rows[start:start + 1000])
        db.commit()
    return sorted(n for n in replaced if n and n != "Rival Striker")


def record(data: Path, replaced: list[str]) -> None:
    from sqlalchemy import select

    from app.db.session import SessionLocal
    from app.models.catalog import Player, Team
    from app.services.ml.lineup_optimizer import FORMATION_SLOTS

    c, login = client()
    rec: dict = {"LOGIN": {"access_token": "demo", "tenant": login["tenant"]}}

    def answer(r):
        if r.status_code >= 500:
            r.raise_for_status()
        return r.json() if r.is_success else {"__error": r.json()["detail"]}

    def get(path: str, **q):
        key = path + ("?" + "&".join(f"{k}={q[k]}" for k in sorted(q)) if q else "")
        rec[f"GET {key}"] = answer(c.get(f"/api/v1{path}", params=q))
        return rec[f"GET {key}"]

    def post(key: str, path: str, body: dict) -> None:
        rec[key] = answer(c.post(f"/api/v1{path}", json=body))

    # The strongest men's clubs in the catalogue become the opponents on file.
    players = c.get("/api/v1/catalogue/map").json()
    cols, clubs, leagues = players["columns"], players["tables"]["club"], players["tables"]["league"]
    strength: dict[tuple[int, int], int] = {}
    for team, league, women, overall in zip(cols["club"], cols["league"], cols["women"], cols["overall"]):
        if not women:
            strength[team, league] = strength.get((team, league), 0) + overall
    top = sorted(strength, key=strength.get, reverse=True)[:3]
    for team, league in top:
        c.post("/api/v1/catalogue/import-club", json={
            "club": clubs[team], "league": leagues[league], "division": "men",
            "kind": "opponent"}).raise_for_status()
    colours = iter(("#2a78d6", "#1b8a5a", "#e07b1a"))
    with SessionLocal() as db:
        made_up = {"source": "invented", "note": "Invented for this demo."}
        for row in [*db.scalars(select(Team)), *db.scalars(select(Player))]:
            if row.provenance:
                row.provenance = made_up
                if isinstance(row, Team):
                    row.primary_color = next(colours)
        db.commit()

    club = get("/tenants/current")
    teams = get("/teams")
    for path in ("/simulation/options", "/catalogue/status", "/ingest/datasets",
                 "/video/capabilities", "/meta/overview", "/external/sources",
                 "/meta/data-requirements", "/meta/data-readiness", "/meta/models"):
        get(path)
    get("/transfers/market", limit=500)
    rec["GET /catalogue/status"]["note"] = (
        "Every player, club, rating and price in this demo is invented.")

    for team in teams:
        tid = team["id"]
        get("/players", team_id=tid, limit=300)
        get("/players", team_id=tid, limit=200)
        get("/lineups/formations/compare", team_id=tid, top_n=6)
        get("/academy/pipeline", team_id=tid, horizon_months=36)
        get("/transfers/needs", team_id=tid)
        for shape in FORMATION_SLOTS:
            for raw in (False, True):
                post(f"XI {tid} {shape} {str(raw).lower()}", "/lineups/best-xi",
                     {"team_id": tid, "formation": shape, "ignore_load": raw, "bench_size": 9})
        for match in get("/matches", team_id=tid):
            for minute in (60, 70, 80):
                for diff in (-1, 0, 1):
                    post(f"AN {match['id']} {minute} {diff} 0", "/analysis/match",
                         {"match_id": match["id"], "minute": minute,
                          "score_difference": diff, "subs_used": 0})
        post(f"AC {tid}", "/academy/review", {"team_id": tid, "persist": True})

    # The documentation screens use seed names in their example rows.
    for key in ("GET /ingest/datasets", "GET /meta/data-requirements"):
        text = dumps(rec[key])
        for n, name in enumerate(replaced):
            text = text.replace(f'"{name}"', f'"Example {n}"')
        rec[key] = json.loads(text)

    budget, wages = club["transfer_budget_eur"], club["wage_budget_eur_per_year"]
    rec["TSDEF"] = [budget, wages]
    reports = [r["id"] for r in get("/analysis/reports", limit=5)]
    for team in teams:
        for report in [*reports, None]:
            post(f"TS {team['id']} {report or ''}", "/transfers/scan", {
                "team_id": team["id"], "budget_eur": budget, "wage_budget_eur_per_year": wages,
                "max_signings": 3, "min_severity": 0.18, "max_age": None, "report_id": report})

    shape = {t["id"]: t["default_formation"] for t in teams}
    home = next(t["id"] for t in teams if t["kind"] == "first_team")
    a, b, d = (t["id"] for t in teams if t["kind"] == "opponent")
    fixtures = [(home, x, seed) for x in ("", a, b, d) for seed in (11, 23)]
    fixtures += [(a, b, 7), (b, a, 31), (a, d, 41), (d, a, 5), (b, d, 43), (d, b, 47)]
    fixtures += [(a, "", 3), (b, "", 3), (d, "", 3)]
    jobs = [(h, x, shape[h], seed) for h, x, seed in fixtures]
    with ProcessPoolExecutor(min(4, os.cpu_count() or 1)) as pool:
        for n, body in enumerate(pool.map(play, jobs)):
            (data / f"sim{n}.json").write_text(body, encoding="utf-8")
    rec["SIMS"] = [[*job, f"sim{n}.json"] for n, job in enumerate(jobs)]

    shards: list[list] = [[] for _ in range(SHARDS)]
    for source_id in cols["id"]:
        shards[int(source_id) % SHARDS].append(
            c.get(f"/api/v1/catalogue/players/{source_id}").json())
    for n, rows in enumerate(shards):
        (data / f"players{n}.json").write_text(
            "[" + ",\n".join(map(dumps, rows)) + "]", encoding="utf-8")
    (data / "map.json").write_text(dumps(players), encoding="utf-8")
    (data / "api.json").write_text(dumps(rec), encoding="utf-8")


def copy_frontend() -> None:
    for name in ("css", "js"):
        shutil.copytree(ROOT / "frontend" / name, OUT / name)
    shutil.copy(ROOT / "demo" / "demo.js", OUT / "js" / "demo.js")

    view = OUT / "js" / "views" / "players.js"
    text = view.read_text(encoding="utf-8")
    for old, new in RELABEL:
        if new is None:
            if old in text:
                raise SystemExit(f"players.js still says {old!r}")
        elif text.count(old) != 1:
            raise SystemExit(f"players.js changed: expected {old!r} once. Update RELABEL.")
        else:
            text = text.replace(old, new)
    view.write_text(text, encoding="utf-8")

    page = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
    script = '<script type="module" src="/js/app.js"></script>'
    if script not in page:
        raise SystemExit("index.html changed: the app script tag was not found.")
    page = page.replace(script, '<script type="module" src="/js/demo.js"></script>')
    (OUT / "index.html").write_text(page, encoding="utf-8")


def check(replaced: list[str]) -> None:
    """No name from the seed may reach a public page."""
    for path in (OUT / "data").glob("*.json"):
        text = path.read_text(encoding="utf-8")
        if left := [n for n in replaced if f'"{n}"' in text or (" " in n and n in text)]:
            raise SystemExit(f"{path.name} still contains {', '.join(left[:5])}")


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "data").mkdir(parents=True)
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        os.environ["ELEVENMETRIC_DATABASE_URL"] = f"sqlite:///{Path(tmp).as_posix()}/demo.db"
        replaced = fill_database()
        record(OUT / "data", replaced)
        from app.db.session import engine
        engine.dispose()
    copy_frontend()
    check(replaced)
    size = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file()) / 1e6
    print(f"Built {OUT} ({size:.1f} MB)")


if __name__ == "__main__":
    main()
