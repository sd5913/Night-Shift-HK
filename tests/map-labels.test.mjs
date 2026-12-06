import assert from "node:assert/strict";
import test from "node:test";
import { MapView, roadAreaLabel } from "../web/map.mjs";

test("unnamed local roads show only a named area or building they overlap", () => {
  const labels = [
    { kind: "estate", name: "Sorrento", zh: "擎天半島", point: [5, 5],
      polygon: [[0, 0], [10, 0], [10, 10], [0, 10]] },
    { kind: "block", name: "Tower 1", zh: "1座", point: [25, 5],
      polygon: [[20, 0], [30, 0], [30, 10], [20, 10]] },
  ];
  const edge = { name: "Local road", zh: "支路" };
  assert.equal(roadAreaLabel(edge, [[2, 5], [8, 5]], labels, "en"), "Sorrento");
  assert.equal(roadAreaLabel(edge, [[-5, 5], [15, 5]], labels, "en"), "Sorrento");
  assert.equal(roadAreaLabel(edge, [[22, 5], [28, 5]], labels, "zh"), "1座");
  assert.equal(roadAreaLabel(edge, [[12, 5], [18, 5]], labels, "en"), "Local road");
  assert.equal(roadAreaLabel({ name: "Nathan Road", zh: "彌敦道" },
    [[2, 5], [8, 5]], labels, "en"), "Nathan Road");
});

test("zoomed-out labels prioritize districts, avoid overlaps and follow the language", () => {
  const labels = [
    { id: "1", kind: "suburb", name: "Mong Kok", zh: "旺角", point: [0, 0] },
    { id: "2", category: "shop=mall", name: "Overlapping mall", zh: "商場", point: [1, 0] },
    { id: "3", category: "railway=station", name: "Station", zh: "車站", point: [400, 0] },
  ];
  const texts = [];
  const context = {
    save() {}, restore() {}, strokeText() {},
    fillText(text) { texts.push(text); },
    measureText(text) { return { width: text.length * parseFloat(this.font.replace("bold ", "")) / 2 }; },
  };
  const view = Object.assign(Object.create(MapView.prototype), {
    compact: true, interactive: false, lang: "en", overviewLabelIndex: { query: () => labels },
  });
  view.drawOverviewLabels(context, [-500, -100, 500, 100], .5);
  assert.deepEqual(texts, ["Mong Kok", "Station"]);
  texts.length = 0;
  view.lang = "zh";
  view.drawOverviewLabels(context, [-500, -100, 500, 100], .9);
  assert.deepEqual(texts, ["旺角", "車站"]);
  texts.length = 0;
  view.drawOverviewLabels(context, [-500, -100, 500, 100], .91);
  assert.deepEqual(texts, []);
});

test("backdrop detail labels use the actual zoom instead of the rounded tile scale", () => {
  const texts = [];
  const context = {
    measureText() { return { width: 20 }; }, strokeText() {},
    fillText(text) { texts.push(text); },
  };
  const view = Object.assign(Object.create(MapView.prototype), {
    ratio: 1, compact: false, lang: "en", labelZoom: .9,
    mapLabelIndex: { query: () => [{ kind: "hotel", name: "Hotel", point: [0, 0] }] },
  });
  view.drawMapLabels(context, [-10, -10, 10, 10], 1);
  assert.deepEqual(texts, []);
  view.labelZoom = 1;
  view.drawMapLabels(context, [-10, -10, 10, 10], 1);
  assert.deepEqual(texts, ["Hotel"]);
});
