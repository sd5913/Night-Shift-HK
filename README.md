# Night Shift HK
![image](night-shift-hk_thumbnail_ori.png)
Night Shift HK is a single-player taxi game for the browser. It uses a locally
packaged map of Kowloon, including Mong Kok, Yau Ma Tei and more of the expanded
district. The player drives manually, accepts dispatch orders or street hails,
finds pickups and destinations, earns fares, manages fuel, and buys upgrades.

This is a game and an arcade map, not a navigation or real-world taxi service.
Road data and restrictions are approximate; tunnel, traffic, fare and taxi
stand behavior are not a substitute for surveyed local conditions.

Game Demo(Only MongKok and less features): https://night-shift-hk.onrender.com/ 
May need 1min warmup on server startup

## Quick start

One-click run command and full version package available in Release.

Python 3.11 or newer is required.

### macOS / Linux

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

### Windows

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>. Startup can take more than a minute because the
server prepares the expanded map and pedestrian data. Stop the server with
`Ctrl+C`.

Map assets, JavaScript libraries and visual assets are packaged locally. Playing
does not require map keys or live map services. The 3D view requires WebGL 2;
if WebGL 2 is unavailable, use the 2D view or allow 3D to fall back in a
supported browser.

Application scripts revalidate on page loads to avoid mixing cached modules
from different releases. After updating Python server code, restart the server
and reload the page.

## Controls

| Action | Keyboard | Touch |
|---|---|---|
| Accelerate | W / Up | Right pedal |
| Brake / reverse | S / Down; hold after stopping | Brake pedal |
| Steer | A / D or Left / Right | Left/right controls |
| Handbrake / drift | Space | Handbrake control |
| Dispatch phone | P | Phone button |
| Passenger door | E | Door button |
| Trip panel | Tab | Trip button |
| Map | M | Map button |
| Pause / close menu | Escape | Pause button |

In 3D, hold the right mouse button and drag to orbit briefly. Releasing the
button returns the camera toward the chase view. Use Settings to switch between
2D and 3D.

## How to play

1. Start a shift from the welcome screen.
2. Accept a phone order or stop beside a street hailer.
3. Drive to the green pickup marker. Stop and let the passenger board.
4. Follow the suggested GPS route or choose another road.
5. Stop at the yellow destination marker to complete the trip and collect the fare.

The meter uses a local arcade adaptation of Hong Kong taxi fares. Phone
booking, luggage and animal extras are added to the adapted fare. Tunnel fees
and real-world taxi restrictions are not fully modeled.

### Driving and map behavior

- The taxi is kept within connected road corridors. Wrong-way travel and
  prohibited turns are possible, but the game warns about them.
- Road, exit and route overlays help with navigation. Closed roads are striped
  and gated where a gate can be placed safely.
- Traffic and closures are simulated, not live.
- A stacked-junction selector is optional and off by default. When enabled, it
  pauses only at qualifying connected choices.
- Reverse is available at low speed. Hold the brake after the taxi has stopped.
- If the taxi is stuck or fuel runs out, use the pause menu recovery option.

The 2D view is a flat road map. The 3D view adds terrain, buildings, transport,
rain and a chase camera. Both views share the same server-side road graph and
driving restrictions.

### Fuel and upgrades

The blue rest stop and orange gas-station markers provide fuel and a garage.
Stop inside the mapped footprint or estimated forecourt to open the garage.
Service is unavailable while carrying a passenger.

There are five shift-only upgrade tracks with three tiers:

- Engine: acceleration and top speed
- Brakes: stopping and grip
- Efficiency: lower fuel consumption
- Passenger service: larger tips
- Durability: less road-edge slowdown

Purchases use session cash and are replay-safe. Sessions and preferences are
not a permanent account system.

### Taxi stands

Usable mapped taxi stands have an estimated roadside bay and passenger queue.
Other stands remain map markers when safe pavement or access cannot be
reconstructed. Stand bays and queue layouts are game approximations, not
surveyed street plans.

To join the NPC queue, stop at the rear and move forward as taxis leave.
Phone passengers may board at a stand without entering the queue. Without a
phone order, stop in the bay and press **E** to hail a waiting group.

## Project structure

| Path | Purpose |
|---|---|
| `app.py` | FastAPI server, API validation, map delivery and static files |
| `game.py` | Sessions, orders, fares, fuel, upgrades and movement rules |
| `roads.py` | Road graph, geometry, routing and restrictions |
| `transport_simulation.py` | Moving vehicles and traffic simulation |
| `taxi_bays.py`, `stand_queues.py` | Taxi stand layouts and passenger queues |
| `web/app.mjs` | Browser UI, input, API calls and game loop |
| `web/map.mjs` | 2D map and Canvas rendering |
| `web/map3d.mjs` | 3D scene, terrain, camera and rendering |
| `web/physics.mjs` | Vehicle movement and road-footprint checks |
| `data/` | District, elevation, buildings, facilities and source metadata |
| `tools/` | Offline map preparation, geometry and desktop packaging |
| `tests/` | Python, JavaScript and browser test suites |

## Development setup

Install Python test dependencies and JavaScript packages:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt -r requirements-dev.txt
npm install
```

Run the Python tests:

```sh
.venv/bin/python -X utf8 -m unittest discover -s tests -p "test_*.py" -v
```

On Windows, use `.venv\Scripts\python.exe` in the command above.

Run JavaScript unit tests:

```sh
npm test
```

Run the Chromium browser suite:

```sh
npm run test:browser
```

Playwright starts and stops a local validation server itself.

## Desktop build

The GitHub Actions workflow **Build desktop downloads** builds Windows,
Apple Silicon macOS and Intel macOS artifacts. It runs manually or on workflow
changes for `expend-map-full-kowloon`. Artifacts expire after one day.

To build on the target operating system:

```sh
python -m pip install -r requirements-desktop.txt
python -m PyInstaller --noconfirm --clean --onedir --name Night-Shift-HK \
  --collect-submodules uvicorn \
  --add-data "data:data" --add-data "web:web" \
  --add-data "tools/prepare_road_geometry.mjs:tools" desktop.py
```

The output is in `dist/Night-Shift-HK/`. On macOS, copy
`tools/Play Night Shift HK.command` into the output folder and make it
executable. Unsigned applications and executables may show operating-system
security warnings.

## Docker

```sh
docker build -t night-shift-hk .
docker run --rm -p 8000:8000 night-shift-hk
```

Open <http://127.0.0.1:8000>. The Docker image runs one local server process.

## Data and licences

The map is prepared from a bounded OpenStreetMap extract. Original game code
and OSM-derived adapted data have separate licence considerations.

See [data license page](web/data-license.html) and
[ELEVATION-SOURCES.md](data/ELEVATION-SOURCES.md) for attribution and source
details.

## Known limits

- Sessions exist in memory and disappear on server restart.
- Browser preferences are stored locally; there are no accounts or cloud saves.
- The map may contain incomplete restrictions or estimated road widths.
- Traffic, closures and fares are simulated arcade behavior.
- 3D tunnels and map-edge portals may be incomplete.
- The taxi has no realistic collision model for every pedestrian or vehicle.
- A public host, domain and deployment cost are not included.
- Physical-phone and Safari behavior are not fully verified.
- The project is not ready to claim real-world route accuracy.

## More information

- [PROCESS.md](PROCESS.md): short development history and validation record
- [PLAN.md](PLAN.md): scope and original implementation plan
- [Dockerfile](Dockerfile): container startup
- [playwright.config.mjs](playwright.config.mjs): browser test configuration
