"""Load the catalogue: from files, or by fetching the default sources.

Also a command line, for a first run without the UI::

    python -m app.services.catalogue.load --club demo-fc --fetch
    python -m app.services.catalogue.load --club demo-fc \\
        --ratings players.csv --ea-values fc26.csv --market-values players.csv.gz

``--fetch`` is the opt-in: it switches outbound requests on for that one run.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from app.core.config import settings
from app.core.tenancy import TenantContext, TenantScope
from app.services.catalogue.build import Build, build
from app.services.catalogue.sources import EA_VALUES, MARKET_VALUES, RATINGS, CatalogueSource
from app.services.catalogue.store import replace_catalogue
from app.services.external.base import ExternalSourceError
from app.services.external.http import fetch_bytes


def _get(source: CatalogueSource) -> bytes:
    body, _ = fetch_bytes(source.default_url, source=source.label,
                          expected="a player CSV")
    return body


def fetch_and_build() -> Build:
    """Fetch all three default sources and join them.

    All or nothing: a catalogue whose values quietly went missing because one
    host was down would look the same as one where nobody publishes them.
    """
    return build(_get(RATINGS), ea_values=_get(EA_VALUES),
                 market_values=_get(MARKET_VALUES), retrieved="fetch")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Load the EA FC player catalogue.")
    parser.add_argument("--club", required=True, help="club slug, e.g. demo-fc")
    parser.add_argument("--fetch", action="store_true",
                        help="download the default sources (you are responsible "
                             "for complying with their terms)")
    parser.add_argument("--ratings", type=Path)
    parser.add_argument("--ea-values", type=Path)
    parser.add_argument("--market-values", type=Path)
    args = parser.parse_args(argv)
    if args.fetch == bool(args.ratings):
        parser.error("give either --fetch or --ratings FILE")

    from app.db.session import SessionLocal, init_db
    from app.models.tenant import Tenant

    init_db()
    try:
        if args.fetch:
            settings.external_fetch_enabled = True
            result = fetch_and_build()
        else:
            result = build(
                args.ratings.read_bytes(),
                ea_values=args.ea_values.read_bytes() if args.ea_values else None,
                market_values=args.market_values.read_bytes() if args.market_values else None,
            )
    except (ExternalSourceError, OSError) as exc:
        print(f"Nothing loaded. {exc}", file=sys.stderr)
        return 1

    with SessionLocal() as db:
        club = db.query(Tenant).filter(Tenant.slug == args.club).one_or_none()
        if club is None:
            print(f"No club with slug {args.club!r}.", file=sys.stderr)
            return 1
        replace_catalogue(TenantScope(db, TenantContext(club.id, club.slug)), result)
    for key, value in result.report.items():
        print(f"{key:28} {value}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
