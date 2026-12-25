"""Catalogue rows in and out of the database, always through ``TenantScope``."""

from __future__ import annotations

from collections import defaultdict
from datetime import date

from sqlalchemy import insert

from app.core.tenancy import TenantScope
from app.db.base_class import new_id
from app.models.catalog import Position
from app.models.catalogue import CataloguePlayer
from app.models.transfer import MarketPlayer
from app.services.catalogue.build import Build
from app.services.external.commit import MappedPlayer, MappedSquad

BATCH = 1000

NOTE = ("Ratings published by EA for the EA SPORTS FC video game. These are a "
        "games studio's opinion, not measurements of the players.")


def replace_catalogue(scope: TenantScope, build: Build) -> None:
    """Swap the club's catalogue for a new snapshot, in one transaction.

    Replaced rather than merged: a snapshot is a statement about everyone at a
    moment, and a player missing from the new one is no longer in the game.
    Teams and market targets already imported are separate rows and stay put.
    """
    tenant = scope.ctx.tenant_id
    scope.delete_where(CataloguePlayer)
    rows = [{**row, "id": new_id(), "tenant_id": tenant} for row in build.rows]
    for start in range(0, len(rows), BATCH):
        scope.db.execute(insert(CataloguePlayer), rows[start:start + BATCH])
    scope.commit()


def years_ago(years: float) -> date:
    return date.fromordinal(date.today().toordinal() - round(years * 365.25))


# --- League strength -------------------------------------------------------

#: Mean EA rating of a league's players → the transfer engine's 1-5 tier.
TIER_FLOORS = ((71.0, 1), (67.0, 2), (64.0, 3), (61.0, 4))


def league_tiers(scope: TenantScope) -> dict[tuple[str, str], int]:
    """Tier per (league, division), from the catalogue's own ratings.

    No source publishes a tier, and the engine needs one. Deriving it from the
    ratings already on file is reproducible; typing in a league table by hand
    would be an opinion with no provenance.
    """
    from sqlalchemy import func, select

    rows = scope.db.execute(
        select(CataloguePlayer.league, CataloguePlayer.division,
               func.avg(CataloguePlayer.overall_rating))
        .where(CataloguePlayer.tenant_id == scope.ctx.tenant_id)
        .group_by(CataloguePlayer.league, CataloguePlayer.division)
    ).all()
    return {(league, division): next((t for floor, t in TIER_FLOORS if mean >= floor), 5)
            for league, division, mean in rows}


# --- Out: a club -----------------------------------------------------------

def club_as_squad(players: list[CataloguePlayer]) -> MappedSquad:
    """A catalogue club in the shape the external importer already commits."""
    first = players[0]
    name = f"{first.club} (W)" if first.division == "women" else first.club
    provenance = {
        **{k: first.provenance.get(k) for k in
           ("source", "edition", "snapshot_date", "retrieved", "retrieved_at")},
        "source_id": f"{first.division}:{first.club}",
        "source_url": None,
        "note": NOTE,
    }
    squad = MappedSquad(name=name, source_id=provenance["source_id"],
                        league=first.league, country=None, provenance=provenance)
    for p in players:
        row = {
            "name": p.name, "known_as": p.known_as, "birth_date": p.birth_date,
            "nationality": p.nationality, "primary_position": p.primary_position,
            "secondary_positions": p.secondary_positions,
            "overall_rating": p.overall_rating, "potential_rating": p.potential_rating,
            "attributes": p.attributes, "height_cm": p.height_cm,
            "weight_kg": p.weight_kg, "market_value_eur": p.market_value_eur,
            "wage_eur_per_year": p.wage_eur_per_year, "contract_until": p.contract_until,
        }
        if p.preferred_foot is not None:
            row["preferred_foot"] = p.preferred_foot
        squad.players.append(MappedPlayer(source_id=p.source_id, row=row,
                                          attributes=p.attributes))
    return squad


# --- Out: the market pool --------------------------------------------------

def add_to_market(scope: TenantScope, players: list[CataloguePlayer]) -> dict:
    """Copy catalogue players into the scouted pool, refreshing repeats.

    A player with no published value or wage is **left out and counted**. The
    planner spends two budgets; entering an unknown price as zero would make the
    least-documented players look like the best deals.
    """
    tiers = league_tiers(scope)
    wanted = {p.source_id for p in players}
    existing: dict[str, MarketPlayer] = {}
    for m in scope.all(MarketPlayer):
        ids = m.external_ids or {}
        if ids.get("source") == "ea_fc" and ids.get("source_id") in wanted:
            existing[ids["source_id"]] = m

    created = updated = 0
    skipped: dict[str, list[str]] = defaultdict(list)
    for p in players:
        if not p.market_value_eur:
            skipped["no published market value"].append(p.display_name)
            continue
        if not p.wage_eur_per_year:
            skipped["no published wage"].append(p.display_name)
            continue
        fields = {
            "external_ids": {
                "source": "ea_fc", "source_id": p.source_id,
                "edition": p.provenance.get("edition"),
                "price_basis": p.value_source, "price_as_of": p.value_as_of,
                #: Read by the risk score: absent is not the same as zero.
                "not_supplied": ["minutes_last_season", "injury_history_days_2y",
                                 "availability"],
            },
            "name": p.display_name, "current_club": p.club, "league": p.league,
            "league_tier": tiers.get((p.league, p.division), 5),
            "nationality": p.nationality, "birth_date": p.birth_date,
            "primary_position": p.primary_position,
            "secondary_positions": p.secondary_positions,
            "overall_rating": p.overall_rating,
            # No published ceiling: assume no growth rather than some.
            "potential_rating": p.potential_rating or p.overall_rating,
            "attributes": p.attributes,
            "asking_price_eur": p.market_value_eur,
            "wage_demand_eur_per_year": p.wage_eur_per_year,
            "release_clause_eur": p.release_clause_eur,
            "contract_until": p.contract_until,
        }
        if p.preferred_foot is not None:
            fields["preferred_foot"] = p.preferred_foot
        if (hit := existing.get(p.source_id)) is not None:
            for key, value in fields.items():
                setattr(hit, key, value)
            updated += 1
        else:
            scope.add(MarketPlayer(**fields))
            created += 1
    scope.commit()
    return {"created": created, "updated": updated,
            "skipped": {reason: {"count": len(names), "examples": names[:5]}
                        for reason, names in skipped.items()}}


# --- Out: the map ----------------------------------------------------------

#: Order of the per-player face scores in the map payload.
MAP_FACES = ("pace", "shooting", "passing", "dribbling", "defending", "physical")
POSITIONS = [p.value for p in Position]


def map_payload(scope: TenantScope) -> dict:
    """Every player as parallel arrays, for the WebGL map.

    Column-oriented with interned strings because twenty thousand objects with
    repeated keys would be several times the size, and the client wants typed
    arrays anyway.
    """
    from sqlalchemy import select

    c = CataloguePlayer
    rows = scope.db.execute(
        select(c.source_id, c.name, c.known_as, c.division, c.birth_date,
               c.nationality, c.club, c.league, c.primary_position,
               c.overall_rating, c.potential_rating, c.market_value_eur,
               c.value_source, c.attributes)
        .where(c.tenant_id == scope.ctx.tenant_id)
        .order_by(c.overall_rating.desc(), c.source_id)
    ).all()

    tables: dict[str, dict[str, int]] = {k: {} for k in ("club", "league", "nation")}

    def intern(table: str, value: str) -> int:
        return tables[table].setdefault(value, len(tables[table]))

    today = date.today().toordinal()
    out: dict[str, list] = {k: [] for k in (
        "id", "name", "full", "women", "age", "nation", "club", "league", "position",
        "overall", "potential", "value", "real_value")}
    faces: list[list] = [[] for _ in MAP_FACES]
    for r in rows:
        out["id"].append(r.source_id)
        out["name"].append(r.known_as or r.name)
        # The legal name, only where the shirt name hides it ("Rodri").
        out["full"].append(r.name if r.known_as else None)
        out["women"].append(int(r.division == "women"))
        out["age"].append(round((today - r.birth_date.toordinal()) / 365.25, 1)
                          if r.birth_date else None)
        out["nation"].append(intern("nation", r.nationality or ""))
        out["club"].append(intern("club", r.club))
        out["league"].append(intern("league", r.league))
        out["position"].append(POSITIONS.index(r.primary_position.value))
        out["overall"].append(int(r.overall_rating))
        out["potential"].append(int(r.potential_rating)
                                if r.potential_rating is not None else None)
        out["value"].append(r.market_value_eur)
        out["real_value"].append(int(r.value_source == "transfermarkt"))
        keeper = r.primary_position is Position.GK
        for column, key in zip(faces, MAP_FACES):
            value = None if keeper else r.attributes.get(key)
            column.append(None if value is None else round(value))
    return {
        "count": len(rows),
        "columns": out,
        "faces": dict(zip(MAP_FACES, faces)),
        "tables": {k: list(v) for k, v in tables.items()} | {"position": POSITIONS},
    }
