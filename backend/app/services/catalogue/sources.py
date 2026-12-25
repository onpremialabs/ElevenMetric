"""Where the catalogue's figures come from, and what each one actually is.

Three files, each answering a different question. None of them is shipped with
this repository: the ratings belong to EA, and redistributing them is not this
project's call to make. They are fetched by a deployment that opted in, or
supplied by the user as files.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

_GITHUB = "https://raw.githubusercontent.com"


@dataclass(frozen=True)
class CatalogueSource:
    key: str
    label: str
    what_it_is: str
    supplies: list[str]
    required: bool
    default_url: str
    homepage: str
    terms: str

    def to_dict(self) -> dict:
        return asdict(self)


RATINGS = CatalogueSource(
    key="ratings",
    label="EA SPORTS FC 27 ratings",
    what_it_is="Every player EA rates in FC 27, men and women, as captured from "
               "EA's public ratings page. A games studio's opinion, not a "
               "measurement of the player.",
    supplies=["overall", "six headline faces", "34 detail attributes", "PlayStyles",
              "position", "club", "league", "nationality", "birth date"],
    required=True,
    default_url=f"{_GITHUB}/LakshmiKanth11/EA_FC_ANALYSIS/main/"
                "EA_FC_PLAYERS_DATASET_AND_%20DASHBOARD/data/players.csv",
    homepage="https://github.com/LakshmiKanth11/EA_FC_ANALYSIS",
    terms="Unofficial capture. Player data and names belong to Electronic Arts; "
          "the publisher describes it as non-commercial.",
)

EA_VALUES = CatalogueSource(
    key="ea_values",
    label="EA FC 26 in-game economy",
    what_it_is="Potential, transfer value, wage and release clause as the "
               "previous edition's career mode sets them. Game money, one "
               "edition old: FC 27 does not publish these figures.",
    supplies=["potential", "in-game value", "wage", "release clause",
              "height and weight"],
    required=False,
    default_url=f"{_GITHUB}/ismailoksuz/EAFC26-DataHub/main/data/players.csv",
    homepage="https://www.kaggle.com/datasets/rovnez/fc-26-fifa-26-player-data",
    terms="SoFIFA export published on Kaggle. Underlying data belongs to "
          "Electronic Arts.",
)

MARKET_VALUES = CatalogueSource(
    key="market_values",
    label="Transfermarkt market values",
    what_it_is="Crowd-sourced estimates of what a real player would cost, from "
               "the open transfermarkt-datasets project. Covers the men's "
               "competitions that project tracks.",
    supplies=["market value", "contract end", "height"],
    required=False,
    default_url="https://pub-e682421888d945d684bcae8890b0ec20.r2.dev/data/players.csv.gz",
    homepage="https://github.com/dcaribou/transfermarkt-datasets",
    terms="Published under CC0 1.0. Its maintainers paused updates in July 2026.",
)

SOURCES: tuple[CatalogueSource, ...] = (RATINGS, EA_VALUES, MARKET_VALUES)
