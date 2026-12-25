"""The EA FC player catalogue: load it, search it, map it, take players out."""

from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from app.api.deps import Scope, require
from app.models.catalog import Position
from app.models.catalogue import CataloguePlayer
from app.services.catalogue import load, store
from app.services.catalogue.build import Build, build, fold
from app.services.catalogue.sources import SOURCES
from app.services.external.base import FetchError, SourceUnavailable
from app.services.external.commit import commit_squad
from app.services.external.http import fetch_enabled

router = APIRouter(prefix="/catalogue", tags=["catalogue"])

MAX_FILE_MB = 64
MAX_TO_MARKET = 500
C = CataloguePlayer


# --- Loading ---------------------------------------------------------------

def _run(make) -> Build:
    try:
        return make()
    except SourceUnavailable as exc:
        raise HTTPException(status_code=503, detail={
            "source": exc.source, "reason": exc.reason, "remedy": exc.remedy}) from exc
    except FetchError as exc:
        raise HTTPException(status_code=422 if exc.source == "catalogue" else 502, detail={
            "source": exc.source, "url": exc.url,
            "expected": exc.expected, "detail": exc.detail}) from exc


def _stored(scope: Scope, result: Build) -> dict:
    if not result.rows:
        raise HTTPException(status_code=422, detail={
            "message": "No row in the ratings file could be read.",
            "errors": result.errors[:20]})
    store.replace_catalogue(scope, result)
    return {**result.report, "errors": result.errors[:20]}


@router.get("/status")
def status(scope: Scope) -> dict:
    """What is loaded, how much of it carries a value, and how to load it."""
    tenant = C.tenant_id == scope.ctx.tenant_id
    total = scope.count(C)
    by_source = dict(scope.db.execute(
        select(C.value_source, func.count()).where(tenant).group_by(C.value_source)).all())
    by_division = dict(scope.db.execute(
        select(C.division, func.count()).where(tenant).group_by(C.division)).all())
    sample = scope.first(C)
    enabled, reason, remedy = fetch_enabled()
    return {
        "players": total,
        "men": by_division.get("men", 0), "women": by_division.get("women", 0),
        "value_from_transfermarkt": by_source.get("transfermarkt", 0),
        "value_from_ea_fc": by_source.get("ea_fc", 0),
        "value_unknown": by_source.get(None, 0),
        "with_potential": scope.count(C, C.potential_rating.is_not(None)),
        "with_wage": scope.count(C, C.wage_eur_per_year.is_not(None)),
        "edition": sample.provenance.get("edition") if sample else None,
        "snapshot_date": sample.provenance.get("snapshot_date") if sample else None,
        "retrieved_at": sample.provenance.get("retrieved_at") if sample else None,
        "sources": [s.to_dict() for s in SOURCES],
        "fetch": {"enabled": enabled, "reason": reason, "remedy": remedy},
        "note": store.NOTE,
    }


@router.post("/load", status_code=201, dependencies=[Depends(require("squad:write"))])
def load_default(scope: Scope) -> dict:
    """Fetch the default sources and replace the catalogue. Needs outbound
    fetching switched on; otherwise 503 with the setting to change."""
    return _stored(scope, _run(load.fetch_and_build))


@router.post("/load-files", status_code=201,
             dependencies=[Depends(require("squad:write"))])
def load_files(
    scope: Scope,
    ratings: Annotated[UploadFile, File(description="EA ratings export, or a SoFIFA CSV")],
    ea_values: Annotated[UploadFile | None, File()] = None,
    market_values: Annotated[UploadFile | None, File()] = None,
) -> dict:
    """Replace the catalogue from files. Only the ratings file is required."""
    def read(upload: UploadFile | None) -> bytes | None:
        if upload is None:
            return None
        raw = upload.file.read(MAX_FILE_MB * 1024 * 1024 + 1)
        if len(raw) > MAX_FILE_MB * 1024 * 1024:
            raise HTTPException(status_code=413,
                                detail=f"{upload.filename} exceeds {MAX_FILE_MB} MB")
        return raw

    files = read(ratings), read(ea_values), read(market_values)
    return _stored(scope, _run(lambda: build(
        files[0] or b"", ea_values=files[1], market_values=files[2])))


# --- Reading ---------------------------------------------------------------

class Filters(BaseModel):
    """Shared by the search and the bulk hand-over, so "add these" means
    exactly the rows the user was looking at."""

    q: str | None = Field(default=None, max_length=80)
    position: Position | None = None
    line: Literal["GK", "DEF", "MID", "ATT"] | None = None
    division: Literal["men", "women"] | None = None
    league: str | None = None
    club: str | None = None
    nationality: str | None = None
    min_rating: float | None = None
    max_rating: float | None = None
    min_age: float | None = None
    max_age: float | None = None
    min_value_eur: int | None = None
    max_value_eur: int | None = None

    def criteria(self) -> list:
        from app.models.catalog import POSITION_LINE

        out = []
        for word in fold(self.q or "").split():
            out.append(C.search_text.contains(word, autoescape=True))
        if self.position:
            out.append(C.primary_position == self.position)
        if self.line:
            out.append(C.primary_position.in_(
                [p for p, line in POSITION_LINE.items() if line == self.line]))
        for column, value in ((C.division, self.division), (C.league, self.league),
                              (C.club, self.club), (C.nationality, self.nationality)):
            if value:
                out.append(column == value)
        if self.min_rating is not None:
            out.append(C.overall_rating >= self.min_rating)
        if self.max_rating is not None:
            out.append(C.overall_rating <= self.max_rating)
        if self.min_age is not None:
            out.append(C.birth_date <= store.years_ago(self.min_age))
        if self.max_age is not None:
            out.append(C.birth_date >= store.years_ago(self.max_age))
        # A player of unknown value satisfies neither bound: comparisons with
        # NULL are not true, which is exactly the wanted behaviour.
        if self.min_value_eur is not None:
            out.append(C.market_value_eur >= self.min_value_eur)
        if self.max_value_eur is not None:
            out.append(C.market_value_eur <= self.max_value_eur)
        return out


SORTS = {
    "rating": (C.overall_rating.desc(),),
    "potential": (C.potential_rating.is_(None), C.potential_rating.desc()),
    "value": (C.market_value_eur.is_(None), C.market_value_eur.desc()),
    "value_asc": (C.market_value_eur.is_(None), C.market_value_eur.asc()),
    "youngest": (C.birth_date.is_(None), C.birth_date.desc()),
    "name": (C.name.asc(),),
}


def _brief(p: CataloguePlayer) -> dict:
    return {
        "source_id": p.source_id, "name": p.name, "display_name": p.display_name,
        "division": p.division, "age": round(p.age, 1) if p.age is not None else None,
        "nationality": p.nationality, "club": p.club, "league": p.league,
        "primary_position": p.primary_position.value,
        "secondary_positions": p.secondary_positions,
        "overall_rating": p.overall_rating, "potential_rating": p.potential_rating,
        "market_value_eur": p.market_value_eur, "value_source": p.value_source,
        "value_as_of": p.value_as_of, "wage_eur_per_year": p.wage_eur_per_year,
    }


@router.get("/players")
def players(
    scope: Scope,
    filters: Annotated[Filters, Depends()],
    sort: Literal["rating", "potential", "value", "value_asc", "youngest", "name"] = "rating",
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> dict:
    criteria = filters.criteria()
    rows = scope.all(C, *criteria, limit=limit, offset=offset,
                     order_by=(*SORTS[sort], C.overall_rating.desc(), C.source_id))
    return {"total": scope.count(C, *criteria), "limit": limit, "offset": offset,
            "players": [_brief(p) for p in rows]}


@router.get("/players/{source_id}")
def player(source_id: str, scope: Scope) -> dict:
    p = scope.first(C, C.source_id == source_id)
    if p is None:
        raise HTTPException(status_code=404, detail="Player not found")
    return {
        **_brief(p),
        "birth_date": p.birth_date, "height_cm": p.height_cm, "weight_kg": p.weight_kg,
        "preferred_foot": p.preferred_foot, "skill_moves": p.skill_moves,
        "weak_foot": p.weak_foot, "playstyles": p.playstyles,
        "release_clause_eur": p.release_clause_eur, "contract_until": p.contract_until,
        "attributes": p.attributes, "provenance": p.provenance,
    }


@router.get("/facets")
def facets(scope: Scope) -> dict:
    """Leagues, clubs and nations present, with head counts, for the filters."""
    def counted(*columns) -> list[dict]:
        rows = scope.db.execute(
            select(*columns, func.count().label("players"))
            .where(C.tenant_id == scope.ctx.tenant_id)
            .group_by(*columns).order_by(*columns)).all()
        return [dict(r._mapping) for r in rows if r[0]]

    return {
        "leagues": counted(C.league, C.division),
        "clubs": counted(C.club, C.league, C.division),
        "nationalities": counted(C.nationality),
    }


@router.get("/map")
def player_map(scope: Scope) -> dict:
    """The whole catalogue as columns, for the WebGL map."""
    return store.map_payload(scope)


# --- Taking players out ----------------------------------------------------

class ClubImport(BaseModel):
    club: str
    league: str
    division: Literal["men", "women"] = "men"
    kind: Literal["first_team", "academy", "opponent"] = "opponent"
    formation: str = "4-3-3"


@router.post("/import-club", status_code=201,
             dependencies=[Depends(require("squad:write"))])
def import_club(payload: ClubImport, scope: Scope) -> dict:
    """Turn a catalogue club into a team with its squad — playable at once."""
    from app.services.ml.lineup_optimizer import FORMATION_SLOTS

    if payload.formation not in FORMATION_SLOTS:
        raise HTTPException(status_code=422, detail=f"Unknown formation {payload.formation}")
    rows = scope.all(C, C.club == payload.club, C.league == payload.league,
                     C.division == payload.division,
                     order_by=(C.overall_rating.desc(), C.source_id))
    if not rows:
        raise HTTPException(status_code=404, detail="No such club in the catalogue")
    return commit_squad(scope, store.club_as_squad(rows), kind=payload.kind,
                        formation=payload.formation)


class MarketTransfer(BaseModel):
    source_ids: list[str] | None = Field(default=None, max_length=MAX_TO_MARKET)
    filters: Filters | None = None


@router.post("/to-market", status_code=201,
             dependencies=[Depends(require("transfer:write"))])
def to_market(payload: MarketTransfer, scope: Scope) -> dict:
    """Copy players into the scouted pool, by id or by the current search."""
    if (payload.source_ids is None) == (payload.filters is None):
        raise HTTPException(status_code=422, detail="Give source_ids or filters, not both")
    criteria = (payload.filters.criteria() if payload.filters
                else [C.source_id.in_(payload.source_ids)])
    matched = scope.count(C, *criteria)
    if not matched:
        raise HTTPException(status_code=404, detail="No catalogue player matches")
    if matched > MAX_TO_MARKET:
        raise HTTPException(status_code=413, detail=(
            f"{matched} players match; add at most {MAX_TO_MARKET} at a time. "
            "Narrow the search — the planner is slower and no better with "
            "thousands of players nobody shortlisted."))
    return store.add_to_market(scope, scope.all(C, *criteria))
