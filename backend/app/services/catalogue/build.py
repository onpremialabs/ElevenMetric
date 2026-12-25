"""Three source files → one list of catalogue rows. Pure: no network, no database.

The join is where a catalogue like this usually goes wrong, so its rules are
narrow and every row records which one applied:

* **EA to EA** by player id. EA keeps ids stable across editions.
* **EA to Transfermarkt** by *identical birth date* plus name, in two strengths:
  ``exact`` (same words, ignoring accents and case) and ``contained`` (every
  word of the Transfermarkt name appears in EA's full legal name — "Rodri" does
  not qualify unless EA lists it, "Eren Elmalı" / "Evren Eren Elmalı" does).
  If more than one candidate qualifies, **none** is used. Nothing is matched by
  spelling similarity.

A value is only taken from a Transfermarkt row belonging to the newest season in
the file. Older rows describe players who left the tracked competitions, and
their last known value may be years out of date.
"""

from __future__ import annotations

import csv
import gzip
import io
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime

from app.models.catalog import Foot, Position
from app.services.external.base import FetchError, utc_now_iso
from app.services.external.sofifa_map import map_attribute, map_positions, normalise
from app.services.ml.features import HEADLINE_KEYS, headline_from_detail

WEEKS_PER_YEAR = 52

#: For a goalkeeper EA prints goalkeeping scores in the six outfield columns.
#: Read literally, Courtois would have 87 pace. Five of them repeat columns the
#: file also names properly; the sixth, keeper speed, appears nowhere else.
_GK_SPEED_COLUMN = "defending"

_LETTERS = str.maketrans({"ø": "o", "Ø": "O", "ł": "l", "Ł": "L", "đ": "d",
                          "Đ": "D", "ı": "i", "ß": "ss", "æ": "ae", "Æ": "AE",
                          "œ": "oe", "ð": "d", "þ": "th"})


def fold(text: str) -> str:
    """Lower-case, accent-free, punctuation-free."""
    text = unicodedata.normalize("NFKD", text.translate(_LETTERS))
    text = text.encode("ascii", "ignore").decode().lower().replace("'", "")
    return " ".join(re.sub(r"[^a-z0-9 ]", " ", text).split())


# --- Reading ---------------------------------------------------------------

def _rows(raw: bytes, label: str, required: tuple[str, ...]) -> list[dict]:
    if raw[:2] == b"\x1f\x8b":
        try:
            raw = gzip.decompress(raw)
        except (OSError, EOFError) as exc:
            raise FetchError("catalogue", label, "a readable gzip file", str(exc)) from exc
    reader = csv.DictReader(io.StringIO(raw.decode("utf-8-sig", errors="replace")))
    present = set(reader.fieldnames or [])
    if missing := [c for c in required if c not in present]:
        raise FetchError("catalogue", label, f"the columns {', '.join(required)}",
                         f"missing {', '.join(missing)}")
    return list(reader)


def _int(text: str | None) -> int | None:
    try:
        return int(float(text)) if text not in (None, "") else None
    except ValueError:
        return None


def _date(text: str | None) -> date | None:
    text = (text or "").strip()[:10]
    for pattern in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y"):
        try:
            return datetime.strptime(text, pattern).date()
        except ValueError:
            continue
    return None


def _attribute_columns(columns: list[str]) -> dict[str, str]:
    """Source column → our key, worked out once for the whole file.

    ``dribbling`` (the face) and ``skill_dribbling`` (the detail) both resolve
    to our one ``dribbling`` key; a column that names the key outright wins.
    """
    chosen: dict[str, str] = {}
    for column in columns:
        key = map_attribute(column)
        if key is None:
            continue
        rival = chosen.get(key)
        if rival is None or normalise(column) == normalise(key):
            chosen[key] = column
    return {column: key for key, column in chosen.items()}


# --- Result ----------------------------------------------------------------

@dataclass
class Build:
    rows: list[dict] = field(default_factory=list)
    errors: list[dict] = field(default_factory=list)
    report: dict = field(default_factory=dict)


# --- Join ------------------------------------------------------------------

def _names(row: dict) -> set[str]:
    full = fold(f"{row.get('first_name', '')} {row.get('last_name', '')}")
    return {n for n in (full, fold(row.get("common_name") or ""),
                        fold(row.get("long_name") or "")) if n}


def _match_market(players: list[dict], market: list[dict]) -> dict[str, tuple[dict, str]]:
    """EA player id → (market row, how it matched). One market row, one player."""
    by_birth: dict[date, list[tuple[dict, str]]] = defaultdict(list)
    for row in market:
        born, name = _date(row.get("date_of_birth")), fold(row.get("name") or "")
        if born and name:
            by_birth[born].append((row, name))

    found: dict[str, tuple[dict, str]] = {}
    for player in players:
        if player["division"] != "men":
            continue          # the market file tracks men's competitions only
        candidates = by_birth.get(player["birth_date"], [])
        exact = [row for row, name in candidates if name in player["names"]]
        if len(exact) == 1:
            found[player["source_id"]] = (exact[0], "exact")
        elif not exact:
            words = {w for name in player["names"] for w in name.split()}
            contained = [row for row, name in candidates if set(name.split()) <= words]
            if len(contained) == 1:
                found[player["source_id"]] = (contained[0], "contained")

    # The same market row claimed twice means at least one claim is wrong.
    claims: dict[str, list[str]] = defaultdict(list)
    for source_id, (row, _) in found.items():
        claims[row["player_id"]].append(source_id)
    for claimants in claims.values():
        if len(claimants) < 2:
            continue
        exact = [s for s in claimants if found[s][1] == "exact"]
        keep = exact[0] if len(exact) == 1 else None
        for source_id in claimants:
            if source_id != keep:
                del found[source_id]
    return found


def _season_label(year: int) -> str:
    return f"{year}/{(year + 1) % 100:02d}"


# --- Build -----------------------------------------------------------------

def build(ratings: bytes, *, ea_values: bytes | None = None,
          market_values: bytes | None = None, retrieved: str = "file") -> Build:
    """Read and join the sources. ``ratings`` alone is enough to get a catalogue;
    without the other two the money and potential columns are simply null."""
    source = _rows(ratings, "ratings file", ("player_id",))
    if not source:
        raise FetchError("catalogue", "ratings file", "at least one player", "no rows")

    columns = list(source[0])
    sofifa_shape = "player_positions" in columns
    needed = (("overall", "short_name", "dob") if sofifa_shape
              else ("overall_rating", "position", "first_name", "last_name", "birthdate"))
    if missing := [c for c in needed if c not in columns]:
        raise FetchError("catalogue", "ratings file",
                         "an EA ratings export or a SoFIFA export",
                         f"missing {', '.join(missing)}")
    attribute_columns = _attribute_columns(columns)

    # A SoFIFA-shaped file already carries its own economy.
    if sofifa_shape and ea_values is None:
        economy = source
    else:
        economy = (_rows(ea_values, "EA values file", ("player_id", "value_eur"))
                   if ea_values else [])
    economy_by_id = {row["player_id"]: row for row in economy}

    result = Build()
    players: list[dict] = []
    seen: set[str] = set()
    snapshot = edition = None

    for line, row in enumerate(source, start=2):
        overall = _int(row.get("overall_rating") or row.get("overall"))
        raw_position = (row.get("player_positions") if sofifa_shape else
                        f"{row['position']} {row.get('alternate_positions') or ''}")
        positions, unknown = map_positions(raw_position or "")
        source_id = (row["player_id"] or "").strip()
        problem = ("no player id" if not source_id
                   else f"player id {source_id} appears twice" if source_id in seen
                   else "no overall rating" if overall is None
                   else f"unrecognised position {raw_position!r}" if not positions
                   else None)
        if problem:
            result.errors.append({"line": line, "error": problem})
            continue
        seen.add(source_id)

        if sofifa_shape:
            name, known = row.get("long_name") or row["short_name"], row["short_name"]
            club, nation = row.get("club_name") or "", row.get("nationality_name")
            born, foot = _date(row["dob"]), row.get("preferred_foot")
            league = row.get("league_name") or ""
            styles = row.get("player_traits") or ""
        else:
            name = " ".join(f"{row['first_name']} {row['last_name']}".split())
            known = row.get("common_name") or ""
            club, nation = row.get("club") or "", row.get("nationality")
            born, foot = _date(row["birthdate"]), row.get("preferred_foot")
            league, styles = row.get("league") or "", row.get("playstyles") or ""

        attributes = {}
        for column, key in attribute_columns.items():
            if (value := _int(row.get(column))) is not None:
                attributes[key] = float(max(0, min(99, value)))
        if positions[0] is Position.GK:
            speed = attributes.get(_GK_SPEED_COLUMN)
            for face in HEADLINE_KEYS:
                attributes.pop(face, None)
            if not sofifa_shape and speed is not None:
                attributes.setdefault("gk_speed", speed)
        attributes = headline_from_detail(attributes)

        snapshot = snapshot or _date(row.get("snapshot_date") or row.get("fifa_update_date"))
        edition = edition or row.get("edition") or row.get("fifa_version")
        division = "women" if (row.get("gender") or "").lower().startswith("w") else "men"

        players.append({
            "source_id": source_id,
            "name": name,
            "known_as": known if fold(known) != fold(name) else "",
            "names": _names(row),
            "division": division,
            "birth_date": born,
            "nationality": nation or None,
            "club": club,
            "league": league,
            "primary_position": positions[0],
            "secondary_positions": [p.value for p in positions[1:]],
            "preferred_foot": {"left": Foot.left, "right": Foot.right}.get(
                (foot or "").lower()),
            "height_cm": _int(row.get("height_cm")),
            "weight_kg": _int(row.get("weight_kg")),
            "skill_moves": _int(row.get("skill_moves")),
            "weak_foot": _int(row.get("weak_foot")),
            "playstyles": [s.strip() for s in styles.split(",") if s.strip()],
            "overall_rating": float(overall),
            "attributes": attributes,
        })

    market = (_rows(market_values, "market values file",
                    ("player_id", "name", "date_of_birth", "last_season",
                     "market_value_in_eur"))
              if market_values else [])
    newest = max((_int(r["last_season"]) or 0 for r in market), default=0)
    matches = _match_market(
        players, [r for r in market if _int(r["last_season"]) == newest])

    edition_label = _edition_label(edition)
    retrieved_at = utc_now_iso()
    tally: Counter = Counter()
    for player in players:
        del player["names"]
        _attach_money(player, economy_by_id.get(player["source_id"]),
                      matches.get(player["source_id"]), newest)
        tally[player["value_source"] or "none"] += 1
        tally[f"{player['division']}"] += 1
        tally["potential"] += player["potential_rating"] is not None
        tally["wage"] += player["wage_eur_per_year"] is not None
        player["search_text"] = fold(" ".join((
            player["name"], player["known_as"], player["club"],
            player["nationality"] or "")))[:420]
        player["provenance"] |= {
            "source": "ea_fc", "edition": edition_label,
            "source_id": player["source_id"],
            "snapshot_date": snapshot.isoformat() if snapshot else None,
            "retrieved": retrieved, "retrieved_at": retrieved_at,
        }

    result.rows = players
    result.report = {
        "edition": edition_label,
        "snapshot_date": snapshot.isoformat() if snapshot else None,
        "players": len(players),
        "men": tally["men"], "women": tally["women"],
        "value_from_transfermarkt": tally["transfermarkt"],
        "value_from_ea_fc": tally["ea_fc"],
        "value_unknown": tally["none"],
        "with_potential": tally["potential"], "with_wage": tally["wage"],
        "rejected_rows": len(result.errors),
    }
    return result


def _edition_label(raw: str | None) -> str:
    digits = re.search(r"\d+", raw or "")
    return f"EA FC {digits.group()}" if digits else "EA FC (edition not stated)"


def _attach_money(player: dict, economy: dict | None,
                  market: tuple[dict, str] | None, season: int) -> None:
    """Fill value, wage, potential and contract from whichever source has them.

    A Transfermarkt value beats an in-game one because it is an estimate of the
    real price; the two are never averaged, and ``value_source`` says which.
    """
    player.update(potential_rating=None, market_value_eur=None, value_source=None,
                  value_as_of=None, wage_eur_per_year=None, release_clause_eur=None,
                  contract_until=None, provenance={})
    notes = player["provenance"]

    if economy is not None:
        as_of = economy.get("fifa_update_date") or None
        label = _edition_label(economy.get("fifa_version"))
        potential = _int(economy.get("potential"))
        if potential is not None and potential >= player["overall_rating"]:
            player["potential_rating"] = float(potential)
            notes["potential_from"] = label
        if value := _int(economy.get("value_eur")):
            player.update(market_value_eur=value, value_source="ea_fc", value_as_of=as_of)
            notes["value_from"] = label
            notes["ea_value_eur"] = value
        if wage := _int(economy.get("wage_eur")):
            # The game quotes wages per week.
            player["wage_eur_per_year"] = wage * WEEKS_PER_YEAR
            notes["wage_from"] = label
        player["release_clause_eur"] = _int(economy.get("release_clause_eur")) or None
        player["height_cm"] = player["height_cm"] or _int(economy.get("height_cm"))
        player["weight_kg"] = player["weight_kg"] or _int(economy.get("weight_kg"))

    if market is not None:
        row, how = market
        notes["transfermarkt_id"] = row["player_id"]
        notes["transfermarkt_match"] = how
        if value := _int(row.get("market_value_in_eur")):
            player.update(market_value_eur=value, value_source="transfermarkt",
                          value_as_of=_season_label(season))
            notes["value_from"] = "Transfermarkt"
        player["contract_until"] = _date(row.get("contract_expiration_date"))
        player["height_cm"] = player["height_cm"] or _int(row.get("height_in_cm")) or None
