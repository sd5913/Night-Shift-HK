import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const base = process.argv[2] ?? "http://127.0.0.1:8000";
const response = await fetch(`${base}/api/map?stream=true`);
if (!response.ok) throw new Error(`Map request failed: HTTP ${response.status}`);
const core = Buffer.from(await response.arrayBuffer());
const data = JSON.parse(core);
if (!data.elevation || !data.visualChunks) throw new Error("The streamed map must include elevation");

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path)
      : /\.(mjs|js)$/.test(entry.name) ? [path] : [];
  });
}
function fingerprintSources() {
  const hash = createHash("sha256").update(core);
  for (const path of sourceFiles(resolve(root, "web")).sort()) {
    hash.update(relative(root, path)).update("\0").update(readFileSync(path));
  }
  hash.update("tools/prepare_road_geometry.mjs\0").update(readFileSync(resolve(root, "tools", "prepare_road_geometry.mjs")));
  return hash.digest("hex");
}
const fingerprint = fingerprintSources();
const { Map3DView } = await import("../web/map3d.mjs");
const { MapView } = await import("../web/map.mjs");
const { staticCollisionLines } = await import("../web/collision-lines.mjs");
const outputRoot = resolve(process.argv[3] ?? resolve(root, "data", "road-geometry"));
const destination = resolve(outputRoot, fingerprint);
mkdirSync(outputRoot, { recursive: true });
if (existsSync(destination)) throw new Error(`Road geometry package already exists: ${destination}`);
const output = mkdtempSync(resolve(outputRoot, ".building-"));

let batch = [], batches = 0, bytes = 0;
function writeBatch() {
  if (!batch.length) return;
  const arrays = [];
  let offset = 0;
  const encode = value => {
    if (value instanceof Float32Array) {
      const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      const result = { $float32: [offset, value.length] };
      arrays.push(buffer); offset += buffer.length;
      return result;
    }
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
    return value;
  };
  const header = Buffer.from(JSON.stringify(batch.map(encode)));
  const padding = (4 - header.length % 4) % 4;
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  const compressed = gzipSync(Buffer.concat([length, header, Buffer.alloc(padding), ...arrays]), { level: 1 });
  writeFileSync(resolve(output, `${batches}.bin.gz`), compressed);
  bytes += compressed.length;
  batches++;
  batch = [];
  if (batches % 25 === 0) console.log(`${batches} batches, ${Math.round(bytes / 1048576)} MiB`);
}
function save(record) {
  batch.push(record);
  if (batch.length >= 16) writeBatch();
}
function ranges(items) {
  return items.map(({ edge, start, end }) => ({ edge: edge.id, start, end }));
}
const seen = new Set();
const unique = data.edges.filter(edge => {
  const key = `${edge.way}:${[edge.a, edge.b].sort().join(":")}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});
const groundMap = Object.assign(Object.create(MapView.prototype), {
  data, unique, collisionLines: staticCollisionLines(data),
});
groundMap.spatialIndexes();
const view = Object.assign(Object.create(Map3DView.prototype), {
  data, nodes: data.nodes, edges: new Map(data.edges.map(edge => [edge.id, edge])),
  elevation: data.elevation, groundMap, stream: {}, camera: { x: 0, y: 0 },
  resources: [], structures: [], scene: { add() {} }, asphaltTexture: null,
  curbWorkerPending: false, curbWorkerDone: true,
  addPilotBridge() {},
  addRoadTile(tile) {
    const result = {};
    for (const [key, value] of Object.entries(tile)) {
      if (key === "roadRanges") {
        result[key] = Object.fromEntries(Object.entries(value).map(([kind, items]) => [kind, ranges(items)]));
      } else if (key === "colors") {
        result[key] = Object.fromEntries(Object.entries(value).map(([kind, values]) => [kind, Float32Array.from(values)]));
      } else {
        result[key] = Float32Array.from(value);
      }
    }
    save({ type: "tile", tile: result });
  },
  addRoadJoints(positions, colors, items) {
    save({ type: "joints", positions: Float32Array.from(positions), colors: Float32Array.from(colors),
      ranges: ranges(items) });
  },
});
console.log(`Building global roads for ${data.visualChunks.version}`);
for (const ignored of view.roadSurfaceGeometry()) {}
console.log("Building global curbs");
for (const positions of view.curbMarkings(true)) {
  if (positions) save({ type: "tile", tile: { yellow: positions } });
}
writeBatch();
if (fingerprintSources() !== fingerprint) throw new Error("Road geometry sources changed during the build");
writeFileSync(resolve(output, "manifest.json"), JSON.stringify({ fingerprint, batches, bytes }));
renameSync(output, destination);
console.log(`Built ${batches} batches, ${Math.round(bytes / 1048576)} MiB: ${destination}`);
