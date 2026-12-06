# Copilot handoff: Kowloon map

Snapshot: 2026-12-06. The worktree contains extensive **uncommitted** work on
top of commit `9148262`, including changes that predate this session. Preserve
all existing changes. This file and the generated geometry package are also
untracked; they will not transfer to another machine via Git unless explicitly
included.

## Goal and decisions

- Expand beyond Mong Kok to an offline, playable map of all five Kowloon
  administrative districts, with safe roads and acceptable performance.
- The user approved physical closure/map-edge gates, estimated missing turn
  rules, tunnel portal adjustments of at most 5 m, and minimal additional
  segment closures where needed for gates.
- The user chose to keep **road surfaces, terrain, driving graph and elevation
  global**. Buildings, parks, roofs, transport markers and the visual boundary
  outlines use bounded chunks. Do not silently change this design.
- The user chose an offline precomputed 3D road-geometry package, accepting
  increased project size to improve the first load. Ask before consequential
  design or scope changes.
- For high-speed gameplay optimization, the user chose to preserve terrain
  sharpness rather than reduce texture resolution or change graphics mode.

## Current state

- The full-Kowloon data has been installed in `data/` as an early preview.
  District version: `dcd89256abc2`. It has about 64,032 source road nodes,
  89,915 source edges, 135,508 runtime browser edges, and a 1188 × 849 terrain
  grid. The authoritative server graph remains global.
- Safety uses 63 width-conflict segments, three clearance/grade tunnel segments,
  and one additional gate-placement segment as closures. A previous runtime
  audit found 110 gates covering 108 exposed closure ends. Three restriction
  relations remain unresolved; two inferred rules are approximations, not
  verified legal rules. Portal visuals and exhaustive full-map driving/safety
  validation remain unverified.
- `map_streaming.py` and `web/map-stream.mjs` use 256 m visual chunks, a
  64-chunk cache, at most two concurrent requests and a 384 m player preload
  radius. Failures are reported and retried. The 3D boundary outline is
  chunked but hidden during normal rendering. Collision physics and server
  movement validation are separate from that visual outline.
- `data/road-geometry/a72f88688c5a69b13c5863a6694e6d149c152a43bbdf5983f6f77c66b846f89d/`
  contains 296 compressed batches, about 158 MiB. `app.py` validates the
  package fingerprint against the complete streamed map, web JavaScript and
  builder source; `web/map3d.mjs` loads the road, junction and curb geometry
  in batches. If the matching package is absent, the browser warns and
  generates the geometry instead. The welcome preview redraws less frequently
  while geometry is being prepared. The package does not change physics.
- The previous `77a1cd972dccce2820f4a52071d12c172a2c5a69e9341d1755e80025ece331fa`
  package remains for the user's existing port-8000 server/game, which was not
  restarted. A fresh server on port 8001 selected and served the rebuilt package.
  Restart the existing server and reload the game to pick up the new build;
  reloading loses the current shift. Remove the old package only after its
  serving process has stopped.
- The package must be rebuilt after changes to the map, web JavaScript or
  `tools/prepare_road_geometry.mjs`. Start the server, then run:

  ```sh
  node --max-old-space-size=8192 tools/prepare_road_geometry.mjs http://127.0.0.1:8000
  ```

  The build requires substantial memory and disk and can take minutes. A
  completed package is atomically published; an interrupted build is not used.
  Restart the server after changing code or data. The local machine used VS
  Code's bundled Node because `node` was not on PATH:

  ```sh
  ELECTRON_RUN_AS_NODE=1 '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper' --max-old-space-size=8192 tools/prepare_road_geometry.mjs http://127.0.0.1:8000
  ```

## Evidence and remaining work

- Latest full-Kowloon cached 3D Chromium smoke reached an enabled Start button
  by the 34-second sample, moved the taxi, and reported no page, console or
  chunk-stream errors. An earlier cached test before limiting preview redraws
  reached Start at 267 seconds. These are local samples, not performance
  guarantees. Headless Chromium used SwiftShader and remained around 3 FPS
  while driving. Loading optimization does not establish smooth gameplay.
- Focused road/cache tests passed, including offline builder equivalence on a
  small fixture, owner restoration, road surfaces, rails, tunnel shells and
  road fading. A Python test passed for cache endpoint versioning, gzip
  delivery and missing-batch errors. `git diff --check` passed.
- Earlier 2D preview reached readiness in about 7.7–7.9 seconds after server
  startup and loaded 16 visual chunks without observed errors. Server startup
  itself can take over a minute; it processes the global map before listening.
- Live gameplay profiling on the user's Apple M2/ANGLE Metal GPU measured about
  26 FPS, 127 ms p95 frame intervals and about 10 ms average GPU time. Main-thread
  stalls dominate the large spikes: overlay updates peaked at 103 ms; terrain
  uploads averaged about 8 ms and frequently installed coverage behind the taxi.
  The observed delayed sharpening is likely terrain-detail replacement, not
  asynchronously enabled antialiasing.
- `updateOverlays()` now reuses `MapView.activeRoadOverlays()` rather than scanning
  every directed road twice for route/exit changes. Terrain detail retains
  3584-square pixels on the sampled device, predicts up to 64 m ahead, checks
  local footprint identity instead of rejecting all older chunk revisions, and
  cancels obsolete uploads. The complete mip chain and 2 MiB/frame upload cap
  remain intact. Focused regressions include continuous 160 km/h travel at a
  simulated 30 FPS with 150 ms worker latency; this is not an actual FPS guarantee.
- Twelve focused JavaScript checks pass, including offline builder equivalence,
  overlay caching, physical gates, detail scheduling and road fading. A separate
  integrated-browser probe with the real worker/WebGL upload path completed two
  3584-square replacements during eight seconds of 160 km/h travel without
  uncovered frames or worker errors. Its small fixture excludes full-scene
  rendering: uploads averaged 4.7 ms and peaked at 48.3 ms. A separate full-Kowloon
  selection probe (135,508 directed / 67,754 physical roads, stubbed geometry)
  performed one global scan, then no more scans for 100 route changes; those
  changes averaged 0.021 ms. These isolated measurements do not establish
  full-game FPS or eliminate GPU upload stalls.
- A separate full-Kowloon game reached Start with the new cached package and
  then moved about 240 m, reached 160 km/h and crossed nine chunk revisions in
  a 12-second browser sample without page/console errors. It averaged 32.5 FPS,
  with 50.8 ms p95 frame intervals. Overlay work averaged 0.053 ms and peaked at
  1 ms; terrain uploads averaged 11.5 ms and peaked at 25.6 ms. The sample still
  included 36 frames outside the installed detail's 16 m inner border; a later
  six-second sample had none. Terrain readiness is improved, not universally
  guaranteed, and texture uploads remain a performance target.
- All 296 rebuilt gzip batches were byte-identical to the previous package.
  Repeat matched-route gameplay measurements before attributing an FPS gain:
  the baseline and new samples were not a controlled same-route comparison.
  Keep global road/terrain residency and safety behavior intact unless the
  user chooses otherwise. Validate representative chunk crossings,
  closure gates, tunnel portals and routes before claiming full-map readiness.
- `tests/browser/road-scale.spec.mjs` has pre-existing conflict markers even
  in HEAD. Do not treat it as a new regression or overwrite it incidentally.
  Browser prototype probes must use the exact cache-busted module URLs used by
  the   app (currently `high-speed-detail-1` for the app, 3D renderer and workers).

## Key files and recovery

- `README.md`: run instructions, package rebuild and preview limitations.
- `app.py`, `roads.py`, `game.py`: startup, packages and authoritative safety.
- `web/map3d.mjs`, `web/map3d-worker.mjs`, `web/road-geometry-cache.mjs`:
  3D geometry, offline cache and rendering.
- `map_streaming.py`, `web/map-stream.mjs`, `web/boundary-worker.mjs`:
  visual chunks and boundary lifecycle.
- `tests/map-stream.test.mjs`, `tests/test_map_streaming.py`: focused cache and
  geometry regressions.
- A backup of the previously installed uncommitted map data is at
  `/Users/qoo/.copilot/session-state/88ec7cba-c542-4daf-aabc-9927793afd50/files/pre-kowloon-installed-data/`.
  Earlier staging artifacts and checkpoints are in that session-state
  directory. Session storage is separate from the repository and may not be
  available in another environment; preserve/copy it separately if needed.
