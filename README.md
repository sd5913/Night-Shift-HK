# Night Shift HK

A single-player browser taxi game set on OpenStreetMap roads across Kowloon.
Drive in 3D or 2D, take dispatch orders or street hails, and earn
simulated fares. The game is not a navigation tool.

The expanded map is an early preview. Server startup can take over a minute,
and 3D can still load slowly with the offline geometry package. Without a matching
package, road construction can take several minutes; switch to 2D in the welcome
settings for a quicker preview. Some unsafe road segments are gated, three turn
restrictions remain unresolved, and two rules are estimated. Tunnel portal
visuals and full-map gameplay have not yet been verified.

## Run locally

Python 3.11 or newer is required. Run these commands from the project directory.

Windows (PowerShell):

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

macOS / Linux:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>. Preparing pedestrian paths at startup can take
several seconds. Stop the server with Ctrl+C. Restart it and refresh the page
after changing code or data.

Map data, JavaScript libraries and visual assets are packaged locally; playing
does not require map keys, external tiles or live geocoding. The 3D view requires
WebGL 2; if it fails, the game reports the error and falls back to 2D.

## Desktop downloads

The **Build desktop downloads** GitHub Actions workflow builds separate
Windows, Apple Silicon macOS and Intel macOS ZIP artifacts when triggered
manually, or when the workflow file changes on `expend-map-full-kowloon`.
Artifacts expire after one day.
Check your GitHub Actions allowance before running it: builds, particularly
macOS builds, may consume paid minutes or storage.

Extract the ZIP before starting. On Windows, open `Night-Shift-HK.exe`; on
macOS, open `Play Night Shift HK.command`. The launcher starts a local server
and opens the game in your browser when it is ready. Leave the launcher window
open while playing; press Ctrl+C or close it to stop. Python is included and
no game server or internet connection is needed. Startup can take more than a
minute and the download includes the offline map. Unsigned downloads may show
Windows or macOS security warnings.

To build on the target operating system, install `requirements-desktop.txt`
and run:

```sh
python -m PyInstaller --noconfirm --clean --onedir --name Night-Shift-HK --collect-submodules uvicorn --add-data "data:data" --add-data "web:web" --add-data "tools/prepare_road_geometry.mjs:tools" desktop.py
```

The result is in `dist/Night-Shift-HK/`. On macOS, copy
`tools/Play Night Shift HK.command` into that folder and make it executable
before distributing it. Build separately on each target platform and
architecture.

## Play

| Control | Action |
|---|---|
| W / Up | Accelerate |
| S / Down | Brake; hold after stopping to reverse |
| A / D or Left / Right | Steer |
| Space | Handbrake; steer at speed to drift |
| P | Open or close the dispatch phone |
| E | Open the door for a street hail or drop off a passenger |
| Tab | Toggle the trip panel |
| M | Open or close the map |
| Esc | Close the map or toggle pause |

Touch steering and pedals are available on phones. In 3D, hold the right mouse
button and drag to orbit from the current view; release to return smoothly to
the chase view. Use Settings to switch between 2D and 3D, and the map tools to
open the map or zoom.
When zoomed out, the map and minimap show neighborhood and selected landmark
names where space permits, in the selected language.
Destinations include the road and, where covered by the packaged official
boundary data, the administrative district. On unnamed roads, the nearest
named road is identified as nearby.

- Accept a phone offer and stop at its green pickup marker; the passenger
  boards automatically. Street hails appear in normal 3D driving view; stop
  alongside and use the door. Stop at the yellow destination marker and drop
  off the passenger. One phone pickup can wait while another passenger is aboard.
  A valid drop-off at up to 0.6 m/s brings the taxi to a full stop. Drop-off
  eligibility is rechecked after movement is synced; if it changed, stop near
  the marker and try again.
  Passenger names, roles and bilingual dialogue are generated from local
  components and templates; their identity stays consistent during the trip.
- The meter uses an arcade adaptation of Hong Kong urban taxi fares. Phone
  booking, large luggage and animals add extras; tunnel fees are not simulated.
  Fares and pickup locations are not suitable for real-world use.
- Routes are suggestions, but GPS routing follows the packaged road directions
  and supported turn restrictions. Wrong-way driving and restricted turns
  remain possible with warnings. Closed roads block entry and appear as black-and-yellow
  map stripes with barriers at their exposed ends where road geometry permits;
  a short closed segment entirely covered by a crossing may lack a visible gate.
  Traffic and closures are simulated, not live.
  Some incomplete restrictions may be estimated from connected road directions;
  these are game approximations, not verified legal turns. Unresolved restrictions
  remain recorded rather than being silently invented.
  At the current map edge, truncated one-way roads may lack a legal GPS route
  into or out of the district. After drop-off, the game warns if GPS cannot
  find a legal route to the nearest gas station; recovery costs up to HK$20.
  Physical segments involved in unresolved width conflicts are closed in both
  directions until better data is available, with the usual closure barriers.
  An optional version-checked `data/safety-closures.json` can record additional
  segments closed to place gates safely; each entry identifies an edge and reason.
  Tunnel segments with unresolved clearance or portal grades are also closed;
  their unsafe 3D surfaces are omitted. In 3D, closure gates are black-and-yellow
  gates and mapped road ends at the map edge have red-and-white gates.
- The taxi is confined to connected road corridors. Road-edge contact can slow
  or slide it; disconnected flyovers cannot be crossed between levels. If stuck
  pause and choose **Go to nearest gas station**. If fuel runs out, the taxi coasts
  to a stop; an onboard passenger leaves without paying and costs a $100
  penalty. Once stopped and the passenger has left, choose recovery manually;
  recovery does not add fuel. Refuel or buy upgrades at the blue rest stop or an
  orange gas-station marker. Stop inside the mapped station footprint or its
  estimated forecourt without a passenger to open the garage automatically; with a
  passenger aboard, station service is unavailable. Access routes and fuel
  station structures are game approximations, not surveyed layouts; building
  openings are visual estimates. The base arcade speed cap is 160 km/h, rising
  to 175 km/h with the top engine tier before traffic and slope limits; this is
  not a real vehicle specification or speed limit.
  Five shift-only upgrade tracks have three sequential tiers: engine tuning raises
  acceleration and top speed, brakes improve stopping and grip, efficiency lowers
  fuel use, passenger service adds tips, and durability reduces road-edge slowdown.
- Taxi stands with usable mapped surface roads have an extra roadside bay,
  up to 30 m long and 3 m wide, with tapered entry/exit and space for up to four
  taxis. Short segments use smaller bays; tiny connectors use a nearby segment
  of the same connected road where possible. Langham Place's example is the
  mapped stand on Portland Street. These are estimated game layouts, not
  surveyed street changes; the original through-road width is preserved.
  Stop at the rear to join the queue, then drive forward as taxis ahead depart.
  Queued taxis block driving through them. Phone passengers at a stand can board
  when you stop safely within 13 m of the bay, without waiting in the queue;
  without a phone order, once the taxis ahead have departed, stop anywhere in
  the bay and press **E** to collect the first waiting passenger group.
  Both NPC taxis and the player wait if the passenger line is
  empty. Groups have 1–4 people, wait in compact clusters (pairs, triangles or
  two short rows), and move forward together as others board. Groups queue in
  order with gaps between them, rather than one single-file line of people.
  The full cluster width and walking paths must fit safe pavement.
  Each group shares one destination and meter fare; luggage (HK$6 each)
  and animals (HK$5 each) are charged across all members, without a booking fee.
  Phone customers wait separately and do not consume the line.
  Popular stands start with 6–10 groups and refill every 20–50 gameplay seconds;
  ordinary stands start with 2–6 and refill every 50–120 seconds; quiet stands
  start with 0–2 and refill every 120–240 seconds. Each arrival adds one group.
  NPC taxis wait 10 gameplay seconds after the previous departure before
  starting the next pickup; boarding takes another 1.8–2.85 seconds. Waiting
  for passengers, a taxi to reach the front, or a blocked exit can take longer.
  The maximums are 10/6/2 groups, reduced to fit safe pavement and the approach
  path; arrivals stop while full. No passengers are generated where a safe
  line cannot fit. Nearby estates or destinations rated at least 2.5 within
  100 m make a stand popular; other nearby mapped destinations or a primary,
  secondary or tertiary road make it ordinary; otherwise it is quiet.
  Queues persist offscreen, and pausing freezes their movement and timers.
  Stands without a usable mapped
  road or clear space beside it remain markers, without demolishing buildings,
  inventing access roads or creating queues.
- Settings are available from the welcome and pause menus. They include view,
  graphics, camera, controls, minimap, language and the junction selector.
  Adaptive 3D resolution can recover gradually after sustained smooth frames,
  up to the selected graphics preset.
  The selector is off by default. When enabled it pauses at qualifying junctions
  and queues an exit; selection aligns the taxi at the junction. Keyboard
  direction keys preview choices and releasing them confirms the selection.
  When a direction has multiple exits, hold its key and use a side key to
  select a branch; on larger groups, tap the side key to cycle.
- Sound starts after the player begins the shift and pauses with the game.
  Background music is separate: after the first click or keypress it continues
  through the welcome screen, gameplay, pauses and menus. Settings → Sound has
  a BGM volume and track selector: A1 Lofi Hip Hop Loop (default), B2 Jazz
  Improvisation, and A4 Funky Hip Hop Lofi Jam. Master volume also affects BGM.
  All three are local, wraparound-crossfaded loops, matched within 0.1 LUFS
  (approximately -22.45 LUFS integrated). Their individual source levels are
  `bgmLofi`, `bgmJazz` and `bgmFunky` in the sound tuner.
  To rebuild from the original downloads (named `a1.ogg`, `b2.mp3`, `a4.ogg`),
  run `node tools/prepare-bgm.mjs /path/to/ffmpeg /path/to/originals`.
  Sources and credits are listed on the data licence page.
  Engine revs retain their original idle-to-1.65x response for the first 1.5 seconds
  of throttle, then keep rising toward 3x on a longer hold. At the current
  traffic- and slope-adjusted maximum speed, pitch holds steady until speed
  falls below the limit. Releasing still returns smoothly to idle.
  The engine recording is unchanged.
  Settings provide Master, SFX, Notice and Ambience volume controls; zero mutes
  the corresponding group. Rain audio layers the in-car and light-rain samples
  and follows the 3D rain effect. Audio assets
  are local, and the engine is not a verified Hong Kong taxi recording.
  The parking-brake sound plays only when a moving taxi reaches zero speed at
  a passenger pickup, destination or taxi stand (including its queue).
  Passengers hailing or becoming ready while the taxi is already stopped do
  not trigger it.
  A synthesized 1970 Hz meter beep sounds when boarding finishes and whenever
  the metered fare increases, including waiting-time increments. It uses Notice
  volume and the `meter` tuning level. Fare collection plays the supplied
  `loot-coin-small.mp3` via Notice volume and the `fare` tuning level.
  Developers can open `/sound-tuning.html` to mix multiple sound previews and
  export a JavaScript object to replace `SOUND_LEVELS` in `web/sound.mjs`;
  exporting does not modify source files or player preferences. The portable
  `web/sound-tuning-local.html` works directly from disk without a server.
  Rebuild it with `node tools/build-sound-tuning.mjs` after changing sound code
  or assets. Door B's opening and closing sounds play separately during
  passenger boarding and alighting.

The default view is 3D and the interface supports English and Traditional
Chinese. Preferences are stored in the browser; shift progress is not saved.
Reloading starts a new shift, and restarting the server clears active sessions.
Citizens are preloaded around the taxi from safe sidewalk areas. Returning to a
neighborhood restores its citizens, with distant walking approximated while
they are unloaded. A collected passenger can be replaced after the area unloads.
Ordinary safe sidewalk cells (100 m across) alternate between four and five
citizens; cells near mapped destinations and estates have nine. This is a 50%
density increase, with ordinary cells averaging 4.5 citizens on a fixed
checkerboard so revisiting does not redraw their counts. Taxi-stand passenger
groups and phone customers are additional and never consume these slots.
Additional citizens normally walk
within 100 m of a mapped place's center, except when approaching the curb to
hail a taxi.
Areas without safe mapped sidewalks have no citizens; 2D fades distant citizens
before the preload boundary, while 3D uses fog.

Ambient citizens use adaptive pavement corridors up to 3 m wide, with personal
lanes and gentle lane changes checked against buildings, roads and taxi bays.
This does not widen drivable roads. They can turn onto connected ground-level
streets and use safe mapped pedestrian crossings. Signalized crossings use
simulated pedestrian lights; mapped unsignalized crossings require a traffic
gap. Unsafe or unmapped crossings are not invented. Existing citizen counts,
identities, taxi-stand groups and phone customers are preserved.

Wandering stays within 70 m of each citizen's home position, keeping movement
inside the 400 m preload / 320 m fade buffer without increasing population.
Unloaded walking is approximated locally; a crossing already in progress can
finish but does not repeatedly cross offscreen. A moving player taxi can hit
a crossing citizen: speed drops by 40%, the citizen stumbles without graphic
effects, pauses for three gameplay seconds, then retreats to the entry pavement.
NPC taxis do not cause these hits; there are no additional fines or game-over rules.

Walking geometry is prepared offline and shared by sessions; the browser receives
only nearby crossings and short current walking paths. After changing road
geometry, widths, building footprints or taxi bays, rebuild with
`python tools/prepare_pedestrians.py`. The input-hash-validated cache excludes
decorative building metadata. A missing/stale cache logs a warning and safely
rebuilds in memory, increasing startup time. Crossing records in
[data/pedestrian-crossings.json](data/pedestrian-crossings.json) are attributed
to OpenStreetMap contributors under ODbL-1.0; their source and retrieval date
are included. Lights and crossing safety are game approximations, not real-world guidance.

Rain is a 3D-only world-space effect with a 150-unit radius (about 300 units across).
Prewarmed 32-unit weather tiles align with the visual chunk grid, with detailed
drops within 50 units and cheaper distant rain fading into subtle haze.
Mobile, performance graphics, and adaptive lower-quality rendering reduce the particle density.
Off-screen tiles stay cached without particle simulation, with a visibility margin
and prewarmed rain when revealed. Only visible drops and ripples are submitted
and their used buffer ranges uploaded; distant drops retain cached collision surfaces.
Roads gain restrained darkening and a view-dependent sheen; driving physics
are unchanged.
Drops and ripple rings follow the rendered terrain triangles and road surfaces,
including terrain lowered near roads, rather than the original elevation grid.
Drops stop at buildings and overhead cover; ripples are excluded from building
and roof surfaces and from covered ground. Rain blockers refresh as visual chunks
load, independently of camera fading. The 2D map has no rain effects, and the
3D overview disables rain and wet-road shading.

Starting a shift plays a skippable illustrated story, then fades into the selected
view. Reduced motion skips the story and camera transition.

## Map and elevation

The packaged data includes the road graph, buildings, parks, named places,
transport locations, road widths and elevation. The browser receives the road
graph at startup and streams building, park, roof and transport-marker chunks as needed.
The map popup and minimap share the chunk cache; chunk download errors are shown and retried.
Their closure and traffic overlay road list, also shared by 3D, is reused until those inputs change.
3D requests use the actual camera frustum out to the fog boundary plus 48 m, slightly widened
at the sides, with a 96 m nearby safety buffer for turns and reversing. Visible/front chunks
are downloaded and built before the margin and rear buffer; camera interests refresh at most
four times per second. The minimap and map popup request only their own visible rectangle
plus 48 m, rather than restoring a large circular preload area.
The 64-chunk decoded-data cache remains available for revisits, but cached distant chunks
do not keep 3D buildings, signs or boundary meshes alive. City overlap workers process only
the camera-local footprint set. Boundary outlines follow the current camera interest,
including road-only chunks, and remain hidden in normal rendering. Global road construction
computes boundaries by road way for roadside rails, using a bounded cache rather than
retaining a whole-map line collection; evicted ways may need recalculation. Driving data,
road surfaces and terrain are still loaded globally. A matching offline road-geometry
package loads the global roads, junctions and curb markings in bounded batches. If the
package is unavailable, the browser calculates them instead: curb markings are computed
in overlapping tiles and transferred from a worker in bounded batches. The final
3D geometry is still global. The welcome preview redraws less often while roads are
being prepared so loading does not monopolize each frame;
chunk-download failures do not yet prevent movement.
City construction retains still-needed unfinished groups across chunk/camera updates instead
of repeatedly restarting them. Large building-model appends are split into 256-triangle slices
inside the existing cooperative 4 ms frame budget; indivisible geometry operations can still
exceed that budget. Road surfaces, terrain geometry and driving safety remain global.
High-resolution 3D terrain detail keeps its existing resolution and complete mip chain.
It centers detail on the forward camera view, predicts travel through measured
worker preparation and estimated remaining upload time, reuses coverage with a border margin, and
discards tiles the taxi has outrun or whose local footprints changed. Distant chunk
arrivals do not invalidate an otherwise unchanged detail tile. Texture replacement
still uploads at most 2 MiB per frame and swaps only after all mip levels are ready.
Smaller mip levels share the remaining frame budget instead of each consuming another frame.
An uploading texture is checked against the taxi's expected position at completion, not
discarded just because the taxi has not reached its footprint yet. Initial detail also
covers the forward view before the chase camera is positioned. The travel regression
checks already-sharp road coverage 100 m ahead at both 30 and 60 FPS, not only taxi coverage.
Its renderer-owned typed-pixel upload avoids synchronous unpack-state queries while
preserving texture binding state, row orientation and every mip level. It relies on the
vendored Three.js texture handle/binding cache and leaves unpack row/skip states at
their WebGL defaults. Road-fade checks use a static spatial index around the camera/taxi,
follow connections only within fog visibility, and update affected or previously faded
meshes rather than scanning all global roads. Garage shells still fade as a whole way.
Rain density, appearance and surface interactions are unchanged.

To rebuild the offline package, start the server and run
`node --max-old-space-size=8192 tools/prepare_road_geometry.mjs http://127.0.0.1:8000`.
The build can take several minutes and requires substantial memory and disk space. Packages are stored under
`data/road-geometry/` and are selected using a hash of the complete map, web
JavaScript sources and builder; rebuild after any of these changes. An interrupted build is not
used. The package affects rendering only, not driving physics or safety closures.
The 3D roadside double-yellow stripes are 6 cm wide, with their centres
14 cm and 28 cm inside the road edge; road widths and collision boundaries
are unchanged.
Automatically generated roadside rails require a continuous rendered road
footing at the matching surface height. Rails over bare ground, gaps or lower
roads are omitted; collision boundaries and driving behaviour are unchanged.
The elevation package preserves OSM temporary/prefabricated building flags.
Grounded extrusions with either flag, or a guessed default height because no
valid height or level count was mapped, are visually capped beneath genuinely
overlapping higher-layer flyovers, using corrected road surfaces and an estimated
0.5 m underside allowance. Slopes and overlapping flyovers use the lowest sampled
clearance; buildings with no remaining headroom are omitted. Rain uses the fitted
roof height. Buildings without these flags retain explicit heights or mapped
level counts; raised floors, reference models and driving surfaces are unchanged.

Widths, road boundaries, markings, most road elevations and tunnel clearances
are estimates, not surveyed geometry or legal guidance. The elevation package
visually clears terrain around connected tunnel approaches and locally fades terrain
between the camera and road inside tunnels while retaining the normal driving camera;
road physics are unchanged.
It also includes a government-model-derived pilot at Yau Ma Tei Interchange; its
vertical alignment is estimated. See [elevation sources](data/ELEVATION-SOURCES.md)
and the in-game [data licence page](web/data-license.html) for provenance,
attribution and limitations. OpenStreetMap data and government data have
separate terms.

Around Park Avenue / Central Park, a bounded offline Lands Department building
reference replaces 12 OSM extrusions with 15 source-derived models, including
the missing podium beside the elevated roundabout. Shapes are official-model
derived; visual height fitting and road-clearance cuts are estimates. Road
heights, connections and driving physics are unchanged. Olympian Park keeps its
existing raised slab/supports, and the 2D map keeps its OSM footprints.
The untextured package is capped at 2 MB / 20,000 triangles and streams through
the existing visual chunks, with no government requests during play.
Actual building triangles intersecting an ellipse twice the taxi's on-screen
width and height select the whole individual building for fading; unrelated
buildings in the same render batch stay opaque. Blocking features fade out
immediately and return to full opacity over 0.2 seconds after the obstruction
ends. This also applies to elevated parks, platforms, podiums and attached ads;
re-entering the selection cancels restoration immediately. Overview and reduced
motion restore opacity without animation. Park Avenue's grey platform is a
filled, untextured open paved area, not a building roof. It
stays opaque when driving on top; it fades only when actual geometry blocks
the camera's finite sightline to a taxi below, not merely the 2x selection area.
The orange roundabout/interior-road podium follows this same fading rule while
retaining its original facade and surface materials; it is not an ordinary
building roof.
Its estimated surface
grades toward ground-level Hoi Ting Road, with a bounded apron bridging the
source-footprint gap and all mapped road footprints excluded. The roundabout
support follows all adjacent elevated roads, including interior branches and
ramps, using their runtime-corrected heights and flat road ends. Estimated
foundations extend source towers from their actual lower-wall contours without
moving the towers. Grounded building walls extend below the rendered,
road-lowered terrain; mapped raised/stilt clearances remain open. Where
grounded footprints overlap, including ground-level and same-layer buildings,
the taller building supplies the shared solid geometry; equal-height overlaps
use map layer and stable feature ID to choose one owner. Repeated same-facing
triangles are omitted without removing opposite-facing raised-floor surfaces.
Roads and tunnel shells visually cut estimated local clearances through both
extruded and source-model buildings, retaining building geometry above and below
and leaving already-separated crossings unchanged. Cut heights are sampled and
rounded outward by up to 0.5 m; source-model cut edges are not capped because
the source meshes may be open. No road surfaces or collision boundaries move.
Central Park's platform
and the original tower positions remain unchanged; no new drivable connections
are added. Mapped
parks remain green; individual trees/planting are not included in the current extract.

### Facility facade visuals

The offline facility package attaches mapped businesses and services to short
segments of existing building-footprint walls; it does not replace buildings or
change the driving graph. Each attachment is
`{id, kind, wall: [[x1, y1], [x2, y2]]}` on its backdrop building. The wall is
the nearest eligible footprint edge, centered as closely as that edge permits
to the mapped location, 0.5–6 m long. Features more than 15 m from a
non-replaced building facade are omitted. These are estimated visual
associations, not surveyed storefront positions.
Raised signs and window frames add shallow visual depth without changing
building or driving collisions.
Commercial façades keep their category or mapped-brand fascia without an extra
advertisement above the shop. Other mapped services are not assigned invented
businesses. Elsewhere, fictional signs use varied designs and weathered,
chipped edges. Signs share a
texture atlas and streamed batches; they retain each design's proportions and
use three size variants with a 1.5× largest-to-smallest ratio before fitting to
available space. Around 70% are selected to project from buildings, falling back
to wall mounting where height or road clearance is insufficient. Sign artwork
uses 4x resolution (512-pixel cells) capped by the GPU texture-size limit.
Trilinear mipmaps provide automatic texture LOD: sharper nearby signs and
lower-resolution sampling in the distance, without extra draw batches or
per-sign updates. The shared 4096x3584 atlas uses about 75 MiB including mipmaps.
Transparent edge damage is tuned by `EDGE_CHIP_COUNT`, `EDGE_CHIP_MIN_RADIUS`,
and `EDGE_CHIP_RADIUS_RANGE` in `web/advertisement-signs.mjs`; `FACE_CHIP_COUNT`
controls transparent wear across each sign face. Radii use logical 128-pixel cell
units, independent of atlas resolution.
Signs have a pronounced, staggered brightness pulse with a roughly four-second
cycle, rather than rapid on/off flashing. The lighting animation stops when
reduced motion is enabled. The source package
does not provide individual shop names, so generic mapped businesses retain
category labels.
The renderer also skips attachments on buildings with elevated floors, road
openings, unsuitable heights, or platform/podium geometry, so the attached
counts below are not a guarantee that every facade is displayed.

`data/facility-source.osm.json` retains the original bounded Overpass snapshot
(OSM timestamp 2026-07-15T15:22:01Z) and Kowloon additions from the
2026-12-04 Geofabrik Hong Kong extract. The build recognized 3,114 applicable
facilities and attached 2,300 to 1,830 existing buildings: 374 were unsuitable,
13 lacked positions, 343 lacked a suitable nearby facade, and 84 overlapping
attachments were omitted.
Roadside parking is not represented as a car-park building entrance.
Overlaps on the same building wall are resolved deterministically: mapped
Circle K and 7-Eleven features are processed first, then all other features;
ties are ordered by OSM element type and numeric ID. No shifting to invented
storefront positions is performed. Total and per-kind overlap omissions are
recorded as `coverage.excluded.overlap` and `coverage.overlap_by_kind`.
The attached counts are Circle K 72, 7-Eleven 220, generic
convenience 94, mall 84, restaurant 1,205, marketplace 44, fuel 37, parking 115,
multi-storey parking 144, hospital 12, clinic 79, worship 142, temple 15, fire
station 20, and police 17. No `shop=street_vendor` features were present, so none
are invented. Circle K and 7-Eleven are distinguished only from mapped OSM
brand/name tags; other convenience shops stay generic. Untagged floor/access
details cannot be inferred from this snapshot.

The source and derived package are OpenStreetMap-derived data, attributed to
OpenStreetMap contributors and distributed under ODbL-1.0. The package records
the source timestamp and hashes for the source, district and building-model
inputs. LF/CRLF-only differences in these inputs do not make the facility
package stale; other content changes require rebuilding.
Rebuild offline after preparing the district and building models:

```sh
python -X utf8 -m tools.prepare_facilities
```

Download the original supplemental snapshot at `/api/facility-source` and the
derived package at `/api/facilities`; `/api/source` contains only the original
district extract, not this supplemental source.

### Rebuild the data

These are preparation commands, not necessary for normal play. Install
`requirements-map.txt` in the virtual environment before rebuilding elevation.
Commands below assume the environment is active.

```sh
python -m pip install -r requirements-map.txt
python -X utf8 tools/prepare_map.py
python -X utf8 tools/prepare_elevation.py
python -X utf8 -m tools.prepare_building_models
python -X utf8 -m tools.prepare_facilities
```

`prepare_map.py` rebuilds the district graph, road widths and places from the
existing `data/source.osm.json`. Use `python -X utf8 tools/prepare_map.py --download`
to replace that extract with a fresh bounded download. It also writes
`data/map-boundaries.json`; use `python -X utf8 tools/prepare_map.py --boundaries-only`
to regenerate that version-checked sidecar from the existing map and source.
Inferred directional turn rules are recorded in `inferred_restrictions` with
their source relation, angle and candidate count. Rules without a plausible
connected turn remain in `unsupported_restrictions`. Length-related conditions
at 7 m or above are treated as not applying to the prototype taxi, including
the estimated interpretation of malformed `lenght` and `maxlength` tags;
the original tags remain in `conditional_notes`.
`prepare_elevation.py`
reuses the retained district DTM; add `--refresh` to download new DTM samples
when the map bounds change. It reapplies the retained offline pilot reference,
and rejects changed pilot roads or anchor geometry instead of silently dropping it.
Rebuild elevation after changing the map, then rebuild the building reference
after changes to the district, elevation or road widths. Stale references cause
an explicit startup error rather than silently rendering misaligned structures.
LF and CRLF line-ending differences alone do not make a reference stale.
The reference importer downloads only intersecting highest-detail tiles for the
fixed neighbourhood and caches them in `.map-cache/landsd`; it inspects building
and infrastructure data but retains only building models for this pilot.
The following optional commands refresh
the official pilot or the separate transport snapshot, both using network access:

```sh
python -X utf8 tools/prepare_pilot.py
python -X utf8 tools/prepare_transport.py
```

`tools/prepare_places.py` and `tools/prepare_road_widths.py` can rebuild those
individual derived packages from the existing source. Facility facades are
derived offline from `data/facility-source.osm.json`; see [facility facade
visuals](#facility-facade-visuals) for coverage and attribution. UTF-8 mode makes source
text decoding consistent on Windows. Review dataset versions, provenance and
attribution after refreshing; restart the server and reload the page. A fresh
OSM download may differ from the checked-in supplemented extract.
The transport package retains its original OSM API snapshot and adds Kowloon
locations from the attributed 2026-12-04 Geofabrik extract.

The road-width audit records connected junction and tagged lane-transition
overlaps separately from unresolved close-road pairs. The widths and junction
geometry remain estimates; unresolved pairs produce a warning and close the
affected physical segments.

## Tests

Install the Python development dependencies in the same `.venv` used to run
the app. JavaScript and browser tests require Node.js and npm:

```sh
python -m pip install -r requirements-dev.txt
python -X utf8 -m unittest discover -s tests -p "test_*.py" -v
npm ci
npm test
npx playwright install chromium
npm run test:browser
```

Activate `.venv` before running the Python commands, or invoke its Python
executable directly as shown above. Playwright starts its own server on port
8765 using the project `.venv` and tests desktop and phone-emulated Chromium.
Emulation does not validate physical phones or Safari. Failure traces and
screenshots in `test-results/` are generated artifacts, not game assets.

Browser performance and visual-chunk timing can vary with machine and test load.

The checked-in Three.js and polygon-clipping files let the runtime work without
Node.js. `npm ci` runs `tools/vendor-three.mjs` to refresh vendored files from
the locked dependencies; retain their licences when updating them.

## Deployment

The backend and static client must be served together; a static-only host is
insufficient. The Dockerfile listens on port 8000 or the `PORT` environment
variable:

```sh
docker build -t night-shift-hk .
docker run --rm -p 8000:8000 night-shift-hk
```

For a Python host, install `requirements.txt` and start
`python -m uvicorn app:app --host 0.0.0.0 --port 8000`, substituting the
provider's port. Deploy all runtime Python modules, the complete `data/` and
`web/` directories, including vendored libraries and licences. Use one worker
and one instance: sessions live in process memory. Before publishing, enable
HTTPS, check `/api/health`, play a complete trip and review data licence
obligations and hosting costs. No public deployment is configured.

## Project layout

- `app.py`: FastAPI endpoints, validation and static delivery.
- `game.py`, `pedestrians.py`: sessions, fares, orders, citizens and simulation.
- `roads.py`, `elevation.py`, `tunnel_clearance.py`: routing and road geometry.
- `map_streaming.py`: visual map chunk generation.
- `web/`: interface, 2D and 3D renderers, physics, translations and local libraries.
- `data/`: packaged source and derived map data, elevation and provenance.
- `tools/`: offline data preparation and library vendoring.
- `tests/`: Python, JavaScript and Playwright regression tests.
- [PLAN.md](PLAN.md) and [PROCESS.md](PROCESS.md): historical scope and
  development record; earlier decisions and test counts are not current status.

## Limitations

This is a local prototype, not a production navigation or multiplayer service.
Roads, stop eligibility, scenery and physical behavior are approximations; OSM
tags and local restrictions may be incomplete or outdated. There are no
persistent shifts, live traffic feeds or realistic vehicle, building and
pedestrian collisions. Coverage is limited to the packaged district. Hardware,
browser and hosting performance vary; physical-device and deployment validation
must be performed for the intended environment.
