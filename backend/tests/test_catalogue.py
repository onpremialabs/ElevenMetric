"""The EA FC player catalogue: joining the sources, serving it, handing it on.

Offline, and with invented players only: the real files are not ours to commit.
"""

from __future__ import annotations

import csv
import gzip
import io

import pytest

from app.services.catalogue.build import build, fold
from app.services.external.base import FetchError
from app.services.external.sofifa_map import map_attributes
from app.services.ml.transfer import _risk

API = "/api/v1/catalogue"

FACES = ("pace", "shooting", "passing", "dribbling", "defending", "physicality")
DETAIL = ("skill_dribbling", "attacking_finishing", "movement_acceleration",
          "movement_sprint_speed", "defending_awareness", "goalkeeping_diving",
          "goalkeeping_handling", "goalkeeping_kicking", "goalkeeping_positioning",
          "goalkeeping_reflexes")


def _csv(rows: list[dict]) -> bytes:
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows(rows)
    return out.getvalue().encode()


def _rating(pid, first, last, *, ovr=75, pos="CM", born="01-02-2000", club="Alpha",
            league="Top League", common="", gender="Men's Football", **extra) -> dict:
    row = {"player_id": pid, "common_name": common, "first_name": first,
           "last_name": last, "overall_rating": ovr, "position": pos,
           "alternate_positions": "CDM CAM" if pos == "CM" else "", "club": club,
           "league": league, "nationality": "Testland", "gender": gender,
           "preferred_foot": "Left", "skill_moves": 3, "weak_foot": 4,
           "birthdate": born, "playstyles": "Rapid, Technical+",
           "edition": "fc27", "snapshot_date": "12-09-2026"}
    row |= {k: ovr for k in FACES} | {k: ovr for k in DETAIL}
    return row | extra


def _economy(pid, *, ovr_pot=80, value=5_000_000, wage=10_000) -> dict:
    return {"player_id": pid, "fifa_version": "26", "fifa_update_date": "2025-09-19",
            "potential": ovr_pot, "value_eur": value, "wage_eur": wage,
            "release_clause_eur": "", "height_cm": 180, "weight_kg": 75}


def _market(pid, name, *, born="2000-02-01 00:00:00", value=9_000_000, season=2025) -> dict:
    return {"player_id": pid, "name": name, "date_of_birth": born, "last_season": season,
            "market_value_in_eur": value, "contract_expiration_date": "2028-06-30",
            "height_in_cm": 181}


def _one(rating: dict, **kwargs) -> dict:
    kwargs = {k: _csv(v) if v else None for k, v in kwargs.items()}
    return build(_csv([rating]), **kwargs).rows[0]


# --- Building --------------------------------------------------------------

def test_ratings_alone_leave_every_money_field_null():
    row = _one(_rating("1", "Ana", "Prueba"))
    for key in ("market_value_eur", "value_source", "wage_eur_per_year",
                "potential_rating", "release_clause_eur", "contract_until"):
        assert row[key] is None, key


def test_the_real_market_value_wins_and_both_are_traceable():
    row = _one(_rating("1", "Ana", "Prueba"), ea_values=[_economy("1")],
               market_values=[_market("77", "Ana Prueba")])
    assert row["market_value_eur"] == 9_000_000
    assert (row["value_source"], row["value_as_of"]) == ("transfermarkt", "2025/26")
    assert row["provenance"]["ea_value_eur"] == 5_000_000
    assert row["provenance"]["transfermarkt_match"] == "exact"


def test_the_in_game_value_is_labelled_as_such():
    row = _one(_rating("1", "Ana", "Prueba"), ea_values=[_economy("1")])
    assert (row["value_source"], row["value_as_of"]) == ("ea_fc", "2025-09-19")
    assert row["provenance"]["value_from"] == "EA FC 26"


def test_weekly_wages_are_stored_per_year():
    row = _one(_rating("1", "Ana", "Prueba"), ea_values=[_economy("1", wage=10_000)])
    assert row["wage_eur_per_year"] == 520_000


def test_a_potential_the_player_has_already_passed_is_not_reported():
    assert _one(_rating("1", "A", "B", ovr=82),
                ea_values=[_economy("1", ovr_pot=80)])["potential_rating"] is None
    assert _one(_rating("1", "A", "B", ovr=80),
                ea_values=[_economy("1", ovr_pot=80)])["potential_rating"] == 80


@pytest.mark.parametrize("market, how", [
    ([_market("7", "Ána PRUEBA")], "exact"),
    ([_market("7", "Prueba")], "contained"),
    ([_market("7", "Ana Prueva")], None),                             # one letter off
    ([_market("7", "Ana Prueba", born="2000-02-02 00:00:00")], None),  # one day off
    ([_market("7", "Ana Prueba"), _market("8", "Ana Prueba")], None),  # ambiguous
])
def test_market_matching_is_strict(market, how):
    row = _one(_rating("1", "Ana", "Prueba"), market_values=market)
    assert row["provenance"].get("transfermarkt_match") == how
    assert (row["market_value_eur"] is None) == (how is None)


def test_one_market_row_never_prices_two_players():
    rows = build(_csv([_rating("1", "Ana Luz", "Prueba"), _rating("2", "Ana", "Prueba Sol")]),
                 market_values=_csv([_market("7", "Ana Prueba")])).rows
    assert [r["market_value_eur"] for r in rows] == [None, None]


def test_a_stale_season_is_not_a_current_value():
    row = _one(_rating("1", "Ana", "Prueba"), market_values=[
        _market("7", "Ana Prueba", season=2021), _market("8", "Otra Persona")])
    assert row["market_value_eur"] is None


def test_women_are_not_matched_against_a_mens_file():
    row = _one(_rating("1", "Ana", "Prueba", gender="Women's Football"),
               market_values=[_market("7", "Ana Prueba")])
    assert row["division"] == "women" and row["market_value_eur"] is None


def test_a_keepers_faces_are_not_read_as_outfield_scores():
    """EA prints diving/handling/… in the pace/shooting/… columns for keepers."""
    row = _one(_rating("1", "Gil", "Arco", pos="GK", ovr=90, pace=87, defending=46,
                       movement_acceleration=42, movement_sprint_speed=52))
    assert row["attributes"]["pace"] == 47.0
    assert row["attributes"]["gk_speed"] == 46
    assert row["attributes"]["gk_diving"] == 90


def test_the_dribbling_face_is_not_overwritten_by_its_detail():
    row = _one(_rating("1", "Ana", "Prueba", dribbling=88, skill_dribbling=70))
    assert row["attributes"]["dribbling"] == 88
    for order in ({"dribbling": 88, "skill_dribbling": 70},
                  {"skill_dribbling": 70, "dribbling": 88}):
        assert map_attributes(order)[0]["dribbling"] == 88


def test_bad_rows_are_reported_and_the_rest_kept():
    result = build(_csv([_rating("1", "Ana", "Prueba"), _rating("1", "Ana", "Otra"),
                         _rating("3", "Eva", "Test", pos="LIBERO")]))
    assert len(result.rows) == 1
    assert [e["line"] for e in result.errors] == [3, 4]


def test_a_sofifa_export_works_as_the_ratings_file():
    row = {"player_id": "9", "short_name": "A. Prueba", "long_name": "Ana Prueba",
           "player_positions": "CDM, CM", "overall": 80, "dob": "2000-02-01",
           "club_name": "Alpha", "league_name": "Top", "nationality_name": "Testland",
           "pace": 71, "gender": ""} | _economy("9")
    built = build(_csv([row])).rows[0]
    assert built["primary_position"].value == "DM"
    assert built["market_value_eur"] == 5_000_000 and built["attributes"]["pace"] == 71


def test_the_wrong_file_is_refused_by_name():
    with pytest.raises(FetchError, match="overall_rating"):
        build(b"player_id,colour\n1,red\n")


def test_fold_handles_letters_that_do_not_decompose():
    assert fold("Łukasz Ødegård-Çelik") == "lukasz odegard celik"


# --- API -------------------------------------------------------------------

@pytest.fixture(scope="module")
def loaded(client, auth):
    ratings = [_rating(str(100 + i), f"Jugador{i}", "Alpha", ovr=85 - i,
                       pos="GK" if i in (0, 13) else ("CB", "CM", "ST")[i % 3])
               for i in range(16)]
    ratings.append(_rating("200", "Zoé", "Núñez", club="Beta", league="Low League",
                           ovr=55, born="01-02-2008", pos="ST"))
    ratings.append(_rating("300", "Eva", "Alpha", gender="Women's Football", ovr=88))
    economy = [_economy(str(100 + i), ovr_pot=90, value=1_000_000 * (i + 1),
                        wage="" if i == 5 else 1000) for i in range(16)]
    r = client.post(f"{API}/load-files", headers=auth, files={
        "ratings": ("r.csv", _csv(ratings)), "ea_values": ("e.csv", _csv(economy)),
        "market_values": ("m.csv.gz", gzip.compress(_csv([_market("7", "Jugador1 Alpha")])))})
    assert r.status_code == 201, r.text
    return r.json()


def test_loading_reports_its_own_coverage(loaded, client, auth):
    assert loaded["players"] == 18
    assert (loaded["value_from_transfermarkt"], loaded["value_from_ea_fc"],
            loaded["value_unknown"]) == (1, 15, 2)
    status = client.get(f"{API}/status", headers=auth).json()
    assert status["players"] == 18 and status["edition"] == "EA FC 27"
    assert status["value_unknown"] == 2


def test_search_ignores_accents_and_counts_everything(loaded, client, auth):
    found = client.get(f"{API}/players", headers=auth, params={"q": "nunez zoe"}).json()
    assert [p["name"] for p in found["players"]] == ["Zoé Núñez"]
    page = client.get(f"{API}/players", headers=auth,
                      params={"club": "Alpha", "limit": 5, "offset": 5}).json()
    assert page["total"] == 17 and len(page["players"]) == 5
    assert client.get(f"{API}/players", headers=auth, params={"q": "%"}).json()["total"] == 18


def test_an_unknown_value_passes_no_price_filter(loaded, client, auth):
    for bound in ({"min_value_eur": 0}, {"max_value_eur": 10**10}):
        assert client.get(f"{API}/players", headers=auth, params=bound).json()["total"] == 16
    cheapest = client.get(f"{API}/players", headers=auth,
                          params={"sort": "value_asc", "limit": 200}).json()["players"]
    assert [p["market_value_eur"] for p in cheapest[-2:]] == [None, None]


def test_the_map_is_complete_and_aligned(loaded, client, auth):
    payload = client.get(f"{API}/map", headers=auth).json()
    lengths = {len(c) for c in (*payload["columns"].values(), *payload["faces"].values())}
    assert lengths == {payload["count"]} == {18}
    zoe = payload["columns"]["name"].index("Zoé Núñez")
    assert payload["columns"]["value"][zoe] is None
    assert payload["tables"]["club"][payload["columns"]["club"][zoe]] == "Beta"


def test_another_club_sees_none_of_it(loaded, client, rival_auth):
    assert client.get(f"{API}/status", headers=rival_auth).json()["players"] == 0
    assert client.get(f"{API}/map", headers=rival_auth).json()["count"] == 0
    assert client.get(f"{API}/players/100", headers=rival_auth).status_code == 404
    assert client.post(f"{API}/to-market", headers=rival_auth,
                       json={"source_ids": ["100"]}).status_code == 404


def test_a_club_becomes_a_playable_team_once(loaded, client, auth):
    body = {"club": "Alpha", "league": "Top League"}
    first = client.post(f"{API}/import-club", headers=auth, json=body)
    assert first.status_code == 201, first.text
    assert first.json()["created"] == 16            # the men's side only
    assert first.json()["provenance"]["edition"] == "EA FC 27"
    again = client.post(f"{API}/import-club", headers=auth, json=body).json()
    assert (again["created"], again["updated"]) == (0, 16)
    women = client.post(f"{API}/import-club", headers=auth,
                        json={**body, "division": "women"}).json()
    assert women["team"] == "Alpha (W)" and women["team_id"] != again["team_id"]

    home = next(t["id"] for t in client.get("/api/v1/teams", headers=auth).json()
                if t["kind"] == "first_team")
    match = client.post("/api/v1/simulation/run", headers=auth, json={
        "home_team_id": home, "away_team_id": again["team_id"], "minutes": 5, "seed": 1,
        "persist": False})
    assert match.status_code == 200, match.text
    assert match.json()["opponent_origin"] == "imported"


def test_unpriced_players_never_reach_the_planner_as_free(loaded, client, auth):
    body = {"filters": {"q": "alpha"}}
    r = client.post(f"{API}/to-market", headers=auth, json=body).json()
    assert r["created"] == 15
    assert {k: v["count"] for k, v in r["skipped"].items()} == {
        "no published market value": 1, "no published wage": 1}
    again = client.post(f"{API}/to-market", headers=auth, json=body).json()
    assert (again["created"], again["updated"]) == (0, 15)

    pool = client.get("/api/v1/transfers/market", headers=auth, params={"limit": 1000}).json()
    mine = [m for m in pool if m["current_club"] == "Alpha"]
    assert mine and all(m["asking_price_eur"] > 0 and m["wage_demand_eur_per_year"] > 0
                        for m in mine)


def test_absent_playing_time_is_not_scored_as_none_played():
    class Unknown:
        external_ids = {"not_supplied": ["minutes_last_season", "availability"]}
        minutes_last_season, availability, age, league_tier = 0, 0.6, 25, 1

    class Benched(Unknown):
        external_ids = {}

    risk, notes = _risk(Unknown())
    assert risk == 0 and "not supplied" in notes[0]
    assert _risk(Benched())[0] > 0


def test_live_loading_is_refused_until_switched_on(client, auth):
    r = client.post(f"{API}/load", headers=auth)
    assert r.status_code == 503
    assert "ELEVENMETRIC_EXTERNAL_FETCH_ENABLED" in r.json()["detail"]["remedy"]


def test_loading_needs_write_access(client):
    assert client.post(f"{API}/load").status_code == 401
