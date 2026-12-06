# Night Shift HK: Development Process

This document summarizes how the project was built and what was checked.
For current setup and controls, see [README.md](README.md). [PLAN.md](PLAN.md)
contains the original scope and should be read as historical planning material.

## 1. Project goal

The goal was a playable, local single-player taxi game in Hong Kong. It started
as a Mong Kok / Yau Ma Tei prototype and later expanded to a larger Kowloon
district.

The agreed core experience was:

- Manual acceleration, braking, reverse and steering
- An arcade Hong Kong taxi fare and shift economy
- Dispatch orders, street hails and named passengers
- Real OpenStreetMap geometry with an intentionally simple navigation model
- English and Traditional Chinese interfaces
- 2D and 3D views
- Local assets and no required map or AI API
- No account, multiplayer or persistent save system in the prototype

## 2. Main technical choices

| Area | Choice | Reason |
|---|---|---|
| Backend | Python and FastAPI | Rules, sessions and HTTP API stay together |
| Browser | JavaScript, HTML and Canvas | Low-latency fixed-step movement and custom rendering |
| 3D | Three.js | Buildings, terrain, rain and a chase camera |
| Map | Offline OpenStreetMap extract | No API keys, live tiles or geocoding during play |
| Geometry | District JSON plus prepared chunks | Fast startup and bounded browser downloads |
| Routing | Python heap search over directed edges | Small map graph with turn-restriction support |
| Testing | unittest, Node test runner and Playwright | Rules, browser physics and UI are tested separately |
| Desktop | PyInstaller launcher | Local server and browser without separate Python setup |

The browser owns frame-by-frame movement. It sends bounded, sequenced
checkpoints to Python for validation. Python owns sessions, fares, fuel,
orders, upgrades and important game rules.

## 3. Map preparation

[tools/prepare_map.py](tools/prepare_map.py) imports the bounded OSM extract and
builds the district road graph. Separate tools prepare:

- Elevation and terrain
- Building models and facilities
- Pedestrian paths and crossings
- Transport and place labels
- Road widths and traffic-direction metadata
- 3D road geometry chunks

The prepared files live in [data](data). Source attribution and licence details
are maintained beside the data and in [web/data-license.html](web/data-license.html).

Restriction and source quality are not treated as guaranteed navigation data.
Node restrictions and supported via-way restrictions are parsed, but unresolved
or estimated rules remain limitations rather than silently invented facts.

## 4. Implementation phases

### Foundation

- FastAPI application and static browser delivery
- Strict command models and in-memory sessions
- Health and map APIs
- Desktop launcher
- Initial Python, JavaScript and browser test infrastructure

### District and routing

- Packaged district graph and map backdrop
- One-way roads, road classes and turn-restriction data
- Reachable pickup and destination candidates
- GPS route suggestions
- 2D names and administrative boundaries where available

### Manual driving

- Browser acceleration, steering, braking and reverse
- Full-taxi road-footprint checks
- Boundary sliding instead of automatic turning
- Wrong-way and restricted-turn warnings
- Forward-road and exit highlights
- Optional stacked-junction selection

### Passenger loop

- Phone orders and street hails
- Pickup and drop-off validation
- Replay-safe fare payment
- Passenger names and bilingual dialogue
- Trip panel and destination route

### Traffic and services

- Seeded traffic and congestion
- Closed-road handling
- Fuel use and refuelling
- Engine, brake, efficiency, passenger and durability upgrades
- Gas stations and recovery behavior
- Taxi stands and NPC/player queues

### 3D and presentation

- Three.js terrain and chase camera
- Streamed buildings, facilities and transport
- Elevation, bridges and vertical road display
- Road, landmark and minimap labels
- Rain, ambience, engine, meter and fare sounds
- Intro, settings and bilingual UI
- Desktop packaging and browser validation

## 5. Problems and fixes

### Module and startup behavior

The server explicitly declares JavaScript module MIME types and serves the
browser, map API and data from one origin. Static cache headers avoid stale
HTML while keeping immutable versioned assets cacheable.

### Network and replay safety

Movement commands carry sequence numbers. Duplicate sequences return the
original result. Reusing a sequence for a different command is rejected.
New sessions are created explicitly, and network interruption pauses play and
offers recovery.

### Junction selection

Ordinary junctions do not pause or steer. Only qualifying connected
stacked-road choices open the optional selector. The selector does not make an
automatic exit; it only queues the player's selected branch.

### Road boundary validation

Browser and server use the same full-footprint road model. The browser checks
the complete frame path, not only the endpoint. The server also samples
movement paths and rejects trajectories that cut outside connected corridors.
The boundary fix preserved sliding where the sampled path is valid.

### Map streaming

The browser downloads map chunks instead of reconstructing the whole district
for every frame. Construction is cooperative: large geometry work is split
across frames and cache results are reused. Chunk and worker errors remain
visible and can be retried rather than silently losing the map.

### 3D rendering

The latest 3D work focuses on camera-local chunk loading, cooperative building
construction, terrain detail, rain refresh and recovery from slow devices.
Road surfaces and driving safety remain global. Visual chunks should not change
which road the player can drive on.

## 6. Verification

Validation is split into three levels:

| Suite | What it checks |
|---|---|
| Python unittest | API rules, routing, passenger trips, queues, facilities, elevation and data preparation |
| Node test runner | Browser-side physics and pure JavaScript rendering, route and settings behavior |
| Playwright | Real Chromium desktop/phone viewports, controls, 2D/3D, network recovery and visual behavior |

Common commands:

```sh
.venv/bin/python -X utf8 -m unittest discover -s tests -p "test_*.py" -v
npm test
npm run test:browser
git diff --check
```

On Windows, replace `.venv/bin/python` with
`.venv\Scripts\python.exe`.

Playwright installs or stops its own validation server and does not require a
separate manual server.

## 7. Current status

The runnable prototype includes:

- 2D and streamed 3D views
- Manual vehicle movement and reverse
- Phone orders and street hails
- Passenger dialogue and fares
- Fuel, recovery and upgrades
- Traffic and simulated closures
- Taxi stands and NPC queues
- Local map, elevation and transport assets
- Desktop launcher and Docker startup

Public hosting is not part of the current delivery. No cloud account, domain
or paid deployment is created by this repository.

## 8. Known verification gaps

- Physical phone performance and Safari behavior
- Long-running 3D map-edge and tunnel trips
- Docker image behavior on every target platform
- Real-world road-width, clearance and taxi-rule accuracy
- Every dense and closely spaced junction
- Subjective control feel across many devices
- Public HTTPS deployment and an end-to-end hosted trip

## 9. Next steps

Before further expansion, the next useful work is:

1. Device testing on real phones and additional desktop browsers
2. A complete hosted trip with HTTPS and public asset delivery
3. Better review of unresolved restrictions and unsafe map segments
4. Junction grouping and clearer stacked-road presentation
5. Persistent saves only if explicitly added later

District expansion or multiplayer should wait until those core checks are
completed. The project is designed to grow, but the current map and session
model remain intentionally bounded.
