import { test, expect } from "@playwright/test";
import { toggleDrivingView, useLegacyInitialView } from "./driving-view.mjs";
test.beforeEach(async ({ page }) => useLegacyInitialView(page));

// Trace capture changes animation timing; measure the game, not the recorder.
test.use({ trace: "off" });

test("stationary HUD avoids redundant animation-frame updates", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  const mutations = await page.evaluate(() => new Promise(resolve => {
    let frames = 0, changes = 0;
    const observer = new MutationObserver(records => { changes += records.length; });
    for (const id of ["speed", "speed-needle", "drive-mode"])
      observer.observe(document.getElementById(id), { attributes: true, childList: true, characterData: true, subtree: true });
    function tick() {
      if (++frames < 12) requestAnimationFrame(tick);
      else { observer.disconnect(); resolve(changes); }
    }
    requestAnimationFrame(tick);
  }));
  expect(mutations).toBe(0);
});

test("off-camera citizens do not create scene objects and return when the camera turns", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const lens = new THREE.PerspectiveCamera(60, 1, .1, 2000);
    lens.position.set(0, 3, 10);
    lens.lookAt(0, 1, 0);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: {} }, scene: new THREE.Scene(), taxi: new THREE.Group(), resources: [], lens,
    });
    view.buildCitizens();
    const state = { elapsed: 0, citizens: [
      { id: "entering", point: [0, 150] },
      { id: "front", point: [0, 0], hailing: true, traits: { wheelchair: true, animal: "bird" } },
      ...Array.from({ length: 200 }, (_, i) => ({ id: `back-${i}`, point: [0, 200 + i] })),
    ] };
    view.updateCitizens(state, {});
    const first = { pool: view.people.length, front: view.people.some(p => p.group.visible
      && p.id === "front" && p.bubble.visible && p.accessories.group.children.length > 0) };
    const front = view.people.find(p => p.id === "front");
    state.citizens[0].point = [1, 0];
    view.updateCitizens(state, {});
    const stable = view.people.find(p => p.id === "front") === front;
    lens.lookAt(0, 1, 300);
    view.updateCitizens(state, {});
    const rotated = view.people.some(p => p.group.visible && p.id === "back-0");
    state.citizens = [{ id: "front", point: [0, 0], hailing: true }];
    lens.lookAt(0, 1, 0);
    view.updateCitizens(state, {});
    const returned = view.people.some(p => p.group.visible && p.id === "front" && p.bubble.visible);
    const poolAfter = view.people.length;
    for (const resource of view.resources) resource.dispose();
    view.door.geometry.dispose(); view.door.material.dispose();
    return { first, stable, rotated, returned, poolAfter };
  });
  expect(result.first.front).toBe(true);
  expect(result.first.pool).toBeLessThan(32);
  expect(result.stable).toBe(true);
  expect(result.rotated).toBe(true);
  expect(result.returned).toBe(true);
  expect(result.poolAfter).toBeLessThanOrEqual(32);
});

test("distant transport instances are culled without losing their signs", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { transport: [{ kind: "taxi", point: [0, 0] }, { kind: "taxi", point: [1000, 0] }],
        driving: { widths: {} } }, nodes: {}, edges: new Map(),
      groundMap: { spatialIndexes() {}, roadIndex: { query: () => [] } },
      scene: new THREE.Scene(), resources: [],
    });
    view.buildTransport();
    const signs = view.transportGroup.children.filter(mesh => mesh.name === "transport-taxi-signs");
    const scene = new THREE.Scene();
    for (const sign of signs) scene.add(sign);
    const renderer = new THREE.WebGLRenderer();
    const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, .1, 100);
    const triangles = x => {
      camera.position.set(x, 5, 20);
      camera.lookAt(x, 0, 0);
      renderer.render(scene, camera);
      return renderer.info.render.triangles;
    };
    const result = { instances: signs.reduce((sum, mesh) => sum + mesh.count, 0),
      staticTransforms: signs.every(mesh => !mesh.matrixAutoUpdate),
      near: triangles(0), far: triangles(1000) };
    scene.traverse(mesh => { mesh.geometry?.dispose(); mesh.material?.dispose(); });
    for (const resource of view.resources) resource.dispose();
    renderer.dispose();
    return result;
  });
  expect(result).toEqual({ instances: 2, staticTransforms: true, near: 12, far: 12 });
});

test("MTR signs batch identical face materials without changing their surfaces", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { SpatialGrid, pointBounds } = await import("/spatial-grid.mjs");
    const THREE = await import("/vendor/three/three.module.min.js");
    const nodes = { a: [-20, 0], b: [80, 0] };
    const edge = { id: "road", a: "a", b: "b", width: 6, kind: "residential", layer: "0" };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { transport: [{ kind: "mtr", point: [10, 0], ref: "A2",
        station: { id: "mong-kok", name: "Mong Kok", zh: "旺角" } }],
        driving: { widths: { residential: 6 } } }, nodes,
      elevation: { node_heights: { a: 5, b: 5 }, road_profiles: {}, road_junctions: {} },
      groundMap: { spatialIndexes() {}, roadIndex: new SpatialGrid([edge], item => pointBounds([nodes[item.a], nodes[item.b]], 24)) },
      scene: new THREE.Scene(), resources: [],
    });
    view.buildTransport();
    const surfaces = (geometry, materials) => {
      const faces = [];
      for (const group of geometry.groups) {
        const material = materials[group.materialIndex];
        for (let i = group.start; i < group.start + group.count; i += 3) {
          faces.push(`${material.uuid}:${[0, 1, 2].map(n => geometry.index.getX(i + n)).join(",")}`);
        }
      }
      return faces.sort();
    };
    const results = ["signs", "emblems", "exit-letters"].map(name => {
      const mesh = view.scene.getObjectByName(`transport-mtr-${name}`);
      const { width, height, depth } = mesh.geometry.parameters;
      const original = new THREE.BoxGeometry(width, height, depth);
      const sameSurfaces = JSON.stringify(surfaces(mesh.geometry, mesh.material))
        === JSON.stringify(surfaces(original, mesh.material));
      original.dispose();
      return { groups: mesh.geometry.groups.length, sameSurfaces };
    });
    view.scene.traverse(mesh => {
      mesh.geometry?.dispose();
      for (const material of [].concat(mesh.material ?? [])) material.dispose();
    });
    for (const resource of view.resources) resource.dispose();
    return results;
  });
  expect(result).toEqual(Array(3).fill({ groups: 2, sameSurfaces: true }));
});

test("sustained 3D driving has no application-wide freezes", async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect(page.locator("#map-3d")).toBeVisible();
  await page.evaluate(() => {
    window.freezeSamples = { frames: [], tasks: [], requests: [], detail: [] };
    const observer = new PerformanceObserver(list => {
      window.freezeSamples.tasks.push(...list.getEntries().map(e => ({ start: e.startTime, duration: e.duration })));
    });
    observer.observe({ type: "longtask", buffered: false });
    window.freezeObserver = observer;
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      const start = performance.now();
      const result = await fetch(...args);
      window.freezeSamples.requests.push({ start, duration: performance.now() - start });
      return result;
    };
    let previous;
    function sample(now) {
      if (previous) window.freezeSamples.frames.push({ start: previous, duration: now - previous });
      previous = now;
      window.freezeFrame = requestAnimationFrame(sample);
    }
    window.freezeFrame = requestAnimationFrame(sample);
  });
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    for (const name of ["refreshGroundDetail", "uploadGroundDetail"]) {
      const original = Map3DView.prototype[name];
      Map3DView.prototype[name] = function (...args) {
        const start = performance.now();
        const { x, y } = this.detailUpload ?? {};
        const result = original.apply(this, args);
        window.freezeSamples.detail.push({ name, start, duration: performance.now() - start,
          x: x ?? args[0], y: y ?? args[1] });
        return result;
      };
    }
  });
  try {
    const deadline = Date.now() + 20000;
    await page.keyboard.down("w");
    while (Date.now() < deadline) {
      if (await page.locator("#junction").isVisible()) {
        await page.keyboard.up("w");
        const recommended = page.locator("#exits .recommended");
        await (await recommended.count() ? recommended.first() : page.locator("#exits button").first()).click();
        await expect(page.locator("#junction")).not.toBeVisible();
        await page.keyboard.down("w");
      }
      await page.waitForTimeout(100);
    }
  } finally {
    await page.keyboard.up("w");
  }
  const result = await page.evaluate(() => {
    cancelAnimationFrame(window.freezeFrame);
    window.freezeObserver.disconnect();
    return Object.fromEntries(Object.entries(window.freezeSamples).map(([name, values]) =>
      [name, values.sort((a, b) => b.duration - a.duration).slice(0, 10)]));
  });
  console.log(`${testInfo.project.name} longest driving pauses: ${JSON.stringify(result)}`);
  await testInfo.attach("sustained-driving-performance", { body: JSON.stringify(result), contentType: "application/json" });
  await expect(page.locator("#error-dialog")).not.toBeVisible();
  expect(result.detail.length).toBeGreaterThanOrEqual(3);
  expect(result.frames[0].duration).toBeLessThan(250);
});

for (const mode of ["2D", "3D"]) {
  test(`${mode} free-steering animation meets the reference-browser frame budget`, async ({ page }, testInfo) => {
    await page.goto("/");
    await expect(page.locator("#start")).toBeEnabled();
    await page.locator("#start").click();
    await expect(page.locator("#welcome")).not.toBeVisible();
    if (mode === "3D") {
      await toggleDrivingView(page);
      await expect(page.locator("#map-3d")).toBeVisible();
      await expect(page.locator("#view-mode")).toHaveText("M");
      await expect(page.locator("#view-error")).not.toBeVisible();
    }

    await page.keyboard.down("w");
    await page.keyboard.down("a");
    const performance = await page.evaluate(() => new Promise(resolve => {
      const intervals = [];
      let previous;
      function sample(now) {
        if (previous) intervals.push(now - previous);
        previous = now;
        if (intervals.length < 90) requestAnimationFrame(sample);
        else {
          const sorted = [...intervals].sort((a, b) => a - b);
          resolve({
            fps: 1000 / (intervals.reduce((a, b) => a + b, 0) / intervals.length),
            p95: sorted[Math.floor(sorted.length * 0.95)],
            max: Math.max(...intervals),
            samples: intervals.length,
          });
        }
      }
      requestAnimationFrame(sample);
    }));
    await page.keyboard.up("w");
    await page.keyboard.up("a");
    await expect(page.locator("#speed")).not.toHaveText("0");
    await expect(page.locator("#junction")).not.toBeVisible();
    await expect(page.locator("#error-dialog")).not.toBeVisible();
    console.log(`${testInfo.project.name} ${mode}: ${JSON.stringify(performance)}`);
    await testInfo.attach("animation-performance", { body: JSON.stringify(performance), contentType: "application/json" });
    expect(performance.fps).toBeGreaterThanOrEqual(testInfo.project.name === "phone" ? 30 : 55);
    expect(performance.p95).toBeLessThanOrEqual(testInfo.project.name === "phone" ? 50 : 34);
  });
}

for (const offscreen of [true, false]) {
  test(`3D district cache refresh ${offscreen ? "stays off the main-thread drawing path" : "supports browsers without OffscreenCanvas"}`, async ({ page }, testInfo) => {
    const warnings = [];
    page.on("console", message => {
      if (message.type() === "warning") warnings.push(message.text());
    });
    if (!offscreen) {
      await page.route("**/map3d-worker.mjs?*", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: `self.OffscreenCanvas = undefined;\n${await response.text()}` });
      });
    }
    await page.goto("/");
    const result = await page.evaluate(async () => {
      const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
      const [data, stops] = await Promise.all(["/api/map", "/api/stops"].map(url =>
        fetch(url).then(response => response.json())));
      data.elevation = null; // The elevation path uses static culled geometry, not this legacy texture worker.
      const canvas = document.createElement("canvas");
      canvas.hidden = true;
      document.body.append(canvas);
      const view = new Map3DView(canvas, data, stops);
      try {
        view.updateGroundDetail({ x: 0, y: 448 });
        let redraws = 0;
        const buildBackdrop = view.detailMap.buildBackdrop;
        view.detailMap.buildBackdrop = function (...args) {
          redraws++;
          return buildBackdrop.apply(this, args);
        };
        const applyMs = [];
        for (const [x, y] of [[64, 512], [128, 576], [-256, 192]]) {
          const ready = new Promise((resolve, reject) => {
            view.detailWorker.addEventListener("message", resolve, { once: true });
            view.detailWorker.addEventListener("error", event => reject(new Error(event.message)), { once: true });
          });
          view.updateGroundDetail({ x, y });
          await ready;
          const start = performance.now();
          view.updateGroundDetail({ x, y });
          applyMs.push(performance.now() - start);
        }
        return { redraws, applyMs, width: view.detailMap.backdrop.width };
      } finally {
        view.dispose();
        view.renderer.forceContextLoss();
        canvas.remove();
      }
    });
    console.log(`${testInfo.project.name} 3D cache refresh: ${JSON.stringify(result)}`);
    expect(result.redraws).toBe(offscreen ? 0 : 3);
    expect(result.width).toBeGreaterThanOrEqual(2048);
    if (offscreen) expect(Math.max(...result.applyMs)).toBeLessThan(1000 / 60);
    else expect(warnings).toContain("OffscreenCanvas 2D unavailable; 3D road textures will refresh on the main thread.");
  });
}
