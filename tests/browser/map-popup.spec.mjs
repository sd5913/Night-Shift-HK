import { test, expect } from "@playwright/test";
import { toggleDrivingView } from "./driving-view.mjs";

test("generated gas driveway connects the actual station to the road", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const [data, stops, { RoadNetwork }, { Map3DView }, THREE] = await Promise.all([
      fetch("/api/map?stream=true").then(response => response.json()),
      fetch("/api/stops").then(response => response.json()),
      import("/physics.mjs?v=gas-forecourts-1"),
      import("/map3d.mjs?v=transport-paint-1"),
      import("/vendor/three/three.module.min.js"),
    ]);
    const bay = data.gas_bays.find(item => item.distance > 15 && item.distance < 30);
    const stop = stops.find(item => item.id === bay.id);
    const roads = new RoadNetwork(data);
    let edge = roads.edges.get(bay.edge), point = { x: bay.start[0], y: bay.start[1] };
    for (let i = 1; i <= 20; i++) {
      const desired = { x: bay.start[0] + (bay.point[0] - bay.start[0]) * i / 20,
        y: bay.start[1] + (bay.point[1] - bay.start[1]) * i / 20 };
      const next = roads.constrain(point, desired, bay.heading, edge, new Set());
      if (Math.hypot(next.x - desired.x, next.y - desired.y) > 1e-5)
        return { reached: false, station: bay.id, step: i };
      point = { x: next.x, y: next.y };
      edge = roads.edges.get(next.edge);
    }
    const canvas = document.createElement("canvas");
    document.createElement("div").append(canvas);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { ...data, gas_bays: [bay] }, nodes: data.nodes, edges: roads.edges,
      elevation: data.elevation, stops: [stop], canvas, scene: new THREE.Scene(), resources: [],
    });
    view.buildMarkers();
    const forecourt = view.scene.getObjectByName(`forecourt-${bay.id}`);
    const location = [forecourt.position.x, forecourt.position.z];
    for (const resource of view.resources) resource.dispose();
    return { reached: bay.edges.includes(edge.id), point: bay.point, stop: stop.point, location };
  });
  expect(result.reached).toBe(true);
  expect(result.point).toEqual(result.stop);
  expect(result.location).toEqual(result.point);
});

test("gas icons mark the actual service point in 2D and 3D", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const [{ MapView }, { Map3DView }, THREE] = await Promise.all([
      import("/map.mjs?v=smooth-loading-2"), import("/map3d.mjs?v=transport-paint-1"),
      import("/vendor/three/three.module.min.js"),
    ]);
    const stop = { id: "fuel-test", kind: "fuel", point: [20, 10], map_point: [80, 60], edge: "road" };
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d"), arcs = [];
    canvas.width = canvas.height = 200;
    const arc = ctx.arc.bind(ctx);
    ctx.arc = (x, y, radius, ...rest) => {
      if (radius === 7) arcs.push([x, y]);
      return arc(x, y, radius, ...rest);
    };
    const map = Object.assign(Object.create(MapView.prototype), {
      canvas, ctx, width: 200, height: 200, ratio: 1, compact: true, interactive: false,
      zoom: 1, overview: false, camera: { x: 0, y: 0 },
      data: { bounds: [-100, -100, 100, 100], driving: {} },
      unique: [], stops: [stop], drawTiles() {}, drawTransport() {},
    });
    map.render({ x: 0, y: 0, heading: 0 }, { phase: "available", closed: [], traffic: {} }, "en");
    const container = document.createElement("div");
    container.append(canvas);
    const world = Object.assign(Object.create(Map3DView.prototype), {
      canvas, stops: [stop], scene: new THREE.Scene(), resources: [], nodes: {},
      edges: new Map([["road", { id: "road" }]]),
      data: { gas_bays: [{ id: stop.id, edge: "road", point: stop.point, heading: 0,
        polygon: [[0, 4], [25, 4], [25, 16], [0, 16]] }] },
    });
    world.buildMarkers();
    const icon = world.scene.getObjectByName(stop.id);
    const forecourt = world.scene.getObjectByName(`forecourt-${stop.id}`);
    const position = [icon.position.x, icon.position.z];
    const resolution = [icon.material.map.image.width, icon.material.map.image.height];
    const size = [icon.scale.x, icon.scale.y];
    const pixel = [...icon.material.map.image.getContext("2d").getImageData(80, 128, 1, 1).data];
    for (const resource of world.resources) resource.dispose();
    return { arcs, position, resolution, size, pixel, forecourt: forecourt.children.length };
  });
  expect(result.arcs).toContainEqual([20, 10]);
  expect(result.arcs).not.toContainEqual([80, 60]);
  expect(result.position).toEqual([20, 10]);
  expect(result.resolution).toEqual([256, 256]);
  expect(result.size).toEqual([8, 8]);
  expect(result.pixel).toEqual([255, 255, 255, 255]);
  expect(result.forecourt).toBe(5);
});

test("gas driveway opens the lower building without removing upper floors", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const [{ Map3DView }, THREE] = await Promise.all([
      import("/map3d.mjs?v=transport-paint-1"), import("/vendor/three/three.module.min.js"),
    ]);
    const edge = { id: "road", a: "a", b: "b" };
    const bay = { id: "fuel", edge: "road", point: [0, 0],
      polygon: [[-3, -20], [-3, 20], [3, 20], [3, -20]] };
    const footprint = { kind: "building", points: [[-10, -10], [10, -10], [10, 10], [-10, 10]],
      building: { base: 0, height: 10 } };
    const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { gas_bays: [bay], backdrop: [], driving: {} },
      nodes: { a: [0, -30], b: [0, -20] }, edges: new Map([["road", edge]]),
      scene: new THREE.Scene(), groundMap: { roadIndex: { query: () => [] } },
      cityMaterial: material, buildingLayerOverlaps: () => new Map(),
      buildingHeight: () => 10,
    });
    const task = view.cityGeometry([footprint]);
    let next;
    do { next = task.next(); } while (!next.done);
    const meshes = next.value;
    for (const mesh of meshes) mesh.updateMatrixWorld(true);
    const hit = (x, y) => new THREE.Raycaster(
      new THREE.Vector3(x, y, -20), new THREE.Vector3(0, 0, 1),
    ).intersectObjects(meshes).length;
    const result = { opening: hit(0, 1), wall: hit(7, 1), upper: hit(0, 7) };
    for (const mesh of meshes) mesh.geometry.dispose();
    material.dispose();
    return result;
  });
  expect(result.opening).toBe(0);
  expect(result.wall).toBeGreaterThan(0);
  expect(result.upper).toBeGreaterThan(0);
});

test("taxi markers retain readable map and minimap sizes across zoom levels", async ({ page }) => {
  await page.goto("/");
  const sizes = await page.evaluate(async () => {
    const { MapView, TAXI_ICON_MIN_LENGTH } = await import("/map.mjs?v=smooth-loading-2");
    const data = {
      bounds: [-100, -100, 100, 100], nodes: {}, edges: [], backdrop: [],
      driving: { taxi_length: 4.7, taxi_width: 1.7 },
    };
    const sizes = [];
    for (const mode of ["map", "minimap", "2d"]) {
      const canvas = document.createElement("canvas");
      canvas.style.width = "240px"; canvas.style.height = "168px";
      document.body.append(canvas);
      const view = new MapView(canvas, data, [], { compact: mode !== "2d", interactive: mode === "map" });
      const roundRect = view.ctx.roundRect.bind(view.ctx);
      view.ctx.roundRect = (x, y, width, height, radius) => {
        const transform = view.ctx.getTransform();
        sizes.push({ mode, zoom: view.zoom, expected: Math.max(mode === "minimap"
          ? TAXI_ICON_MIN_LENGTH.minimap : TAXI_ICON_MIN_LENGTH.map, 4.7 * 26 / 27 * view.zoom),
        length: width * Math.hypot(transform.a, transform.b) / view.ratio });
        roundRect(x, y, width, height, radius);
      };
      for (const zoom of [.1, .9, 3.5]) {
        view.zoom = zoom;
        view.render({ x: 0, y: 0, heading: .7 }, null, "en");
      }
      canvas.remove();
    }
    return sizes;
  });
  expect(sizes).toHaveLength(9);
  for (const size of sizes) {
    expect(size.length).toBeCloseTo(size.expected, 5);
  }
});

test("map popup keeps 3D driving live and supports keyboard, wheel zoom and dragging", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await expect(page.locator("#map-3d")).toBeVisible();
  await page.keyboard.press("m");
  await expect(page.locator("#map-popup")).toBeHidden();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).toBeHidden();
  await page.keyboard.press("m");
  await expect(page.locator("#map-popup")).toBeVisible();
  await expect(page.locator("#view-mode")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#map-3d")).toBeVisible();
  const before = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=smooth-loading-2");
    const original = MapView.prototype.render;
    window.mapPopupProbe = { original, frames: 0 };
    MapView.prototype.render = function (car, state, ...args) {
      if (this.interactive) {
        Object.assign(window.mapPopupProbe, {
          zoom: this.zoom, camera: { ...this.camera }, car: { ...car }, elapsed: state.elapsed,
        });
        window.mapPopupProbe.frames++;
      }
      return original.call(this, car, state, ...args);
    };
    return document.querySelector("#clock").textContent;
  });
  try {
    await expect.poll(() => page.evaluate(() => window.mapPopupProbe.frames)).toBeGreaterThan(2);
    const initial = await page.evaluate(() => ({ ...window.mapPopupProbe, original: null }));
    const canvas = page.locator("#popup-map"), box = await canvas.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -180);
    await expect.poll(() => page.evaluate(() => window.mapPopupProbe.zoom)).toBeGreaterThan(initial.zoom);
    const zoomed = await page.evaluate(() => ({ ...window.mapPopupProbe.camera }));
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 30);
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => window.mapPopupProbe.camera.x)).toBeLessThan(zoomed.x - 1);
    await page.keyboard.down("w");
    try {
      await expect.poll(() => page.evaluate(start =>
        Math.hypot(window.mapPopupProbe.car.x - start.x, window.mapPopupProbe.car.y - start.y),
      initial.car)).toBeGreaterThan(.2);
    } finally {
      await page.keyboard.up("w");
    }
    await expect.poll(() => page.evaluate(() => window.mapPopupProbe.elapsed)).toBeGreaterThan(initial.elapsed + 1);
    await page.keyboard.press("m");
    await expect(page.locator("#map-popup")).toBeHidden();
    await page.keyboard.press("m");
    await expect(page.locator("#map-popup")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#map-popup")).toBeHidden();
    await expect(page.locator("#pause-dialog")).not.toBeVisible();
    await page.locator("#view-mode").click();
    await expect(page.locator("#map-popup")).toBeVisible();
    await page.locator("#map-close").click();
    await expect(page.locator("#map-popup")).toBeHidden();
    await expect(page.locator("#clock")).not.toHaveText(before);
    await toggleDrivingView(page);
    await expect(page.locator("#map")).toBeVisible();
    await page.keyboard.press("m");
    await expect(page.locator("#map-popup")).toBeVisible();
    await expect(page.locator("#map")).toBeVisible();
    await expect(page.locator("#map-3d")).toBeHidden();
    await page.keyboard.press("m");
    await toggleDrivingView(page);
    await expect(page.locator("#map-3d")).toBeVisible();
  } finally {
    await page.evaluate(async () => {
      const { MapView } = await import("/map.mjs?v=smooth-loading-2");
      MapView.prototype.render = window.mapPopupProbe.original;
      delete window.mapPopupProbe;
    });
  }
});
