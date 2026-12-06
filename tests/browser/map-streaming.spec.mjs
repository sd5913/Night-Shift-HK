import { test, expect } from "@playwright/test";

test("boundary worker builds road-only chunks without whole-map geometry", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const worker = new Worker("/boundary-worker.mjs?v=transport-paint-1", { type: "module" });
    const map = { nodes: { a: [-100, 0], b: [600, 0] },
      edges: [{ id: "road", way: 1, a: "a", b: "b", kind: "residential" }],
      bounds: [-200, -200, 700, 200], driving: { widths: { residential: 10 }, taxi_length: 5.4 } };
    try {
      worker.postMessage({ type: "init", map, size: 256 });
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve({ key: data.key, request: data.request,
          vertices: data.positions.length / 3, coverage: data.coverage.length,
          minX: Math.min(...data.positions.filter((_, i) => i % 3 === 0)),
          maxX: Math.max(...data.positions.filter((_, i) => i % 3 === 0)) });
        worker.onerror = event => reject(new Error(event.message));
        worker.postMessage({ type: "build", key: "1:0", request: 3 });
      });
    } finally {
      worker.terminate();
    }
  });
  expect(result.key).toBe("1:0");
  expect(result.request).toBe(3);
  expect(result.vertices).toBeGreaterThan(0);
  expect(result.coverage).toBe(result.vertices * 3);
  expect(result.minX).toBeGreaterThanOrEqual(256);
  expect(result.maxX).toBeLessThanOrEqual(512);
});

test("city geometry worker computes overlap dependencies for each revision", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const worker = new Worker("/map3d-worker.mjs?v=road-end-1", { type: "module" });
    const footprint = (id, height) => ({ id, kind: "building",
      points: [[0, 0], [8, 0], [8, 8], [0, 8]], building: { height, base: 0 } });
    try {
      worker.postMessage({ type: "city-init",
        map: { nodes: {}, edges: [], driving: { widths: {} }, elevation: null }, edges: [] });
      const request = (revision, backdrop) => new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(new Error(event.message));
        worker.postMessage({ type: "city-overlaps", revision, backdrop });
      });
      const first = await request(3, [footprint(1, 5), footprint(2, 10)]);
      const second = await request(4, [footprint(1, 5)]);
      return [first, second];
    } finally {
      worker.terminate();
    }
  });
  expect(result).toEqual([
    { type: "city-overlaps", revision: 3, overlaps: [[1, [2]]] },
    { type: "city-overlaps", revision: 4, overlaps: [] },
  ]);
});

test("road worker leaves no yellow end cap on the Ho Man Tin flyover", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const nodes = { a: [692.93, 105.91], b: [698.48, 100.89], c: [666.81, 122.72] };
    const ground = { id: "ground", a: "a", b: "b", width: 6, kind: "residential" };
    const bridge = { id: "bridge", a: "c", b: "a", width: 6, kind: "residential", bridge: "yes" };
    const map = { nodes, edges: [ground, bridge], bounds: [650, 80, 710, 140],
      driving: { widths: {} }, elevation: null };
    const worker = new Worker("/map3d-worker.mjs?v=road-end-1", { type: "module" });
    try {
      const positions = await new Promise((resolve, reject) => {
        worker.onmessage = event => {
          if (event.data.type === "curbs") resolve(event.data.tiles.flatMap(tile => Array.from(tile)));
        };
        worker.onerror = event => reject(new Error(event.message));
        worker.postMessage({ type: "init", map, edges: [ground], curbs: true, size: 1, scale: 1 });
      });
      const dx = nodes.b[0] - nodes.a[0], dy = nodes.b[1] - nodes.a[1];
      let beyond = 0;
      for (let i = 0; i < positions.length; i += 3)
        if ((positions[i] - nodes.a[0]) * dx + (positions[i + 2] - nodes.a[1]) * dy < -.01) beyond++;
      return { beyond, count: positions.length };
    } finally {
      worker.terminate();
    }
  });
  expect(result.count).toBeGreaterThan(0);
  expect(result.beyond).toBe(0);
});

test("curb worker sends bounded batches only when requested", async ({ page }) => {
  await page.goto("/data-license.html");
  const result = await page.evaluate(async () => {
    const nodes = {}, edges = [];
    for (let i = 0; i < 19; i++) {
      nodes[`a${i}`] = [i * 256 + 20, 32];
      nodes[`b${i}`] = [i * 256 + 40, 32];
      edges.push({ id: `e${i}`, way: i, a: `a${i}`, b: `b${i}`, width: 6, kind: "residential" });
    }
    const worker = new Worker("/map3d-worker.mjs?v=transport-paint-1", { type: "module" });
    try {
      const messages = [];
      let wake;
      worker.onmessage = event => { messages.push(event.data); wake?.(); };
      worker.onerror = event => { throw new Error(event.message); };
      const wait = async count => {
        while (messages.length < count) await new Promise(resolve => { wake = resolve; });
        wake = null;
      };
      worker.postMessage({ type: "init", map: { nodes, edges, bounds: [-10, -10, 5000, 100],
        driving: { widths: {} }, elevation: null }, edges, curbs: true, size: 1, scale: 1 });
      await wait(1);
      await new Promise(resolve => setTimeout(resolve, 50));
      const initialCount = messages.length;
      worker.postMessage({ type: "curbs-next" });
      await wait(2);
      worker.postMessage({ type: "curbs-next" });
      await wait(3);
      return { initialCount, types: messages.map(message => message.type),
        counts: messages.slice(0, 2).map(message => message.tiles.length),
        nonempty: messages.slice(0, 2).every(message => message.tiles.every(tile => tile.length > 0)) };
    } finally {
      worker.terminate();
    }
  });
  expect(result).toEqual({ initialCount: 1, types: ["curbs", "curbs", "curbs-complete"],
    counts: [16, 3], nonempty: true });
});

test("Ferry Street does not render roadside rails over missing road surfaces", async ({ page }) => {
  test.setTimeout(150_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled({ timeout: 100_000 });
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const render = Map3DView.prototype.render;
    const view = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        Map3DView.prototype.render = render;
        reject(new Error("No 3D frame available for rail inspection"));
      }, 2000);
      Map3DView.prototype.render = function (...args) {
        Map3DView.prototype.render = render;
        clearTimeout(timer);
        resolve(this);
        return render.apply(this, args);
      };
    });
    const roads = [], rails = [];
    view.scene.traverse(mesh => {
      if (!mesh.isMesh) return;
      if (["level-separated-solid-road-decks", "continuous-shared-node-road-joints"].includes(mesh.name))
        roads.push(mesh);
      const range = mesh.userData.streetRanges?.railing;
      if (!range) return;
      const p = mesh.geometry.getAttribute("position");
      for (let i = range[0]; i < range[0] + range[1]; i += 12) {
        const a = [p.getX(i), p.getY(i) - .5, p.getZ(i)];
        const b = [p.getX(i + 2), p.getY(i + 1) - .5, p.getZ(i + 2)];
        if (Math.hypot((a[0] + b[0]) / 2 + 172.1614, (a[2] + b[2]) / 2 - 421.4926) < 30)
          rails.push([a, b]);
      }
    });
    const supported = ([x, height, z]) => {
      const ray = new THREE.Raycaster(new THREE.Vector3(x, height + 1, z), new THREE.Vector3(0, -1, 0));
      return ray.intersectObjects(roads, false).some(hit => Math.abs(hit.point.y - height - .08) < .4);
    };
    const ray = new THREE.Raycaster(new THREE.Vector3(-172.1614, 10, 421.4926), new THREE.Vector3(0, -1, 0));
    const roadAtTaxi = ray.intersectObjects(roads, false)[0]?.point.y;
    return {
      floatingRails: rails.filter(([a, b]) => Math.hypot((a[0] + b[0]) / 2 + 176.294556,
        (a[2] + b[2]) / 2 - 426.553452) < .1).length,
      allSupported: rails.every(([a, b]) => [a, a.map((value, i) => (value + b[i]) / 2), b].every(supported)),
      roadAtTaxi,
    };
  });
  expect(result.floatingRails).toBe(0);
  expect(result.allSupported).toBe(true);
  expect(result.roadAtTaxi).toBeCloseTo(5.08, 2);
  expect(errors).toEqual([]);
});

for (const fixture of [
  { name: "temporary site office", way: 640289316, flagged: true, center: [-231, 265],
    edges: ["1299955108:0:12041326635", "493744605:1:332243571", "493744605:2:332246717"] },
  { name: "default-height mosque", way: 785852481, flagged: false, center: [-306, -279],
    edges: ["1133373519:6:7388719090"] },
]) {
  test(`the mapped ${fixture.name} renders below its overlapping flyovers`, async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async fixture => {
      const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
      const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
      const THREE = await import("/vendor/three/three.module.min.js");
      const { default: clipping } = await import("/vendor/polygon-clipping/polygon-clipping.mjs");
      const data = await (await fetch("/api/map")).json();
      const metadata = data.elevation.buildings.find(item => item.osm_way === fixture.way);
      const footprint = { ...data.backdrop[metadata.index], id: metadata.index, building: metadata };
      const originalHeights = JSON.stringify(data.elevation.node_heights);
      const canvas = document.body.appendChild(document.createElement("canvas"));
      const view = new Map3DView(canvas, data, []);
      let meshes = [];
      try {
        const task = view.cityGeometry([footprint]);
        let next;
        do { next = task.next(); } while (!next.done);
        meshes = next.value;
        const roof = Math.max(...meshes.filter(mesh => mesh.name === "building-block")
          .map(mesh => mesh.geometry.boundingBox.max.y));
        let ceiling = Infinity, overlaps = 0;
        for (const id of fixture.edges) {
          const edge = data.edges.find(item => item.id === id);
          const a = view.nodes[edge.a], b = view.nodes[edge.b], radius = edge.width / 2;
          const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const nx = -(b[1] - a[1]) / length * radius, ny = (b[0] - a[0]) / length * radius;
          const road = [[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny],
            [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny], [a[0] + nx, a[1] + ny]];
          for (const polygon of clipping.intersection([footprint.points], [road])) {
            overlaps++;
            for (const ring of polygon) for (const [x, y] of ring)
              ceiling = Math.min(ceiling, surfacePose(view, edge, { x, y }, 0).height - .5);
          }
        }
        const scene = new THREE.Scene();
        for (const mesh of meshes) scene.add(mesh);
        const camera = new THREE.OrthographicCamera(-30, 30, 30, -30, .1, 100);
        const [x, z] = fixture.center;
        camera.position.set(x, roof + 50, z);
        camera.up.set(0, 0, -1);
        camera.lookAt(x, roof, z);
        view.renderer.render(scene, camera);
        return { temporary: metadata.temporary, prefabricated: metadata.prefabricated,
          overlaps, below: roof <= ceiling + 1e-5, shortened: roof < metadata.base + metadata.height,
          rainMatches: Math.abs(view.rainFootprintHeight(footprint, x, z) - roof) < 1e-5,
          roadsUnchanged: JSON.stringify(data.elevation.node_heights) === originalHeights,
          rendered: view.renderer.info.render.calls > 0 };
      } finally {
        for (const mesh of meshes) mesh.geometry.dispose();
        view.dispose();
        canvas.remove();
      }
    }, fixture);
    expect(result).toEqual({ temporary: fixture.flagged, prefabricated: fixture.flagged, overlaps: fixture.edges.length,
      below: true, shortened: true, rainMatches: true, roadsUnchanged: true, rendered: true });
  });
}

test("mapped facility facades stream into the actual 3D scene", async ({ page }) => {
  test.setTimeout(150_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled({ timeout: 100_000 });
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    await new Promise(resolve => {
      Map3DView.prototype.render = function (...args) {
        Map3DView.prototype.render = render;
        window.facilityView = this;
        resolve();
        return render.apply(this, args);
      };
    });
  });
  await expect.poll(() => page.evaluate(() => window.facilityView.buildings
    .filter(mesh => mesh.name === "city-facilities").length), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() =>
    window.facilityView.cityOverlapRevision === window.facilityView.cityViewRevision()),
  { timeout: 30_000 }).toBe(true);
  const result = await page.evaluate(() => {
    const view = window.facilityView;
    const adverts = view.buildings.filter(mesh => mesh.name === "city-advertisements");
    const facilityFeatures = new Set(view.buildings.filter(mesh => mesh.name === "city-facilities")
      .flatMap(mesh => mesh.userData.cityFadeRanges.map(range => range.feature)));
    const normalizeOverlaps = overlaps => [...overlaps].map(([shape, blockers]) =>
      [shape.id, blockers.map(({ footprint }) => footprint.id)]);
    return {
      facilitySigns: adverts.flatMap(mesh => mesh.userData.cityFadeRanges)
        .filter(range => facilityFeatures.has(range.feature)).length,
      sharedAdvertAtlas: adverts.every(mesh => mesh.material.map === view.advertMaterial.map),
      workerMatchesMainThread: JSON.stringify(normalizeOverlaps(view.cityLayerOverlaps))
        === JSON.stringify(normalizeOverlaps(view.buildingLayerOverlaps(view.cityBackdrop(), shape => shape.building))),
      mappedBrands: view.data.backdrop.flatMap(shape => shape.facilities ?? [])
        .filter(facility => ["circle-k", "seven-eleven"].includes(facility.kind)).length,
      ranges: view.buildings.filter(mesh => mesh.name === "city-facilities")
        .every(mesh => mesh.userData.cityFadeRanges.length > 0),
      depthGeometry: view.buildings.filter(mesh => mesh.name === "city-facilities").every(mesh => {
        const positions = mesh.geometry.getAttribute("position");
        return mesh.userData.cityFadeRanges.every(({ start, count }) => {
          const point = i => [positions.getX(i), positions.getY(i), positions.getZ(i)];
          const a = point(start), b = point(start + 1), c = point(start + 2);
          const ab = b.map((value, i) => value - a[i]), ac = c.map((value, i) => value - a[i]);
          const normal = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2],
            ab[0] * ac[1] - ab[1] * ac[0]];
          return Array.from({ length: count }, (_, i) => point(start + i))
            .some(p => Math.abs(p.reduce((sum, value, i) => sum + (value - a[i]) * normal[i], 0)) > .001);
        });
      }),
    };
  });
  expect(result.mappedBrands).toBeGreaterThan(0);
  expect(result.facilitySigns).toBe(0);
  expect(result.sharedAdvertAtlas).toBe(true);
  expect(result.workerMatchesMainThread).toBe(true);
  expect(result.ranges).toBe(true);
  expect(result.depthGeometry).toBe(true);
  expect(errors).toEqual([]);
});

test("loaded visual chunks immediately block rain and existing ground ripples", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const canvas = document.body.appendChild(document.createElement("canvas"));
    const view = new Map3DView(canvas, {
      bounds: [-24, -18, 24, 18], nodes: { a: [-20, 0], b: [20, 0] },
      edges: [{ id: "ab", a: "a", b: "b", way: 1, kind: "residential", length: 40 }],
      backdrop: [],
      visualChunks: { version: "rain-test", size: 256, keys: ["0:0"] },
      driving: { taxi_radius: 3, taxi_length: 5.4, taxi_width: 2.6, widths: { residential: 10 } },
    }, []);
    try {
      view.updateRain(0, true);
      const ground = view.rainSurfaceAt(8, 8);
      const drop = view.rainDrops[0];
      Object.assign(drop, { active: true, x: 8, y: 2, z: 8, surface: ground, surfaceElapsed: 0 });
      Object.assign(view.ripples[0], { active: true, x: 8, z: 8, height: ground.height, radius: 1 });
      Object.assign(view.ripples[1], { active: true, x: 4, z: 8, height: ground.height, radius: 1 });
      Object.assign(view.ripples[2], { active: true, x: -10, z: 8, height: ground.height, radius: 1 });
      view.stream.fetcher = async () => new Response(JSON.stringify({
        version: "rain-test", key: "0:0",
        backdrop: [
          { id: 1, kind: "building", building: { base: 0, height: 20 },
            points: [[5, 5], [15, 5], [15, 15], [5, 15]] },
          { id: 2, kind: "roof", points: [[-15, -15], [-5, -15], [-5, -5], [-15, -5]] },
        ],
      }), { status: 200 });
      view.stream.desired = new Set(["0:0"]);
      await view.stream.load("0:0");
      view.processStreamUpdates(Infinity);
      while (view.rainFootprintTask) view.updateRainFootprints(Infinity);
      const building = view.rainSurfaceAt(8, 8), roof = view.rainSurfaceAt(-10, -10);
      const dropBelowBuilding = drop.active;
      Object.assign(drop, {
        active: true, x: 4.9, y: 15, z: 8, vx: 4, vy: 0, vz: 0,
        surface: ground, surfaceElapsed: 0,
      });
      view.rippleElapsed = 0;
      view.updateRain(.05, true);
      return {
        surfaceKind: building.kind,
        roofKind: roof.kind,
        dropBelowBuilding,
        dropSurvivedCrossing: drop.active,
        insideRipple: view.ripples[0].active,
        edgeRipple: view.ripples[1].active,
        exposedRipple: view.ripples[2].active,
        newBuildingRipple: view.spawnRipple({ x: 8, z: 8 }, building),
        newRoofRipple: view.spawnRipple({ x: -10, z: -10 }, roof),
      };
    } finally {
      view.stream.dispose();
      view.dispose();
      canvas.remove();
    }
  });
  expect(result).toEqual({
    surfaceKind: "building", roofKind: "roof", dropBelowBuilding: false, dropSurvivedCrossing: false,
    insideRipple: false, edgeRipple: false, exposedRipple: true,
    newBuildingRipple: false, newRoofRipple: false,
  });
});

test("starting a 3D shift waits for road markings to finish", async ({ page }) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => { window.holdRoadMarkings = true; });
  await page.route("**/map3d.mjs?v=transport-paint-1", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = "    if (this.roadBuildTask) {";
    expect(source).toContain(marker);
    await route.fulfill({ response, body: source.replace(marker,
      "    window.startupRoadView = this;\n    if (this.roadBuildTask && !window.holdRoadMarkings) {") });
  });
  await page.goto("/");
  await expect.poll(() => page.evaluate(() => Boolean(window.startupRoadView?.roadBuildTask)),
    { timeout: 45_000 }).toBe(true);
  await expect(page.locator("#start")).toBeDisabled();
  await expect(page.locator("#start")).toContainText(/loading/i);
  await page.locator("#welcome-settings").click();
  await page.locator("#setting-default-view").selectOption("2d");
  await page.locator("#settings-close").click();
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#welcome-settings").click();
  await page.locator("#setting-default-view").selectOption("3d");
  await expect(page.locator("#map-3d")).toBeVisible();
  await page.locator("#settings-close").click();
  await expect(page.locator("#start")).toBeDisabled();
  await page.evaluate(() => { window.holdRoadMarkings = false; });
  await expect(page.locator("#start")).toBeEnabled({ timeout: 100_000 });
  expect(await page.evaluate(() => ({
    pending: window.startupRoadView.roadBuildTask,
    curbs: window.startupRoadView.curbWorkerPending,
  }))).toEqual({ pending: null, curbs: false });
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).toBeHidden();
});

test("road construction failure reports an error and permits 2D startup", async ({ page }) => {
  await page.route("**/map3d.mjs?v=transport-paint-1", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = "        while (performance.now() < deadline && steps++ < (preparing ? 1024 : 48)) {";
    expect(source).toContain(marker);
    await route.fulfill({ response, body: source.replace(marker,
      `        throw new Error("Road construction test failure");\n${marker}`) });
  });
  await page.goto("/");
  await expect(page.locator("#view-error")).toContainText("Road construction test failure");
  await expect(page.locator("#map")).toBeVisible();
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).toBeHidden();
});

test("map bootstrap streams nearby visuals while driving and 3D construction remain live", async ({ page }) => {
  test.setTimeout(180_000);
  const requests = [], errors = [];
  page.on("request", request => { if (request.url().includes("/api/map")) requests.push(request.url()); });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled({ timeout: 120_000 });
  await expect(page.locator("#map-3d")).toBeVisible();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    await new Promise(resolve => {
      Map3DView.prototype.render = function (...args) {
        Map3DView.prototype.render = render;
        window.streamingView = this;
        resolve();
        return render.apply(this, args);
      };
    });
  });
  await expect.poll(() => page.evaluate(() => window.streamingView.buildingCount)).toBeGreaterThan(10);
  const initial = await page.evaluate(() => {
    const view = window.streamingView;
    return { loaded: view.stream.cache.size, available: view.stream.keys.size,
      nodes: Object.keys(view.data.nodes).length, roads: view.edges.size,
      globalBoundaries: view.groundMap.collisionLines.lines !== undefined };
  });
  expect(initial.loaded).toBeLessThan(initial.available);
  expect(initial.nodes).toBeGreaterThan(1000);
  expect(initial.roads).toBeGreaterThan(1000);
  expect(initial.globalBoundaries).toBe(false);
  expect(requests.some(url => url.endsWith("/api/map"))).toBe(false);
  expect(requests.some(url => url.includes("/api/map?stream=true"))).toBe(true);
  expect(requests.some(url => url.includes("/api/map/chunks/"))).toBe(true);
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).toBeHidden();
  await page.keyboard.down("w");
  try {
    await expect(page.locator("#speed")).not.toHaveText("0");
  } finally {
    await page.keyboard.up("w");
  }
  await expect.poll(() => page.evaluate(() => Boolean(window.streamingView.scene
    .getObjectByName("level-separated-solid-road-decks")))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.streamingView.roadBuildTask === null),
    { timeout: 60_000 }).toBe(true);
  expect(await page.evaluate(() => window.streamingView.groundMap.collisionLines.lines === undefined)).toBe(true);
  await page.keyboard.press("m");
  await expect(page.locator("#map-popup")).toBeVisible();
  const farURL = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=smooth-loading-2");
    const view = window.streamingView;
    const key = [...view.stream.keys].sort((a, b) => {
      const distance = key => {
        const [x, y] = key.split(":").map(Number);
        return Math.hypot((x + .5) * 256 - view.camera.x, (y + .5) * 256 - view.camera.y);
      };
      return distance(b) - distance(a);
    })[0];
    const [x, y] = key.split(":").map(Number);
    const render = MapView.prototype.render;
    await new Promise(resolve => {
      MapView.prototype.render = function (...args) {
        if (this.interactive) {
          MapView.prototype.render = render;
          this.camera = { x: (x + .5) * 256, y: (y + .5) * 256 };
          this.zoom = 1;
          resolve();
        }
        return render.apply(this, args);
      };
    });
    return `/api/map/chunks/${view.stream.manifest.version}/${x}/${y}`;
  });
  await expect.poll(() => requests.some(url => url.endsWith(farURL))).toBe(true);
  expect(await page.evaluate(() => window.streamingView.stream.cache.size)).toBeLessThanOrEqual(64);
  await expect(page.locator("#map-stream-error")).toBeHidden();
  expect(errors).toEqual([]);
  await page.evaluate(() => { delete window.streamingView; });
});

test("failed visual downloads alert and recover without stopping driving", async ({ page }) => {
  let failing = true;
  await page.route("**/api/map/chunks/**", route => failing
    ? route.fulfill({ status: 503, json: { detail: "Temporary visual service failure" } })
    : route.continue());
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await expect(page.locator("#map-stream-error")).toContainText("HTTP 503");
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).toBeHidden();
  await page.keyboard.down("w");
  try {
    await expect(page.locator("#speed")).not.toHaveText("0");
  } finally {
    await page.keyboard.up("w");
  }
  await expect(page.locator("#error-dialog")).toBeHidden();
  failing = false;
  await expect(page.locator("#map-stream-error")).toBeHidden();
});

test("raster tiles reuse zoom levels, bound memory, and rasterize only nearby shapes", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({ defaultView: "2d" })));
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { MapView, MAP_TILE_CACHE_LIMIT } = await import("/map.mjs?v=smooth-loading-2");
    const canvas = document.createElement("canvas");
    canvas.style.width = "240px"; canvas.style.height = "168px";
    document.body.append(canvas);
    const data = { nodes: {}, edges: [], bounds: [-100000, -100000, 100000, 100000],
      driving: {}, backdrop: Array.from({ length: 2000 }, (_, i) => ({
        kind: "building", points: [[i * 100, 0], [i * 100 + 20, 0], [i * 100 + 20, 20]],
      })) };
    const view = new MapView(canvas, data, [], { compact: true, interactive: true });
    let builds = 0;
    const build = view.buildBackdrop;
    view.buildBackdrop = function (...args) { builds++; return build.apply(this, args); };
    const car = { x: 0, y: 0, heading: 0 };
    for (let i = 0; i < 15; i++) view.render(car, null, "en");
    const warmed = builds;
    for (let i = 0; i < 15; i++) view.render(car, null, "en");
    const reused = builds === warmed;
    for (let x = 0; x < 100; x++) {
      view.camera.x = x * 500;
      view.render(car, null, "en");
    }
    const size = view.tileCache.size;
    view.spatialIndexes();
    const nearby = view.shapeIndex.query([-50, -50, 250, 50]).length;
    canvas.remove();
    return { reused, size, limit: MAP_TILE_CACHE_LIMIT, nearby };
  });
  expect(result.reused).toBe(true);
  expect(result.size).toBeLessThanOrEqual(result.limit);
  expect(result.nearby).toBeLessThan(10);
});

test("cached raster tile borders have no blank pixel seams", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1", JSON.stringify({ defaultView: "2d" })));
  await page.goto("/");
  const green = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=smooth-loading-2");
    const canvas = document.createElement("canvas");
    canvas.style.width = "600px"; canvas.style.height = "240px";
    document.body.append(canvas);
    const view = new MapView(canvas, { nodes: {}, edges: [], bounds: [-1000, -1000, 1000, 1000],
      driving: {}, backdrop: [{ kind: "park", points: [[-500, -500], [500, -500], [500, 500], [-500, 500]] }],
    }, [], { compact: true, interactive: true });
    view.zoom = .9;
    for (let i = 0; i < 30; i++) view.render({ x: 900, y: 900, heading: 0 }, null, "en");
    const pixels = view.ctx.getImageData(0, canvas.height / 2, canvas.width, 1).data;
    const values = [];
    for (let i = 0; i < pixels.length; i += 4) values.push(pixels[i + 1]);
    canvas.remove();
    return Math.min(...values);
  });
  expect(green).toBeGreaterThanOrEqual(70);
});
