"""Invented people, clubs and leagues for the public demo.

Surnames are assembled from syllables rather than drawn from lists of real
surnames, so a well-known footballer cannot come out of the generator.
"""

from __future__ import annotations

import random
from datetime import date, timedelta

RNG = random.Random(2027)

FIRST = {
    "men": ("Adel Aldo Anton Arlo Benno Ciro Dario Demir Edvin Elio Emre Enzo Fabian Felix Goran Hakon "
            "Ilan Ivo Jaro Jonah Kaito Kamil Kofi Lauri Leif Lino Malo Marek Milo Nadir Nils Odin Omar "
            "Oskar Pavel Quim Rafi Remy Rocco Ruben Sami Sandro Silas Soren Tariq Teo Timo Ugo Valter "
            "Viggo Wael Xavi Yannis Zeno").split(),
    "women": ("Ada Alba Amira Anouk Astrid Aya Bianca Cleo Dalia Edda Elif Emi Freya Greta Hana Ines "
              "Irma Jana Kaia Lena Lina Maia Mira Nadia Nora Olga Paola Rania Runa Sana Selma Tilda "
              "Uma Vera Yara Zoe").split(),
}
START = "Bal Bren Cal Dor Drav Esk Fal Fen Gar Gris Hal Hov Jor Kel Kor Lan Lor Mar Mel Nor Ost Pel Quor Ral Rem Sar Sel Tav Tor Ulm Val Ver Vos Wen Yor Zal".split()
MIDDLE = "a e i o u ad an el en er il in or os ul".split()
END = "bek bourne by dano dine drik fell garde holt kari lund mira moor nek quist rado ric rossa sen shaw tano tier vane vik wen zic".split()
PLACES = "Alder Amber Brack Castel Cedar Copper Crest Dun Ebon Elder Fox Glen Grey Harrow Iron Juniper Kings Lark Linden Marsh Mill North Oaken Pine Quarry Raven Red Salt Silver Stone Thorn Umber Vale West Wind Wolf".split()
ENDINGS = "bridge bury dale field ford gate ham haven mere mouth port ridge stead ton wick wood".split()
SUFFIX = "Athletic City FC Rovers SC Town Union United".split()
LEAGUES = [  # name, division, mean rating
    ("Aurora League", "men", 78), ("Meridian Division", "men", 76), ("Compass Premier", "men", 75),
    ("Harbour League", "men", 73), ("Solstice Cup League", "men", 71), ("Northern Crown", "men", 69),
    ("Lantern Division", "men", 67), ("Highland Series", "men", 65), ("Delta League", "men", 63),
    ("Orchard Division", "men", 61), ("Aurora Women", "women", 76), ("Meridian Women", "women", 71),
]
NATIONS = ("Argentina Australia Belgium Brazil Cameroon Canada Chile Colombia Croatia Denmark Egypt England "
           "France Germany Ghana Italy Japan Mexico Morocco Netherlands Nigeria Norway Poland Portugal "
           "Senegal Serbia Spain Sweden Switzerland Turkey Uruguay Wales").split()

_used: set[str] = set()


def _fresh(make) -> str:
    while (name := make()) in _used:
        pass
    _used.add(name)
    return name


def person(division: str = "men") -> str:
    return _fresh(lambda: f"{RNG.choice(FIRST[division])} "
                          f"{RNG.choice(START)}{RNG.choice(MIDDLE)}{RNG.choice(END)}")


def club() -> str:
    return _fresh(lambda: f"{RNG.choice(PLACES)}{RNG.choice(ENDINGS)} {RNG.choice(SUFFIX)}")


def catalogue_rows() -> list[dict]:
    """Twelve leagues of sixteen clubs, twenty-two players each."""
    from app.db.seed import _attributes, _market_value
    from app.models.catalog import Foot, Position
    from app.services.catalogue.build import fold
    from app.services.ml.features import HEADLINE_KEYS

    P = Position
    shape = [P.GK, P.GK, P.RB, P.RB, P.LB, P.LB, P.CB, P.CB, P.CB, P.CB, P.DM, P.DM,
             P.CM, P.CM, P.CM, P.AM, P.RW, P.RW, P.LW, P.LW, P.ST, P.ST]
    rows: list[dict] = []
    for league, division, mean in LEAGUES:
        for _ in range(16):
            team, level = club(), mean + RNG.uniform(-5, 7)
            for position in shape:
                name, nation = person(division), RNG.choice(NATIONS)
                age = min(39.0, max(17.0, RNG.gauss(25.5, 4.6)))
                overall = round(min(94, max(48, RNG.gauss(level, 4))))
                attributes = _attributes(position, overall)
                if position is P.GK:
                    attributes = {k: v for k, v in attributes.items() if k not in HEADLINE_KEYS}
                else:
                    attributes = {k: v for k, v in attributes.items() if not k.startswith("gk_")}
                # One in ten has no price, so the demo shows how gaps are handled.
                value = (None if RNG.random() < 0.1
                         else round(_market_value(overall, age) * RNG.uniform(0.7, 1.4), -4))
                rows.append({
                    "source_id": str(900000 + len(rows)), "name": name, "known_as": "",
                    "search_text": fold(f"{name} {team} {nation}"), "division": division,
                    "birth_date": date.today() - timedelta(days=round(age * 365.25)),
                    "nationality": nation, "club": team, "league": league,
                    "primary_position": position, "secondary_positions": [],
                    "preferred_foot": RNG.choice([Foot.right, Foot.right, Foot.left]),
                    "height_cm": RNG.randint(168, 196), "weight_kg": RNG.randint(60, 90),
                    "skill_moves": None, "weak_foot": None, "playstyles": [],
                    "overall_rating": float(overall),
                    "potential_rating": float(min(97, overall + max(0, round((27 - age) * RNG.uniform(0, 1.6))))),
                    "attributes": attributes, "market_value_eur": value and int(value),
                    "value_source": value and "invented", "value_as_of": value and "demo",
                    "wage_eur_per_year": value and int(value * 0.11),
                    "release_clause_eur": None, "contract_until": None,
                    "provenance": {"source": "invented", "edition": "Invented for this demo",
                                   "potential_from": "Invented", "wage_from": "Invented"},
                })
    return rows
