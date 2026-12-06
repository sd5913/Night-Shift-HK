import { test, expect } from "@playwright/test";
import { useLegacyInitialView } from "./driving-view.mjs";

test("the open map displays packaged district and landmark labels", async ({ page }) => {
  await useLegacyInitialView(page);
  await page.addInitScript(() => {
    window.popupTexts = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      if (this.canvas.id === "popup-map") window.popupTexts.push(text);
      return fillText.call(this, text, ...args);
    };
  });
  await page.goto("/");
  const places = await (await page.request.get("/api/places")).json();
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await page.locator("#view-mode").click();
  await expect(page.locator("#map-popup")).toBeVisible();
  await expect.poll(async () => page.evaluate(({ districts, landmarks }) => ({
    district: window.popupTexts.some(text => districts.includes(text)),
    landmark: window.popupTexts.some(text => landmarks.includes(text)),
  }), {
    districts: places.district_labels.map(label => label.name),
    landmarks: places.overview_landmarks.map(label => label.name),
  })).toEqual({ district: true, landmark: true });
});

test("zoomed-out labels render on the expanded map and minimap", async ({ page }) => {
  await page.goto("/");
  const places = await (await page.request.get("/api/places")).json();
  expect(places.district_labels.some(label => label.name === "Mong Kok" && label.zh === "旺角")).toBe(true);
  expect(places.overview_landmarks.some(label => label.category === "shop=mall")).toBe(true);
  expect(places.overview_landmarks.some(label => label.category === "railway=station")).toBe(true);
  const result = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=destination-labels-1");
    const labels = [
      { id: "1", kind: "suburb", name: "Mong Kok", zh: "旺角", point: [0, 0] },
      { id: "2", category: "shop=mall", name: "Mall", zh: "商場", point: [100, 0] },
    ];
    const texts = [], fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      texts.push(text);
      return fillText.call(this, text, ...args);
    };
    try {
      const render = (interactive, lang, zoom) => {
        const canvas = document.createElement("canvas");
        Object.defineProperties(canvas, { clientWidth: { value: 500 }, clientHeight: { value: 300 } });
        const data = { edges: [], nodes: {}, backdrop: [], bounds: [-500, -500, 500, 500],
          driving: {}, overviewLabels: labels };
        const view = new MapView(canvas, data, [], { compact: true, interactive });
        view.zoom = zoom;
        view.drawTiles = () => view.spatialIndexes();
        view.render({ x: 0, y: 0, heading: 0 }, null, lang);
        const result = [...texts];
        texts.length = 0;
        return result;
      };
      return { expanded: render(true, "en", .5), minimap: render(false, "zh", .9),
        closeUp: render(true, "en", 1) };
    } finally {
      CanvasRenderingContext2D.prototype.fillText = fillText;
    }
  });
  expect(result.expanded).toEqual(expect.arrayContaining(["Mong Kok", "Mall"]));
  expect(result.minimap).toEqual(expect.arrayContaining(["旺角", "商場"]));
  expect(result.closeUp).not.toContain("Mong Kok");
});

test("the active map marker uses the destination description", async ({ page }) => {
  await page.goto("/data-license.html");
  const texts = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=destination-labels-1");
    const canvas = document.createElement("canvas");
    canvas.style.width = "400px"; canvas.style.height = "300px";
    document.body.append(canvas);
    const stop = { id: "shop", name: "Near Shop", zh: "商店附近", point: [0, 0] };
    const view = new MapView(canvas, {
      bounds: [-500, -500, 500, 500], nodes: {}, edges: [], backdrop: [], driving: {},
    }, [stop], { compact: true, interactive: true });
    view.drawTiles = () => {};
    const texts = [], fillText = view.ctx.fillText.bind(view.ctx);
    view.ctx.fillText = (text, ...args) => { texts.push(text); fillText(text, ...args); };
    view.render({ x: 0, y: 0, heading: 0 }, {
      phase: "onboard", destination: "shop", destination_name: "Near Shop · Nathan Road · Yau Tsim Mong District",
      closed: [], traffic: {},
    }, "en");
    canvas.remove();
    return texts;
  });
  expect(texts).toContain("Near Shop · Nathan Road · Yau Tsim Mong District");
});

test("the map renders estate, car park, hotel and close-up block labels", async ({ page }) => {
  await page.goto("/");
  const { map_labels: packagedLabels } = await (await page.request.get("/api/places")).json();
  for (const [kind, name] of [
    ["estate", "Sorrento"], ["carpark", "Olympian City 2 Car Park"],
    ["estate", "Central Park"], ["estate", "Park Avenue"],
    ["hotel", "Prudential Hotel"], ["block", "Tower 1"],
  ]) {
    expect(packagedLabels.some(label => label.kind === kind && label.name === name)).toBe(true);
  }
  for (const [name, zh] of [["Central Park", "帝柏海灣"], ["Park Avenue", "柏景灣"]]) {
    const estate = packagedLabels.filter(label => label.kind === "estate" && label.name === name);
    expect(estate).toHaveLength(1);
    expect(estate[0].zh).toBe(zh);
  }
  const result = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=destination-labels-1");
    const labels = [
      { kind: "estate", name: "Sorrento", zh: "擎天半島", point: [0, 0] },
      { kind: "carpark", name: "Car Park", zh: "停車場", point: [100, 0] },
      { kind: "hotel", name: "Hotel", zh: "酒店", point: [200, 0] },
      { kind: "block", name: "Tower 1", zh: "1座", point: [300, 0] },
    ];
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d");
    const texts = [], original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      texts.push(text);
      return original.call(this, text, ...args);
    };
    try {
      const view = Object.assign(Object.create(MapView.prototype), {
        ratio: 1, compact: false, interactive: false, lang: "en",
        mapLabelIndex: { query: () => labels },
      });
      view.drawMapLabels(context, [-20, -20, 340, 20], 2);
      const closeUp = [...texts];
      texts.length = 0;
      view.lang = "zh";
      view.drawMapLabels(context, [-20, -20, 340, 20], 1);
      return { closeUp, zoomedOut: [...texts] };
    } finally {
      CanvasRenderingContext2D.prototype.fillText = original;
    }
  });
  expect(result.closeUp).toEqual(expect.arrayContaining(["Sorrento", "Car Park", "Hotel", "Tower 1"]));
  expect(result.zoomedOut).toEqual(expect.arrayContaining(["擎天半島", "停車場", "酒店"]));
  expect(result.zoomedOut).not.toContain("1座");
});

test("a real named destination appears in the dispatch phone in both languages", async ({ page }) => {
  await useLegacyInitialView(page);
  const stops = await (await page.request.get("/api/stops")).json();
  const place = stops.find(stop => stop.id.startsWith("osm-") && stop.name.includes("Langham Place"));
  expect(place).toBeTruthy();
  const setDestination = async route => {
    const response = await route.fetch();
    const state = await response.json();
    state.destination = place.id;
    state.destination_name = `${place.name} · Argyle Street · Yau Tsim Mong District`;
    state.destination_zh = `${place.zh} · 亞皆老街 · 油尖旺區`;
    for (const offer of state.offers ?? []) {
      offer.destination = place.id;
      offer.destination_name = state.destination_name;
      offer.destination_zh = state.destination_zh;
    }
    await route.fulfill({ response, json: state });
  };
  await page.route("**/api/sessions", setDestination);
  await page.route("**/api/sessions/*/commands", setDestination);
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await page.locator("#phone-toggle").click();
  await expect(page.locator(".order-destination").first()).toContainText(place.name);
  await expect(page.locator(".order-destination").first()).toContainText("Argyle Street · Yau Tsim Mong District");
  await page.locator("#language").click();
  await expect(page.locator(".order-destination").first()).toContainText(place.zh);
  await expect(page.locator(".order-destination").first()).toContainText("亞皆老街 · 油尖旺區");
  await page.unrouteAll({ behavior: "wait" });
});
