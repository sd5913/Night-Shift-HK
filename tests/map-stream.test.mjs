import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { VisualStream, VISUAL_CHUNK_CACHE_LIMIT } from "../web/map-stream.mjs";
import { SpatialGrid, pointBounds } from "../web/spatial-grid.mjs";
import { Map3DView } from "../web/map3d.mjs";
import { MapView } from "../web/map.mjs";
import { surfacePose, isElevatedRoad, isGroundRoad } from "../web/elevation.mjs";
import { staticCollisionLines } from "../web/collision-lines.mjs";
import { appendFacilityFacade } from "../web/facility-facades.mjs";
import { advertStyle, advertAspect, advertSize, facilityAdvertStyle, appendAdvertSign } from "../web/advertisement-signs.mjs";
import { decodeRoadGeometry } from "../web/road-geometry-cache.mjs";
import { roadWidth } from "../web/road-width.mjs";
import * as THREE from "../web/vendor/three/three.module.min.js";
import polygonClipping from "../web/vendor/polygon-clipping/polygon-clipping.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));

test("offline road batches decode float buffers and reject invalid offsets", () => {
  const header = new TextEncoder().encode(JSON.stringify([{ type: "tile", tile: {
    yellow: { $float32: [0, 3] },
  } }]));
  const offset = Math.ceil((header.length + 4) / 4) * 4;
  const buffer = new ArrayBuffer(offset + 12);
  new DataView(buffer).setUint32(0, header.length, true);
  new Uint8Array(buffer, 4, header.length).set(header);
  new Float32Array(buffer, offset, 3).set([1, 2, 3]);
  assert.deepEqual([...decodeRoadGeometry(buffer)[0].tile.yellow], [1, 2, 3]);
  assert.throws(() => decodeRoadGeometry(buffer.slice(0, -4)), /Invalid road geometry buffer/);
});

test("offline road records preserve edge ownership and reject missing owners", () => {
  const edge = { id: "road", way: 1, a: "a", b: "b" };
  const closed = { id: "closed", way: 2, a: "b", b: "c" };
  const added = [];
  const record = { type: "tile", tile: { deck: new Float32Array(9),
    roadRanges: { deck: [{ edge: "road", start: 0, end: 3 }] } } };
  const cache = { records: [record], done: true, release() {} };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    roadCache: cache, data: { clearance_closed_segments: ["2:b:c"] },
    groundMap: { unique: [edge, closed] }, edges: new Map([[edge.id, edge], [closed.id, closed]]),
    addPilotBridge() {}, addRoadTile(tile) { added.push(tile); },
  });
  assert.doesNotThrow(() => { for (const ignored of view.cachedRoadSurfaceGeometry()) {} });
  assert.equal(added[0].roadRanges.deck[0].edge, edge);
  assert.deepEqual(view.roadFadeNeighbors.get("b"), [edge]);
  cache.records = [{ type: "tile", tile: { roadRanges: { deck: [{ edge: "missing", start: 0, end: 3 }] } } }];
  assert.throws(() => { for (const ignored of view.cachedRoadSurfaceGeometry()) {} }, /Invalid road geometry owner/);
});

test("road preparation advances without redrawing the growing scene on every frame", () => {
  const previous = globalThis.document;
  globalThis.document = { timeline: { currentTime: 1 } };
  let steps = 0;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: {}, edges: new Map(), camera: {}, cameraDrag: true,
    ground: { material: {} }, terrainTiles: [],
    preparationDraw: performance.now(), updateCameraHeading() {}, updateSkids() {},
    roadBuildTask: { next() { steps++; return { value: "waiting", done: false }; } },
    updateGroundDetail() { throw new Error("scene redraw"); },
  });
  try {
    assert.doesNotThrow(() => view.render({ x: 0, y: 0, heading: 0 }, null, "en", null, null, true));
    assert.equal(steps, 1);
    assert.throws(() => view.render({ x: 0, y: 0, heading: 0 }, null, "en", null, null, false),
      /scene redraw/);
  } finally {
    globalThis.document = previous;
  }
});

test("offline builder packages road, junction and curb geometry", async () => {
  const nodes = { a: [-30, 0], b: [0, 0], c: [30, 0], d: [0, 30] };
  const edges = [
    { id: "ab", a: "a", b: "b", way: 1, kind: "primary", width: 10 },
    { id: "bc", a: "b", b: "c", way: 1, kind: "primary", width: 10 },
    { id: "bd", a: "b", b: "d", way: 2, kind: "service", width: 6 },
  ];
  const elevation = { node_heights: { a: 5, b: 5, c: 5, d: 5 }, road_profiles: {},
    road_junctions: {}, pilot: { triangles: [] } };
  const data = { nodes, edges, elevation, bounds: [-50, -30, 50, 50], backdrop: [],
    visualChunks: { version: "fixture" }, driving: { widths: {}, taxi_length: 5.4, taxi_width: 2.6 } };
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(data));
  });
  const directory = await mkdtemp(join(tmpdir(), "road-geometry-test-"));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const process = spawn(globalThis.process.execPath,
      ["tools/prepare_road_geometry.mjs", `http://127.0.0.1:${server.address().port}`, directory],
      { env: globalThis.process.env });
    let output = "";
    process.stdout.on("data", chunk => { output += chunk; });
    process.stderr.on("data", chunk => { output += chunk; });
    const code = await new Promise((resolve, reject) => {
      process.once("error", reject);
      process.once("close", resolve);
    });
    assert.equal(code, 0, output);
    const [fingerprint] = await readdir(directory);
    const manifest = JSON.parse(await readFile(join(directory, fingerprint, "manifest.json")));
    const records = [];
    for (let i = 0; i < manifest.batches; i++) {
      const decompressed = gunzipSync(await readFile(join(directory, fingerprint, `${i}.bin.gz`)));
      const bytes = Uint8Array.from(decompressed);
      records.push(...decodeRoadGeometry(bytes.buffer));
    }
    const expected = [];
    const groundMap = Object.assign(Object.create(MapView.prototype),
      { data, unique: edges, collisionLines: staticCollisionLines(data) });
    groundMap.spatialIndexes();
    const encodeRanges = ranges => ranges.map(({ edge, start, end }) => ({ edge: edge.id, start, end }));
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data, nodes, elevation, edges: new Map(edges.map(edge => [edge.id, edge])), groundMap,
      stream: {}, camera: { x: 0, y: 0 }, resources: [], structures: [],
      scene: { add() {} }, curbWorkerPending: false, curbWorkerDone: true,
      addPilotBridge() {},
      addRoadTile(tile) {
        const encoded = {};
        for (const [key, value] of Object.entries(tile)) {
          if (key === "roadRanges") encoded[key] = Object.fromEntries(
            Object.entries(value).map(([kind, ranges]) => [kind, encodeRanges(ranges)]));
          else if (key === "colors") encoded[key] = Object.fromEntries(
            Object.entries(value).map(([kind, values]) => [kind, Float32Array.from(values)]));
          else encoded[key] = Float32Array.from(value);
        }
        expected.push({ type: "tile", tile: encoded });
      },
      addRoadJoints(positions, colors, ranges) {
        expected.push({ type: "joints", positions: Float32Array.from(positions),
          colors: Float32Array.from(colors), ranges: encodeRanges(ranges) });
      },
    });
    for (const ignored of view.roadSurfaceGeometry()) {}
    for (const positions of view.curbMarkings(true))
      if (positions) expected.push({ type: "tile", tile: { yellow: positions } });
    assert.deepEqual(records, expected);
    assert(records.some(record => record.type === "tile" && record.tile.deck?.length));
    assert(records.some(record => record.type === "joints" && record.ranges.some(range => range.edge === "ab")));
    assert(records.some(record => record.type === "tile" && record.tile.yellow?.length));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("map spatial indexes do not construct unused global collision lines", () => {
  const view = Object.assign(Object.create(MapView.prototype), {
    data: { nodes: {}, edges: [], backdrop: [] }, unique: [],
    collisionLines: { all() { throw new Error("unexpected whole-map collision build"); } },
  });
  assert.doesNotThrow(() => view.spatialIndexes());
});

test("map overlay roads update for closure and traffic changes without rescanning unchanged snapshots", () => {
  const first = { id: "ab", way: 1, a: "a", b: "b" };
  const second = { id: "bc", way: 2, a: "b", b: "c" };
  const third = { id: "cd", way: 2, a: "c", b: "d" };
  const view = Object.assign(Object.create(MapView.prototype), { unique: [first, second, third] });
  const state = { closed: ["2:c:d"], traffic: { 1: 0.5 } };
  const initial = view.activeRoadOverlays(state);
  assert.deepEqual(initial, [first, third]);
  assert.equal(view.activeRoadOverlays({ closed: [...state.closed], traffic: { ...state.traffic } }), initial);
  state.closed.push(2);
  assert.deepEqual(view.activeRoadOverlays(state), [first, second, third]);
  state.traffic[1] = 0;
  assert.deepEqual(view.activeRoadOverlays(state), [second, third]);
  view.unique = [first, third];
  assert.deepEqual(view.activeRoadOverlays(state), [third]);
});

test("streamed boundaries build and dispose only resident chunks", () => {
  const data = { nodes: { a: [-100, 0], b: [600, 0] },
    edges: [{ id: "road", way: 1, a: "a", b: "b", kind: "residential" }],
    bounds: [-200, -200, 700, 200], driving: { widths: { residential: 10 }, taxi_length: 5.4 } };
  const collisionLines = staticCollisionLines(data);
  collisionLines.all = () => { throw new Error("whole-map boundaries must not be built"); };
  const outline = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  const stream = { manifest: { size: 256 }, cache: new Map([["0:0", {}], ["1:0", {}]]) };
  const requests = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, elevation: null, stream, boundaryOutline: outline,
    groundMap: { collisionLines }, boundaryWorker: { postMessage(request) { requests.push(request); } },
  });
  const complete = () => {
    const request = requests.shift(), x = Number(request.key.split(":")[0]);
    const geometry = view.boundaryGeometry(collisionLines.inBounds([x * 256, 0, (x + 1) * 256, 256]));
    view.receiveBoundaryChunk({ ...request, positions: geometry.getAttribute("position").array,
      coverage: geometry.getAttribute("boundaryCoord").array });
    geometry.dispose();
  };
  view.updateBoundaries();
  complete();
  complete();
  assert.equal(outline.children.length, 2);
  const first = view.boundaryChunks.get("0:0");
  assert.ok(first.geometry.getAttribute("position").count > 0);
  let disposed = false;
  first.geometry.addEventListener("dispose", () => { disposed = true; });
  stream.cache.delete("0:0");
  stream.cache.set("2:0", {});
  view.updateBoundaries();
  complete();
  assert.equal(disposed, true);
  assert.equal(first.parent, null);
  assert.equal(view.boundaryChunks.size, 2);
  assert.ok(view.boundaryChunks.has("2:0"));
  stream.cache.set("3:0", {});
  view.updateBoundaries();
  stream.cache.delete("3:0");
  complete();
  assert.equal(view.boundaryChunks.has("3:0"), false);
  for (const tile of outline.children) tile.geometry.dispose();
  outline.geometry.dispose();
  outline.material.dispose();
});

test("adaptive graphics recover after sustained smooth frames without exceeding the preset", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    quality: .75, minimumQuality: .5, maximumQuality: .75, frameTimes: [], resize() {},
  });
  for (let i = 0; i < 12; i++) view.updateAdaptiveQuality(1 / 20);
  const reduced = view.quality;
  assert(reduced < .75);
  for (let i = 0; i < 600; i++) view.updateAdaptiveQuality(1 / 60);
  assert(view.quality > reduced);
  assert(view.quality <= .75);
  const recovered = view.quality;
  for (let i = 0; i < 300; i++) view.updateAdaptiveQuality(1 / 30);
  assert.equal(view.quality, recovered);
  for (let i = 0; i < 12; i++) view.updateAdaptiveQuality(1 / 20);
  assert(view.quality < recovered);
});

test("main road surface owns overlapping side-road ends regardless of input order", () => {
  const nodes = { a: [-30, 0], b: [0, 0], c: [30, 0], d: [0, 30] };
  const main = [
    { id: "main-a", a: "a", b: "b", way: 1, kind: "primary", width: 12 },
    { id: "main-b", a: "b", b: "c", way: 1, kind: "primary", width: 12 },
  ];
  const side = { id: "side", a: "b", b: "d", way: 2, kind: "service", width: 6, surface: "concrete" };
  for (const edges of [[side, ...main], [...main, side]]) {
    const elevation = { node_heights: { a: 5, b: 5, c: 5, d: 5 },
      road_profiles: {}, road_junctions: {}, pilot: { triangles: [] } };
    const data = { nodes, edges, elevation, driving: { widths: {} } };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data, elevation, groundMap: { unique: edges, collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
      scene: new THREE.Scene(), sceneSize: new THREE.Vector2(256, 256), asphaltTexture: null,
      *curbMarkings() { return []; },
    });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    const colorAt = (x, z) => {
      const ray = new THREE.Raycaster(new THREE.Vector3(x, 20, z), new THREE.Vector3(0, -1, 0));
      const hits = view.structures.flatMap(({ mesh }) =>
        ["level-separated-solid-road-decks", "continuous-shared-node-road-joints"].includes(mesh.name)
          ? ray.intersectObject(mesh) : []);
      assert.equal(hits.length, 1, `expected exactly one surface at ${x}, ${z}`);
      const { object, face } = hits[0], colors = object.geometry.getAttribute("color");
      return [colors.getX(face.a), colors.getY(face.a), colors.getZ(face.a)];
    };
    assert.deepEqual(colorAt(1, 2), colorAt(12, 1), "junction keeps the main road texture");
    assert.notDeepEqual(colorAt(1, 12), colorAt(12, 1), "side road keeps its own texture away from junction");
    for (const { mesh } of view.structures) mesh.geometry.dispose();
    for (const resource of view.resources) resource.dispose();
  }
});

function fixture(keys) {
  return { backdrop: [], visualChunks: { version: "v1", size: 256, keys } };
}
function response(key) {
  const [x, y] = key.split(":").map(Number);
  return { ok: true, json: async () => ({ version: "v1", key,
    backdrop: [{ id: x * 10000 + y, kind: "building", points: [[0, 0], [1, 0], [0, 1]] }] }) };
}

test("roadside rails require continuous support at their own road height", () => {
  const main = { id: "main", a: "a", b: "b", way: 1, kind: "primary", width: 6 };
  const neighbour = { id: "neighbour", a: "c", b: "d", way: 2, kind: "primary", width: 6 };
  const nodes = { a: [0, 0], b: [30, 0], c: [0, 6.2], d: [30, 6.2], e: [12.5, 6.2], f: [17.5, 6.2] };
  const render = (edges, neighbourHeight = 5, streamed = false) => {
    const elevation = { node_heights: { a: 5, b: 5, c: neighbourHeight, d: neighbourHeight,
      e: neighbourHeight, f: neighbourHeight }, pilot: { triangles: [] } };
    const data = { bounds: [-5, -5, 35, 15], nodes, edges, elevation,
      driving: { widths: {}, taxi_length: 5.4, taxi_width: 2.6, taxi_radius: 3 } }, rails = [];
    const collisionLines = staticCollisionLines(data);
    if (streamed) collisionLines.all = () => { throw new Error("whole-map boundaries must not be built"); };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data, elevation, groundMap: { unique: edges, collisionLines,
        roadIndex: new SpatialGrid(edges, edge => pointBounds([nodes[edge.a], nodes[edge.b]], 24)) },
      camera: { x: 0, y: 0 }, stream: streamed ? {} : null, resources: [], structures: [],
      scene: new THREE.Scene(), sceneSize: new THREE.Vector2(256, 256), asphaltTexture: null,
      *curbMarkings() { return []; },
      addRoadTile(tile) { rails.push(...(tile.railing ?? [])); },
    });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    for (const { mesh } of view.structures) mesh.geometry.dispose();
    for (const resource of view.resources) resource.dispose();
    return rails;
  };
  assert.equal(render([main]).length, 0, "no rail hangs outside an isolated road deck");
  const supported = render([main, neighbour]);
  assert(supported.length > 0, "rails with a matching-height road surface remain");
  assert.deepEqual(render([main, neighbour], 5, true), supported,
    "streamed road construction preserves the same rails without global boundaries");
  assert(supported.filter((_, i) => i % 3 === 2).every(z => z >= 2.3 && z <= 3.9),
    "outer rails without a supporting surface are removed");
  assert.equal(render([main, neighbour], 0).length, 0, "a road on a lower level cannot support the rail");
  const gap = render([main, { ...neighbour, b: "e" }, { ...neighbour, id: "next", a: "f" }]);
  for (let i = 0; i < gap.length; i += 18)
    assert(!(Math.abs(Math.min(gap[i], gap[i + 6]) - 14) < 1e-6
      && Math.abs(Math.max(gap[i], gap[i + 6]) - 17) < 1e-6
      && Math.abs(gap[i + 2] - 3.8) < 1e-6), "supported endpoints must not bridge an unsupported gap");
});

test("facility styles use distinct atlas cells and orient outward regardless of wall order", () => {
  const footprint = [[0, 0], [8, 0], [8, 8], [0, 8]];
  const positions = [], uvs = [], reversed = [], otherUvs = [];
  appendFacilityFacade(positions, uvs, { id: "a", kind: "circle-k", wall: [[0, 0], [8, 0]] }, footprint, 0, 3);
  appendFacilityFacade(reversed, otherUvs, { id: "b", kind: "seven-eleven", wall: [[8, 0], [0, 0]] }, footprint, 0, 3);
  assert.deepEqual(positions, reversed);
  assert.notDeepEqual(uvs, otherUvs);
  assert(positions[2] < 0);
  const depths = positions.filter((_, i) => i % 3 === 2);
  assert(Math.abs(Math.min(...depths) + .32) < 1e-9, "sign projects beyond the storefront");
  assert(depths.some(depth => Math.abs(depth + .18) < 1e-9), "frames project beyond recessed glazing");
  assert(depths.some(depth => Math.abs(depth + .09) < 1e-9), "glazing remains close to the wall");
  assert.equal(positions.length / 3, uvs.length / 2);
  assert(uvs.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
  assert.throws(() => appendFacilityFacade([], [], { id: "bad", kind: "unknown", wall: [[0, 0], [8, 0]] },
    footprint, 0, 3), /Unknown facility style/);
});

test("advertisement designs match mapped facility types and have stable, thick geometry", () => {
  assert.notEqual(facilityAdvertStyle("restaurant"), facilityAdvertStyle("convenience"));
  assert.notEqual(facilityAdvertStyle("circle-k"), facilityAdvertStyle("seven-eleven"));
  assert.equal(facilityAdvertStyle("police"), undefined);
  assert.equal(new Set(Array.from({ length: 16 }, (_, seed) => advertStyle(seed))).size, 16);
  const corners = [[0, 0, 0], [4, 0, 0], [4, 2, 0], [0, 2, 0]];
  const positions = [], uvs = [];
  appendAdvertSign(positions, uvs, corners, [0, 0, -.18], facilityAdvertStyle("restaurant"), 4, false, true);
  assert.equal(positions.length / 3, 36);
  assert.equal(uvs.length / 2, 36);
  assert(positions.some((value, i) => i % 3 === 2 && value === -.18));
  assert.notEqual(uvs[0], uvs[12], "opposite faces read in the correct direction");
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  for (const [origin, direction] of [[[2, 3, -.09], [0, -1, 0]], [[2, 1, 2], [0, 0, -1]],
    [[2, 1, -2], [0, 0, 1]]]) {
    const ray = new THREE.Raycaster(new THREE.Vector3(...origin), new THREE.Vector3(...direction));
    assert(ray.intersectObject(mesh).length, "all exterior faces are visible from outside");
  }
  geometry.dispose(); mesh.material.dispose();
  const repeated = [], repeatedUvs = [];
  appendAdvertSign(repeated, repeatedUvs, corners, [0, 0, -.18], facilityAdvertStyle("restaurant"), 4, false, true);
  assert.deepEqual(repeated, positions);
  assert.deepEqual(repeatedUvs, uvs);
  const variantUvs = [];
  appendAdvertSign([], variantUvs, corners, [0, 0, -.18], facilityAdvertStyle("restaurant"), 20);
  assert.notEqual(variantUvs[0], uvs[0], "the same design can have different weathering");
  for (let style = 0; style < 24; style++) {
    const coords = [];
    appendAdvertSign([], coords, corners, [0, 0, -.18], style, 0);
    const width = Math.abs(coords[2] - coords[0]) * 1024;
    const height = Math.abs(coords[5] - coords[1]) * 896;
    assert(Math.abs(width / height - advertAspect(style)) < 1e-10, `style ${style} keeps atlas proportions`);
  }
});

test("facility facades share the building fade and are disposed with streamed geometry", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} }, backdrop: [{ id: 7, kind: "building",
      points: [[0, 0], [8, 0], [8, 8], [0, 8]], building: { height: 12, base: 0 },
      facilities: [{ id: "shop", kind: "circle-k", wall: [[1, 0], [7, 0]] }] }] },
    stream: { revision: 1 }, camera: { x: 0, y: 0 }, nodes: {},
    groundMap: { roadIndex: { query: () => [] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial(), facilityMaterial: new THREE.MeshBasicMaterial(),
    cityGroups: new Map(), cityQueue: [], buildings: [],
  });
  for (let i = 0; i < 10; i++) view.updateStreamedCity();
  const building = view.buildings.find(mesh => mesh.name === "building-block");
  const facade = view.buildings.find(mesh => mesh.name === "city-facilities");
  const advert = view.buildings.find(mesh => mesh.name === "city-advertisements");
  assert(facade);
  assert.equal(advert, undefined, "a mapped shop keeps its fascia without an extra advertisement");
  assert.equal(facade.userData.cityFadeRanges[0].feature, building.userData.cityFadeRanges[0].feature);
  let disposed = false;
  facade.geometry.addEventListener("dispose", () => { disposed = true; });
  view.camera.x = 10000;
  view.updateStreamedCity();
  assert(disposed);
  view.cityMaterial.dispose(); view.facilityMaterial.dispose();
});

test("city overlap calculations are reused until streamed geometry changes", () => {
  let calculations = 0;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [{ id: 1, kind: "building", points: [[0, 0], [1, 0], [0, 1]] }] },
    stream: { revision: 1 }, camera: { x: 0, y: 0 }, scene: new THREE.Scene(),
    cityGroups: new Map(), cityQueue: [], buildings: [],
    buildingLayerOverlaps() { calculations++; return new Map(); },
    *cityGeometry() { return []; },
  });
  view.updateStreamedCity();
  view.camera.x = 128;
  view.updateStreamedCity();
  assert.equal(calculations, 1);
  view.stream.revision++;
  view.updateStreamedCity();
  assert.equal(calculations, 2);
});

test("city worker ignores stale revisions and resolves dependencies to current shapes", () => {
  const first = { id: 1, kind: "building", points: [[0, 0], [1, 0], [0, 1]], building: { height: 5 } };
  const second = { id: 2, kind: "building", points: [[0, 0], [1, 0], [0, 1]], building: { height: 10 } };
  const messages = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [first, second] }, stream: { revision: 1 }, camera: { x: 0, y: 0 },
    cityWorker: { postMessage: message => messages.push(message) },
    scene: new THREE.Scene(), cityGroups: new Map(), cityQueue: [], buildings: [],
    *cityGeometry() { return []; },
  });
  view.updateStreamedCity();
  view.updateStreamedCity();
  assert.equal(messages.length, 1);
  for (let revision = 2; revision <= 5; revision++) {
    view.stream.revision = revision;
    view.receiveCityOverlaps({ revision: revision - 1, overlaps: [[1, [2]]] });
    assert.equal(view.cityLayerOverlaps, undefined);
    view.updateStreamedCity();
    assert.equal(messages.at(-1).revision, revision);
  }
  view.receiveCityOverlaps({ revision: 5, overlaps: [[1, [2]]] });
  assert.equal(view.cityLayerOverlaps.get(first)[0].footprint, second);
  assert.equal(view.cityLayerOverlaps.get(first)[0].building, second.building);
  view.updateStreamedCity();
  assert.equal(view.cityOverlapRevision, 5);
});

test("city preparation yields and discards an interrupted revision", () => {
  const shape = id => ({ id, kind: "building", points: [[0, 0], [1, 0], [0, 1]] });
  const built = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: Array.from({ length: 1024 }, (_, i) => shape(i)) },
    stream: { revision: 1 }, camera: { x: 0, y: 0 }, scene: new THREE.Scene(),
    cityGroups: new Map(), cityQueue: [], buildings: [],
    buildingLayerOverlaps() { return new Map(); },
    *cityGeometry(shapes) { built.push(shapes.map(item => item.id)); return []; },
  });
  view.updateStreamedCity();
  assert(view.cityPrepare);
  assert.equal(view.cityGroups.size, 0);
  view.data.backdrop = [shape(2000)];
  view.stream.revision = 2;
  for (let i = 0; i < 10; i++) view.updateStreamedCity();
  assert.deepEqual(built, [[2000]]);
  assert.equal(view.cityGroups.size, 1);
});

test("cancelled city geometry removes and disposes partially built meshes", () => {
  const park = { kind: "park", layer: "2", points: [[0, 0], [10, 0], [10, 10], [0, 10]] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [park], driving: { widths: {} } }, elevation: null, nodes: {},
    groundMap: { roadIndex: { query: () => [] } }, scene: new THREE.Scene(),
    rainSurfaceHeights: new WeakMap(), parkMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([park]);
  assert.equal(task.next().done, false);
  const mesh = view.scene.getObjectByName("elevated-park");
  assert(mesh);
  let disposed = false;
  mesh.geometry.addEventListener("dispose", () => { disposed = true; });
  task.return();
  assert.equal(view.scene.children.length, 0);
  assert(disposed);
  view.parkMaterial.dispose();
});

test("malformed facility geometry is rejected by visual streaming", async () => {
  const data = fixture(["0:0"]), errors = [];
  const stream = new VisualStream(data, {
    fetcher: async () => ({ ok: true, json: async () => {
      const chunk = await response("0:0").json();
      chunk.backdrop[0].facilities = [{ id: "shop", kind: "circle-k", wall: [[0, 0], [0, 0]] }];
      return chunk;
    } }), onError: error => errors.push(error.message),
  });
  stream.interest("player", [1, 1, 2, 2]);
  await tick();
  assert.equal(stream.cache.size, 0);
  assert.equal(errors.length, 1);
  stream.dispose();
});

test("brake marks remain for one minute before fading, even beyond initial capacity", () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(256 * 12 * 3), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(256 * 12 * 4), 4));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { taxi_length: 2.61, taxi_width: 1.35 } },
    edges: new Map([["road", { id: "road" }]]), skids: [], skidMesh: { geometry },
  });
  const started = performance.now() / 1000;
  for (let i = 0; i < 300; i++) {
    view.recordSkid({ x: i * .4, y: 0, heading: 0, edge: "road" },
      { x: (i + 1) * .4, y: 0, heading: 0, edge: "road" }, true);
  }
  const firstExpiry = view.skids[0].expires;
  assert(firstExpiry >= started + 61.5 && firstExpiry < started + 61.6);
  view.updateSkids(firstExpiry - 1.5);
  assert.equal(view.skids.length, 300);
  assert.equal(geometry.drawRange.count, 300 * 12);
  assert(Math.abs(geometry.attributes.color.getW(0) - .62) < 1e-6);
  view.updateSkids(firstExpiry - .75);
  assert(Math.abs(geometry.attributes.color.getW(0) - .31) < 1e-6);
  view.updateSkids(view.skids.at(-1).expires + .01);
  assert.equal(view.skids.length, 0);
  assert.equal(geometry.drawRange.count, 0);
  geometry.dispose();
});

test("spatial queries deduplicate crossing objects and omit distant objects", () => {
  const near = { points: [[-5, -5], [270, 10]] }, far = { points: [[10000, 10000], [10010, 10010]] };
  const grid = new SpatialGrid([near, far], shape => pointBounds(shape.points));
  assert.deepEqual(grid.query([-10, -10, 300, 20]), [near]);
});

test("single-cell spatial queries deduplicate and return independent arrays", () => {
  const near = { points: [[-5, -5], [5, 5]] };
  const grid = new SpatialGrid([near, near], shape => pointBounds(shape.points), 32);
  const result = grid.query([-4, -4, -1, -1]);
  assert.deepEqual(result, [near]);
  result.pop();
  assert.deepEqual(grid.query([-4, -4, -1, -1]), [near]);
  assert.deepEqual(grid.query([-1, -1, 1, 1]), [near]);
});

test("spatial updates preserve rebuilt query results across additions, replacement, removal and reordering", () => {
  const shape = (id, x) => ({ id, points: [[x, -2], [x + 40, 35]] });
  const first = shape(1, -5), second = shape(2, 8), replacement = shape(1, 80);
  const grid = new SpatialGrid([first, second], item => pointBounds(item.points), 32);
  for (const items of [[second, first], [replacement, second, second], [second], []]) {
    grid.update(items);
    const rebuilt = new SpatialGrid(items, item => pointBounds(item.points), 32);
    for (const bounds of [[-10, -10, 130, 40], [0, 0, 1, 1], [80, -2, 121, 36]]) {
      const result = grid.query(bounds);
      assert.deepEqual(result, rebuilt.query(bounds));
      result.length = 0;
      assert.deepEqual(grid.query(bounds), rebuilt.query(bounds));
    }
  }
  assert.equal(grid.cells.size, 0);
});

test("rain footprint indexing narrows candidates without changing surfaces at boundaries", () => {
  const footprints = Array.from({ length: 100 }, (_, i) => ({
    id: i, kind: "building", points: [[i * 10, 0], [i * 10 + 5, 0],
      [i * 10 + 5, 5], [i * 10, 5]], building: { height: i + 1 },
  }));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: footprints }, rainTiles: new Map(), rainDrops: [], ripples: [],
    rainFootprintHeight: shape => shape.building.height,
  });
  const old = new SpatialGrid(footprints, shape => pointBounds(shape.points));
  view.refreshRainFootprints();
  const improved = view.rippleBlockedFootprintIndex;
  for (const [x, z] of [[0, 0], [4.9, 2], [5, 2], [10, 2], [255.9, 4], [500, 5], [999, 2]]) {
    const surface = { kind: "ground", height: 0 };
    view.rippleBlockedFootprintIndex = old;
    const expected = view.rainCoverAt(x, z, surface);
    view.rippleBlockedFootprintIndex = improved;
    assert.deepEqual(view.rainCoverAt(x, z, surface), expected);
  }
  assert(improved.query([2, 2, 2, 2]).length < old.query([2, 2, 2, 2]).length / 4);
});

test("rain footprint changes leave distant particles and cached tile volumes untouched", () => {
  const building = (id, x) => ({ id, kind: "building",
    points: [[x, 0], [x + 10, 0], [x + 10, 10], [x, 10]], building: { height: 10 } });
  const near = building(1, 0), far = building(2, 1000), volume = {};
  const tile = { bounds: [0, 0, 24, 24], volume, drops: [], count: 0 };
  let checks = 0;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [near] }, rainTiles: new Map([["0:0", tile]]), rainDrops: [], ripples: [],
    rainSurfaceAt() { checks++; return { height: 0 }; },
  });
  view.refreshRainFootprints();
  view.updateRainFootprints(Infinity);
  tile.volume = volume;
  const drop = { active: true, x: 5, z: 5, y: 20, tile, surface: { height: 10 },
    surfaceRevision: tile.surfaceRevision };
  tile.drops = view.rainDrops = [drop]; tile.count = 1;
  const index = view.rippleBlockedFootprintIndex;
  view.data.backdrop = [near, far];
  view.refreshRainFootprints();
  view.updateRainFootprints(Infinity);
  assert.equal(view.rippleBlockedFootprintIndex, index, "the index should update in place");
  assert.equal(tile.volume, volume, "unaffected volumes must not be invalidated");
  assert.equal(checks, 0, "a distant arrival must not recheck active nearby particles");
});

test("rain footprint surface refreshes are bounded and survive replacement during queued work", () => {
  const tile = { bounds: [0, 0, 24, 24], drops: [], count: 600 };
  let checks = 0;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [] }, rainTiles: new Map([["0:0", tile]]), rainDrops: [], ripples: [],
    rainSurfaceAt() { checks++; return { height: view.data.backdrop.length ? 10 : 0 }; },
  });
  view.refreshRainFootprints();
  tile.drops = view.rainDrops = Array.from({ length: tile.count }, () =>
    ({ active: true, x: 5, z: 5, y: 20, tile, surface: { height: 0 }, surfaceRevision: 0 }));
  const roof = { id: 1, kind: "roof", points: [[0, 0], [24, 0], [24, 24], [0, 24]] };
  view.data.backdrop = [roof];
  view.refreshRainFootprints();
  assert.equal(checks, 0, "a stream callback must not synchronously resurface all drops");
  view.updateRainFootprints(Infinity);
  assert(checks > 0 && checks <= 256, "one frame must bound surface refreshes");
  view.data.backdrop = [];
  view.refreshRainFootprints();
  for (let frame = 0; frame < 10 && view.rainFootprintTask; frame++) view.updateRainFootprints(Infinity);
  assert.equal(view.rainFootprintTask, null);
  assert(tile.drops.every(drop => drop.surface.height === 0), "removal must invalidate even already-refreshed drops");
});

test("stream callbacks coalesce without copying the full backdrop to the terrain worker", () => {
  const calls = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [] }, stream: { revision: 1 },
    refreshRainFootprints() { calls.push("rain"); },
    updateBoundaries() { calls.push("boundaries"); },
    updateTransport() { calls.push("transport"); },
    detailWorker: { postMessage() { throw new Error("full cached backdrop must not be cloned"); } },
  });
  view.onStreamUpdate(); view.onStreamUpdate();
  assert.deepEqual(calls, [], "arrival callbacks must defer expensive renderer work");
  view.processStreamUpdates(Infinity);
  assert.deepEqual(calls, ["rain", "boundaries", "transport"]);
  view.processStreamUpdates(Infinity);
  assert.equal(calls.length, 3);
});

test("dirty rain surfaces stop distant drops at new roofs before queued refreshes finish", () => {
  const tile = { bounds: [64, 0, 96, 32], drops: [], count: 2 };
  const roof = { id: 1, kind: "roof", points: [[97, 0], [100, 0], [100, 10], [97, 10]] };
  let checks = 0;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { bounds: [-200, -200, 200, 200], backdrop: [] }, elevation: null,
    scene: new THREE.Scene(), lens: new THREE.PerspectiveCamera(48, 1.8, .3, 5000),
    rainFootprintHeight: () => 10,
    rainSurfaceAt() { checks++; return { height: view.data.backdrop.length ? 10 : 0, footprint: null }; },
    updateRainTiles() {},
  });
  const previous = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: false });
  try { view.buildRain(); } finally { globalThis.matchMedia = previous; }
  view.rainMaxHeight = 100;
  view.rainTiles = new Map([["2:0", tile]]);
  tile.drops = view.rainDrops = [11, 80].map(y => ({ tile, active: true, x: 98, z: 5, y,
    vx: 0, vy: -20, vz: 0, length: 2, surface: { height: 0 }, surfaceElapsed: 0, surfaceRevision: 0 }));
  view.rainFrustum.intersectsBox = view.rainFrustum.intersectsSphere = () => true;
  view.refreshRainFootprints();
  view.data.backdrop = [roof];
  view.refreshRainFootprints();
  view.updateRain(.1, true);
  assert.equal(checks, 1, "only a dirty drop approaching a contact plane needs an immediate query");
  assert.equal(tile.drops[0].active, false, "a drifting distant drop must not cross newly loaded cover");
  assert.equal(tile.drops[1].surface.height, 0, "higher drops should wait for bounded background work");
  Object.assign(tile.drops[0], { active: true, y: 11 });
  view.data.backdrop = [];
  view.refreshRainFootprints();
  view.updateRain(.1, true);
  assert.equal(tile.drops[0].surface.height, 0);
  assert.equal(tile.drops[0].active, true, "removed cover must not cause ghost roof impacts");
  for (const mesh of [view.rainMesh, view.rippleMesh]) {
    mesh.geometry.dispose(); mesh.material.dispose();
  }
});

test("rain invalidation includes ripple rings whose centers are outside changed cover", () => {
  const ripple = { active: true, x: 10, z: 2, height: 0, radius: 1 };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [] }, rainTiles: new Map(), ripples: [ripple],
    rainSurfaceAt: () => ({ height: 0 }), rainFootprintHeight: () => 10,
  });
  view.refreshRainFootprints();
  view.data.backdrop = [{ id: 1, kind: "roof", points: [[11, 0], [13, 0], [13, 4], [11, 4]] }];
  view.refreshRainFootprints();
  view.updateRainFootprints(Infinity);
  assert.equal(ripple.active, false);
});

function assertClosedBands(positions, data) {
  const edges = new Map();
  const vertex = i => positions.slice(i, i + 3).map(v => v.toFixed(6)).join(":");
  for (let i = 0; i < positions.length; i += 18) {
    for (const [a, b] of [[i, i + 3], [i + 6, i + 15]]) {
      const key = [vertex(a), vertex(b)].sort().join("|");
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  assert(edges.size > 0);
  const roads = [...new Map(data.edges.filter(edge => isGroundRoad(edge)
    || (!isElevatedRoad(edge) && edge.tunnel === "building_passage" && Number(edge.layer || 0) === 0)).map(edge =>
    [`${roadWidth(data.driving, edge)}:${[edge.a, edge.b].sort().join(":")}`, edge])).values()];
  const degrees = new Map();
  for (const edge of roads) for (const node of [edge.a, edge.b])
    degrees.set(node, (degrees.get(node) ?? 0) + 1);
  const terminals = roads.flatMap(edge => [edge.a, edge.b].filter(node => degrees.get(node) === 1)
    .map(node => ({ edge, node, radius: roadWidth(data.driving, edge) / 2 })));
  const index = new SpatialGrid(terminals, terminal => pointBounds([data.nodes[terminal.node]], terminal.radius + 1), 32);
  const open = [...edges].filter(([key, count]) => {
    if (count % 2 === 0) return false;
    const [[x1, , y1], [x2, , y2]] = key.split("|").map(vertex => vertex.split(":").map(Number));
    const x = (x1 + x2) / 2, y = (y1 + y2) / 2;
    return !index.query([x, y, x, y]).some(({ node, radius }) =>
      Math.hypot(x - data.nodes[node][0], y - data.nodes[node][1]) <= radius + .35);
  });
  assert.equal(open.length, 0, `yellow bands must connect except at road ends: ${JSON.stringify(open.slice(0, 4))}`);
}

function curbPositions(data) {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, elevation: data.elevation,
    groundMap: { unique: data.edges,
      roadIndex: new SpatialGrid(data.edges, edge => pointBounds([data.nodes[edge.a], data.nodes[edge.b]], 24)) },
  });
  const task = view.curbMarkings();
  let result;
  do { result = task.next(); } while (!result.done);
  return result.value;
}

test("yellow roadside stripes do not wrap around road ends or onto a connecting flyover", () => {
  const data = { bounds: [-30, -30, 50, 30], nodes: { a: [0, 0], b: [20, 0], c: [40, 0] },
    driving: { widths: {} }, edges: [
      { id: "road", a: "a", b: "b", width: 10, kind: "residential" },
      { id: "flyover", a: "b", b: "c", width: 10, kind: "residential", bridge: "yes" },
    ] };
  const positions = curbPositions(data);
  assert(positions.length > 0, "roadside stripes remain");
  for (let i = 0; i < positions.length; i += 3)
    assert(positions[i] >= -1e-6 && positions[i] <= 20 + 1e-6,
      `yellow stripe crosses a road end at x=${positions[i]}`);
});

test("yellow bands remain connected across curb construction tiles", () => {
  const data = { bounds: [-160, -40, 160, 40], nodes: { a: [-150, 0], b: [150, 0], c: [0, -30], d: [0, 30] },
    driving: { widths: {} }, edges: [
      { id: "road", way: 1, a: "a", b: "b", width: 10, kind: "residential" },
      { id: "cross", way: 2, a: "c", b: "d", width: 6, kind: "residential" },
    ] };
  const positions = curbPositions(data);
  assert(positions.every(Number.isFinite));
  assertClosedBands(positions, data);
  for (const x of [-128, 128]) {
    assert(positions.some((value, i) => i % 3 === 0 && Math.abs(value - x) < .000001),
      `stripes cross tile seam ${x}`);
  }
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, groundMap: { unique: data.edges },
  });
  const task = view.curbMarkings(true), tiles = [];
  let step;
  do {
    step = task.next();
    if (!step.done && step.value) tiles.push(step.value);
  } while (!step.done);
  assert(tiles.length > 1);
  assert.deepEqual(tiles.flatMap(tile => Array.from(tile)), Array.from(new Float32Array(positions)));
});

test("curb construction handles a Kowloon junction with near-coincident capsule intersections", () => {
  const data = { bounds: [6100, 745, 6140, 770],
    nodes: { a: [6120.51, 755.77], b: [6119.45, 757.98], c: [6118.98, 760.55], d: [6126.67, 757.63] },
    driving: { widths: {} }, edges: [
      { id: "a", way: 1, a: "a", b: "b", width: 3.2, kind: "service" },
      { id: "b", way: 1, a: "b", b: "c", width: 3.2, kind: "service" },
      { id: "c", way: 2, a: "d", b: "c", width: 3.2, kind: "service" },
    ] };
  const positions = curbPositions(data);
  assert(positions.length > 0);
  assert(positions.every(Number.isFinite));
  assertClosedBands(positions, data);
});

test("curb batches reuse transferred positions and one yellow material", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), { scene: new THREE.Scene(), resources: [] });
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]);
  view.addRoadTile({ yellow: positions });
  view.addRoadTile({ yellow: positions.slice() });
  const [first, second] = view.scene.children;
  assert.equal(first.geometry.getAttribute("position").array, positions);
  assert.equal(first.material, second.material);
  assert.deepEqual(first.userData.streetRanges.yellow, [0, 3]);
  assert.equal(first.material.color.getHexString(), new THREE.Color("#d3ac56").getHexString());
  for (const mesh of view.scene.children) mesh.geometry.dispose();
  first.material.dispose();
});

test("yellow bands are continuous away from ends across the packaged ground-road map", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.driving = { widths: { primary: 9, secondary: 9, residential: 6 } };
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  const positions = curbPositions(data);
  assert(positions.every(Number.isFinite));
  assertClosedBands(positions, data);
});

test("yellow bands follow slopes and exclude flyovers", () => {
  const data = { bounds: [-30, -30, 30, 30], nodes: { a: [0, 0], b: [10, 0] },
    driving: { widths: {} }, edges: [{ id: "slope", a: "a", b: "b", width: 10, kind: "residential" }],
    elevation: { node_heights: { a: 2, b: 6 } } };
  const positions = curbPositions(data);
  assertClosedBands(positions, data);
  for (let i = 0; i < positions.length; i += 3) {
    const expected = 2.12 + 4 * Math.max(0, Math.min(1, positions[i] / 10));
    assert(Math.abs(positions[i + 1] - expected) < 1e-9);
  }
  data.edges[0].bridge = "yes";
  assert.equal(curbPositions(data).length, 0);
});

test("yellow bands are narrow and close to both road edges", () => {
  const data = { bounds: [-30, -30, 30, 30], nodes: { a: [0, 0], b: [10, 0] },
    driving: { widths: {} }, edges: [{ id: "road", a: "a", b: "b", width: 10, kind: "residential" }] };
  const positions = curbPositions(data), sides = new Set();
  for (let i = 0; i < positions.length; i += 3)
    if (positions[i] > 2 && positions[i] < 8) sides.add(positions[i + 2].toFixed(3));
  for (const side of [-1, 1]) {
    const coordinates = [...sides].map(Number).filter(value => value * side > 0)
      .map(Math.abs).sort((a, b) => a - b);
    assert.equal(coordinates.length, 4, "each road side retains two yellow stripes");
    assert(coordinates[1] - coordinates[0] <= .060001, "inner stripe is at most 6 cm wide");
    assert(coordinates[3] - coordinates[2] <= .060001, "outer stripe is at most 6 cm wide");
    assert(5 - coordinates[0] <= .310001, "both stripes stay within 31 cm of the road edge");
    assert(5 - coordinates[3] >= .109999, "the outer stripe stays inside the road surface");
  }
});

test("mixed-width junction yellow bands have closed, rounded corner connections", () => {
  const data = { bounds: [-30, -30, 30, 30],
    nodes: { a: [-20, 0], b: [0, 0], c: [20, 0], d: [0, -20], e: [0, 20] },
    driving: { widths: {} },
    edges: [{ id: "wide", a: "a", b: "b", width: 9 }, { id: "narrow", a: "b", b: "c", width: 6 },
      { id: "cross", a: "d", b: "e", width: 6 }].map(edge => ({ ...edge, kind: "residential" })) };
  const positions = curbPositions(data);
  assertClosedBands(positions, data);
  const corner = [];
  for (let i = 0; i < positions.length; i += 3)
    if (positions[i] > -2.92 && positions[i] < -2 && positions[i + 2] > 3.5 && positions[i + 2] < 4.42)
      corner.push(Math.hypot(positions[i] + 3, positions[i + 2] - 4.5));
  assert(corner.length >= 12, "the turn has intermediate arc vertices");
  assert(corner.every(radius => radius <= .710001), "no sharp miter projects beyond the rounded band");
});

test("yellow corner connections stay above overlapping ground-road decks", () => {
  const data = { bounds: [-30, -30, 30, 30],
    nodes: { a: [-20, 0], b: [20, 0], c: [0, -20], d: [0, 20] },
    driving: { widths: {} },
    edges: [{ id: "low", a: "a", b: "b", width: 9 }, { id: "high", a: "c", b: "d", width: 6 }],
    elevation: { node_heights: { a: 0, b: 0, c: .3, d: .3 } } };
  const positions = curbPositions(data);
  for (let i = 0; i < positions.length; i += 3)
    if (Math.abs(positions[i]) <= 3 && Math.abs(positions[i + 2]) <= 20)
      assert(positions[i + 1] >= .42 - 1e-9, "the higher asphalt must not hide a joined yellow corner");
});

test("stream loads only nearby chunks with at most two simultaneous requests", async () => {
  const data = fixture(["0:0", "1:0", "2:0", "100:100"]);
  const releases = [], requests = [];
  const stream = new VisualStream(data, { fetcher: url => new Promise(resolve => {
    const [, x, y] = url.match(/\/(-?\d+)\/(-?\d+)$/);
    const key = `${x}:${y}`; requests.push(key); releases.push(() => resolve(response(key)));
  }) });
  stream.interest("player", [0, 0, 600, 100]);
  assert.equal(stream.pending.size, 2);
  while (releases.length) { releases.shift()(); await tick(); }
  assert.equal(stream.cache.size, 3);
  assert(!requests.includes("100:100"));
  assert.equal(data.backdrop.length, 3);
  stream.dispose();
});

test("camera chunk priorities exclude offscreen tiles and download visible tiles first", async () => {
  const data = fixture(["0:0", "1:0", "2:0", "3:0"]), requests = [], releases = [];
  const stream = new VisualStream(data, { fetcher: url => new Promise(resolve => {
    const key = `${url.split("/").at(-2)}:0`;
    requests.push(key); releases.push(() => resolve(response(key)));
  }) });
  stream.interest("player", {
    bounds: [0, 0, 1023, 255],
    priority: bounds => bounds[0] === 256 ? 0 : bounds[0] === 512 ? 1 : Infinity,
  }, 0);
  assert.deepEqual(requests, ["1:0", "2:0"]);
  assert.deepEqual([...stream.desired], ["1:0", "2:0"]);
  while (releases.length) { releases.shift()(); await tick(); }
  stream.dispose();
});

test("3D loading follows the fog-limited camera with a nearby reversing buffer", () => {
  const keys = [];
  for (let x = -5; x <= 5; x++) for (let y = -5; y <= 5; y++) keys.push(`${x}:${y}`);
  const stream = new VisualStream(fixture(keys), { fetcher: (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }) });
  const lens = new THREE.PerspectiveCamera(48, 1.8, .3, 5000);
  lens.position.set(-60, 40, 0); lens.lookAt(60, 0, 0);
  const view = Object.assign(Object.create(Map3DView.prototype), {
    lens, scene: { fog: { far: 210 } }, stream,
    updateBoundaries() {}, updateTransport() {},
  });
  try {
    view.updateVisualInterest({ x: 0, y: 0, speed: 160 / 3.6, heading: 0 }, 0);
    assert(stream.desired.has("0:0"), "taxi and foreground must stay loaded");
    assert(stream.desired.has("-1:0"), "nearby coverage must remain behind the taxi");
    assert(!stream.desired.has("2:0"), "a chunk beginning 512 m ahead must not be requested");
    assert(!stream.desired.has("-2:0"), "distant rear chunks must not be requested");
    assert(stream.desired.size <= 12, "wide 3D viewport must stay below the previous 16–25 chunk footprint");
    assert(Number.isFinite(view.visualRegion.priority([120, -10, 130, 10])));
    assert(!Number.isFinite(view.visualRegion.priority([500, -10, 510, 10])));
    lens.lookAt(-180, 0, 0);
    view.updateVisualInterest({ x: 0, y: 0, speed: -4, heading: 0 }, 300);
    assert(stream.desired.has("-2:0"), "turning the camera must request its new visible area");
    assert(!stream.desired.has("1:0"), "old forward-only area must stop receiving work");
  } finally {
    stream.dispose();
  }
});

test("camera loading keeps visible corners on narrow, wide and elevated views", () => {
  for (const [aspect, height] of [[.5, 40], [1.8, 40], [2.5, 40], [1.8, 300]]) {
    const lens = new THREE.PerspectiveCamera(48, aspect, .3, 5000);
    lens.position.set(-60, height, 0); lens.lookAt(60, height - 40, 0);
    lens.setViewOffset(1000, 700, 0, 100, 1000, 700); lens.updateMatrixWorld();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      lens, scene: { fog: { far: 210 } }, stream: { interest() {} },
      updateBoundaries() {}, updateTransport() {},
    });
    view.updateVisualInterest({ x: 0, y: 0, heading: 0, speed: 160 / 3.6 }, 0);
    for (const x of [-.95, 0, .95]) for (const y of [-.95, 0, .95]) {
      const point = new THREE.Vector3(x, y, -1).unproject(lens).sub(lens.position)
        .normalize().multiplyScalar(190).add(lens.position);
      assert(Number.isFinite(view.visualRegion.priority([point.x, point.z, point.x, point.z])),
        `visible corner excluded at aspect ${aspect}, height ${height}, corner ${x},${y}`);
    }
  }
});

test("3D boundaries do not build distant cached chunks outside current interest", () => {
  const requests = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    stream: { cache: new Map([["0:0", {}], ["4:0", {}]]), desired: new Set(["0:0"]) },
    boundaryChunks: new Map(), boundaryOutline: new THREE.Group(),
    boundaryWorker: { postMessage(message) { requests.push(message); } },
  });
  view.updateBoundaries();
  const first = requests[0];
  view.receiveBoundaryChunk({ ...first, positions: new Float32Array(), coverage: new Float32Array() });
  assert.equal(requests.length, 1, "cached offscreen roads must not construct outlines");
  let disposed = false;
  view.boundaryChunks.get("0:0").geometry.addEventListener("dispose", () => { disposed = true; });
  view.stream.desired = new Set();
  view.updateBoundaries();
  assert(disposed, "inactive boundary geometry must be disposed even while decoded data stays cached");
});

test("camera changes keep an unfinished city group when its geometry is still needed", () => {
  const shape = { id: 1, kind: "building", points: [[0, 0], [10, 0], [10, 10]] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    cityGroups: new Map(), cityQueue: [], buildings: [], scene: new THREE.Scene(),
    cityTask: { key: "0:0", shapes: [shape], signature: "1||",
      generator: { return() { throw new Error("still-needed geometry must not restart"); } } },
  });
  for (const ignored of view.prepareStreamedCity([shape], 0, 0, new Map())) {}
  assert.equal(view.cityQueue.length, 0, "the in-progress group must not be queued twice");
  assert(view.cityTask);
});

test("city updates resume useful work and build visible groups before nearby rear groups", () => {
  const building = (id, x) => ({ id, kind: "building", points: [[x, 0], [x + 10, 0], [x + 10, 10]] });
  const front = building(1, 120), rear = building(2, -80), distant = building(3, 500);
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [rear, distant, front] }, camera: { x: 0, y: 0 },
    cityGroups: new Map(), cityQueue: [], buildings: [], scene: new THREE.Scene(),
    visualRegion: { priority: ([left]) => left > 258 ? Infinity : left < 0 ? 2000 : 0 },
  });
  for (const ignored of view.prepareStreamedCity(view.data.backdrop, 0, 0, new Map())) {}
  assert.deepEqual(view.cityQueue.map(group => group.shapes[0].id), [1, 2]);
  view.visualRegion = null;
  view.stream = { revision: 1 };
  view.cityOverlapRevision = 1; view.cityLayerOverlaps = new Map();
  let steps = 0;
  const task = { key: "2:0", shapes: [front], signature: "1||", generator: {
    next() { steps++; return { done: false }; },
    return() { throw new Error("camera updates must not cancel unchanged in-progress geometry"); },
  } };
  view.cityTask = task;
  view.updateStreamedCity();
  assert(steps > 0);
  assert.equal(view.cityTask, task);
});

test("transport construction follows camera visibility without rebuilding for distant arrivals", () => {
  const front = { id: "front", point: [100, 0] }, distant = { id: "distant", point: [500, 0] };
  const builds = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { transport: [front, distant] },
    visualRegion: { priority: ([left]) => left < 200 ? 0 : Infinity },
    buildTransport(features) { builds.push(features); this.transportFeatures = features; },
  });
  view.updateTransport();
  assert.deepEqual(builds, [[front]]);
  view.data.transport = [front, distant, { id: "another", point: [600, 0] }];
  view.updateTransport();
  assert.equal(builds.length, 1);
  view.visualRegion.priority = ([left]) => left > 400 && left < 550 ? 0 : Infinity;
  view.updateTransport();
  assert.deepEqual(builds[1], [distant]);
});

test("city workers process camera-local shapes and reject results from an old camera region", () => {
  const front = { id: 1, kind: "building", points: [[100, 0], [110, 0], [110, 10]] };
  const distant = { id: 2, kind: "building", points: [[500, 0], [510, 0], [510, 10]] };
  const messages = [], data = { backdrop: [front, distant] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, stream: { revision: 1 }, cityWorker: { postMessage(message) { messages.push(message); } },
    cityGroups: new Map(), camera: { x: 0, y: 0 },
    groundMap: { spatialIndexes() { this.shapeIndex = new SpatialGrid(data.backdrop, shape => pointBounds(shape.points)); } },
    visualRegion: { key: "front", bounds: [0, -10, 200, 20], priority: () => 0 },
  });
  view.updateStreamedCity();
  assert.deepEqual(messages[0].backdrop, [front]);
  view.visualRegion = { key: "other", bounds: [450, -10, 550, 20], priority: () => 0 };
  view.receiveCityOverlaps({ revision: messages[0].revision, overlaps: [[1, []]] });
  assert.equal(view.cityLayerOverlaps, undefined);
  view.updateStreamedCity();
  assert.notEqual(messages[1].revision, messages[0].revision);
  assert.deepEqual(messages[1].backdrop, [distant]);
});

test("pending city workers preserve disjoint geometry work but cancel changed local dependencies", () => {
  for (const x of [500, 125]) {
    const building = (id, x) => ({ id, kind: "building", building: { height: 10 },
      points: [[x, 0], [x + 10, 0], [x + 10, 10]] });
    const front = building(1, 120), added = building(2, x);
    let steps = 0, cancelled = false;
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { backdrop: [front, added] }, stream: { revision: 2 },
      camera: { x: 0, y: 0 }, cityGroups: new Map(), cityQueue: [], buildings: [],
      cityWorker: { postMessage() {} },
      cityTask: { shapes: [front], backdrop: [front], generator: {
        next() { steps++; return { done: false }; }, return() { cancelled = true; },
      } },
    });
    view.updateStreamedCity(0, Infinity);
    assert.equal(cancelled, x === 125);
    assert.equal(steps > 0, x === 500);
  }
});

test("city construction does not start optional work after the shared deadline", () => {
  let steps = 0;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    stream: { revision: 1 }, cityTask: { generator: { next() { steps++; } } },
  });
  view.updateStreamedCity(0, 0);
  assert.equal(steps, 0);
});

test("render reserves city construction time while rain surface refreshes remain queued", () => {
  const previous = { performance: globalThis.performance, document: globalThis.document,
    innerWidth: globalThis.innerWidth, innerHeight: globalThis.innerHeight };
  let clock = 0;
  Object.assign(globalThis, { performance: { now: () => clock },
    document: { timeline: { currentTime: 0 } }, innerWidth: 1000, innerHeight: 700 });
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: {}, edges: new Map(), camera: {}, cameraDrag: true,
    ground: { material: {} }, terrainTiles: [], boundaryOutline: new THREE.Group(),
    directionLines: {}, taxi: new THREE.Group(), scene: { fog: {} },
    lens: new THREE.PerspectiveCamera(), zoom: 1, chaseDistanceScale: 1,
    cameraHeading: 0, orbitYaw: 0, orbitPitch: .5, cameraSmoothness: 0,
    updateCameraHeading() {}, updateSkids() {}, updateGroundDetail() {}, updateQueueTaxis() {},
    updateVisualInterest() {}, processStreamUpdates() {},
    updateRainFootprints(deadline) { while (clock < deadline) clock += .25; },
    updateStreamedCity(now, deadline) {
      assert(clock < deadline, "rain refreshes must not consume the entire building budget");
      throw new Error("reached city construction");
    },
  });
  try {
    assert.throws(() => view.render({ x: 0, y: 0, heading: 0 }, null, "en", null), /reached city construction/);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("city overlap requests omit source-model arrays, cover and facade facilities", () => {
  const ordinary = { id: 1, kind: "building", points: [[0, 0], [10, 0], [10, 10]],
    building: { height: 10 }, facilities: Array(1000).fill({ name: "shop" }) };
  const messages = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [ordinary, { ...ordinary, id: 2, building: { height: 10,
      model: { positions: Array(10000).fill(0), indices: Array(10000).fill(0) } } },
    { ...ordinary, id: 3, kind: "roof" }, { ...ordinary, id: 4, model_replaced: true },
    { ...ordinary, id: 5, building: { height: 10, min_height: 5 } }] },
    stream: { revision: 1 }, camera: { x: 0, y: 0 }, cityGroups: new Map(),
    cityWorker: { postMessage(message) { messages.push(message); } },
  });
  view.updateStreamedCity(0, Infinity);
  assert.equal(messages[0].backdrop.length, 1);
  assert.equal(messages[0].backdrop[0].id, ordinary.id);
  assert.equal(Object.hasOwn(messages[0].backdrop[0], "facilities"), false);
  assert(JSON.stringify(messages[0]).length < 500);
});

test("city group replacements keep existing meshes visible until new geometry is finished", () => {
  const shape = { id: 1, kind: "building", points: [[0, 0], [10, 0], [10, 10]] };
  const old = new THREE.Mesh(new THREE.BufferGeometry()), replacement = new THREE.Mesh(new THREE.BufferGeometry());
  let disposed = false;
  old.geometry.addEventListener("dispose", () => { disposed = true; });
  const scene = new THREE.Scene();
  scene.add(old);
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [shape] }, stream: { revision: 1 }, scene, camera: { x: 0, y: 0 },
    cityGroups: new Map([["0:0", { signature: "old", meshes: [old], count: 1 }]]),
    cityQueue: [], buildings: [old], cityLayerOverlaps: new Map(), cityOverlapRevision: 1,
    cityGeometry: function* () { for (let step = 0; step < 16; step++) yield; scene.add(replacement); return [replacement]; },
  });
  view.updateStreamedCity(0, Infinity);
  assert.equal(disposed, false);
  assert.equal(old.parent, scene);
  for (let frame = 1; frame < 5; frame++) view.updateStreamedCity(frame * 33, Infinity);
  assert.equal(disposed, true);
  assert.equal(old.parent, null);
  assert.deepEqual(view.buildings, [replacement]);
  replacement.geometry.dispose();
});

test("160 km/h city travel prepares buildings before visibility at 30 and 60 FPS despite camera changes", () => {
  for (const rate of [30, 60]) {
    const shape = { id: 1, kind: "building", points: [[300, 0], [310, 0], [310, 10]],
      building: { height: 18 } };
    const lens = new THREE.PerspectiveCamera(48, 1.8, .3, 5000);
    const replies = [];
    let now = -2, builds = 0, checked = 0;
    const data = { backdrop: [shape] };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data, lens, scene: new THREE.Scene(), camera: { x: 0, y: 0 },
      stream: { revision: 1, interest() {} }, cityGroups: new Map(), cityQueue: [], buildings: [],
      groundMap: { spatialIndexes() { this.shapeIndex = new SpatialGrid(data.backdrop, item => pointBounds(item.points)); } },
      cityWorker: { postMessage(message) { replies.push({ at: now + .85, message }); } },
      updateBoundaries() {}, updateTransport() {},
      cityGeometry: function* () { builds++; for (let step = 0; step < 16; step++) yield; return []; },
    });
    view.scene.fog = { far: 210 };
    for (let frame = -rate * 2; frame < rate * 8; frame++) {
      now = frame / rate;
      const car = { x: Math.max(0, now) * 160 / 3.6, y: 0, heading: 0, speed: now < 0 ? 0 : 160 / 3.6 };
      view.camera.x = car.x;
      lens.position.set(car.x - 43, 24, 0); lens.lookAt(car.x + 6, 0, 0);
      view.updateVisualInterest(car, now * 1000);
      while (replies[0]?.at <= now) {
        const { message } = replies.shift();
        view.receiveCityOverlaps({ revision: message.revision, overlaps: [] }, now * 1000);
      }
      view.updateStreamedCity(now * 1000);
      if (car.x >= 200 && car.x < 300) {
        checked++;
        assert(view.cityGroups.has("5:0"), `building 100 m ahead must be ready at ${rate} FPS`);
      }
      if (now >= 1 && view.visualRegion.priority(pointBounds(shape.points)) < 1000)
        assert(view.cityGroups.has("5:0"), `building must be finished before entering visibility at ${rate} FPS`);
    }
    assert(checked > 0);
    assert.equal(builds, 1, "camera-only changes must not restart the same building");
  }
});

test("large source-building geometry yields before appending the whole model", () => {
  const positions = [], indices = [];
  for (let i = 0; i < 2048; i++) {
    positions.push(i, 0, 0, i, 1, 0, i + .5, 0, 0);
    indices.push(i * 3, i * 3 + 1, i * 3 + 2);
  }
  const shape = { id: 1, kind: "building", points: [[0, 0], [2048, 0], [2048, 1]],
    building: { height: 10, base: 0, model: { positions, indices } } };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: {}, scene: new THREE.Scene(), groundMap: { spatialIndexes() {}, roadIndex: { query: () => [] } },
  });
  const task = view.cityGeometry([shape], new Map());
  let yields = 0;
  try {
    while (!task.next().done) { if (++yields >= 4) break; }
    assert(yields >= 4, "a large model must be processed in several bounded slices");
  } finally {
    task.return();
  }
});

test("resident chunks are bounded and revisiting cached regions avoids downloads", async () => {
  const keys = Array.from({ length: 100 }, (_, x) => `${x}:0`);
  const data = fixture(keys), requests = [];
  const stream = new VisualStream(data, { fetcher: async url => {
    const [, x, y] = url.match(/\/(-?\d+)\/(-?\d+)$/);
    requests.push(`${x}:${y}`); return response(`${x}:${y}`);
  } });
  for (let x = 0; x < 100; x++) {
    stream.interest("player", [x * 256 + 1, 1, x * 256 + 2, 2], performance.now() + x * 300);
    await tick();
  }
  assert.equal(stream.cache.size, VISUAL_CHUNK_CACHE_LIMIT);
  assert.equal(data.backdrop.length, VISUAL_CHUNK_CACHE_LIMIT);
  const count = requests.length;
  stream.interest("player", [99 * 256 + 1, 1, 99 * 256 + 2, 2], performance.now() + 31000);
  await tick();
  assert.equal(requests.length, count);
  stream.dispose();
});

test("stale aborted downloads cannot replace the active region", async () => {
  const data = fixture(["0:0", "10:0"]);
  const releases = new Map();
  const stream = new VisualStream(data, { fetcher: url => new Promise(resolve => {
    const [, x, y] = url.match(/\/(-?\d+)\/(-?\d+)$/);
    releases.set(`${x}:${y}`, () => resolve(response(`${x}:${y}`)));
  }) });
  stream.interest("player", [1, 1, 2, 2], 0);
  stream.interest("player", [2561, 1, 2562, 2], 300);
  releases.get("0:0")(); await tick();
  releases.get("10:0")(); await tick();
  assert.deepEqual([...stream.cache.keys()], ["10:0"]);
  stream.dispose();
});

test("failed chunks surface errors, back off, and recover without changing gameplay", async () => {
  const data = fixture(["0:0"]), errors = [];
  data.nodes = { road: [1, 2] };
  const nodes = data.nodes;
  let failing = true, recovered = false;
  const stream = new VisualStream(data, {
    fetcher: async () => failing ? { ok: false, status: 503 } : response("0:0"),
    onError: error => errors.push(error.message), onRecovery: () => { recovered = true; },
  });
  stream.interest("player", [1, 1, 2, 2]); await tick();
  assert.equal(errors.length, 1);
  assert.equal(stream.cache.size, 0);
  assert.equal(data.nodes, nodes);
  failing = false;
  stream.failures.set("0:0", 0);
  stream.pump(); await tick();
  assert(recovered);
  assert.equal(stream.cache.size, 1);
  stream.dispose();
});

test("overlapping visual chunks deduplicate shapes and reject mixed dataset revisions", async () => {
  const data = fixture(["0:0", "1:0"]), errors = [];
  const stream = new VisualStream(data, {
    fetcher: async () => response("0:0"), onError: error => errors.push(error.message),
  });
  stream.interest("player", [1, 1, 300, 2]); await tick();
  assert.equal(errors.length, 1);
  assert.equal(stream.cache.size, 1);
  stream.failures.set("1:0", 0);
  stream.fetcher = async () => ({ ok: true, json: async () => ({
    version: "v1", key: "1:0", backdrop: [...(await response("0:0").json()).backdrop,
      { id: 21, kind: "roof", points: [[0, 0], [1, 0], [0, 1]] }],
  }) });
  stream.pump(); await tick();
  assert.equal(stream.cache.size, 2);
  assert.deepEqual(data.backdrop.map(shape => shape.kind), ["building", "roof"]);
  stream.dispose();
});

test("stream updates do not rescan unchanged cached chunks", async () => {
  const data = fixture(["0:0", "1:0"]);
  const first = await response("0:0").json();
  let iterations = 0;
  first.backdrop[Symbol.iterator] = function () {
    iterations++;
    return Array.prototype[Symbol.iterator].call(this);
  };
  const stream = new VisualStream(data, {
    fetcher: async url => url.endsWith("/0/0")
      ? { ok: true, json: async () => first } : response("1:0"),
  });
  stream.interest("player", [1, 1, 2, 2], 0);
  await tick();
  iterations = 0;
  stream.interest("player", [257, 1, 258, 2], 300);
  await tick();
  assert.equal(iterations, 0);
  assert.deepEqual(data.backdrop.map(shape => shape.id), [0, 10000]);
  stream.dispose();
});

test("streamed overlapping shapes follow cache order and survive eviction", async () => {
  const keys = Array.from({ length: 67 }, (_, x) => `${x}:0`);
  const data = fixture(keys);
  const shape = source => ({ id: -1, kind: "building", source, points: [[0, 0], [1, 0], [0, 1]] });
  const stream = new VisualStream(data, { fetcher: async url => {
    const [, x, y] = url.match(/\/(-?\d+)\/(-?\d+)$/);
    const chunk = await response(`${x}:${y}`).json();
    if (Number(x) < 2) chunk.backdrop.push(shape(Number(x)));
    return { ok: true, json: async () => chunk };
  } });
  for (const [x, now] of [[0, 0], [1, 300], [0, 600], [2, 900]]) {
    stream.interest("player", [x * 256 + 1, 1, x * 256 + 2, 2], now);
    await tick();
  }
  assert.equal(data.backdrop.find(item => item.id === -1).source, 0);
  for (let x = 3; x < 67; x++) {
    stream.interest("player", [x * 256 + 1, 1, x * 256 + 2, 2], 900 + (x - 2) * 300);
    await tick();
    const shared = data.backdrop.find(item => item.id === -1);
    if (x === 64) assert.equal(shared.source, 0);
    if (x === 65) assert.equal(shared, undefined);
  }
  assert.equal(stream.cache.size, VISUAL_CHUNK_CACHE_LIMIT);
  stream.dispose();
});

test("progressive building groups preserve streamed elevation and dispose distant geometry", () => {
  const view = Object.create(Map3DView.prototype);
  view.data = { driving: { widths: { service: 2 } }, backdrop: [{ id: 7, kind: "building",
    points: [[0, 0], [10, 0], [10, 10], [0, 10]],
    building: { height: 30, base: 12, osm_way: 102411832 } }] };
  view.stream = { revision: 1 };
  view.camera = { x: 0, y: 0 };
  view.nodes = { a: [-5, -2], b: [15, -2] };
  view.groundMap = { roadIndex: { query: () => [{ a: "a", b: "b", kind: "service", layer: "0", tunnel: "no" }] } };
  view.scene = new THREE.Scene();
  view.cityMaterial = new THREE.MeshBasicMaterial();
  view.landmarkMaterial = new THREE.MeshBasicMaterial();
  view.advertMaterial = new THREE.MeshBasicMaterial();
  view.cityGroups = new Map();
  view.cityQueue = [];
  view.buildings = [];
  for (let i = 0; i < 10; i++) view.updateStreamedCity();
  assert.equal(view.buildingCount, 1);
  const geometry = view.buildings[0].geometry;
  geometry.computeBoundingBox();
  assert(Math.abs(geometry.boundingBox.min.y - 12.05) < .001);
  assert(Math.abs(geometry.boundingBox.max.y - 42.05) < .001);
  const advertisement = view.buildings.find(mesh => mesh.name === "city-advertisements").geometry;
  let disposed = false, advertDisposed = false;
  geometry.addEventListener("dispose", () => { disposed = true; });
  advertisement.addEventListener("dispose", () => { advertDisposed = true; });
  view.camera.x = 10000;
  view.updateStreamedCity();
  assert.equal(view.buildingCount, 0);
  assert.equal(view.buildings.length, 0);
  assert(disposed);
  assert(advertDisposed);
  view.cityMaterial.dispose();
  view.landmarkMaterial.dispose();
  view.advertMaterial.dispose();
});

test("source models use their triangles, not extrusions of their streaming rectangles", () => {
  const model = { positions: [0, 7, 0, 0, 13, 0, 10, 7, 0], indices: [0, 1, 2] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: {}, scene: new THREE.Scene(), cityMaterial: new THREE.MeshBasicMaterial(),
    landmarkMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([
    { kind: "building", model_replaced: true, points: [[0, 0], [40, 0], [40, 40]] },
    { kind: "building", points: [[0, 0], [40, 0], [40, 40]],
      building: { model, base: 7, height: 6, min_height: 0 } },
  ]);
  let next;
  do { next = task.next(); } while (!next.done);
  assert.equal(next.value.length, 1);
  const geometry = next.value[0].geometry;
  assert.equal(geometry.getAttribute("position").count, 3);
  assert.deepEqual([...geometry.getAttribute("position").array], model.positions);
  assert([...geometry.getAttribute("normal").array].every(Number.isFinite));
  assert.equal(geometry.getAttribute("uv").count, 3);
  geometry.dispose();
  view.cityMaterial.dispose();
  view.landmarkMaterial.dispose();
});

test("the official podium supports the roundabout while source geometry clears ground roads and the park", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  const packageData = JSON.parse(readFileSync(new URL("../data/building-models.json", import.meta.url)));
  const meshes = packageData.features.map(feature => {
    const { positions, indices } = feature.building.model;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    mesh.updateMatrixWorld();
    mesh.name = feature.building.model_id;
    return mesh;
  });
  try {
    const podium = meshes.find(mesh => mesh.name.endsWith("R0_721"));
    for (const edge of data.edges.filter(edge => edge.way === 114389325)) {
      const a = data.nodes[edge.a], b = data.nodes[edge.b];
      for (let t = 0; t <= 1; t += .05) {
        const point = { x: a[0] + t * (b[0] - a[0]), y: a[1] + t * (b[1] - a[1]) };
        const height = surfacePose({ nodes: data.nodes, elevation: data.elevation }, edge, point, 0).height;
        const hits = new THREE.Raycaster(new THREE.Vector3(point.x, height + 3, point.y),
          new THREE.Vector3(0, -1, 0), 0, 4).intersectObject(podium);
        assert(hits.length, `missing source surface below ${edge.id}`);
      }
    }
    const platform = meshes.find(mesh => mesh.name.endsWith("R0_742"));
    for (const feature of packageData.features.filter(f =>
      ["R0_739", "R0_740", "R0_741", "R0_758", "R0_759"].some(id => f.building.model_id.endsWith(id)))) {
      const point = feature.points.reduce((sum, p) => [sum[0] + p[0] / 4, sum[1] + p[1] / 4], [0, 0]);
      const base = feature.building.tower_base ?? feature.building.base;
      const hits = new THREE.Raycaster(new THREE.Vector3(point[0], base + .1, point[1]),
        new THREE.Vector3(0, -1, 0), 0, .2).intersectObject(platform);
      assert(hits.length, `${feature.building.model_id} must retain its filled platform at the tower base`);
      assert(Math.abs(hits[0].point.y - base) < .02);
    }
    const tower = meshes.find(mesh => mesh.name.endsWith("R0_751"));
    const foundation = new THREE.Raycaster(new THREE.Vector3(-780, 15.5, -312.7867),
      new THREE.Vector3(1, 0, 0), 0, 70).intersectObject(tower);
    assert(foundation.length, "the unsupported Central Park tower base must have a filled foundation");
    const ray = new THREE.Raycaster(new THREE.Vector3(-680, 30, -120), new THREE.Vector3(0, -1, 0), 0, 30);
    assert.equal(ray.intersectObjects(meshes).length, 0, "source geometry must not duplicate the elevated park");
    const widths = JSON.parse(readFileSync(new URL("../data/road-widths.json", import.meta.url))).values;
    let checked = 0;
    for (const edge of data.edges.filter(edge => Number(edge.layer) === 0 && ["", "no", "0"].includes(edge.bridge))) {
      const a = data.nodes[edge.a], b = data.nodes[edge.b];
      const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
      if (x < -872 || x > -577 || y < -412 || y > -73) continue;
      const key = [edge.way, ...[edge.a, edge.b].sort()].join(":");
      const height = surfacePose({ nodes: data.nodes, elevation: data.elevation }, edge, { x, y }, 0).height;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (const offset of [-.45, 0, .45]) {
        const distance = widths[key].width * offset;
        ray.ray.origin.set(x - (b[1] - a[1]) / length * distance,
          height + 5.1, y + (b[0] - a[0]) / length * distance);
        ray.far = 4.9;
        assert.equal(ray.intersectObjects(meshes).length, 0, `source geometry blocks ground road ${edge.id}`);
      }
      checked++;
    }
    assert(checked > 10);
  } finally {
    for (const mesh of meshes) { mesh.geometry.dispose(); mesh.material.dispose(); }
  }
});

test("invalid streamed source geometry surfaces an error before entering the chunk cache", async () => {
  for (const model of [null, { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 3] },
    { positions: [NaN, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }]) {
    const data = fixture(["0:0"]), errors = [];
    const stream = new VisualStream(data, {
      fetcher: async () => ({ ok: true, json: async () => {
        const chunk = await response("0:0").json();
        chunk.backdrop[0].building = { model };
        return chunk;
      } }), onError: error => errors.push(error.message),
    });
    stream.interest("player", [1, 1, 2, 2]);
    await tick();
    assert.equal(stream.cache.size, 0);
    assert.equal(errors.length, 1);
    stream.dispose();
  }
});

test("ordinary building foundations follow lowered road terrain without filling mapped stilt clearance", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", layer: "0", tunnel: "no", bridge: "no" };
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40, 2, 2));
  ground.geometry.rotateX(-Math.PI / 2);
  for (const minHeight of [0, 3]) {
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: { widths: { service: 4 } } }, nodes: { a: [-100, -6], b: [100, -6] },
      elevation: { buildings: [], node_heights: { a: 5, b: 5 },
        terrain: { origin: [-20, -20], spacing: 40, width: 2, height: 2, values: [8, 8, 8, 8] } },
      groundMap: { roadIndex: { query: () => [edge] } }, ground, scene: new THREE.Scene(),
      cityMaterial: new THREE.MeshBasicMaterial(), landmarkMaterial: new THREE.MeshBasicMaterial(),
      advertMaterial: new THREE.MeshBasicMaterial(),
    });
    const terrain = ground.geometry.getAttribute("position");
    for (let i = 0; i < terrain.count; i++)
      terrain.setY(i, view.groundSurfaceHeight(terrain.getX(i), terrain.getZ(i), [edge]));
    const task = view.cityGeometry([{ kind: "building", points: [[0, 0], [10, 0], [10, 10], [0, 10]],
      building: { base: 8, height: 10, min_height: minHeight } }]);
    let next;
    do { next = task.next(); } while (!next.done);
    const mesh = next.value.find(m => m.name === "building-block");
    assert(Math.abs(mesh.geometry.boundingBox.min.y - (minHeight ? 11.05 : 4.83)) < .001);
    assert(Math.abs(mesh.geometry.boundingBox.max.y - 18.05) < .001);
    next.value.forEach(m => m.geometry.dispose());
    [view.cityMaterial, view.landmarkMaterial, view.advertMaterial].forEach(m => m.dispose());
  }
  ground.geometry.dispose();
  ground.material.dispose();
});

test("elevated buildings and parks leave clearance below their surfaces", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", layer: "0", tunnel: "building_passage" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: { service: 4 } } },
    nodes: { a: [0, 10], b: [20, 10] },
    elevation: { buildings: [], node_heights: { a: 3, b: 7 } },
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial(), landmarkMaterial: new THREE.MeshBasicMaterial(),
    advertMaterial: new THREE.MeshBasicMaterial(), parkMaterial: new THREE.MeshBasicMaterial(),
  });
  const points = [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]];
  const task = view.cityGeometry([
    { kind: "building", points, building: { base: 2, height: 18, min_height: 7 } },
    { kind: "park", points, layer: "2" },
  ]);
  let next;
  do { next = task.next(); } while (!next.done);
  const building = next.value.find(mesh => mesh.name === "building-block");
  const park = next.value.find(mesh => mesh.name === "elevated-park");
  assert(building && park);
  building.geometry.computeBoundingBox();
  park.geometry.computeBoundingBox();
  assert(Math.abs(building.geometry.boundingBox.min.y - 9.05) < .001);
  assert(Math.abs(building.geometry.boundingBox.max.y - 20.05) < .001);
  assert(park.geometry.boundingBox.min.y >= 12.199);
  for (const mesh of next.value) mesh.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial, view.parkMaterial]) material.dispose();
});

test("open tunnel portals remain visible above the interpolated terrain", () => {
  const edge = { id: "portal", a: "a", b: "b", kind: "service", layer: "-1", tunnel: "yes", width: 4 };
  const elevation = { node_heights: { a: 40, b: 39 }, road_profiles: {}, road_junctions: {},
    tunnel_open_ranges: { portal: [[0, .8]] },
    terrain: { origin: [-20, -20], spacing: 10, width: 6, height: 5, values: Array(30).fill(53) } };
  const nodes = { a: [0, 0], b: [10, 0] }, data = { nodes, elevation, driving: { widths: {} } };
  const geometry = new THREE.PlaneGeometry(50, 40, 5, 4);
  geometry.rotateX(-Math.PI / 2);
  const ground = { geometry, position: new THREE.Vector3(5, 0, 0) };
  const view = Object.assign(Object.create(Map3DView.prototype), { data, nodes, elevation, ground });
  const positions = geometry.getAttribute("position");
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i) + ground.position.x, y = positions.getZ(i) + ground.position.z;
    positions.setY(i, view.groundSurfaceHeight(x, y, [edge]));
  }
  for (const x of [0, 2, 4, 6, 8]) {
    assert(view.renderedGroundHeight(x, 0) < surfacePose(view, edge, { x, y: 0 }, 0).height,
      `portal road is buried at ${x} m`);
  }
  assert.equal(view.groundSurfaceHeight(30, 20, [edge]), 53);
  delete elevation.tunnel_open_ranges.portal;
  assert.equal(view.groundSurfaceHeight(5, 0, [edge]), 53);
  geometry.dispose();
});

test("connected tunnel approaches clear terrain across the road without opening the whole tunnel", () => {
  const edges = [
    { id: "street", a: "a", b: "b", kind: "service", layer: "0", width: 8 },
    { id: "entrance", a: "b", b: "c", kind: "service", layer: "-1", tunnel: "yes", width: 8 },
    { id: "inside", a: "c", b: "d", kind: "service", layer: "-1", tunnel: "yes", width: 8 },
  ];
  const nodes = { a: [-40, 0], b: [0, 0], c: [15, 15], d: [100, 100] };
  const elevation = { node_heights: { a: 0, b: 0, c: 0, d: 0 },
    terrain: { origin: [-50, -50], spacing: 10, width: 21, height: 21, values: Array(441).fill(20) } };
  const geometry = new THREE.PlaneGeometry(200, 200, 20, 20);
  geometry.rotateX(-Math.PI / 2);
  const ground = { geometry, position: new THREE.Vector3(50, 0, 50) };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} } }, nodes, elevation, ground,
  });
  view.prepareTunnelTerrainOpenings(edges);
  const positions = geometry.getAttribute("position");
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i) + ground.position.x, y = positions.getZ(i) + ground.position.z;
    positions.setY(i, view.groundSurfaceHeight(x, y, edges));
  }
  for (const distance of [0, 5, 15, 25]) for (const side of [-3.9, 0, 3.9]) {
    const x = (distance - side) / Math.SQRT2, y = (distance + side) / Math.SQRT2;
    assert(view.renderedGroundHeight(x, y) < 0, `terrain blocks the approach at ${distance}, ${side}`);
  }
  assert.equal(view.groundSurfaceHeight(80, 80, edges), 20, "deep tunnel terrain remains intact");
  assert.equal(view.groundSurfaceHeight(0, 50, edges), 20, "unrelated terrain remains intact");
  geometry.dispose();
});

test("map-edge gates use mapped road ends and stay visible when closures change", () => {
  const nodes = { a: [0, 0], b: [20, 0], c: [40, 0] };
  const edges = [{ id: "inside", a: "a", b: "b", way: 1, width: 8 },
    { id: "closed", a: "b", b: "c", way: 2, width: 8 }];
  const data = { nodes, edges, driving: { widths: {} }, boundary_ends: [{ edge: "inside", node: "a" }] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes, edges: new Map(edges.map(edge => [edge.id, edge])),
    groundMap: Object.assign(Object.create(MapView.prototype), { unique: edges }),
    scene: new THREE.Scene(), overlays: new THREE.Group(),
  });
  const state = { closed: ["2:b:c"], traffic: {}, route: null, phase: "available" };
  view.updateOverlays(state, null, null);
  const boundary = view.overlayLayers.get("map-boundary"), closed = view.overlayLayers.get("closed");
  assert(boundary && closed);
  assert.equal(boundary.mesh.parent, view.scene);
  assert.equal(closed.mesh.parent, view.scene);
  assert.equal(boundary.mesh.material.depthTest, true);
  assert.equal(closed.mesh.material.depthTest, true);
  const position = boundary.mesh.geometry.getAttribute("position");
  assert(Array.from({ length: position.count }, (_, i) => position.getX(i)).every(x => x === 0));
  view.updateOverlays({ ...state, closed: [] }, null, null);
  assert.equal(view.overlayLayers.get("map-boundary"), boundary);
  assert(!view.overlayLayers.has("closed"));
  boundary.mesh.geometry.dispose();
  boundary.mesh.material.dispose();
});

test("3D route and exit changes reuse closed and traffic road selections", () => {
  const unique = [
    { id: "closed", way: 1, a: "a", b: "b" },
    { id: "busy", way: 2, a: "b", b: "c" },
    { id: "free", way: 3, a: "c", b: "d" },
  ];
  const edges = new Map([...unique, { ...unique[0], id: "reverse", a: "b", b: "a" }]
    .map(edge => [edge.id, edge]));
  let scans = 0;
  edges.values = function () { scans++; return Map.prototype.values.call(this); };
  unique.filter = function (predicate) { scans++; return Array.prototype.filter.call(this, predicate); };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: {}, edges, groundMap: Object.assign(Object.create(MapView.prototype), { unique }),
    scene: new THREE.Scene(), overlays: new THREE.Group(),
    closureGeometry: () => new THREE.BufferGeometry(),
    trafficGeometry: () => new THREE.BufferGeometry(),
    ribbonGeometry: () => new THREE.BufferGeometry(),
    trafficMaterial: () => new THREE.MeshBasicMaterial(),
  });
  const state = { closed: [1], traffic: { 1: .5, 2: .5 }, route: ["busy", "free"], phase: "pickup" };
  try {
    view.updateOverlays(state, null, null);
    const initialScans = scans;
    assert(initialScans > 0);
    assert.deepEqual(view.overlayLayers.get("closed").ids, ["closed"]);
    assert.deepEqual(view.overlayLayers.get("traffic").ids, ["busy"]);
    view.updateOverlays({ ...state, route: ["free"], phase: "dropoff", selected_exit: "free" },
      { exits: [{ edge: unique[2], path: { edges: [unique[2]] } }] }, null);
    assert.equal(scans, initialScans, "route/exit changes must not scan the full road collection");
    assert.deepEqual(view.overlayLayers.get("selected").ids, ["free"]);
    view.updateOverlays({ ...state, closed: ["2:b:c"], traffic: { 2: .5, 3: .5 } }, null, null);
    assert.deepEqual(view.overlayLayers.get("closed").ids, ["busy"]);
    assert.deepEqual(view.overlayLayers.get("traffic").ids, ["free"]);
  } finally {
    for (const { mesh } of view.overlayLayers.values()) {
      mesh.geometry.dispose(); mesh.material.dispose();
    }
  }
});

function detailFixture() {
  const messages = [], uploads = [];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    elevation: {}, detailSize: 256, detailScale: 14, stream: { revision: 1 },
    data: { backdrop: [] }, terrainDetailEnabled: { value: 1 },
    groundDetail: { position: new THREE.Vector3(), material: {} },
    detailMap: { backdropBounds: [-128, -128, 128, 128],
      spatialIndexes() { this.shapeIndex = new SpatialGrid(view.data.backdrop, shape => pointBounds(shape.points)); } },
    detailWorker: { postMessage(message) { messages.push(message); } },
    uploadGroundDetail() { uploads.push(this.detailUpload); },
  });
  return { view, messages, uploads };
}

test("terrain worker updates carry only the requested tile's current footprint snapshot", () => {
  const { view, messages } = detailFixture();
  const near = { id: 1, points: [[10, 0], [20, 0], [20, 10]] };
  view.data.backdrop = [near, { id: 2, points: [[1000, 0], [1010, 0], [1010, 10]] }];
  view.stream.revision = 3;
  view.updateGroundDetail({ x: 0, y: 0, speed: 0 });
  assert.deepEqual(messages[0].backdrop, [near]);
  assert.equal(messages[0].revision, 3);
  assert.equal(messages[0].backdrop, view.pendingDetail.shapes);
});

test("terrain detail predicts high-speed and reverse travel without increasing resolution", () => {
  for (const [speed, slip, expected] of [[44.44, 0, [64, 0]], [-44.44, 0, [-64, 0]],
    [44.44, Math.PI / 2, [0, 64]]]) {
    const { view, messages } = detailFixture();
    view.updateGroundDetail({ x: 0, y: 0, heading: 0, speed, slip });
    assert.deepEqual(messages.map(({ x, y }) => [x, y]), [expected]);
    assert.equal(view.detailSize * view.detailScale, 3584);
  }
});

test("terrain upload survives distant chunk revisions but rejects obsolete local detail", () => {
  const { view, messages, uploads } = detailFixture();
  const shape = { id: 1, points: [[0, 0], [10, 0], [10, 10]] };
  view.data.backdrop = [shape];
  const upload = { x: 0, y: 0, revision: 1, checkedRevision: 1, shapes: [shape] };
  view.detailUpload = upload;
  view.stream.revision = 2;
  view.data.backdrop = [shape, { id: 2, points: [[1000, 1000], [1010, 1010]] }];
  view.updateGroundDetail({ x: 0, y: 0, heading: 0, speed: 0 });
  assert.deepEqual(uploads, [upload], "unrelated chunk arrivals must not restart the upload");
  view.data.backdrop = [{ ...shape, kind: "park" }, view.data.backdrop[1]];
  view.stream.revision++;
  view.updateGroundDetail({ x: 0, y: 0, heading: 0, speed: 0 });
  assert.equal(view.detailUpload, null);
  assert.equal(uploads.length, 1, "changed local features must not upload stale pixels");
  assert.equal(messages.length, 1);
});

test("terrain discards outrun tiles and keeps useful ready tiles across distant revisions", () => {
  const { view, messages, uploads } = detailFixture();
  view.detailUpload = { x: -256, y: 0, checkedRevision: 1, shapes: [] };
  view.updateGroundDetail({ x: 0, y: 0, speed: 44.44, heading: 0 });
  assert.equal(uploads.length, 0);
  assert.deepEqual(messages.map(({ x, y }) => [x, y]), [[64, 0]]);
  view.detailPending = false;
  view.pendingDetail = null;
  view.readyDetail = { x: 64, y: 0, revision: 1, checkedRevision: 1, shapes: [],
    image: { width: 3584, height: 3584, data: new Uint8Array() }, mipmaps: [] };
  view.stream.revision = 3;
  view.updateGroundDetail({ x: 0, y: 0, speed: 44.44, heading: 0 });
  assert.equal(uploads.length, 1, "a locally unchanged ready tile remains usable");
});

test("terrain detail predicts from worker completion rather than time spent waiting in an overview", () => {
  const { view, messages } = detailFixture();
  const car = { x: 1000, y: 0, heading: 0, speed: 160 / 3.6 };
  view.lens = new THREE.PerspectiveCamera();
  view.lens.position.set(car.x - 43, 24, 0);
  view.lens.lookAt(car.x + 6, 0, 0);
  view.scene = { fog: { far: 210 } };
  view.readyDetail = { x: 0, y: 0, checkedRevision: 1, shapes: [],
    requestedAt: 0, receivedAt: 170 };
  view.updateGroundDetail(car, 5000);
  assert(Math.abs(messages[0].x - car.x) <= 112
    && Math.abs(messages[0].x - car.x - 100) <= 112,
    "waiting to consume a ready reply must not send detail requests beyond the visible road");
});

test("forward terrain uploads remain useful until arrival but are discarded if the taxi stops short", () => {
  const { view, uploads } = detailFixture();
  const tile = { x: 144, y: 0, levels: [{ width: 3584, height: 3584 }],
    level: 0, row: 0, checkedRevision: 1, shapes: [] };
  view.detailUpload = tile;
  view.updateGroundDetail({ x: 0, y: 0, heading: 0, speed: 160 / 3.6 }, 0);
  assert.deepEqual(uploads, [tile], "an inactive texture can finish before the taxi enters its footprint");
  view.updateGroundDetail({ x: 0, y: 0, heading: 0, speed: 0 }, 33);
  assert.equal(view.detailUpload, null, "a texture that will miss the stopped taxi must not replace its detail");
});

test("initial terrain detail covers the forward view before the camera is positioned", () => {
  const { view } = detailFixture();
  view.lens = new THREE.PerspectiveCamera();
  view.scene = { fog: { far: 210 } };
  view.cameraReady = false;
  view.detailMap.backdropBounds = null;
  view.refreshGroundDetail = (x, y) => {
    view.groundDetail.position.set(x, .02, y);
    view.detailMap.backdropBounds = [x - 128, y - 128, x + 128, y + 128];
  };
  view.updateGroundDetail({ x: 1000, y: 2000, heading: 0, speed: 0 }, 0);
  assert(view.installedDetail.x - 112 <= 1000 && view.installedDetail.x + 112 >= 1100
    && Math.abs(view.installedDetail.y - 2000) <= 112,
    "the initial sharp texture must cover both the taxi and the visible road ahead");
});

test("160 km/h terrain stays sharp ahead at 30 and 60 FPS with bounded complete mip uploads", () => {
  for (const rate of [30, 60]) {
    const { view, messages } = detailFixture();
    view.lens = new THREE.PerspectiveCamera(48, 1.8, .3, 5000);
    view.scene = { fog: { far: 210 } };
    const pixels = new Uint8Array(3584 * 3584 * 4), levels = [];
    for (let size = 3584; ; size = Math.max(1, size >> 1)) {
      levels.push({ width: size, height: size, data: pixels.subarray(0, size * size * 4) });
      if (size === 1) break;
    }
    let copies = 0, completed = 0, replyAt = Infinity, frameBytes = 0;
    const uploaded = new Map();
    view.detailUploadSource = {};
    view.detailSpareTexture = { generateMipmaps: false, flipY: true, unpackAlignment: 4 };
    view.groundDetail.material.map = {};
    view.terrainDetailTexture = { value: null };
    view.terrainDetailBounds = new THREE.Vector4();
    view.installedDetail = view.detailTile(0, 0);
    const gl = {
      getParameter() { throw new Error("Terrain uploads must not synchronously query WebGL state"); },
      pixelStorei() {},
      texSubImage2D(target, level, x, y, width, height, format, type, data) {
        assert(data.byteLength <= 2 * 1024 * 1024, "upload must preserve its byte budget");
        frameBytes += data.byteLength;
        assert(frameBytes <= 2 * 1024 * 1024, "all mip strips together must respect the frame budget");
        assert.equal(width, levels[level].width);
        assert.equal(y, levels[level].height - (uploaded.get(level) ?? 0) - height);
        uploaded.set(level, (uploaded.get(level) ?? 0) + height);
        copies++;
      },
    };
    view.renderer = {
      copyTextureToTexture() { gl.getParameter(); },
      getContext: () => gl, properties: { get: () => ({ __webglTexture: {} }) },
      state: { bindTexture() {}, unbindTexture() {} },
    };
    view.uploadGroundDetail = function () {
      Map3DView.prototype.uploadGroundDetail.call(this);
      if (!this.detailUpload) {
        assert.deepEqual([...uploaded.values()], levels.map(image => image.height),
          "texture swaps only after all rows of all mip levels are uploaded");
        uploaded.clear(); completed++;
      }
    };
    for (let frame = -rate * 2; frame < rate * 12; frame++) {
      const now = frame / rate;
      if (now >= replyAt) {
        view.readyDetail = { ...view.pendingDetail, revision: view.stream.revision,
          receivedAt: now * 1000, image: levels[0], mipmaps: levels.slice(1), buffers: [] };
        view.detailPending = false; view.pendingDetail = null; replyAt = Infinity;
      }
      const requests = messages.length;
      const car = { x: Math.max(0, now) * 160 / 3.6, y: 0,
        speed: now < 0 ? 0 : 160 / 3.6, heading: 0 };
      view.lens.position.set(car.x - 43, 24, 0);
      view.lens.lookAt(car.x + 6, 0, 0); view.lens.updateMatrixWorld();
      frameBytes = 0;
      view.updateGroundDetail(car, now * 1000);
      if (messages.length > requests) replyAt = now + .17;
      assert(Math.abs(car.x - view.groundDetail.position.x) <= 112,
        `installed detail must cover the taxi before it crosses the border at ${now.toFixed(2)} s`);
      if (now >= 1.5) assert(Math.abs(car.x + 100 - view.groundDetail.position.x) <= 112,
        `visible road 100 m ahead must already be sharp at ${rate} FPS, ${now.toFixed(2)} s`);
    }
    assert(completed >= 4, "several real texture replacements must finish during sustained travel");
    assert(copies > 100);
  }
});

test("Olympian Park's raised slab clears its restored station roads", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  data.driving = { widths: { service: 6, residential: 6, primary: 9, secondary: 9 } };
  const park = data.backdrop.find(shape => shape.osm_way === 185084371);
  const roadIndex = new SpatialGrid(data.edges, edge => pointBounds([data.nodes[edge.a], data.nodes[edge.b]]));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, elevation: data.elevation, groundMap: { roadIndex },
    scene: new THREE.Scene(), parkMaterial: new THREE.MeshBasicMaterial(), roofPostMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([park]);
  let next;
  do { next = task.next(); } while (!next.done);
  const slab = next.value.find(mesh => mesh.name === "elevated-park");
  assert(slab);
  assert(next.value.some(mesh => mesh.name === "park-pillars"));
  slab.geometry.computeBoundingBox();
  const street = data.edges.find(candidate => candidate.id === "30148986:16:1172166326");
  const streetHeight = surfacePose(view, street, { x: -699.925, y: -152.995 }, 0).height;
  assert(slab.geometry.boundingBox.min.y - streetHeight < 6.5,
    "park clearance should not be inflated by roof-contaminated terrain");
  let checkedWays = 0;
  for (const way of [185084381, 185084385, 185084426, 185084428, 185084387, 314017119]) {
    let samples = 0;
    for (const edge of data.edges.filter(candidate => candidate.way === way)) {
      const a = data.nodes[edge.a], b = data.nodes[edge.b];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const radius = roadWidth(data.driving, edge) / 2;
      for (let i = 0; i <= 20; i++) for (let side = -2; side <= 2; side++) {
        const x = a[0] + (b[0] - a[0]) * i / 20 - (b[1] - a[1]) / length * radius * side / 2;
        const y = a[1] + (b[1] - a[1]) * i / 20 + (b[0] - a[0]) / length * radius * side / 2;
        const square = [[x - .001, y - .001], [x + .001, y - .001],
          [x + .001, y + .001], [x - .001, y + .001], [x - .001, y - .001]];
        if (!polygonClipping.intersection([park.points], [square]).length) continue;
        samples++;
        const height = surfacePose(view, edge, { x, y }, 0).height;
        assert(slab.geometry.boundingBox.min.y - height >= 5.19, `way ${way}`);
      }
    }
    if (samples) checkedWays++;
  }
  assert(checkedWays >= 3, "expected station roads beneath the park");
  for (const mesh of next.value) mesh.geometry.dispose();
  view.parkMaterial.dispose();
  view.roofPostMaterial.dispose();
});

test("Central Park side roads produce ground-road geometry", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  data.driving = { widths: { service: 6 } };
  const edges = [1365726722, 101515908].map(way => data.edges.find(edge => edge.way === way));
  assert(edges.every(Boolean));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    nodes: data.nodes, data, elevation: data.elevation,
    groundMap: { unique: edges, collisionLines: { all: () => [] } },
    camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [], asphaltTexture: new THREE.Texture(),
    addRoadTile(tile) { this.tiles.push(tile); }, tiles: [], scene: { add() {} },
  });
  const task = view.roadSurfaceGeometry();
  while (!task.next().done) {}
  const ranges = view.tiles.flatMap(tile => tile.roadRanges?.deck ?? []);
  for (const edge of edges) assert(ranges.some(range => range.edge.id === edge.id), edge.id);
  for (const resource of view.resources) resource.dispose();
  view.asphaltTexture.dispose();
});

test("elevated park perimeter supports avoid roads and meet the slab", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", layer: "0", tunnel: "no" };
  const park = { kind: "park", layer: "2", points: [[0, 0], [40, 0], [40, 30], [0, 30], [0, 0]] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [park], driving: { widths: { service: 6 } } },
    nodes: { a: [-5, 15], b: [45, 15] },
    elevation: { buildings: [], node_heights: { a: 0, b: 0 } },
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    parkMaterial: new THREE.MeshBasicMaterial(), roofPostMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([park]);
  let next;
  do { next = task.next(); } while (!next.done);
  const slab = next.value.find(mesh => mesh.name === "elevated-park");
  const posts = next.value.find(mesh => mesh.name === "park-pillars");
  assert(slab && posts);
  slab.geometry.computeBoundingBox();
  const positions = posts.geometry.getAttribute("position");
  assert(positions.count >= 36);
  for (let first = 0; first < positions.count; first += 36) {
    const box = new THREE.Box3();
    for (let i = first; i < first + 36; i++)
      box.expandByPoint(new THREE.Vector3(positions.getX(i), positions.getY(i), positions.getZ(i)));
    assert(box.min.z > 18 || box.max.z < 12, "pillar intersects the road");
    assert(Math.abs(box.max.y - slab.geometry.boundingBox.min.y) < .001);
  }
  for (const mesh of next.value) mesh.geometry.dispose();
  view.parkMaterial.dispose();
  view.roofPostMaterial.dispose();
});

test("an elevated park opens for a lower road layer without raising the entire slab", () => {
  const edges = [
    { id: "lower", a: "a", b: "b", kind: "service", layer: "1", bridge: "yes", tunnel: "no" },
    { id: "same", a: "c", b: "d", kind: "service", layer: "2", bridge: "yes", tunnel: "no" },
  ];
  const park = { kind: "park", layer: "2", points: [[0, 0], [40, 0], [40, 30], [0, 30], [0, 0]] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [park], driving: { widths: { service: 6 } } },
    nodes: { a: [-5, 10], b: [45, 10], c: [-5, 20], d: [45, 20] },
    elevation: { buildings: [], node_heights: { a: 6, b: 6, c: 20, d: 20 } },
    groundMap: { roadIndex: { query: () => edges } }, scene: new THREE.Scene(),
    parkMaterial: new THREE.MeshBasicMaterial(), roofPostMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([park]);
  let next;
  do { next = task.next(); } while (!next.done);
  const slab = next.value.find(mesh => mesh.name === "elevated-park");
  slab.geometry.computeBoundingBox();
  assert(Math.abs(slab.geometry.boundingBox.min.y - 5.2) < .001);
  slab.updateMatrixWorld();
  const ray = new THREE.Raycaster(new THREE.Vector3(20, 10, 10), new THREE.Vector3(0, -1, 0), 0, 10);
  assert.equal(ray.intersectObject(slab).length, 0);
  ray.ray.origin.z = 20;
  assert(ray.intersectObject(slab).length > 0);
  for (const mesh of next.value) mesh.geometry.dispose();
  view.parkMaterial.dispose();
  view.roofPostMaterial.dispose();
});

test("a raised low podium opens beneath the overlapping elevated park", () => {
  const park = { kind: "park", layer: "2", points: [[0, 0], [40, 0], [40, 30], [0, 30], [0, 0]] };
  const building = { kind: "building", points: [[0, 0], [60, 0], [60, 30], [0, 30], [0, 0]],
    building: { base: 0, height: 4, building_layer: "2" } };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [park, building], driving: { widths: {} } }, nodes: {},
    elevation: { buildings: [] }, groundMap: { roadIndex: { query: () => [] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([building]);
  let next;
  do { next = task.next(); } while (!next.done);
  const mesh = next.value.find(item => item.name === "building-block");
  mesh.updateMatrixWorld();
  const ray = new THREE.Raycaster(new THREE.Vector3(20, 2, 15), new THREE.Vector3(0, -1, 0), 0, 3);
  assert.equal(ray.intersectObject(mesh).length, 0);
  ray.ray.origin.x = 50;
  assert(ray.intersectObject(mesh).length > 0);
  for (const item of next.value) item.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("streaming a park later rebuilds its overlapping podium", () => {
  const building = { id: 1, kind: "building", points: [[0, 0], [160, 0], [160, 30], [0, 30], [0, 0]],
    building: { base: 0, height: 4, building_layer: "2" } };
  const park = { id: 2, kind: "park", layer: "2", points: [[0, 0], [40, 0], [40, 30], [0, 30], [0, 0]] };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [building], driving: { widths: {} } }, nodes: {}, elevation: { buildings: [] },
    stream: { revision: 1 }, camera: { x: 0, y: 0 }, cityGroups: new Map(), cityQueue: [], buildings: [],
    groundMap: { roadIndex: { query: () => [] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
    parkMaterial: new THREE.MeshBasicMaterial(), roofPostMaterial: new THREE.MeshBasicMaterial(),
  });
  const hit = () => {
    const mesh = view.buildings.find(item => item.name === "building-block");
    mesh.updateMatrixWorld();
    return new THREE.Raycaster(new THREE.Vector3(20, 2, 15), new THREE.Vector3(0, -1, 0), 0, 3)
      .intersectObject(mesh).length;
  };
  for (let i = 0; i < 10; i++) view.updateStreamedCity();
  assert(hit() > 0);
  view.data.backdrop.push(park);
  view.stream.revision++;
  for (let i = 0; i < 20; i++) view.updateStreamedCity();
  assert.equal(hit(), 0);
  for (const mesh of view.buildings) mesh.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial,
    view.parkMaterial, view.roofPostMaterial]) material.dispose();
});

test("streamed overlapping building layers share one facade and reach the rendered terrain", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  const elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  const [short, tall] = [316844028, 316844022].map(way => {
    const building = elevation.buildings.find(item => item.osm_way === way);
    const footprint = data.backdrop[building.index];
    // Put the two centroids on opposite sides of a streaming group boundary.
    return { ...footprint, id: building.index, building, points: footprint.points.map(([x, y]) => [x, y + 13]) };
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(80, 80, 2, 2));
  ground.geometry.rotateX(-Math.PI / 2);
  const positions = ground.geometry.getAttribute("position");
  for (let i = 0; i < positions.count; i++) positions.setY(i, i === 4 ? 4.88 : 5.5);
  ground.position.set(-100, 0, -727);
  ground.updateMatrixWorld();
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [short], driving: { widths: {} } }, nodes: {}, elevation, ground,
    stream: { revision: 1 }, camera: { x: -100, y: -727 }, cityGroups: new Map(), cityQueue: [], buildings: [],
    groundMap: { roadIndex: { query: () => [] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial(),
  });
  const build = () => {
    for (let i = 0; i < 10; i++) view.updateStreamedCity();
    view.scene.updateMatrixWorld();
  };
  const facadeHits = height => new THREE.Raycaster(new THREE.Vector3(-110, height, -721.47),
    new THREE.Vector3(1, 0, 0), 0, 8).intersectObjects(view.buildings, false);
  build();
  assert.equal(facadeHits(14).length, 1);
  view.data.backdrop.push(tall);
  view.stream.revision++;
  build();
  assert.equal(facadeHits(14).length, 1, "overlapping street walls must not z-fight");
  const wall = facadeHits(5.1);
  assert.equal(wall.length, 1, "wall must extend down to the road-lowered terrain");
  const groundHit = new THREE.Raycaster(new THREE.Vector3(wall[0].point.x, 10, wall[0].point.z),
    new THREE.Vector3(0, -1, 0)).intersectObject(ground)[0];
  assert(groundHit.point.y < wall[0].point.y);
  const wing = new THREE.Raycaster(new THREE.Vector3(-82, 25, -718), new THREE.Vector3(0, -1, 0))
    .intersectObjects(view.buildings, false)[0];
  assert(Math.abs(wing.point.y - (short.building.base + short.building.height + .05)) < .001);
  view.data.backdrop.pop();
  view.stream.revision++;
  build();
  assert.equal(facadeHits(14).length, 1, "evicting the taller building restores the shorter wall");
  for (const mesh of view.buildings) mesh.geometry.dispose();
  ground.geometry.dispose();
  ground.material.dispose();
  view.cityMaterial.dispose();
});

test("ground-level building passages do not acquire a tunnel shell", () => {
  const edges = [
    { id: "passage", a: "a", b: "b", way: 1, kind: "service", layer: "0", tunnel: "building_passage" },
    { id: "tunnel", a: "c", b: "d", way: 2, kind: "service", layer: "-1", tunnel: "yes" },
  ];
  const view = Object.assign(Object.create(Map3DView.prototype), {
    nodes: { a: [0, 0], b: [20, 0], c: [0, 30], d: [20, 30] },
    data: { bounds: [-10, -10, 30, 40], driving: { widths: { service: 4 } } },
    elevation: { node_heights: { a: 0, b: 0, c: -6, d: -6 }, pilot: { triangles: [] } },
    groundMap: { unique: edges, collisionLines: { all: () => [] } },
    camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [], asphaltTexture: new THREE.Texture(),
    addRoadTile(tile) { this.tiles.push(tile); }, tiles: [], scene: { add() {} },
  });
  Object.assign(view.data, { nodes: view.nodes, edges, elevation: view.elevation });
  const task = view.roadSurfaceGeometry();
  while (!task.next().done) {}
  const ranges = view.tiles.flatMap(tile => tile.roadRanges?.shell ?? []);
  assert(ranges.some(range => range.edge.id === "tunnel"));
  assert(!ranges.some(range => range.edge.id === "passage"));
  view.data.clearance_closed_segments = ["2:c:d"];
  view.tiles = [];
  const closedTask = view.roadSurfaceGeometry();
  while (!closedTask.next().done) {}
  const rendered = view.tiles.flatMap(tile => Object.values(tile.roadRanges ?? {}).flat());
  assert(rendered.some(range => range.edge.id === "passage"));
  assert(!rendered.some(range => range.edge.id === "tunnel"),
    "clearance-closed tunnels produce neither road surfaces nor shells");
  for (const resource of view.resources) resource.dispose();
  view.asphaltTexture.dispose();
});

test("tunnel shells stop before crossing road surfaces", () => {
  const shellHits = (streetHeight, openings = {}) => {
    const edges = [
      { id: "exit", a: "a", b: "b", kind: "service", layer: "-1", tunnel: "no", width: 4 },
      { id: "street", a: "c", b: "d", kind: "secondary",
        layer: streetHeight ? "1" : "0", tunnel: "no", width: 10 },
    ];
    const nodes = { a: [-20, 0], b: [20, 0], c: [0, -15], d: [0, 15] };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { bounds: [-30, -20, 30, 20], driving: { widths: {} } },
      elevation: { node_heights: { a: -1, b: -1, c: streetHeight, d: streetHeight },
        road_profiles: {}, road_junctions: {}, tunnel_open_ranges: openings, pilot: { triangles: [] } },
      groundMap: { unique: edges, collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
      asphaltTexture: new THREE.Texture(), scene: new THREE.Scene(), sceneSize: new THREE.Vector2(100, 100),
      *curbMarkings() { return []; },
      addRoadTile(tile) { this.tiles.push(tile); }, tiles: [],
    });
    Object.assign(view.data, { nodes, edges, elevation: view.elevation });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    const positions = view.tiles.flatMap(tile => (tile.roadRanges?.shell ?? [])
      .filter(range => range.edge.id === "exit")
      .flatMap(range => tile.shell.slice(range.start * 3, range.end * 3)));
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    const shell = new THREE.Mesh(geometry, material);
    const hit = (x, z) => new THREE.Raycaster(new THREE.Vector3(x, 20, z),
      new THREE.Vector3(0, -1, 0), 0, 30).intersectObject(shell).length;
    const crossing = hit(0, 0), outside = hit(-10, 0);
    geometry.dispose(); material.dispose();
    for (const resource of view.resources) resource.dispose();
    view.asphaltTexture.dispose();
    return { crossing, outside };
  };
  const atStreetLevel = shellHits(0);
  assert.equal(atStreetLevel.crossing, 0, "the exit shell must not cover the crossing street");
  assert(atStreetLevel.outside > 0, "the shell remains along the tunnel outside the junction");
  assert(shellHits(10).crossing > 0, "grade-separated roads must not suppress the tunnel shell");
  const opening = shellHits(10, { exit: [[0.35, 0.65]] });
  assert.equal(opening.crossing, 0, "explicit portal openings cannot have a roof");
  assert(opening.outside > 0, "the shell remains outside the explicit portal opening");
});

test("roads and tunnels cut only their clearance through ordinary and source-model buildings", () => {
  const points = [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]];
  const box = new THREE.BoxGeometry(20, 20, 20);
  box.translate(10, 10, 10);
  const model = { positions: [...box.getAttribute("position").array], indices: [...box.index.array] };
  box.dispose();
  for (const source of [false, true]) for (const tags of [
    { layer: "0", tunnel: "no", bridge: "no" },
    { layer: "1", tunnel: "no", bridge: "yes" },
    { layer: "-1", tunnel: "yes", bridge: "no" },
  ]) {
    const edge = { id: "road", a: "a", b: "b", kind: "service", width: 4, ...tags };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: { widths: {} } }, nodes: { a: [-5, 10], b: [25, 10] },
      elevation: { buildings: [], node_heights: { a: 6, b: 6 } },
      groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
      cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
      landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
    });
    const building = { kind: "building", points, building: { base: 0, height: 20, ...(source ? { model } : {}) } };
    const task = view.cityGeometry([building]);
    let next;
    do { next = task.next(); } while (!next.done);
    const mesh = next.value.find(item => item.name === "building-block");
    mesh.updateMatrixWorld();
    const hit = (height, z = 10.4) => new THREE.Raycaster(
      new THREE.Vector3(-10, height, z), new THREE.Vector3(1, 0, 0), 0, 40).intersectObject(mesh).length;
    assert.equal(hit(8), 0, `${source ? "source" : "ordinary"} ${edge.layer} road is blocked`);
    assert(hit(4) > 0, "the building below the road remains");
    assert(hit(15) > 0, "the building above the road remains");
    assert(hit(8, 3) > 0, "the building beside the road remains");
    for (const item of next.value) item.geometry.dispose();
    view.elevation.node_heights = { a: 30, b: 30 };
    const separated = view.cityGeometry([building]);
    do { next = separated.next(); } while (!next.done);
    const intact = next.value.find(item => item.name === "building-block");
    intact.updateMatrixWorld();
    assert(new THREE.Raycaster(new THREE.Vector3(-10, 8, 10.4), new THREE.Vector3(1, 0, 0), 0, 40)
      .intersectObject(intact).length > 0, "a vertically separated road leaves the building intact");
    for (const item of next.value) item.geometry.dispose();
    view.elevation.node_heights = { a: 6, b: 6 };
    view.data.clearance_closed_segments = ["undefined:a:b"];
    const closed = view.cityGeometry([building]);
    do { next = closed.next(); } while (!next.done);
    const uncut = next.value.find(item => item.name === "building-block");
    uncut.updateMatrixWorld();
    assert(new THREE.Raycaster(new THREE.Vector3(-10, 8, 10.4), new THREE.Vector3(1, 0, 0), 0, 40)
      .intersectObject(uncut).length > 0, "an unrendered closed road leaves the building intact");
    for (const item of next.value) item.geometry.dispose();
    for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
  }
});

test("sloping road openings follow the road instead of removing the whole height range", () => {
  const edge = { id: "slope", a: "a", b: "b", kind: "service", width: 4, layer: "1", bridge: "yes" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} } }, nodes: { a: [-5, 10], b: [25, 10] },
    elevation: { buildings: [], node_heights: { a: 0, b: 12 } },
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([{ kind: "building",
    points: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]], building: { base: 0, height: 20 } }]);
  let next;
  do { next = task.next(); } while (!next.done);
  const mesh = next.value.find(item => item.name === "building-block");
  mesh.updateMatrixWorld();
  const hit = (x, y) => new THREE.Raycaster(new THREE.Vector3(x, y, 3),
    new THREE.Vector3(0, 0, 1), 0, 8).intersectObject(mesh).length;
  assert(hit(2, 5) > 0, "the low end has an opening wall");
  assert(hit(18, 11) > 0, "the high end has an opening wall");
  assert.equal(hit(2, 14), 0, "the building above the low end remains");
  assert.equal(hit(18, 3), 0, "the building below the high end remains");
  for (const item of next.value) item.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("clearance rounding does not cut a building already above the road", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", width: 4, layer: "0" };
  const box = new THREE.BoxGeometry(20, 10, 20);
  box.translate(10, 11.05, 10);
  const model = { positions: [...box.getAttribute("position").array], indices: [...box.index.array] };
  box.dispose();
  for (const source of [false, true]) {
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: { widths: {} } }, nodes: { a: [-5, 10], b: [25, 10] },
      elevation: { buildings: [], node_heights: { a: .79, b: .79 } },
      groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
      cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
      landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
    });
    const task = view.cityGeometry([{ kind: "building",
      points: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]],
      building: { base: 6, height: 10, ...(source ? { model } : {}) } }]);
    let next;
    do { next = task.next(); } while (!next.done);
    const mesh = next.value.find(item => item.name === "building-block");
    mesh.updateMatrixWorld();
    assert(new THREE.Raycaster(new THREE.Vector3(-10, 6.1, 10.4), new THREE.Vector3(1, 0, 0), 0, 40)
      .intersectObject(mesh).length > 0, "a narrow clearance gap must not remove the building");
    for (const item of next.value) item.geometry.dispose();
    for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
  }
});

test("road-building openings also work without elevation data", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", width: 4, layer: "0" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} } }, nodes: { a: [-5, 10], b: [25, 10] }, elevation: null,
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([{ kind: "building",
    points: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]], building: { base: 0, height: 20 } }]);
  let next;
  do { next = task.next(); } while (!next.done);
  const mesh = next.value.find(item => item.name === "building-block");
  mesh.updateMatrixWorld();
  const hit = height => new THREE.Raycaster(new THREE.Vector3(-10, height, 10.4),
    new THREE.Vector3(1, 0, 0), 0, 40).intersectObject(mesh).length;
  assert.equal(hit(2), 0);
  assert(hit(10) > 0);
  for (const item of next.value) item.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("mapped covered roads create an opening in an otherwise solid building", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", layer: "0", covered: "yes" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: { service: 4 } } }, nodes: { a: [-5, 10], b: [25, 10] },
    elevation: { buildings: [], node_heights: { a: 0, b: 0 } },
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const points = [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]];
  const task = view.cityGeometry([{ kind: "building", points, building: { base: 0, height: 18 } }]);
  let next;
  do { next = task.next(); } while (!next.done);
  const building = next.value.find(mesh => mesh.name === "building-block");
  building.updateMatrixWorld();
  const ray = new THREE.Raycaster(new THREE.Vector3(10, 3, 10), new THREE.Vector3(0, -1, 0), 0, 4);
  assert.equal(ray.intersectObject(building).length, 0);
  ray.ray.direction.set(0, 1, 0);
  ray.far = 30;
  assert(ray.intersectObject(building).length > 0,
    "the covered road must retain the building above its clearance");
  ray.ray.direction.set(0, -1, 0);
  ray.ray.origin.z = 4;
  assert(ray.intersectObject(building).length > 0);
  ray.ray.origin.set(10, 15, 10);
  ray.ray.direction.set(0, -1, 0);
  assert(ray.intersectObject(building).length > 0,
    "upper building volume remains above a covered road");
  for (const mesh of next.value) mesh.geometry.dispose();
  edge.covered = "no";
  const solidTask = view.cityGeometry([{ kind: "building", points, building: { base: 0, height: 18 } }]);
  do { next = solidTask.next(); } while (!next.done);
  const solid = next.value.find(mesh => mesh.name === "building-block");
  solid.updateMatrixWorld();
  ray.ray.origin.set(10, 3, 10); ray.far = 4;
  assert.equal(ray.intersectObject(solid).length, 0);
  ray.ray.origin.y = 15; ray.far = 30;
  assert(ray.intersectObject(solid).length > 0, "an uncovered road also preserves the building above");
  for (const mesh of next.value) mesh.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("Cordis retains its building above the covered car park road", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  data.driving = { widths: { service: 3.2, secondary: 9 } };
  const metadata = data.elevation.buildings.find(item => item.osm_way === 185564131);
  const edge = data.edges.find(item => item.id === "316844169:1:3230279372");
  assert(metadata && edge && edge.covered === "yes");
  const roadIndex = new SpatialGrid(data.edges,
    item => pointBounds([data.nodes[item.a], data.nodes[item.b]], 12));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, elevation: data.elevation, groundMap: { roadIndex }, scene: new THREE.Scene(),
    rainSurfaceHeights: new Map(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([{ ...data.backdrop[metadata.index], building: metadata }]);
  let next;
  do { next = task.next(); } while (!next.done);
  const building = next.value.find(mesh => mesh.name === "building-block");
  building.updateMatrixWorld();
  const [a, b] = [data.nodes[edge.a], data.nodes[edge.b]];
  const x = (a[0] + b[0]) / 2, z = (a[1] + b[1]) / 2;
  const height = surfacePose(view, edge, { x, y: z }, 0).height;
  const ray = new THREE.Raycaster(new THREE.Vector3(x, height + 2, z), new THREE.Vector3(0, 1, 0), 0, 200);
  assert(ray.intersectObject(building).length > 0, "building remains above Cordis's covered road");
  ray.ray.direction.set(0, -1, 0);
  assert.equal(ray.intersectObject(building).length, 0, "the covered road retains driving clearance");
  for (const mesh of next.value) mesh.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("building openings do not render duplicate caps at their shared height", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  data.driving = { widths: { service: 6, residential: 6, primary: 9, secondary: 9 } };
  const metadata = data.elevation.buildings.find(item => item.osm_way === 316843669);
  assert(metadata, "the covered-road building remains in the packaged elevation data");
  const footprint = { ...data.backdrop[metadata.index], building: metadata };
  const roadIndex = new SpatialGrid(data.edges,
    item => pointBounds([data.nodes[item.a], data.nodes[item.b]], 24));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, elevation: data.elevation, groundMap: { roadIndex }, scene: new THREE.Scene(),
    rainSurfaceHeights: new Map(), rainRoofHeightAt: new Map(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
    facilityMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([footprint]);
  let next;
  do { next = task.next(); } while (!next.done);
  const mesh = next.value.find(item => item.name === "building-block");
  const positions = mesh.geometry.getAttribute("position"), triangles = new Map();
  for (let i = 0; i < positions.count; i += 3) {
    const key = [0, 1, 2].map(j => [positions.getX(i + j), positions.getY(i + j), positions.getZ(i + j)]
      .map(value => Math.round(value * 1e5))).sort((a, b) => a.join(",").localeCompare(b.join(",")))
      .map(point => point.join(",")).join("|");
    triangles.set(key, (triangles.get(key) ?? 0) + 1);
  }
  const duplicates = [...triangles.values()].filter(count => count > 1).length;
  for (const item of next.value) item.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial,
    view.facilityMaterial]) material.dispose();
  assert.equal(duplicates, 0, "adjacent building extrusions must not overlap at the opening ceiling");
});

test("streaming overlapping ground-layer buildings removes duplicate walls and caps", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  const elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  for (const ways of [[746395131, 746395133], [388818470, 746310406], [746395131, 746395131]]) {
    const footprints = ways.map((way, i) => {
      const building = elevation.buildings.find(item => item.osm_way === way);
      return { ...data.backdrop[building.index], id: building.index + i, building };
    });
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { backdrop: [footprints[0]], driving: { widths: {} } }, nodes: {}, elevation,
      stream: { revision: 1 }, camera: { x: footprints[0].points[0][0], y: footprints[0].points[0][1] },
      cityGroups: new Map(), cityQueue: [], buildings: [], scene: new THREE.Scene(),
      groundMap: { roadIndex: { query: () => [] } },
      cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    });
    for (let i = 0; i < 20; i++) view.updateStreamedCity();
    assert(view.buildings.length > 0);
    view.data.backdrop.push(footprints[1]);
    view.stream.revision++;
    for (let i = 0; i < 20; i++) view.updateStreamedCity();
    const triangles = new Set();
    let duplicates = 0;
    for (const mesh of view.buildings) {
      const positions = mesh.geometry.getAttribute("position");
      for (let i = 0; i < positions.count; i += 3) {
        const key = [0, 1, 2].map(j => [positions.getX(i + j), positions.getY(i + j), positions.getZ(i + j)]
          .map(value => Math.round(value * 1e4)).join(",")).sort().join("|");
        if (triangles.has(key)) duplicates++;
        triangles.add(key);
      }
    }
    assert.equal(duplicates, 0, `mapped buildings ${ways.join("/")} must not render coincident faces`);
    assert(view.buildings.some(mesh => mesh.geometry.getAttribute("position").count > 0));
    for (const mesh of view.buildings) mesh.geometry.dispose();
    view.cityMaterial.dispose();
  }
});

test("overlapping building clipping remains stable where roads cross shared boundaries", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  const elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  const footprints = [694337096, 694337090, 694337091, 694337092].map(way => {
    const building = elevation.buildings.find(item => item.osm_way === way);
    return { ...data.backdrop[building.index], id: building.index, building };
  });
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: footprints, driving: { widths: { residential: 10, service: 8, tertiary: 12,
      secondary: 14, primary: 16 } } }, nodes: data.nodes, elevation, scene: new THREE.Scene(),
    groundMap: { roadIndex: new SpatialGrid(data.edges,
      item => pointBounds([data.nodes[item.a], data.nodes[item.b]], 24)) },
    cityMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry(footprints);
  let next;
  do { next = task.next(); } while (!next.done);
  assert(next.value.some(mesh => mesh.geometry.getAttribute("position").count > 0));
  for (const mesh of next.value) mesh.geometry.dispose();
  view.cityMaterial.dispose();
});

test("building batching removes repeated faces but preserves opposite winding", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} } }, nodes: {}, scene: new THREE.Scene(),
    groundMap: { roadIndex: { query: () => [] } },
    cityMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([{ id: 1, kind: "building", points: [[0, 0], [1, 0], [0, 1]],
    building: { model: { positions: [0, 0, 0, 1, 0, 0, 0, 0, 1], indices: [0, 1, 2, 1, 2, 0, 2, 1, 0] } } }]);
  let next;
  do { next = task.next(); } while (!next.done);
  const mesh = next.value[0];
  assert.equal(mesh.geometry.getAttribute("position").count, 6);
  mesh.updateMatrixWorld();
  for (const side of [-1, 1]) {
    const ray = new THREE.Raycaster(new THREE.Vector3(.2, side, .2), new THREE.Vector3(0, -side, 0));
    assert.equal(ray.intersectObject(mesh).length, 1);
  }
  mesh.geometry.dispose();
  view.cityMaterial.dispose();
});

test("temporary, prefabricated and default-height buildings stay below overlapping sloping flyovers", () => {
  const edge = { id: "flyover", a: "a", b: "b", kind: "service", layer: "1", bridge: "viaduct", width: 8 };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} } }, nodes: { a: [0, 0], b: [20, 0] },
    elevation: { node_heights: { a: 8, b: 16 }, buildings: [] },
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    rainBuildingMetadata: new Map(),
  });
  const footprint = { id: 1, kind: "building", points: [[5, -3], [15, -3], [15, 3], [5, 3]],
    building: { base: 2, height: 12, min_height: 0, temporary: true } };
  for (const building of [
    footprint.building,
    { ...footprint.building, temporary: false, prefabricated: true },
    { ...footprint.building, temporary: false, height: 18, quality: "estimated-default-18m" },
  ]) {
    const shape = { ...footprint, building: { ...building } }, sourceHeight = building.height;
    const task = view.cityGeometry([shape]);
    let next;
    do { next = task.next(); } while (!next.done);
    const mesh = next.value[0];
    assert(Math.abs(mesh.geometry.boundingBox.max.y - 9.5) < 1e-5,
      "roof stays 0.5 m below the lowest overlapping flyover surface");
    assert.equal(shape.building.height, sourceHeight, "mapped height is not rewritten");
    assert(Math.abs(view.rainFootprintHeight(shape, 10, 0) - mesh.geometry.boundingBox.max.y) < 1e-5);
    mesh.geometry.dispose();
  }
  for (const shape of [
    { ...footprint, building: { ...footprint.building, temporary: false } },
    { ...footprint, points: footprint.points.map(([x, y]) => [x, y + 20]) },
    { ...footprint, building: { ...footprint.building, min_height: 2 } },
    { ...footprint, building: { ...footprint.building, temporary: false, quality: "osm-tagged-height-not-survey-verified" } },
    { ...footprint, building: { ...footprint.building, temporary: false, quality: "estimated-levels-times-3.2m" } },
    { ...footprint, points: footprint.points.map(([x, y]) => [x, y + 20]),
      building: { ...footprint.building, temporary: false, height: 18, quality: "estimated-default-18m" } },
  ]) {
    const sourceHeight = shape.building.height;
    const roof = shape.building.base + shape.building.height + .05;
    const task = view.cityGeometry([shape]);
    let next;
    do { next = task.next(); } while (!next.done);
    const actualRoof = next.value[0].geometry.boundingBox.max.y;
    assert(actualRoof <= roof + 1e-5, "road clearance must not raise the building");
    if (shape.points[0][1] > 10)
      assert(Math.abs(actualRoof - roof) < 1e-5, "non-overlapping buildings keep their full height");
    assert.equal(shape.building.height, sourceHeight, "mapped heights remain unchanged");
    next.value[0].geometry.dispose();
  }
  assert.deepEqual(view.elevation.node_heights, { a: 8, b: 16 });
  view.cityMaterial.dispose();
});

test("utility roof fitting uses the lowest bridge and interior profile heights, including zero headroom", () => {
  const edge = { id: "flyover", a: "a", b: "b", kind: "service", layer: "1", bridge: "viaduct", width: 8 };
  const lower = { ...edge, id: "lower", a: "c", b: "d" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: {} } }, nodes: { a: [0, 0], b: [20, 0], c: [0, 1], d: [20, 1] },
    elevation: { node_heights: { a: 8, b: 16, c: 8, d: 8 }, buildings: [] },
    groundMap: { roadIndex: { query: () => [edge, lower] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial(),
    rainBuildingMetadata: new Map(),
  });
  const shape = () => ({ id: 1, kind: "building", points: [[5, -3], [15, -3], [15, 3], [5, 3]],
    building: { base: 2, height: 12, min_height: 0, temporary: true } });
  assert.equal(view.buildingHeight(shape(), shape().building) + 2.05, 7.5);
  view.groundMap.roadIndex.query = () => [edge];
  view.elevation = { node_heights: { a: 8, b: 8 }, road_profiles: { flyover: [-1, 1] }, buildings: [] };
  assert(Math.abs(view.buildingHeight(shape(), shape().building) + 2.05 - 2.5) < 1e-5,
    "a dip inside the overlap is lower than all overlap corner samples");
  view.elevation = { node_heights: { a: 1, b: 1 }, buildings: [] };
  const hidden = shape(), task = view.cityGeometry([hidden]);
  let next;
  do { next = task.next(); } while (!next.done);
  assert.deepEqual(next.value, [], "do not invent a minimum-height roof through a low bridge");
  assert.equal(view.rainFootprintHeight(hidden, 10, 0), 0, "no invisible roof shields rain");
  view.cityMaterial.dispose();
});

test("a raised building opens for intersecting roads regardless of layer tags", () => {
  const edge = { id: "road", a: "a", b: "b", kind: "service", layer: "1", bridge: "yes", tunnel: "no" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: { service: 4 } } }, nodes: { a: [-5, 10], b: [25, 10] },
    elevation: { buildings: [], node_heights: { a: 6, b: 6 } },
    groundMap: { roadIndex: { query: () => [edge] } }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const building = { kind: "building", points: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]],
    building: { base: 0, height: 20, building_layer: "2" } };
  const hit = () => {
    const task = view.cityGeometry([building]);
    let next;
    do { next = task.next(); } while (!next.done);
    const mesh = next.value.find(item => item.name === "building-block");
    mesh.updateMatrixWorld();
    const result = new THREE.Raycaster(new THREE.Vector3(10, 9, 10), new THREE.Vector3(0, -1, 0), 0, 2.5)
      .intersectObject(mesh).length;
    for (const item of next.value) item.geometry.dispose();
    return result;
  };
  assert.equal(hit(), 0);
  edge.layer = "2";
  assert.equal(hit(), 0);
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("a real building passage stays open through its mapped building", () => {
  const data = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  data.elevation = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  data.driving = { widths: { service: 6, residential: 6, primary: 9, secondary: 9 } };
  const metadata = data.elevation.buildings.find(item => item.osm_way === 1415166820);
  const edge = data.edges.find(item => item.id === "198861996:0:2089428244");
  assert.equal(edge.tunnel, "building_passage");
  const a = data.nodes[edge.a], b = data.nodes[edge.b];
  const point = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
  const roadIndex = new SpatialGrid(data.edges, item => pointBounds([data.nodes[item.a], data.nodes[item.b]], 24));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data, nodes: data.nodes, elevation: data.elevation, groundMap: { roadIndex }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const task = view.cityGeometry([{ ...data.backdrop[metadata.index], building: metadata }]);
  let next;
  do { next = task.next(); } while (!next.done);
  const building = next.value.find(mesh => mesh.name === "building-block");
  building.updateMatrixWorld();
  const height = surfacePose(view, edge, point, 0).height;
  const ray = new THREE.Raycaster(new THREE.Vector3(point.x, height + 3, point.y), new THREE.Vector3(0, -1, 0), 0, 4);
  assert.equal(ray.intersectObject(building).length, 0);
  for (const mesh of next.value) mesh.geometry.dispose();
  for (const material of [view.cityMaterial, view.landmarkMaterial, view.advertMaterial]) material.dispose();
});

test("streamed roofs have curved transparent covers and pillars clear of the flyover", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { backdrop: [{ id: 8, kind: "roof", points: [[0, 0], [30, 0], [30, 12], [0, 12], [0, 0]] }] },
    nodes: { a: [-10, 6], b: [40, 6] },
    elevation: { node_heights: { a: 10, b: 10 } },
    groundMap: { roadIndex: { query: () => [{ id: "ab", a: "a", b: "b", width: 7, bridge: "yes" }] } },
    stream: { revision: 1 }, camera: { x: 0, y: 0 },
    scene: new THREE.Scene(), cityGroups: new Map(), cityQueue: [], buildings: [],
    rainRoofHeightAt: new WeakMap(),
    roofMaterial: new THREE.MeshBasicMaterial({ transparent: true, opacity: .48 }),
    roofPostMaterial: new THREE.MeshBasicMaterial(),
  });
  for (let i = 0; i < 10; i++) view.updateStreamedCity();
  assert.equal(view.buildingCount, 0);
  const [pillars, canopy] = view.buildings;
  assert.equal(canopy.name, "canopy-cover");
  assert(canopy.material.transparent && canopy.material.opacity < 1);
  const cover = canopy.geometry.getAttribute("position");
  const heights = Array.from({ length: cover.count }, (_, i) => cover.getY(i));
  assert(Math.min(...heights) >= 15.19, "eaves clear the elevated road");
  assert(Math.max(...heights) - Math.min(...heights) > 1, "cover has a raised center");
  const posts = pillars.geometry.getAttribute("position");
  assert.equal(posts.count / 36, 6);
  for (let i = 0; i < posts.count; i++) assert(Math.abs(posts.getZ(i) - 6) > 3.5);
  const edgeOnlyCover = [];
  view.buildCanopy({ points: [[0, 8], [30, 8], [30, 12], [0, 12]] }, edgeOnlyCover, []);
  assert(Math.min(...edgeOnlyCover.filter((_, i) => i % 3 === 1)) >= 15.19,
    "eaves clear a flyover even when only its edge overlaps the canopy");
  const crossingCover = [];
  view.buildCanopy({ points: [[0, 3], [30, 3], [30, 9], [0, 9]] }, crossingCover, []);
  assert(crossingCover.length > 0, "transparent flyover cover remains above the road");
  let disposed = false;
  canopy.geometry.addEventListener("dispose", () => { disposed = true; });
  view.camera.x = 10000;
  view.updateStreamedCity();
  assert(disposed);
  view.roofMaterial.dispose();
  view.roofPostMaterial.dispose();
});

test("each advertisement is either wall-mounted or projecting, with a wall fallback", () => {
  const view = Object.create(Map3DView.prototype);
  view.data = { driving: { widths: { primary: 9 } } };
  view.elevation = { buildings: [] };
  view.nodes = { a: [-100, 0], b: [100, 0] };
  const road = { a: "a", b: "b", kind: "primary", width: 9 };
  view.groundMap = { roadIndex: { query: () => [road] } };
  view.scene = new THREE.Scene();
  view.cityMaterial = new THREE.MeshBasicMaterial();
  view.advertMaterial = new THREE.MeshBasicMaterial();
  const sign = (left, bottom) => {
    const footprint = { kind: "building", building: { height: 15, base: 0 },
      points: [[left, bottom], [left + 15, bottom], [left + 15, bottom + 8], [left, bottom + 8]] };
    const task = view.cityGeometry([footprint]);
    let next;
    do { next = task.next(); } while (!next.done);
    const meshes = next.value;
    const geometry = meshes.find(mesh => mesh.name === "city-advertisements")?.geometry;
    const positions = geometry ? Array.from(geometry.getAttribute("position").array) : [];
    const uvs = geometry ? Array.from(geometry.getAttribute("uv").array) : [];
    for (const mesh of meshes) { view.scene.remove(mesh); mesh.geometry.dispose(); }
    return { positions, uvs };
  };
  const projecting = sign(10, 8);
  const wall = sign(13, 8);
  const restricted = sign(12, 6);
  const touching = sign(12, 0);
  assert.equal(projecting.positions.length / 3, 36, "one double-sided sign with four thickness faces");
  assert.notEqual(projecting.uvs[0], projecting.uvs[12], "reverse face remains readable");
  assert.equal(wall.positions.length / 3, 30, "wall sign includes four thickness faces");
  assert.equal(restricted.positions.length / 3, 30, "insufficient clearance falls back to a thick wall sign");
  assert.equal(touching.positions.length, 0, "advertisements do not obstruct road openings");
  assert.deepEqual(sign(10, 8), projecting, "placement remains stable across rebuilds");
  view.cityMaterial.dispose();
  view.advertMaterial.dispose();
});

test("unobstructed signs retain their design proportions and target a 7:3 projection mix", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: { primary: 9 } } }, elevation: { buildings: [] },
    nodes: { a: [-1000, 0], b: [10000, 0] }, scene: new THREE.Scene(),
    cityMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const road = { a: "a", b: "b", kind: "primary", width: 9 };
  view.groundMap = { roadIndex: { query: () => [road] } };
  let projecting = 0, total = 0;
  const sizes = new Set();
  for (let i = 0; i < 300; i++) {
    const left = i * 17, seed = Math.abs(Math.round((left + 7.5) * 13 + 24 * 7));
    if (seed % 3) continue;
    const footprint = { kind: "building", building: { height: 15, base: 0 },
      points: [[left, 20], [left + 15, 20], [left + 15, 28], [left, 28]] };
    const task = view.cityGeometry([footprint]);
    let result;
    do { result = task.next(); } while (!result.done);
    const mesh = result.value.find(item => item.name === "city-advertisements");
    const position = mesh.geometry.getAttribute("position");
    const width = Math.max(...Array.from({ length: 6 }, (_, index) =>
      Math.hypot(position.getX(index) - position.getX(0), position.getZ(index) - position.getZ(0))));
    const heights = Array.from({ length: 6 }, (_, index) => position.getY(index));
    const height = Math.max(...heights) - Math.min(...heights);
    assert(Math.abs(width / height - advertAspect(advertStyle(seed))) < .001);
    const expected = advertSize(advertStyle(seed), seed, position.count === 36 ? 6.4 : 8,
      15 - .3 - (position.count === 36 ? 5.1 : 3.2));
    assert(Math.abs(width - expected.width) < .001 && Math.abs(height - expected.height) < .001,
      "rendered geometry uses the enlarged dimensions where space permits");
    projecting += Number(position.count === 36);
    total++;
    sizes.add(height.toFixed(2));
    for (const item of result.value) { view.scene.remove(item); item.geometry.dispose(); }
  }
  assert(projecting / total >= .62 && projecting / total <= .78, `${projecting}/${total} project`);
  assert(sizes.size >= 3, "signs use different sizes");
  view.cityMaterial.dispose(); view.advertMaterial.dispose();
});

test("larger advertisements preserve size variation, proportions and placement limits", () => {
  for (const style of [0, 1, 3, 16]) {
    const sizes = Array.from({ length: 100 }, (_, seed) => advertSize(style, seed, 100, 100));
    const heights = [...new Set(sizes.map(size => size.height))].sort((a, b) => a - b);
    assert.equal(heights.length, 3);
    assert(Math.abs(heights[2] / heights[0] - 1.5) < 1e-10);
    assert(Math.abs(heights[1] - (advertAspect(style) < .7 ? 5.6 : 3.3)) < 1e-10);
    for (const size of sizes) assert(Math.abs(size.width / size.height - advertAspect(style)) < 1e-10);
    const limited = advertSize(style, 0, 2, 1);
    assert(limited.width <= 2 && limited.height <= 1);
  }
});

test("larger advertisements remain clear of roads", () => {
  const view = Object.assign(Object.create(Map3DView.prototype), {
    data: { driving: { widths: { primary: 9 } } }, nodes: { a: [-1000, 0], b: [1000, 0] },
    scene: new THREE.Scene(), cityMaterial: new THREE.MeshBasicMaterial(),
    facilityMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
  });
  const road = { a: "a", b: "b", kind: "primary", width: 9 };
  view.groundMap = { roadIndex: { query: () => [road] } };
  const build = (left, z) => {
    const task = view.cityGeometry([{ kind: "building", building: { height: 15, base: 0 },
      points: [[left, z], [left + 8, z], [left + 8, z + 8], [left, z + 8]] }]);
    let result;
    do { result = task.next(); } while (!result.done);
    const geometry = result.value.find(mesh => mesh.name === "city-advertisements")?.geometry;
    const positions = geometry ? Array.from(geometry.getAttribute("position").array) : [];
    for (const mesh of result.value) { view.scene.remove(mesh); mesh.geometry.dispose(); }
    return positions;
  };
  const open = Array.from({ length: 20 }, (_, i) => build(i * 10, 8))
    .find(positions => positions.length / 3 === 36);
  assert(open, "at least one eligible sign projects");
  assert(Math.min(...open.filter((_, i) => i % 3 === 2)) > 5,
    "projecting signs stay outside the road with clearance");
  const restricted = Array.from({ length: 20 }, (_, i) => build(i * 10, 5.2)).filter(positions => positions.length);
  assert(restricted.length > 0);
  assert(restricted.every(positions => positions.length / 3 === 30), "nearby road forces wall-mounted signs");
  view.cityMaterial.dispose(); view.facilityMaterial.dispose(); view.advertMaterial.dispose();
});

test("OSM building types tint apartment, commercial, and industrial facades differently", () => {
  const colorFor = building_type => {
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: { widths: {} } }, elevation: { buildings: [] },
      groundMap: { roadIndex: { query: () => [] } }, scene: new THREE.Scene(),
      cityMaterial: new THREE.MeshBasicMaterial(), landmarkMaterial: new THREE.MeshBasicMaterial(),
      advertMaterial: new THREE.MeshBasicMaterial(),
    });
    const task = view.cityGeometry([{ kind: "building", building: { height: 24, building_type },
      points: [[0, 0], [10, 0], [10, 10], [0, 10]] }]);
    let next;
    do { next = task.next(); } while (!next.done);
    const mesh = next.value.find(item => item.name === "building-block");
    const color = Array.from(mesh.geometry.getAttribute("color").array.slice(0, 3));
    for (const item of next.value) { view.scene.remove(item); item.geometry.dispose(); }
    view.cityMaterial.dispose(); view.landmarkMaterial.dispose(); view.advertMaterial.dispose();
    return color;
  };
  assert.notDeepEqual(colorFor("apartments"), colorFor("commercial"));
  assert.notDeepEqual(colorFor("commercial"), colorFor("industrial"));
});

test("clipped road junctions preserve continuous height across different grades", () => {
  const nodes = { a: [-30, 0], b: [0, 0], c: [30, 0], d: [0, 30] };
  const edges = [["a", "b"], ["b", "d"]].map(([a, b]) => ({
    id: a + b, a, b, way: a + b, name: "Local road", kind: "service", width: 4,
    bridge: "no", tunnel: "no", layer: "0", oneway: true,
  }));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    nodes, data: { driving: { widths: { service: 4 } } },
    elevation: { node_heights: { a: 5, b: 5, c: 5, d: 8 },
      road_profiles: {}, road_junctions: {}, pilot: { triangles: [] } },
    groundMap: { unique: edges, collisionLines: { all: () => [] } },
    camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
    scene: new THREE.Scene(), sceneSize: new THREE.Vector2(100, 100), asphaltTexture: null,
    *curbMarkings() { return []; },
  });
  Object.assign(view.data, { nodes, edges, elevation: view.elevation });
  const task = view.roadSurfaceGeometry();
  while (!task.next().done) {}
  const decks = view.structures.map(({ mesh }) => mesh).filter(mesh =>
    mesh.name === "level-separated-solid-road-decks" || mesh.name === "continuous-shared-node-road-joints");
  const height = (x, z) => {
    const ray = new THREE.Raycaster(new THREE.Vector3(x, 100, z), new THREE.Vector3(0, -1, 0), 0, 200);
    const hit = ray.intersectObjects(decks)[0];
    assert(hit, `road surface is missing at ${x}, ${z}`);
    return hit.point.y;
  };
  for (const z of [.2, .6, 1, 1.4, 1.8])
    assert(Math.abs(height(-.001, z) - height(.001, z)) < .01, "junction edges must meet without a vertical step");
  for (const x of [-1.8, -1.4, -.6, .001, .6, 1.4, 1.8]) {
    const before = height(x, 1.999), after = height(x, 2.001);
    assert(Math.abs(before - after) < .01, `clipped sections must meet continuously: ${before}, ${after}`);
  }
  for (const geometry of new Set(decks.map(mesh => mesh.geometry))) geometry.dispose();
  for (const resource of view.resources) resource.dispose();
});

test("road clipping combines same-level crossings but preserves different heights", () => {
  const nodes = { a: [-30, 0], b: [30, 0], c: [0, -30], d: [0, 30] };
  const edges = [["a", "b"], ["c", "d"]].map(([a, b]) => ({
    id: a + b, a, b, way: a + b, name: "Local road", kind: "service", width: 4,
    bridge: "no", tunnel: "no", layer: "0", oneway: true,
  }));
  for (const upper of [0, 6]) {
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { driving: { widths: { service: 4 } } },
      elevation: { node_heights: { a: 0, b: 0, c: upper, d: upper },
        road_profiles: {}, road_junctions: {}, pilot: { triangles: [] } },
      groundMap: { unique: edges, collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
      scene: new THREE.Scene(), sceneSize: new THREE.Vector2(100, 100), asphaltTexture: null,
      *curbMarkings() { return []; },
    });
    Object.assign(view.data, { nodes, edges, elevation: view.elevation });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    const decks = view.structures.map(({ mesh }) => mesh).filter(mesh => mesh.name === "level-separated-solid-road-decks");
    const ray = new THREE.Raycaster(new THREE.Vector3(.3, 100, .4), new THREE.Vector3(0, -1, 0), 0, 200);
    const heights = ray.intersectObjects(decks).map(hit => hit.point.y).sort((a, b) => a - b);
    assert.equal(heights.length, upper ? 2 : 1);
    assert(Math.abs(heights[0] - .08) < 1e-5);
    if (upper) assert(Math.abs(heights[1] - 6.08) < 1e-5);
    for (const geometry of new Set(decks.map(mesh => mesh.geometry))) geometry.dispose();
    for (const resource of view.resources) resource.dispose();
  }
});

test("overlapping connected ramps remain separate as their heights diverge", () => {
  const nodes = { a: [-30, 0], b: [0, 0], c: [-30, 0] };
  const edges = [["a", "b"], ["b", "c"]].map(([a, b]) => ({
    id: a + b, a, b, way: a + b, name: "Local road", kind: "service", width: 4,
    bridge: "yes", tunnel: "no", layer: "1", oneway: true,
  }));
  const view = Object.assign(Object.create(Map3DView.prototype), {
    nodes, data: { driving: { widths: { service: 4 } } },
    elevation: { node_heights: { a: 6, b: 0, c: 0 }, node_quality: { a: 1, b: 1, c: 1 },
      road_profiles: {}, road_junctions: {}, pilot: { triangles: [] } },
    groundMap: { unique: edges, collisionLines: { all: () => [] } },
    camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
    scene: new THREE.Scene(), sceneSize: new THREE.Vector2(100, 100), asphaltTexture: null,
    *curbMarkings() { return []; },
  });
  Object.assign(view.data, { nodes, edges, elevation: view.elevation });
  const task = view.roadSurfaceGeometry();
  while (!task.next().done) {}
  const decks = view.structures.map(({ mesh }) => mesh).filter(mesh => mesh.name === "level-separated-solid-road-decks");
  const ray = new THREE.Raycaster(new THREE.Vector3(-15, 100, .4), new THREE.Vector3(0, -1, 0), 0, 200);
  const heights = ray.intersectObjects(decks).map(hit => hit.point.y).sort((a, b) => a - b);
  assert.equal(heights.length, 2);
  assert(Math.abs(heights[0] - .08) < 1e-5);
  assert(Math.abs(heights[1] - 3.08) < 1e-5);
  for (const geometry of new Set(decks.map(mesh => mesh.geometry))) geometry.dispose();
  for (const resource of view.resources) resource.dispose();
});

test("3D road surfaces and tunnel shells blocking the taxi become transparent", () => {
  const previousDocument = globalThis.document;
  const previousWidth = globalThis.innerWidth, previousHeight = globalThis.innerHeight;
  globalThis.document = { timeline: { currentTime: 1000 } };
  globalThis.innerWidth = 1280; globalThis.innerHeight = 720;
  try {
    const view = Object.assign(Object.create(Map3DView.prototype), {
      camera: { x: 0, y: 0 }, cameraSmoothness: 1, chaseDistanceScale: 1, zoom: 1.65,
      data: { mapLabels: [{
        kind: "block", name: "Tower 1", zh: "1座", point: [0, 0],
        polygon: [[-5, -1], [5, -1], [5, 1], [-5, 1]],
      }], backdrop: [{ kind: "building", points: [[-5, -5], [5, -5], [5, 5], [-5, 5]] }] },
      mapLabelIndex: new SpatialGrid([{
        kind: "block", name: "Tower 1", zh: "1座", point: [0, 0],
        polygon: [[-5, -1], [5, -1], [5, 1], [-5, 1]],
      }], label => pointBounds(label.polygon)),
      edges: new Map([["road", { id: "road", a: "a", b: "b", name: "Local road", zh: "支路", tunnel: "yes" }]]),
      nodes: { a: [-4, 0], b: [4, 0] }, elevation: {},
      scene: new THREE.Scene(), lens: new THREE.PerspectiveCamera(), resources: [], structures: [],
      wetRoadUniform: { value: 0 },
      cameraReady: true, cameraHeading: 0, cameraRotationSpeed: .9, orbitYaw: 0,
      orbitPitch: Math.atan2(.6, .9), lastRender: 900, frameTimes: [], asphaltTexture: new THREE.Texture(),
      ground: { material: {} }, terrainTiles: [], boundaryOutline: { children: [] }, directionLines: {},
      taxi: new THREE.Object3D(), buildings: [], roadLabel: {}, updateStreamedCity() {},
      updateGroundDetail() {}, updateSkids() {}, updateRain() {}, updateRipples() {}, drawScene() {},
    });

    view.scene.fog = new THREE.Fog("#101a21", 0, 1);
    view.scene.background = new THREE.Color();
    view.lens.position.set(-43.2, 20, 0);
    const plane = (height, left, right) => [
      left, height, -5, right, height, -5, right, height, 5,
      left, height, -5, right, height, 5, left, height, 5,
    ];
    view.addRoadTile({ shell: [...plane(2.4, -3.5, -1.5), ...plane(-20, -90, -80)],
      deck: plane(1.9, -2.4, -.8), elevatedDeck: plane(1.6, -5, -.5),
      markings: plane(1.92, -2.4, -.8) });
    view.addRoadTile({ deck: plane(.08, -20, 0) });
    const shell = view.scene.children.find(mesh => mesh.name === "bridge-and-tunnel-shells");
    const [deck, elevatedDeck, markings, road] = view.scene.children.filter(mesh => mesh !== shell);
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(view.roadLabel.textContent, "Tower 1");
    assert(view.lens.position.distanceTo(view.taxi.position) > 20,
      "the chase camera must not be capped inside a building");
    assert.equal(shell.material.opacity, 0.12, "tunnel shell blocks the camera");
    assert.equal(deck.material.opacity, 0.12, "road deck blocks the camera");
    assert.equal(elevatedDeck.material.opacity, 0.12, "flyover deck blocks the camera");
    assert.equal(markings.material.opacity, 0.12, "road markings block the camera");
    assert.equal(road.material.opacity, 1, "the road underneath the taxi stays opaque");
    view.overview = true;
    view.data = { bounds: [-100, -100, 100, 100] };
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    for (const mesh of [shell, deck, elevatedDeck, markings, road]) {
      assert.equal(mesh.material.opacity, 1, "overview restores road surfaces");
    }
    view.overview = false;
    view.data.backdrop = [];
    view.cameraReady = false;
    view.render({ x: 100, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert(view.lens.position.distanceTo(view.taxi.position) > 20,
      "the normal chase camera remains active in tunnels");
    assert.equal(view.ground.material.transparent, true, "terrain fades in tunnels");
    view.render({ x: 101, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(view.chaseCameraSmoothed, true, "normal camera smoothing also applies in tunnels");
    for (const mesh of [shell, deck, elevatedDeck, markings, road]) {
      assert.equal(mesh.material.opacity, 1, "unobstructed surfaces return to normal");
    }
    view.edges.get("road").tunnel = "no";
    view.lens.position.set(-43.2, 10, 0);
    view.lookAt = new THREE.Vector3(10, 1, 0);
    view.cameraReady = true;
    view.lastRender = 900;
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(elevatedDeck.material.opacity, .12, "flyover also fades outside a tunnel");
    assert.equal(road.material.opacity, 1, "the current road remains opaque outside a tunnel");
  } finally {
    globalThis.document = previousDocument;
    globalThis.innerWidth = previousWidth; globalThis.innerHeight = previousHeight;
  }
});

test("road fading skips distant meshes and clears previously faded surfaces", () => {
  const edge = { id: "near", a: "a", b: "b", kind: "primary" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    nodes: { a: [-10, 0], b: [0, 0] }, data: { driving: { widths: { primary: 10 } } },
    elevation: { node_heights: { a: 0, b: 0 } },
    scene: new THREE.Scene(), sceneSize: new THREE.Vector2(100, 100),
    lens: new THREE.PerspectiveCamera(), resources: [], structures: [], asphaltTexture: new THREE.Texture(),
    roadFadeNeighbors: new Map([["a", [edge]], ["b", [edge]]]),
  });
  view.scene.fog = new THREE.Fog("#101a21", 65, 210);
  view.lens.position.set(-10, 10, 0); view.lens.lookAt(0, 0, 0); view.lens.updateMatrixWorld();
  const roof = x => [x, 5, -3, x + 2, 5, -3, x + 2, 5, 3,
    x, 5, -3, x + 2, 5, 3, x, 5, 3];
  view.addRoadTile({ deck: roof(-6), roadRanges: { deck: [{ edge, start: 0, end: 6 }] } });
  for (let i = 0; i < 100; i++) {
    view.addRoadTile({ deck: roof(1000 + i * 200),
      roadRanges: { deck: [{ edge: { ...edge, id: `far-${i}` }, start: 0, end: 6 }] } });
    view.structures.at(-1).mesh.raycast = () => { throw new Error("Distant road was raycast"); };
  }
  const ray = new THREE.Raycaster(new THREE.Vector3(-10, 10, 0),
    new THREE.Vector3(1, -1, 0).normalize(), 0, Math.sqrt(200));
  view.updateRoadFades(ray);
  const near = view.structures[0];
  assert.equal(near.mesh.geometry.getAttribute("roadFade").getX(0), 2);
  assert(near.overlay.visible);
  view.addRoadTile({ deck: roof(-6), roadRanges: { deck: [{ edge, start: 0, end: 6 }] } });
  view.updateRoadFades(ray);
  assert.equal(view.structures.at(-1).mesh.geometry.getAttribute("roadFade").getX(0), 2,
    "progressively arriving road geometry must invalidate the spatial index");
  view.updateRoadFades(null);
  assert.equal(near.mesh.geometry.getAttribute("roadFade").getX(0), 0);
  assert.equal(near.overlay.visible, false);
  for (const structure of view.structures) structure.mesh.geometry.dispose();
  for (const resource of view.resources) resource.dispose();
  view.asphaltTexture.dispose();
});

test("a garage exit fades as one structure only when it covers the taxi", () => {
  const first = { id: "first", way: 7, a: "a", b: "b", kind: "service", restricted: true, layer: "-1" };
  const second = { ...first, id: "second", a: "b", b: "c" };
  const view = Object.assign(Object.create(Map3DView.prototype), {
    nodes: { a: [0, 0], b: [10, 0], c: [20, 0] },
    data: { driving: { widths: { service: 4 } } },
    elevation: { node_heights: { a: 0, b: 0, c: 0 } },
    scene: new THREE.Scene(), sceneSize: new THREE.Vector2(100, 100),
    lens: new THREE.PerspectiveCamera(), resources: [], structures: [],
    buildingFadeUniforms: { buildingFadeWindow: { value: new THREE.Vector4() },
      buildingFadeLimits: { value: new THREE.Vector2() } },
    roadFadeNeighbors: new Map([["a", [first]], ["b", [first, second]], ["c", [second]]]),
  });
  const roof = (left, right) => [
    left, 5, -2, right, 5, -2, right, 5, 2,
    left, 5, -2, right, 5, 2, left, 5, 2,
  ];
  view.addRoadTile({ shell: [...roof(6.5, 10), ...roof(10, 20)],
    roadRanges: { shell: [{ edge: first, start: 0, end: 6 }, { edge: second, start: 6, end: 12 }] } });
  view.addRoadTile({ shell: roof(1000, 1010),
    roadRanges: { shell: [{ edge: { ...second, id: "remote" }, start: 0, end: 6 }] } });
  view.taxi = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
  view.taxi.position.set(5, 0, 0);
  view.scene.add(view.taxi);
  view.lens.position.set(5, 20, 0);
  view.lens.lookAt(5, 0, 0);
  view.lens.updateMatrixWorld();
  view.updateBuildingFadeWindow();
  const structure = view.structures[0], fade = structure.mesh.geometry.getAttribute("roadFade");
  view.updateRoadFades(view.cameraTaxiRay(new THREE.Vector3(5, 0, 0)));
  assert.deepEqual([fade.getX(0), fade.getX(6)], [2, 2],
    "the whole garage fades even when it covers only part of the taxi");
  assert.equal(view.structures[1].mesh.geometry.getAttribute("roadFade").getX(0), 2,
    "the same garage way fades across distant geometry batches");
  view.taxi.position.x = 30;
  view.updateBuildingFadeWindow();
  view.updateRoadFades(view.cameraTaxiRay(new THREE.Vector3(30, 0, 0)));
  assert.deepEqual([fade.getX(0), fade.getX(6)], [0, 0], "the garage exit stays visible when unobstructed");
  assert.equal(view.structures[1].mesh.geometry.getAttribute("roadFade").getX(0), 0);
  view.taxi.geometry.dispose(); view.taxi.material.dispose();
  structure.mesh.geometry.dispose();
  view.structures[1].mesh.geometry.dispose();
  for (const resource of view.resources) resource.dispose();
});

test("Cordis garage ramp does not force the camera to tunnel height", () => {
  const district = JSON.parse(readFileSync(new URL("../data/district.json", import.meta.url)));
  const ramp = district.edges.filter(item => item.way === 316844054);
  assert.equal(ramp.length, 5, "Cordis exit road must exist");
  const edge = ramp[1];
  const [a, b] = [district.nodes[edge.a], district.nodes[edge.b]];
  const car = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, heading: 0, edge: edge.id };
  const { node_heights } = JSON.parse(readFileSync(new URL("../data/elevation.json", import.meta.url)));
  const previousDocument = globalThis.document;
  const previousWidth = globalThis.innerWidth, previousHeight = globalThis.innerHeight;
  globalThis.document = { timeline: { currentTime: 1000 } };
  globalThis.innerWidth = 1280; globalThis.innerHeight = 720;
  try {
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog("#101a21", 1, 200);
    scene.background = new THREE.Color();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { backdrop: district.backdrop, mapLabels: [] }, nodes: district.nodes,
      edges: new Map(ramp.map(item => [item.id, item])), elevation: { node_heights }, scene,
      camera: { x: 0, y: 0 }, cameraSmoothness: 0, cameraRotationSpeed: .9,
      cameraHeading: 0, cameraReady: false, chaseDistanceScale: 1, zoom: 1.65,
      orbitYaw: .5, orbitPitch: 1, lastRender: 900, frameTimes: [],
      lens: new THREE.PerspectiveCamera(), taxi: new THREE.Object3D(),
      ground: { material: {} }, terrainTiles: [], boundaryOutline: { children: [] }, directionLines: {},
      wetRoadUniform: { value: 0 }, roadLabel: {}, updateStreamedCity() {}, updateGroundDetail() {},
      updateSkids() {}, updateQueueTaxis() {}, updateRain() {}, updateRipples() {},
      updateBuildingFades() {}, updateRoadFades() {}, drawScene() {},
    });
    view.render(car, null, "en", null);
    assert(view.lens.position.y - view.taxi.position.y > 10, "camera must rise freely above the garage exit");
    assert.equal(view.orbitPitch, 1, "interior camera pitch must not be reset");
    assert.equal(view.orbitYaw, .5, "interior camera yaw must not be reset");
    view.data.backdrop = [];
    for (const item of ramp) {
      const [start, end] = [district.nodes[item.a], district.nodes[item.b]];
      for (const t of [.1, .5, .9]) {
        Object.assign(car, { edge: item.id, x: start[0] * (1 - t) + end[0] * t,
          y: start[1] * (1 - t) + end[1] * t });
        view.cameraReady = false;
        view.render(car, null, "en", null);
        assert(view.lens.position.y - view.taxi.position.y > 10,
          "streaming footprints must not affect garage cameras along the ramp");
      }
    }
    car.edge = edge.id;
    view.edges.set(edge.id, { ...edge, restricted: false, tunnel: "yes" });
    view.cameraReady = false;
    view.render(car, null, "en", null);
    assert(view.lens.position.distanceTo(view.taxi.position) > 20, "public tunnels use the normal camera");
    assert.equal(view.ground.material.transparent, true, "public tunnel terrain fades");
  } finally {
    globalThis.document = previousDocument;
    globalThis.innerWidth = previousWidth; globalThis.innerHeight = previousHeight;
  }
});

for (const legacy of [false, true]) {
  test(`the orange Park Avenue podium stays opaque at the observed upper-road camera pose${legacy ? " with legacy data" : ""}`, () => {
    const feature = JSON.parse(readFileSync(new URL("../data/building-models.json", import.meta.url)))
      .features.find(feature => feature.building.model_id.endsWith("R0_721"));
    if (legacy) delete feature.building.visual_type;
    const opaque = new THREE.MeshBasicMaterial({ vertexColors: true });
    const faded = opaque.clone();
    faded.transparent = true; faded.opacity = .12; faded.depthWrite = false;
    const view = Object.assign(Object.create(Map3DView.prototype), {
      lens: new THREE.PerspectiveCamera(), scene: new THREE.Scene(), resources: [],
      sceneSize: new THREE.Vector2(1385, 677), data: { backdrop: [feature] },
      cityMaterial: opaque, taxi: new THREE.Mesh(new THREE.BoxGeometry(1.35, 1.3, 2.61)),
    });
    view.taxi.geometry.translate(0, .7, 0);
    view.taxi.position.set(-645.3991798178698, 17.807404070146713, -223.33471643375583);
    view.lens.position.set(-616.9272379666367, 52.963654070146774, -178.94707362789538);
    view.lens.quaternion.set(-.27248486726988347, .2697377669472266, .07988068484900185, .920115541863788);
    view.lens.projectionMatrix.fromArray([1.0983794154138977, 0, 0, 0, 0, 2.2460367739042155, 0, 0,
      0, -.08000000000000006, -1.0001200072004321, -1, 0, 0, -.6000360021601296, 0]);
    view.configureBuildingFade(opaque, faded);
    const task = view.cityGeometry([feature]);
    let next;
    do { next = task.next(); } while (!next.done);
    view.buildings = next.value;
    const mesh = view.buildings[0];
    try {
      view.updateBuildingFades(view.taxi.position);
      assert.equal(view.cameraTaxiRay(view.taxi.position).intersectObject(mesh, false).length, 0);
      assert.equal(mesh.userData.cityFadeRanges[0].feature.faded, false,
        "the actual orange podium must not fade when its geometry does not block the upper taxi");
      assert.equal(mesh.material, opaque, "preserve the orange podium's original building material");
      assert.equal(mesh.userData.cityPlatform, false, "do not turn the podium into grey paving");
      view.taxi.position.y = 7;
      view.updateBuildingFades(view.taxi.position);
      assert.equal(mesh.userData.cityFadeRanges[0].feature.faded, true,
        "the same podium must still fade when it covers a lower-level taxi");
    } finally {
      mesh.geometry.dispose();
      view.taxi.geometry.dispose();
      for (const resource of view.resources) resource.dispose();
    }
  });
}

test("open platforms stay opaque above the deck and fade only when blocking a taxi below", () => {
  const opaque = new THREE.MeshBasicMaterial({ vertexColors: true });
  const faded = opaque.clone();
  faded.transparent = true; faded.opacity = .12; faded.depthWrite = false;
  const view = Object.assign(Object.create(Map3DView.prototype), {
    lens: new THREE.PerspectiveCamera(50, 1, .1, 100), scene: new THREE.Scene(),
    sceneSize: new THREE.Vector2(1280, 720), resources: [], data: { backdrop: [] },
    platformMaterial: opaque, taxi: new THREE.Mesh(new THREE.BoxGeometry(2, 1.2, 4)),
  });
  view.taxi.geometry.translate(0, .7, 0);
  view.configureBuildingFade(opaque, faded);
  const features = [0, 25].map(x => {
    const geometry = new THREE.BoxGeometry(20, 1, 20);
    geometry.translate(x, 6.5, 0);
    const feature = { kind: "building", points: [[x-10, -10], [x+10, -10], [x+10, 10], [x-10, 10]],
      building: { visual_type: "platform", base: 6, height: 1, model: {
        positions: [...geometry.getAttribute("position").array], indices: [...geometry.index.array],
      } } };
    geometry.dispose();
    return feature;
  });
  const task = view.cityGeometry(features);
  let next;
  do { next = task.next(); } while (!next.done);
  view.buildings = next.value;
  const mesh = view.buildings[0], [platform, neighbour] = mesh.userData.cityFadeRanges;
  const update = (taxiHeight, cameraHeight, cameraZ, taxiX = 0) => {
    view.taxi.position.set(taxiX, taxiHeight, 0);
    view.lens.position.set(taxiX, cameraHeight, cameraZ);
    view.lens.lookAt(taxiX, taxiHeight + .7, 0);
    view.updateBuildingFades(view.taxi.position);
  };
  try {
    update(7.1, 17, 25);
    assert.equal(platform.feature.faded, false, "driving on top must keep the platform opaque");
    update(7.1, 5, 25);
    assert.equal(platform.feature.faded, false, "a low camera must not fade the deck supporting the taxi");
    update(6.9, 17, 25, -11.2);
    assert.equal(platform.feature.faded, false, "slightly higher pavement beside the taxi must not fade");
    update(0, 15, 25);
    assert.equal(platform.feature.faded, true, "a platform between the camera and lower taxi must fade");
    assert.equal(neighbour.feature.faded, false, "another platform in the same batch must remain opaque");
    update(0, 3, 6);
    assert.equal(platform.feature.faded, false, "a camera beneath the deck already sees the taxi unobstructed");
    update(7.1, 17, 25);
    assert.equal(platform.feature.faded, false, "returning to the upper level restores opacity");
    view.overview = true;
    update(0, 15, 25);
    assert.equal(platform.feature.faded, false, "overview keeps the full platform visible");
  } finally {
    mesh.geometry.dispose();
    view.taxi.geometry.dispose();
    for (const resource of view.resources) resource.dispose();
  }
});

test("whole-building fading uses the 2x taxi region without fading unrelated batch members", () => {
  const previousDocument = globalThis.document;
  const previousWidth = globalThis.innerWidth, previousHeight = globalThis.innerHeight;
  globalThis.document = { timeline: { currentTime: 1000 } };
  globalThis.innerWidth = 1280; globalThis.innerHeight = 720;
  const materials = [];
  try {
    const opaque = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    const faded = opaque.clone();
    faded.transparent = true; faded.opacity = .12;
    materials.push(opaque, faded);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      camera: { x: 0, y: 0 }, cameraSmoothness: 0, chaseDistanceScale: 1, zoom: 1.65,
      data: { mapLabels: [] }, edges: new Map([["road", { id: "road", a: "a", b: "b", tunnel: "no" }]]),
      nodes: { a: [-100, 0], b: [100, 0] }, elevation: {},
      scene: new THREE.Scene(), lens: new THREE.PerspectiveCamera(), structures: [],
      cameraReady: false, cameraHeading: 0, cameraRotationSpeed: .9, orbitYaw: 0,
      orbitPitch: Math.atan2(.6, .9), lastRender: 900, frameTimes: [],
      ground: { material: {} }, terrainTiles: [], boundaryOutline: { children: [] }, directionLines: {},
      taxi: new THREE.Object3D(), buildings: [], roadLabel: {},
      cityMaterial: opaque, fadedCityMaterial: faded, resources: [], sceneSize: new THREE.Vector2(1280, 720),
      updateStreamedCity() {}, updateGroundDetail() {}, updateSkids() {}, drawScene() {},
    });
    view.taxi.add(new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4)));
    view.configureBuildingFade(opaque, faded);
    view.scene.fog = {};
    const positions = [];
    for (const z of [-12, 12]) {
      positions.push(-35, 0, z, -15, 0, z, -15, 30, z,
        -35, 0, z, -15, 30, z, -35, 30, z);
    }
    positions.push(-50, 0, -30, 10, 0, -30, 10, 0, 30,
      -50, 0, -30, 10, 0, 30, -50, 0, 30);
    const wall = new THREE.BoxGeometry(1, 40, 10);
    wall.translate(-18, 15, 0);
    const task = view.cityGeometry([
      { kind: "building", points: [[-50, -30], [10, -30], [10, 30], [-50, 30]],
        building: { base: 0, height: 30, model: { positions, indices: Array.from({ length: positions.length / 3 }, (_, i) => i) } } },
      { kind: "building", points: [[-19, -5], [-17, -5], [-17, 5], [-19, 5]],
        building: { base: -5, height: 40, model: {
          positions: [...wall.getAttribute("position").array], indices: [...wall.index.array],
        } } },
    ]);
    wall.dispose();
    let next;
    do { next = task.next(); } while (!next.done);
    view.buildings = next.value;
    const clear = view.buildings[0];
    const blocker = new THREE.Mesh(new THREE.BoxGeometry(1, 40, 10), opaque);
    blocker.geometry.translate(-18, 15, 0);
    blocker.geometry.computeBoundingSphere();
    view.addBuildingFadeOverlay(blocker);
    view.buildings.push(blocker);
    const advert = new THREE.Mesh(blocker.geometry.clone(), opaque);
    view.advertMaterial = opaque;
    advert.userData.cityAdvertisement = true;
    advert.userData.cityFadeRanges = [{ ...blocker.userData.cityFadeRanges[0] }];
    view.buildings.push(advert);
    const floor = new THREE.Mesh(new THREE.BoxGeometry(20, .1, 20), opaque);
    floor.geometry.translate(0, -.05, 0);
    floor.geometry.computeBoundingSphere();
    view.buildings.push(floor);
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(clear.material.opacity, 1, "a platform below the taxi and walls beside its sightline must stay opaque");
    assert.equal(clear.userData.cityFadeRanges[0].feature.faded, false, "empty sightline space must not fade a whole building");
    assert.equal(clear.userData.cityFadeRanges[1].feature.faded, true, "the actual blocker in this batch must fade entirely");
    assert([...blocker.geometry.getAttribute("buildingFade").array].every(value => value === 1),
      "every vertex of a selected building must fade, not just the local cutout");
    assert.ok(view.buildingFadeUniforms, "selection must use a screen-space taxi region, not a centre ray");
    assert.equal(floor.material, opaque, "a podium surface below the taxi must not be masked");
    assert.equal(floor.userData.buildingFadeOverlay.visible, false);
    for (const [width, height, zoom, heading, quality] of [
      [1280, 720, 1.65, 0, 1], [390, 844, .8, .7, .5], [1920, 1080, 3, 1.4, .75],
    ]) {
      globalThis.innerWidth = width; globalThis.innerHeight = height;
      view.zoom = zoom;
      view.sceneSize.set(width * quality, height * quality);
      view.render({ x: 0, y: 0, heading, edge: "road" }, null, "en", null);
      const vertices = view.taxi.children[0].geometry.getAttribute("position");
      const projected = Array.from({ length: vertices.count }, (_, i) =>
        new THREE.Vector3().fromBufferAttribute(vertices, i)
          .applyMatrix4(view.taxi.children[0].matrixWorld).project(view.lens));
      const widthOnScreen = (Math.max(...projected.map(p => p.x)) - Math.min(...projected.map(p => p.x))) * width / 2;
      const heightOnScreen = (Math.max(...projected.map(p => p.y)) - Math.min(...projected.map(p => p.y))) * height / 2;
      const window = view.buildingFadeUniforms.buildingFadeWindow.value;
      assert.ok(Math.abs(window.z * width - 2 * widthOnScreen) < 1e-8, "cutout width is twice the projected taxi width");
      assert.ok(Math.abs(window.w * height - 2 * heightOnScreen) < 1e-8, "cutout height is twice the projected taxi height");
    }
    blocker.geometry.translate(100, 0, 0);
    blocker.geometry.computeBoundingSphere();
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    const fadeAmount = () => blocker.geometry.getAttribute("buildingFade").getX(0);
    assert.equal(fadeAmount(), 1, "leaving the selection starts restoration without an opacity jump");
    globalThis.document.timeline.currentTime = 1100;
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(fadeAmount(), .5, "restoration is halfway complete after 100 ms");
    assert.equal(advert.geometry.getAttribute("buildingFade").getX(0), .5,
      "attached advertisements must restore with their parent building");
    globalThis.document.timeline.currentTime = 1199;
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert(Math.abs(fadeAmount() - .005) < 1e-6, "restoration must not finish before 200 ms");
    globalThis.document.timeline.currentTime = 1200;
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(fadeAmount(), 0, "restoration finishes at exactly 200 ms");
    assert.equal(blocker.material, opaque, "geometry beyond the taxi must not fade");
    view.cameraReady = false;
    view.zoom = 1.65;
    blocker.geometry.translate(-100, 0, 0);
    blocker.geometry.computeBoundingSphere();
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(fadeAmount(), 1, "a new blocking event fades immediately");
    blocker.geometry.translate(100, 0, 0);
    blocker.geometry.computeBoundingSphere();
    globalThis.document.timeline.currentTime = 1210;
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    globalThis.document.timeline.currentTime = 1310;
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(fadeAmount(), .5);
    blocker.geometry.translate(-100, 0, 0);
    blocker.geometry.computeBoundingSphere();
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(fadeAmount(), 1, "re-entering during restoration returns immediately to faded opacity");
    view.reducedMotion = true;
    blocker.geometry.translate(100, 0, 0);
    blocker.geometry.computeBoundingSphere();
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    assert.equal(fadeAmount(), 0, "reduced motion skips the restoration animation");
    view.overview = true;
    view.data.bounds = [-100, -100, 100, 100];
    view.render({ x: 0, y: 0, heading: 0, edge: "road" }, null, "en", null);
    for (const building of view.buildings) {
      assert.equal(building.material, opaque, "overview restores the full opaque surface");
      assert.equal(building.userData.buildingFadeOverlay.visible, false);
    }
    for (const mesh of view.buildings) mesh.geometry.dispose();
    view.taxi.children[0].geometry.dispose();
    for (const resource of view.resources) resource.dispose();
  } finally {
    for (const material of materials) material.dispose();
    globalThis.document = previousDocument;
    globalThis.innerWidth = previousWidth; globalThis.innerHeight = previousHeight;
  }
});
