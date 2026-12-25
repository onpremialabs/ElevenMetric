# Feature Specification: Player catalogue and responsive WebGL interface

**Feature Branch**: `003-player-catalogue-webgl`

**Created**: 2026-12-24

**Status**: Implemented

**Input**: User description: "Reanalizar este proyecto y transformarlo en WebGL responsivo. Debe poder mapear a todos los jugadores de FIFA actualmente y sus estadísticas y valor de mercado."

## Context

Real players could only be imported one club at a time, and the pitch was a flat
SVG. This feature loads every player EA rates, joins what is published about
their price, and draws both the pitch and the player population with WebGL.

## User Scenarios

### User Story 1 - Find any current player (Priority: P1)

**Acceptance**: given a loaded catalogue, when a user searches a name (including
the legal name, without accents), club or country, then matching players appear
in the map and the table with rating, potential, value and **the source of that
value**.

### User Story 2 - Use what was found (Priority: P1)

**Acceptance**: a player can be added to the transfer pool, and a whole club can
be imported as an opponent. A club with no team yet can import its first one.

### User Story 3 - Read the pitch in 3D on any screen (Priority: P1)

**Acceptance**: squad, heatmap, zones and simulation render in WebGL from 390 px
to desktop, in both themes, without horizontal overflow. Vertical swipes still
scroll the page. Without WebGL2 the flat pitch and the table carry everything.

## Requirements

- **FR-001**: The catalogue MUST be tenant-scoped; another tenant's row is a 404.
- **FR-002**: Value, wage and potential MUST be null when no source publishes
  them. The interface MUST count players left off the map for that reason.
- **FR-003**: Each value MUST name its source: a Transfermarkt estimate and an
  in-game price are different things and are never averaged.
- **FR-004**: Names MUST be joined across sources only on an identical birth date
  plus a compatible name. Ambiguous matches MUST yield no value.
- **FR-005**: Players with no price or wage MUST be skipped, and reported, when
  added to the transfer pool; the budget solver cannot treat unknown as free.
- **FR-006**: The source files MUST NOT be committed to the repository.
- **FR-007**: The frontend MUST keep zero runtime dependencies and no build step.
- **FR-008**: Server-side downloading MUST stay off unless the operator enables it.

## Known limits

- EA publishes no market value, wage or potential for FC 27. Those come from
  FC 26 or Transfermarkt, so new arrivals often have none.
- No source used here prices women players.
- The join on birth date and name is conservative: it prefers a missing value to
  a wrong one. Its error rate has not been measured against a labelled sample.
- The catalogue is a dated snapshot, not a live feed.
