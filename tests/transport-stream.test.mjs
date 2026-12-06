import assert from "node:assert/strict";
import test from "node:test";
import { VisualStream } from "../web/map-stream.mjs";
import { MapView } from "../web/map.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));

test("transport follows chunk loads and eviction without duplicating a shared sign", async () => {
  const keys = Array.from({ length: 66 }, (_, x) => `${x}:0`);
  const feature = { id: "taxi-1", kind: "taxi", point: [1, 1], name: "", zh: "", ref: "" };
  const data = { backdrop: [], transport: [], visualChunks: { version: "v1", size: 256, keys } };
  const stream = new VisualStream(data, { fetcher: async url => {
    const x = Number(url.split("/").at(-2));
    return { ok: true, json: async () => ({ version: "v1", key: `${x}:0`, backdrop: [],
      transport: x <= 1 ? [feature] : [] }) };
  } });
  stream.interest("player", [0, 0, 511, 10], 0);
  while (stream.pending.size) await tick();
  assert.deepEqual(data.transport, [feature]);
  stream.interest("player", [256, 0, 65 * 256, 10], 1000);
  while (stream.pending.size) await tick();
  assert.equal(stream.cache.has("0:0"), false);
  assert.deepEqual(data.transport, [feature], "the second chunk retains the shared sign");
  stream.interest("player", [2 * 256, 0, 65 * 256, 10], 2000);
  while (stream.pending.size) await tick();
  assert.deepEqual(data.transport, []);
  stream.dispose();
});

test("map transport index follows replacement of streamed features", () => {
  const first = { id: "a", kind: "bus", point: [0, 0] };
  const second = { id: "b", kind: "bus", point: [500, 0] };
  const data = { nodes: {}, edges: [], backdrop: [], transport: [first] };
  const view = Object.assign(Object.create(MapView.prototype), { data, unique: [] });
  view.spatialIndexes();
  assert.deepEqual(view.transportIndex.query([-1, -1, 1, 1]), [first]);
  data.transport = [second];
  view.spatialIndexes();
  assert.deepEqual(view.transportIndex.query([-1, -1, 1, 1]), []);
  assert.deepEqual(view.transportIndex.query([499, -1, 501, 1]), [second]);
});

test("malformed or conflicting transport chunks fail without replacing loaded features", async () => {
  const feature = { id: "stop-1", kind: "bus", point: [1, 1] };
  const data = { backdrop: [], transport: [], visualChunks: { version: "v1", size: 256, keys: ["0:0", "1:0"] } };
  const errors = [];
  let bad = { ...feature, point: [1, null] };
  const stream = new VisualStream(data, {
    fetcher: async url => {
      const x = Number(url.split("/").at(-2));
      return { ok: true, json: async () => ({ version: "v1", key: `${x}:0`, backdrop: [],
        transport: [x ? bad : feature] }) };
    },
    onError: error => errors.push(error.message),
  });
  stream.interest("player", [0, 0, 10, 10], 0);
  while (stream.pending.size) await tick();
  stream.interest("player", [256, 0, 266, 10], 1000);
  while (stream.pending.size) await tick();
  assert.match(errors[0], /Invalid transport/);
  assert.deepEqual(data.transport, [feature]);
  bad = { ...feature, point: [257, 1] };
  stream.failures.clear();
  stream.pump();
  while (stream.pending.size) await tick();
  assert.match(errors[1], /Conflicting transport/);
  assert.deepEqual(data.transport, [feature]);
  stream.dispose();
});
