"""The player catalogue: every footballer an EA FC edition publishes.

Kept apart from :class:`~app.models.catalog.Player` (the club's own squad) and
:class:`~app.models.transfer.MarketPlayer` (the pool it is actively scouting).
The catalogue is reference material: ~20,000 rows read far more often than
written, replaced wholesale when a newer snapshot is loaded, and never edited by
hand. Players move *out* of it — into a team or the market pool — by an explicit
import that carries their provenance along.

It is tenant-scoped like everything else. That costs some disk, and buys two
things: loading a snapshot in one club cannot change what another club sees, and
the decision to hold a third party's data stays with the club that made it.
"""

from __future__ import annotations

from datetime import date

from sqlalchemy import Date, Enum, Float, Index, Integer, JSON, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base_class import Base, TenantScoped, Timestamped, UUIDPk
from app.models.catalog import Foot, Position


class CataloguePlayer(UUIDPk, Timestamped, TenantScoped, Base):
    __tablename__ = "catalogue_players"
    __table_args__ = (
        UniqueConstraint("tenant_id", "source_id", name="uq_catalogue_tenant_source"),
        Index("ix_catalogue_tenant_rating", "tenant_id", "overall_rating"),
        Index("ix_catalogue_tenant_club", "tenant_id", "club"),
    )

    #: EA's own player id. Stable across editions, which is what lets a value
    #: published for one edition be attached to a player from the next.
    source_id: Mapped[str] = mapped_column(String(32))
    name: Mapped[str] = mapped_column(String(160))
    known_as: Mapped[str] = mapped_column(String(80), default="")
    #: Lower-case, accent-free, so "mbappe" finds "Mbappé".
    search_text: Mapped[str] = mapped_column(String(420), default="")

    #: "men" | "women" — the division EA files the player under.
    division: Mapped[str] = mapped_column(String(8), default="men")
    birth_date: Mapped[date | None] = mapped_column(Date, default=None)
    nationality: Mapped[str | None] = mapped_column(String(80), default=None)
    club: Mapped[str] = mapped_column(String(160), default="")
    league: Mapped[str] = mapped_column(String(120), default="")

    primary_position: Mapped[Position] = mapped_column(Enum(Position))
    secondary_positions: Mapped[list] = mapped_column(JSON, default=list)
    preferred_foot: Mapped[Foot | None] = mapped_column(Enum(Foot), default=None)
    height_cm: Mapped[int | None] = mapped_column(Integer, default=None)
    weight_kg: Mapped[int | None] = mapped_column(Integer, default=None)
    skill_moves: Mapped[int | None] = mapped_column(Integer, default=None)
    weak_foot: Mapped[int | None] = mapped_column(Integer, default=None)
    playstyles: Mapped[list] = mapped_column(JSON, default=list)

    overall_rating: Mapped[float] = mapped_column(Float)
    #: Null when no source publishes one, or when the published one has already
    #: been overtaken by the current rating.
    potential_rating: Mapped[float | None] = mapped_column(Float, default=None)
    attributes: Mapped[dict] = mapped_column(JSON, default=dict)

    #: Null means *no source publishes a value for this player*. Never zero,
    #: never an estimate.
    market_value_eur: Mapped[int | None] = mapped_column(Integer, default=None)
    #: "transfermarkt" | "ea_fc" — which kind of number the value is.
    value_source: Mapped[str | None] = mapped_column(String(24), default=None)
    value_as_of: Mapped[str | None] = mapped_column(String(24), default=None)
    wage_eur_per_year: Mapped[int | None] = mapped_column(Integer, default=None)
    release_clause_eur: Mapped[int | None] = mapped_column(Integer, default=None)
    contract_until: Mapped[date | None] = mapped_column(Date, default=None)

    #: What each figure came from and how the sources were matched.
    provenance: Mapped[dict] = mapped_column(JSON, default=dict)

    @property
    def age(self) -> float | None:
        if not self.birth_date:
            return None
        return (date.today() - self.birth_date).days / 365.25

    @property
    def display_name(self) -> str:
        return self.known_as or self.name
