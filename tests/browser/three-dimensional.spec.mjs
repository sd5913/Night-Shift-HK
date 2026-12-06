import { test, expect } from "@playwright/test";
import { toggleDrivingView, useLegacyInitialView } from "./driving-view.mjs";
test.beforeEach(async ({ page }) => useLegacyInitialView(page));

test.use({ trace: "off" });

test("renderer cleanup preserves an error before citizen initialization", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    let disposed = false;
    const view = Object.assign(Object.create(Map3DView.prototype), {
      cameraEvents: new AbortController(), scene: { traverse() {} },
      boundaryScene: { traverse() {} }, resources: [],
      renderer: { dispose() { disposed = true; } },
    });
    view.dispose();
    return disposed;
  });
  expect(result).toBe(true);
});

test("streamed transport refreshes and disposes signs without affecting the scene", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const { VisualStream, VISUAL_CHUNK_CACHE_LIMIT } = await import("/map-stream.mjs?v=camera-chunks-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const labels = [], original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      labels.push(text);
      return original.call(this, text, ...args);
    };
    const named = { id: "named", kind: "mtr", point: [0, 0],
      station: { id: "station", name: "Example", zh: "例子" } };
    const unknown = { id: "unknown", kind: "mtr", point: [10, 0] };
    const keys = Array.from({ length: VISUAL_CHUNK_CACHE_LIMIT + 2 }, (_, i) => `${i}:0`);
    const data = { transport: [], backdrop: [], visualChunks: { version: "v1", size: 256, keys } };
    const errors = [];
    const stream = new VisualStream(data, {
      fetcher: async url => {
        const [x, y] = url.split("/").slice(-2);
        const transport = x === "0" ? [named, unknown] : x === "1" ? [named] : [];
        return { ok: true, json: async () => ({ version: "v1", key: `${x}:${y}`, backdrop: [], transport }) };
      },
      onError: error => errors.push(error.message),
    });
    const scene = new THREE.Scene();
    const unrelated = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    scene.add(unrelated);
    let unrelatedDisposals = 0;
    unrelated.geometry.addEventListener("dispose", () => unrelatedDisposals++);
    unrelated.material.addEventListener("dispose", () => unrelatedDisposals++);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data, scene, stream, nodes: {}, edges: new Map(), elevation: null, resources: [],
      groundMap: { spatialIndexes() {}, roadIndex: { query: () => [] } },
      refreshRainFootprints() {}, updateBoundaries() {}, detailWorker: { postMessage() {} },
      canvas: { dispatchEvent(event) { errors.push(event.detail); } },
    });
    const load = async i => {
      const key = `${i}:0`;
      stream.desired = new Set([key]);
      await stream.load(key);
      view.processStreamUpdates(Infinity);
    };
    const count = () => view.transportGroup.children
      .filter(mesh => mesh.name === "transport-mtr-signs").reduce((sum, mesh) => sum + mesh.count, 0);
    try {
      view.buildTransport();
      const unsubscribe = stream.subscribe(() => view.onStreamUpdate());
      await load(0);
      const initialCount = count(), initialGroup = view.transportGroup;
      const initialLabels = [...labels];
      let disposed = 0;
      for (const resource of initialGroup.userData.transportResources)
        resource.addEventListener("dispose", () => disposed++);
      const resourceCount = initialGroup.userData.transportResources.size;
      await load(1);
      const deduplicated = count(), reused = initialGroup === view.transportGroup;
      const currentTransport = data.transport, disposeMesh = THREE.InstancedMesh.prototype.dispose;
      let failedBuildDisposals = 0;
      THREE.InstancedMesh.prototype.dispose = function () {
        failedBuildDisposals++;
        return disposeMesh.call(this);
      };
      try {
        data.transport = [named, { id: "invalid", kind: "bus" }];
        view.onStreamUpdate();
        view.processStreamUpdates(Infinity);
      } finally {
        THREE.InstancedMesh.prototype.dispose = disposeMesh;
        data.transport = currentTransport;
      }
      const failedBuildKeptPrevious = view.transportGroup === initialGroup && disposed === 0;
      for (let i = 2; i <= VISUAL_CHUNK_CACHE_LIMIT; i++) await load(i);
      const afterFirstEviction = count(), firstDisposed = disposed;
      await load(VISUAL_CHUNK_CACHE_LIMIT + 1);
      const afterLastEviction = count();
      unsubscribe();
      const unchanged = view.transportGroup;
      data.transport = [named];
      const nonStreamedUnchanged = view.transportGroup === unchanged;
      return { initialCount, initialLabels, deduplicated, reused, afterFirstEviction, afterLastEviction,
        resourceCount, firstDisposed, failedBuildKeptPrevious, failedBuildDisposals, nonStreamedUnchanged, unrelatedDisposals,
        unrelatedPresent: unrelated.parent === scene, errors };
    } finally {
      CanvasRenderingContext2D.prototype.fillText = original;
      stream.dispose();
      view.disposeTransport();
      unrelated.geometry.dispose(); unrelated.material.dispose();
    }
  });
  expect(result.initialCount).toBe(2);
  expect(result.initialLabels).toContain("Example Station");
  expect(result.initialLabels).toContain("MTR");
  expect(result.deduplicated).toBe(2);
  expect(result.reused).toBe(true);
  expect(result.failedBuildKeptPrevious).toBe(true);
  expect(result.failedBuildDisposals).toBeGreaterThan(0);
  expect(result.afterFirstEviction).toBe(1);
  expect(result.afterLastEviction).toBe(0);
  expect(result.firstDisposed).toBe(result.resourceCount);
  expect(result.nonStreamedUnchanged && result.unrelatedPresent).toBe(true);
  expect(result.unrelatedDisposals).toBe(0);
  expect(result.errors).toHaveLength(1);
});

test("camera transport refreshes reuse paint and shader programs until renderer teardown", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const renderer = new THREE.WebGLRenderer();
    renderer.setSize(64, 64);
    const lens = new THREE.OrthographicCamera(-50, 50, 50, -50, .3, 100);
    lens.position.set(0, 20, 20); lens.lookAt(0, 0, 0);
    let extent = 0;
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { transport: [
        { id: "bus", kind: "bus", point: [0, 0] },
        { id: "mtr", kind: "mtr", point: [0, 0], ref: "A1",
          station: { name: "Example", zh: "例子" } },
        { id: "arriving", kind: "bus", point: [60, 0] },
      ] },
      scene: new THREE.Scene(), boundaryScene: new THREE.Scene(), renderer, lens,
      cameraEvents: new AbortController(), resources: [], nodes: {}, elevation: null,
      groundMap: { spatialIndexes() {}, roadIndex: { query: () => [] } },
      visualRegion: { priority: bounds => bounds[0] < extent ? 0 : Infinity },
    });
    const gl = renderer.getContext(), compile = gl.compileShader;
    let compilations = 0, disposedPaint = 0, disposedGeometry = 0;
    gl.compileShader = function (...args) { compilations++; return compile.apply(this, args); };
    const paints = () => new Map(view.transportGroup.children.map(mesh => [mesh.name, mesh.material]));
    try {
      view.updateTransport();
      renderer.render(view.scene, lens);
      const initial = paints(), shared = new Set([...initial.values()].flat());
      const textures = new Set([...shared].map(material => material.map).filter(Boolean));
      for (const resource of [...shared, ...textures])
        resource.addEventListener("dispose", () => disposedPaint++);
      for (const resource of view.transportGroup.userData.transportResources)
        resource.addEventListener("dispose", () => disposedGeometry++);
      const initialGeometryCount = view.transportGroup.userData.transportResources.size;
      compilations = 0;
      let reused = true;
      for (let i = 0; i < 20; i++) {
        extent = i % 2 ? 0 : 60;
        view.updateTransport();
        renderer.render(view.scene, lens);
        for (const [name, material] of paints())
          reused &&= [].concat(material).every((paint, index) => paint === [].concat(initial.get(name))[index]);
      }
      const station = view.data.transport[1];
      view.data.transport[1] = { ...station, station: { name: "Renamed", zh: "更名" } };
      view.updateTransport();
      renderer.render(view.scene, lens);
      const updatedBanner = paints().get("transport-mtr-signs")[4];
      const changedLabel = updatedBanner !== initial.get("transport-mtr-signs")[4];
      view.data.transport[1] = station;
      view.updateTransport();
      renderer.render(view.scene, lens);
      const restoredLabel = paints().get("transport-mtr-signs")[4] === initial.get("transport-mtr-signs")[4];
      const beforeTeardown = { reused, changedLabel, restoredLabel,
        compilations, disposedPaint, disposedGeometry, initialGeometryCount };
      extent = -100;
      view.updateTransport();
      view.dispose();
      return { ...beforeTeardown, finalPaintDisposals: disposedPaint,
        paintCount: shared.size + textures.size, error: gl.getError() };
    } finally {
      gl.compileShader = compile;
    }
  });
  expect(result.reused).toBe(true);
  expect(result.changedLabel && result.restoredLabel).toBe(true);
  expect(result.compilations).toBe(0);
  expect(result.disposedPaint).toBe(0);
  expect(result.disposedGeometry).toBe(result.initialGeometryCount);
  expect(result.finalPaintDisposals).toBe(result.paintCount);
  expect(result.error).toBe(0);
});

test("weather tiles cover the scene immediately and preserve world-space drops", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const view = Object.assign(Object.create(Map3DView.prototype), {
      lens: new THREE.OrthographicCamera(-200, 200, 200, -200, .3, 5000),
      data: { bounds: [-1000, -1000, 1000, 1000] },
      reducedMotion: false,
      quality: 1,
      scene: new THREE.Scene(),
      rainSurfaceAt: () => ({ kind: "ground", height: 0, road: null, footprint: null }),
      rainCoverAt: (x, z, surface) => surface,
      rainGroundSurfaceAt: () => ({ height: 0 }),
      rippleCovered: () => false,
      rippleBlockedFootprintIndex: { query: () => [] },
    });
    view.lens.position.set(0, 200, 0);
    view.lens.lookAt(0, 0, 0);
    view.buildRain();
    view.rainLowDetail = false;
    try {
      view.updateRain(0, true);
      const visible = () => view.rainDrawDrops;
      const initial = [...visible()], initialKeys = [...view.rainTiles.keys()];
      const count = view.rainDrops.length;
      const nearLowDrops = initial.filter(drop => drop.y < 20 && Math.hypot(drop.x, drop.z) < 50).length;
      const farLowDrops = initial.filter(drop => drop.y < 20 && Math.hypot(drop.x, drop.z) > 70).length;
      const spanX = Math.max(...initial.map(drop => drop.x)) - Math.min(...initial.map(drop => drop.x));
      const spanZ = Math.max(...initial.map(drop => drop.z)) - Math.min(...initial.map(drop => drop.z));
      const maxRadius = Math.max(...initial.map(drop => Math.hypot(drop.x, drop.z)));
      const [near, far] = initial;
      Object.assign(near, { x: 45, z: 0, y: 30, vx: 4, vz: 2, vy: -10 });
      Object.assign(far, { x: 55, z: 0, y: 30, vx: 4, vz: 2, vy: -10 });
      view.updateRain(.05, true);
      const detailedWind = near.x > 45 && near.z > 0 && far.x === 55 && far.z === 0;
      const tracked = initial.find(drop => Math.hypot(drop.x, drop.z) < 20);
      if (!tracked) throw new Error("No nearby drop available for world-space probe");
      const before = [tracked.x, tracked.y, tracked.z];
      view.lens.position.x = 32;
      view.updateRain(0, true);
      const stationary = view.rainDrops.includes(tracked)
        && [tracked.x, tracked.y, tracked.z].every((value, index) => value === before[index]);
      view.lens.position.set(800, 2000, 800);
      view.updateRain(0, true);
      const arrivedLowDrops = visible().filter(drop => drop.y < 20
        && Math.hypot(drop.x - 800, drop.z - 800) < 50).length;
      const evicted = [...view.rainTiles.keys()].every(key => !initialKeys.includes(key));
      const maxTiles = view.rainTiles.size;
      view.rainLowDetail = true;
      view.updateRain(0, true);
      return {
        nearLowDrops, farLowDrops, spanX, spanZ, maxRadius, detailedWind, stationary, arrivedLowDrops, evicted, maxTiles,
        count, reducedCount: view.rainDrops.length,
      };
    } finally {
      view.rainMesh.geometry.dispose();
      view.rainMesh.material.dispose();
      view.rippleMesh.geometry.dispose();
      view.rippleMesh.material.dispose();
    }
  });
  expect(result.nearLowDrops).toBeGreaterThan(20);
  expect(result.farLowDrops).toBeGreaterThan(5);
  expect(result.spanX).toBeGreaterThan(280);
  expect(result.spanZ).toBeGreaterThan(280);
  expect(result.maxRadius).toBeLessThanOrEqual(150);
  expect(result.detailedWind).toBe(true);
  expect(result.stationary).toBe(true);
  expect(result.arrivedLowDrops).toBeGreaterThan(20);
  expect(result.evicted).toBe(true);
  expect(result.maxTiles).toBeLessThanOrEqual(256);
  expect(result.count).toBeLessThanOrEqual(4096);
  expect(result.reducedCount).toBeLessThan(result.count * .6);
});

test("rain culls off-screen work and uploads only visible particles", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    let samples = 0;
    const view = Object.assign(Object.create(Map3DView.prototype), {
      lens: new THREE.PerspectiveCamera(48, 1, .3, 5000),
      data: { bounds: [-1000, -1000, 1000, 1000] },
      reducedMotion: false, quality: 1, scene: new THREE.Scene(),
      rainSurfaceAt: () => {
        samples++;
        return { kind: "ground", height: 0, road: null, footprint: null };
      },
      rainCoverAt: (x, z, surface) => surface,
      rainGroundSurfaceAt: () => ({ height: 0 }),
      rippleCovered: () => false,
      rippleBlockedFootprintIndex: { query: () => [] },
    });
    view.lens.position.set(0, 20, 0);
    view.lens.lookAt(0, 0, -100);
    view.buildRain();
    view.rainLowDetail = false;
    try {
      view.updateRain(0, true);
      const initialSamples = samples;
      const front = view.rainTiles.get("0:-4"), rear = view.rainTiles.get("0:2");
      const hiddenUnspawned = !rear.visible && rear.drops.every(drop => !drop.active);
      const drawn = view.rainDrawDrops.length, total = view.rainDrops.length;
      const attributes = view.rainMesh.geometry.attributes;
      const packed = view.rainMesh.geometry.drawRange.count === drawn * 2
        && [attributes.position, attributes.color].every(attribute =>
          attribute.updateRanges.length === 1
          && attribute.updateRanges[0].start === 0
          && attribute.updateRanges[0].count === drawn * 2 * attribute.itemSize);
      const tracked = front.drops[0], before = [tracked.x, tracked.y, tracked.z];
      view.lens.lookAt(0, 0, 100);
      view.updateRain(0, true);
      const immediateRearRain = rear.visible && rear.drops.some(drop => drop.active && drop.y < 20);
      view.updateRain(.05, true);
      const hiddenFrozen = !front.visible
        && [tracked.x, tracked.y, tracked.z].every((value, index) => value === before[index]);
      Object.assign(view.ripples[0], {
        active: true, x: 0, z: 100, height: 0, radius: 1, age: 0,
      });
      Object.assign(view.ripples[1], {
        active: true, x: 0, z: -100, height: 0, radius: 1, age: 0,
      });
      view.updateRipples(.05, true);
      const culledRipples = view.rippleMesh.geometry.drawRange.count === 32
        && view.rippleMesh.geometry.attributes.position.updateRanges[0].count === 96;
      view.lens.position.y = 2000;
      view.lens.lookAt(0, 2100, 0);
      const samplesBeforeHidden = samples;
      view.updateRain(.05, true);
      for (let i = 0; i < 11; i++) view.updateRipples(.1, true);
      return {
        hiddenUnspawned, packed, immediateRearRain, hiddenFrozen, culledRipples,
        noHiddenSamples: samples === samplesBeforeHidden,
        emptyDraw: view.rainMesh.geometry.drawRange.count === 0,
        expiredRipples: view.ripples.every(ripple => !ripple.active),
        initialSamples, drawn, total,
      };
    } finally {
      for (const mesh of [view.rainMesh, view.rippleMesh]) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    }
  });
  for (const key of [
    "hiddenUnspawned", "packed", "immediateRearRain", "hiddenFrozen", "culledRipples",
    "noHiddenSamples", "emptyDraw", "expiredRipples",
  ]) expect(result[key], key).toBe(true);
  expect(result.initialSamples).toBeLessThan(result.total * .8);
  expect(result.drawn).toBeGreaterThan(0);
  expect(result.drawn).toBeLessThan(result.total * .5);
});

test("rain impacts and ripple vertices follow rendered terrain and lower roads", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const geometry = new THREE.PlaneGeometry(40, 40, 2, 2);
    geometry.rotateX(-Math.PI / 2);
    const vertices = geometry.getAttribute("position");
    for (let i = 0; i < vertices.count; i++)
      vertices.setY(i, [-2, 1, 0, 2, -1, 3, 0, 4, 1][i]);
    const material = new THREE.MeshBasicMaterial();
    const ground = new THREE.Mesh(geometry, material);
    ground.position.set(100, 2, -50);
    ground.updateMatrixWorld();
    const roads = [];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      ground, scene: new THREE.Scene(),
      lens: new THREE.OrthographicCamera(-30, 30, 30, -30, .1, 200),
      data: { bounds: [80, -70, 120, -30], driving: { widths: { residential: 8 } } },
      elevation: {
        terrain: { origin: [80, -70], spacing: 40, width: 2, height: 2, values: [9, 9, 9, 9] },
        node_heights: { a: 4, b: 6 },
      },
      nodes: { a: [80, -50], b: [120, -50] },
      groundMap: { roadIndex: { query: () => roads } },
      rippleBlockedFootprintIndex: { query: () => [] },
      quality: 1, reducedMotion: false,
    });
    view.lens.position.set(100, 60, -50);
    view.lens.lookAt(100, 0, -50);
    view.buildRain();
    view.lens.updateMatrixWorld();
    view.rainFrustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(
      view.lens.projectionMatrix, view.lens.matrixWorldInverse));
    const ray = new THREE.Raycaster(), down = new THREE.Vector3(0, -1, 0);
    const renderedHeight = (x, z) => {
      ray.set(new THREE.Vector3(x, 100, z), down);
      const hit = ray.intersectObject(ground)[0];
      if (!hit) throw new Error(`No rendered ground at ${x},${z}`);
      return hit.point.y;
    };
    const rippleError = expected => {
      view.updateRipples(0, true);
      if (view.rippleMesh.geometry.drawRange.count !== 32)
        throw new Error("Expected one visible ripple for ground-height probe");
      const positions = view.rippleMesh.geometry.getAttribute("position");
      let error = 0;
      for (let i = 0; i < view.rippleMesh.geometry.drawRange.count; i++)
        error = Math.max(error, Math.abs(positions.getY(i)
          - expected(positions.getX(i), positions.getZ(i)) - .08));
      return error;
    };
    try {
      let terrainError = 0;
      for (const [x, z] of [[84, -66], [97, -57], [103, -63], [113, -37], [80, -70], [120, -30]])
        terrainError = Math.max(terrainError, Math.abs(view.rainSurfaceAt(x, z).height - renderedHeight(x, z)));
      const groundSurface = view.rainSurfaceAt(96, -60);
      view.spawnRipple({ x: 96, z: -60 }, groundSurface);
      const terrainRippleError = rippleError(renderedHeight);
      const road = { id: "ab", a: "a", b: "b", kind: "residential", length: 40 };
      roads.push(road);
      const roadSurface = view.rainSurfaceAt(100, -50);
      view.ripples.forEach(ripple => { ripple.active = false; });
      view.spawnRipple({ x: 100, z: -50 }, roadSurface);
      const roadRippleError = rippleError(x => 4 + (x - 80) / 20);
      view.ripples.forEach(ripple => { ripple.active = false; });
      const edgeSurface = view.rainSurfaceAt(100, -46.2);
      view.spawnRipple({ x: 100, z: -46.2 }, edgeSurface);
      const edgeRippleError = rippleError((x, z) => Math.abs(z + 50) <= 4
        ? Math.max(renderedHeight(x, z), 4 + (x - 80) / 20) : renderedHeight(x, z));
      return {
        terrainError, terrainRippleError, roadKind: roadSurface.kind,
        roadHeight: roadSurface.height, roadRippleError, edgeRippleError,
      };
    } finally {
      geometry.dispose(); material.dispose();
      for (const mesh of [view.rainMesh, view.rippleMesh]) {
        mesh.geometry.dispose(); mesh.material.dispose();
      }
    }
  });
  expect(result.terrainError).toBeLessThan(.0001);
  expect(result.terrainRippleError).toBeLessThan(.0001);
  expect(result.roadKind).toBe("road");
  expect(result.roadHeight).toBeCloseTo(5, 5);
  expect(result.roadRippleError).toBeLessThan(.0001);
  expect(result.edgeRippleError).toBeLessThan(.0001);
});

test("wet-road shading darkens asphalt without dimming road markings", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const canvas = document.createElement("canvas");
    const renderer = new THREE.WebGLRenderer({ canvas });
    renderer.setSize(64, 64, false);
    const target = new THREE.WebGLRenderTarget(64, 64), scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-20, 20, 20, -20, .1, 200);
    camera.position.set(0, 40, 40);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      wetRoadUniform: { value: 0 }, wetRoadEye: { value: camera.position },
    });
    const asphalt = new THREE.MeshBasicMaterial({ color: "#51605f" });
    view.configureWetRoad(asphalt);
    const geometry = new THREE.PlaneGeometry(80, 80);
    geometry.rotateX(-Math.PI / 2);
    scene.add(new THREE.Mesh(geometry, asphalt));
    const stripeGeometry = new THREE.PlaneGeometry(3, 50);
    stripeGeometry.rotateX(-Math.PI / 2);
    const stripeMaterial = new THREE.MeshBasicMaterial({ color: "#ffffff" });
    const stripe = new THREE.Mesh(stripeGeometry, stripeMaterial);
    stripe.position.y = .1;
    scene.add(stripe);
    const capture = enabled => {
      view.wetRoadUniform.value = enabled;
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      return [8, 0].map(x => {
        const point = new THREE.Vector3(x, .1, 0).project(camera);
        const pixel = new Uint8Array(4);
        renderer.readRenderTargetPixels(target, Math.floor((point.x + 1) * 32),
          Math.floor((point.y + 1) * 32), 1, 1, pixel);
        return [...pixel];
      });
    };
    try {
      return { dry: capture(0), wet: capture(1) };
    } finally {
      target.dispose();
      geometry.dispose(); stripeGeometry.dispose();
      asphalt.dispose(); stripeMaterial.dispose();
      renderer.dispose();
    }
  });
  const brightness = color => color.slice(0, 3).reduce((sum, value) => sum + value, 0);
  expect(brightness(result.wet[0])).toBeLessThan(brightness(result.dry[0]));
  expect(brightness(result.wet[0])).toBeGreaterThan(brightness(result.dry[0]) * .7);
  expect(result.wet[1]).toEqual(result.dry[1]);
});

test("world-space rain creates exposed-surface ripples in 3D only", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    Map3DView.prototype.render = function (...args) {
      window.threeView = this;
      return render.apply(this, args);
    };
  });
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect(page.locator("#map-3d")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.threeView?.rainMesh?.visible)).toBe(true);
  const rainVertexCount = await page.evaluate(() =>
    window.threeView.rainMesh.geometry.getAttribute("position").count);
  expect(rainVertexCount).toBeGreaterThan(0);
  const rainWorldShift = await page.evaluate(() => {
    const view = window.threeView;
    const originalCamera = view.lens.position.clone();
    view.updateRain(0, true);
    const drop = view.rainDrops.find(drop => Math.hypot(drop.x - originalCamera.x, drop.z - originalCamera.z) < 20);
    if (!drop) throw new Error("No nearby rain drop found");
    const before = drop.x;
    view.lens.position.x += 10;
    view.updateRain(0, true);
    if (!view.rainDrops.includes(drop)) throw new Error("Nearby drop was unexpectedly recycled");
    const after = drop.x;
    view.lens.position.copy(originalCamera);
    view.updateRain(0, true);
    return after - before;
  });
  expect(Math.abs(rainWorldShift)).toBeLessThan(.01);
  await expect.poll(() => page.evaluate(() =>
    window.threeView.ripples.some(ripple => ripple.active))).toBe(true);
  const ripplePlacement = await page.evaluate(() => {
    const view = window.threeView;
    const pointInPolygon = ([x, y], polygon) => {
      let inside = false;
      for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [px, py] = polygon[i], [qx, qy] = polygon[j];
        if ((py > y) !== (qy > y) && x < (qx - px) * (y - py) / (qy - py) + px) inside = !inside;
      }
      return inside;
    };
    const active = view.ripples.filter(ripple => ripple.active);
    const intersectsBlockedArea = ripple => {
      const clearance = ripple.radius + .65;
      const polygonContains = view.rippleBlockedFootprintIndex
        .query([ripple.x - clearance, ripple.z - clearance, ripple.x + clearance, ripple.z + clearance]);
      return polygonContains.some(shape => {
        const polygon = shape.points;
        if (pointInPolygon([ripple.x, ripple.z], polygon)) return true;
        return polygon.some((a, i) => {
          const b = polygon[(i + 1) % polygon.length];
          const dx = b[0] - a[0], dy = b[1] - a[1];
          const length = dx * dx + dy * dy;
          if (!length) return false;
          const t = Math.max(0, Math.min(1, ((ripple.x - a[0]) * dx + (ripple.z - a[1]) * dy) / length));
          return Math.hypot(ripple.x - a[0] - t * dx, ripple.z - a[1] - t * dy) <= clearance;
        });
      });
    };
    return {
      count: active.length,
      visibleBelowCover: active.some(ripple => !ripple.surface?.footprint && intersectsBlockedArea(ripple)),
      depthTest: view.rippleMesh.material.depthTest,
    };
  });
  expect(ripplePlacement.count).toBeGreaterThan(0);
  expect(ripplePlacement.visibleBelowCover).toBe(false);
  expect(ripplePlacement.depthTest).toBe(true);

  const coveredImpacts = await page.evaluate(() => {
    const view = window.threeView;
    const hit = kind => {
      const footprints = view.data.backdrop.filter(shape => shape.kind === kind)
        .sort((a, b) => {
          const area = shape => {
            const xs = shape.points.map(point => point[0]), zs = shape.points.map(point => point[1]);
            return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...zs) - Math.min(...zs));
          };
          return area(b) - area(a);
        });
      let impact = null;
      for (const footprint of footprints) {
        const points = footprint.points[0][0] === footprint.points.at(-1)[0]
          && footprint.points[0][1] === footprint.points.at(-1)[1]
          ? footprint.points.slice(0, -1) : footprint.points;
        const xs = points.map(point => point[0]), zs = points.map(point => point[1]);
        const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...zs), bottom = Math.max(...zs);
        for (let xStep = 1; xStep < 8 && !impact; xStep++) {
          for (let zStep = 1; zStep < 8 && !impact; zStep++) {
            const x = left + (right - left) * xStep / 8;
            const z = top + (bottom - top) * zStep / 8;
            const surface = view.rainSurfaceAt(x, z);
            if (surface.footprint === footprint)
              impact = { x, z, surface };
          }
        }
        if (impact) break;
      }
      if (!impact) throw new Error(`No ${kind} surface was found for rain impact`);
      const originalCamera = view.lens.position.clone();
      view.lens.position.set(impact.x, originalCamera.y, impact.z);
      view.updateRain(0, true);
      for (const drop of view.rainDrops) drop.active = false;
      for (const ripple of view.ripples) ripple.active = false;
      const drop = view.rainDrops.find(drop => drop.tile.visible);
      if (!drop) throw new Error("No visible rain tile available for impact probe");
      const nextRipple = view.nextRipple;
      Object.assign(drop, {
        active: true, x: impact.x, y: impact.surface.height + .2, z: impact.z,
        vx: 0, vy: -2, vz: 0, surface: impact.surface, surfaceElapsed: 0,
        length: 1.5,
      });
      view.rippleElapsed = 1;
      view.updateRain(.1, true);
      view.updateRipples(0, true);
      view.lens.position.copy(originalCamera);
      return {
        landed: !drop.active,
        surfaceKind: impact.surface.kind,
        rippleCreated: view.nextRipple !== nextRipple,
        activeRipples: view.ripples.filter(ripple => ripple.active).length,
      };
    };
    return { building: hit("building"), canopy: hit("roof") };
  });
  for (const impact of Object.values(coveredImpacts)) {
    expect(impact.landed).toBe(true);
    expect(impact.rippleCreated).toBe(false);
    expect(impact.activeRipples).toBe(0);
  }
  expect(coveredImpacts.building.surfaceKind).toBe("building");
  expect(coveredImpacts.canopy.surfaceKind).toBe("roof");

  await page.evaluate(() => { window.threeView.overview = true; });
  await expect.poll(() => page.evaluate(() => window.threeView.rainMesh.visible)).toBe(false);
  await expect.poll(() => page.evaluate(() => window.threeView.rippleMesh.visible)).toBe(false);
  await expect.poll(() => page.evaluate(() => window.threeView.wetRoadUniform.value)).toBe(0);
  await page.evaluate(() => { window.threeView.overview = false; });
  await expect.poll(() => page.evaluate(() => window.threeView.wetRoadUniform.value)).toBe(1);
  await toggleDrivingView(page);
  await expect(page.locator("#map")).toBeVisible();
  await expect(page.locator("#map-3d")).toBeHidden();
});

test("faded road junctions do not stack transparent surfaces", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const render = (bridge, branch, short = false, mixed = false) => {
      const nodes = { a: [-30, 0], b: [0, 0], c: [short ? 1 : 30, 0], d: [0, 30], e: [30, 0] };
      const pairs = [["a", "b"], ["b", "c"], ...(short ? [["c", "e"]] : []),
        ...(branch ? [["b", "d"]] : [])];
      const edges = pairs.map(([a, b], i) => ({ id: a + b, a, b, way: a + b,
        name: "Local road", kind: "service", width: mixed && i > 0 ? 6 : 4, bridge: bridge ? "yes" : "no",
        tunnel: "no", layer: bridge ? "1" : "0", oneway: true }));
      const scene = new THREE.Scene();
      scene.background = new THREE.Color("black");
      const lens = new THREE.OrthographicCamera(-40, 40, 40, -40, .1, 200);
      lens.position.set(0, 100, 0);
      lens.up.set(0, 0, -1);
      lens.lookAt(0, 0, 0);
      lens.updateMatrixWorld();
      const view = Object.assign(Object.create(Map3DView.prototype), {
        nodes, data: { driving: { widths: { service: 4 } } },
        elevation: { node_heights: { a: 5, b: 5, c: 5, d: 5, e: 5 },
          node_quality: { a: 1, b: 1, c: 1, d: 1, e: 1 }, road_profiles: {}, road_junctions: {},
          pilot: { triangles: [] } },
        groundMap: { unique: edges, collisionLines: { all: () => [] } },
        camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
        scene, lens, sceneSize: new THREE.Vector2(256, 256), asphaltTexture: null,
        *curbMarkings() { return []; },
      });
      Object.assign(view.data, { nodes, edges, elevation: view.elevation });
      const task = view.roadSurfaceGeometry();
      while (!task.next().done) {}
      for (const { mesh, overlay } of view.structures) {
        const deck = mesh.name === "level-separated-solid-road-decks"
          || mesh.name === "continuous-shared-node-road-joints";
        mesh.visible = deck;
        overlay.visible = deck;
        if (!deck) continue;
        const color = mesh.geometry.getAttribute("color");
        color.array.fill(1);
        color.needsUpdate = true;
        mesh.material.color.set("white");
        const fade = mesh.geometry.getAttribute("roadFade");
        fade.array.fill(2);
        fade.needsUpdate = true;
      }
      const renderer = new THREE.WebGLRenderer();
      const target = new THREE.WebGLRenderTarget(256, 256);
      renderer.setRenderTarget(target);
      renderer.render(scene, lens);
      const pixel = new Uint8Array(4);
      const sample = (x, z) => {
        renderer.readRenderTargetPixels(target, Math.floor((x / 40 + 1) * 128),
          Math.floor((1 - z / 40) * 128), 1, 1, pixel);
        return pixel[0];
      };
      const road = sample(-15, .3);
      let seam = 0;
      for (let x = -5; x <= 5; x += .625) for (let z = -1; z <= 1; z += .625)
        seam = Math.max(seam, Math.abs(sample(x, z) - road));
      if (branch) for (let x = -1; x <= 1; x += .625) for (let z = 2; z <= 5; z += .625)
        seam = Math.max(seam, Math.abs(sample(x, z) - road));
      const result = { road, seam, join: sample(-1, .3),
        crossing: branch ? sample(-1, 1) : null, shortJoin: short ? sample(1, .3) : null };
      renderer.dispose();
      target.dispose();
      for (const geometry of new Set(view.structures.map(({ mesh }) => mesh.geometry))) geometry.dispose();
      for (const resource of view.resources) resource.dispose();
      return result;
    };
    return [render(false, false), render(true, false), render(false, true), render(true, true),
      render(false, true, true), render(true, true, true), render(false, true, true, true),
      render(true, true, true, true)];
  });
  for (const { road, seam, join, crossing, shortJoin } of result) {
    expect(road).toBeGreaterThan(10);
    expect(seam).toBeLessThan(5);
    expect(Math.abs(join - road)).toBeLessThan(5);
    if (crossing !== null) expect(Math.abs(crossing - road)).toBeLessThan(5);
    if (shortJoin !== null) expect(Math.abs(shortJoin - road)).toBeLessThan(5);
  }
});

test("connected visible roads fade gradually and recover with the blocking road", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const nodes = { a: [-80, 0], b: [0, 0], c: [40, 0], d: [100, 0],
      e: [200, 0], f: [300, 0], g: [60, 30], h: [90, 30] };
    const edges = [["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"], ["e", "f"], ["g", "h"]]
      .map(([a, b]) => ({ id: a + b, a, b, way: a + b, kind: "service", width: 4,
        bridge: "yes", tunnel: "no", layer: "1", oneway: true }));
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("black");
    const lens = new THREE.OrthographicCamera(-100, 100, 100, -100, .1, 200);
    lens.position.set(0, 100, 0);
    lens.up.set(0, 0, -1);
    lens.lookAt(0, 0, 0);
    lens.updateMatrixWorld();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { driving: { widths: { service: 4 } } },
      elevation: { node_heights: Object.fromEntries(Object.keys(nodes).map(node => [node, 5])),
        road_profiles: {}, road_junctions: {}, pilot: { triangles: [] } },
      groundMap: { unique: edges, collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
      scene, lens, sceneSize: new THREE.Vector2(256, 256), asphaltTexture: null,
      *curbMarkings() { return []; },
    });
    Object.assign(view.data, { nodes, edges, elevation: view.elevation });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    for (const { mesh } of view.structures) {
      const color = mesh.geometry.getAttribute("color");
      if (color) { color.array.fill(1); color.needsUpdate = true; }
      mesh.material.color.set("white");
    }
    const ray = new THREE.Raycaster(new THREE.Vector3(-40, 100, 0), new THREE.Vector3(0, -1, 0), 0, 200);
    view.updateRoadFades(ray);
    const flags = () => Object.fromEntries(edges.map(edge => {
      const values = view.structures.flatMap(({ mesh, ranges }) => (ranges ?? [])
        .filter(range => range.edge === edge)
        .map(range => mesh.geometry.getAttribute("roadFade").getX(range.start)));
      return [edge.id, Math.max(...values)];
    }));
    const faded = flags();
    const renderer = new THREE.WebGLRenderer();
    renderer.setSize(256, 256);
    const target = new THREE.WebGLRenderTarget(256, 256);
    renderer.setRenderTarget(target);
    renderer.render(scene, lens);
    const pixel = new Uint8Array(4);
    const sample = (x, z) => {
      renderer.readRenderTargetPixels(target, Math.floor((x / 100 + 1) * 128),
        Math.floor((1 - z / 100) * 128), 1, 1, pixel);
      return pixel[0];
    };
    const pixels = [sample(-40, 0), sample(20, 0), sample(70, 0), sample(95, 0), sample(80, 30)];
    view.updateRoadFades(null);
    const restored = flags();
    const pilotMaterial = new THREE.MeshBasicMaterial();
    const pilotFaded = pilotMaterial.clone();
    const pilot = new THREE.Mesh(new THREE.BufferGeometry(), pilotMaterial);
    view.structures.push({ mesh: pilot, material: pilotMaterial, faded: pilotFaded, edge: edges[0] });
    view.updateRoadFades({ intersectObject: mesh => mesh === pilot
      ? [{ distance: 1, point: new THREE.Vector3(-40, 5, 0) }] : [] });
    const pilotFade = flags();
    pilot.geometry.dispose();
    pilotMaterial.dispose();
    pilotFaded.dispose();
    renderer.dispose();
    target.dispose();
    for (const geometry of new Set(view.structures.map(({ mesh }) => mesh.geometry))) geometry.dispose();
    for (const resource of view.resources) resource.dispose();
    return { faded, restored, pilotFade, pixels };
  });
  expect(result.faded).toEqual({ ab: 2, bc: 1, cd: 1, de: 1, ef: 0, gh: 0 });
  expect(Object.values(result.restored)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(result.pilotFade).toEqual(result.faded);
  expect(result.pixels[0]).toBeLessThan(result.pixels[1]);
  expect(result.pixels[1]).toBeLessThan(result.pixels[2]);
  expect(result.pixels[2]).toBeLessThan(result.pixels[3]);
  expect(result.pixels[3]).toBeGreaterThan(235);
  expect(result.pixels[4]).toBeGreaterThan(240);
});

test("collider boundaries stay hidden behind scene geometry", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const canvas = document.body.appendChild(document.createElement("canvas"));
    const view = new Map3DView(canvas, {
      bounds: [-24, -18, 24, 18], nodes: { a: [-20, 0], b: [20, 0] },
      edges: [{ id: "ab", a: "a", b: "b", way: 1, kind: "residential", length: 40 }],
      backdrop: [{ kind: "roof", points: [[-14, -8], [-2, -8], [-2, -2], [-14, -2]] }],
      driving: { taxi_radius: 3, taxi_length: 5.4, taxi_width: 2.6, widths: { residential: 10 } },
    }, []);
    try {
      view.taxi.visible = false;
      view.updateBoundaries();
      view.lens = new THREE.OrthographicCamera(-24, 24, 18, -18, .1, 100);
      view.lens.position.set(0, 40, 0);
      view.lens.up.set(0, 0, -1);
      view.lens.lookAt(0, 0, 0);
      const capture = document.createElement("canvas");
      capture.width = canvas.width; capture.height = canvas.height;
      const c = capture.getContext("2d");
      const sample = () => {
        view.drawScene();
        c.drawImage(canvas, 0, 0);
        return [-8, 8].map(x => {
          const point = new THREE.Vector3(x, .14, -5).project(view.lens);
          const px = Math.round((point.x + 1) * canvas.width / 2);
          const py = Math.round((1 - point.y) * canvas.height / 2);
          return [...c.getImageData(px, py, 1, 1).data];
        });
      };
      const withLines = sample();
      view.boundaryOutline.visible = false;
      const withoutLines = sample();
      view.scene.getObjectByName("canopy-cover").visible = false;
      const withoutCanopy = sample();
      return { withLines, withoutLines, withoutCanopy };
    } finally {
      view.dispose();
      canvas.remove();
    }
  });
  expect(result.withLines[0]).toEqual(result.withoutLines[0]);
  expect(result.withoutLines[0]).not.toEqual(result.withoutCanopy[0]);
  expect(result.withLines[1]).toEqual(result.withoutLines[1]);
});

test("chase camera keeps the taxi centered and clear of the dashboard", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1",
    JSON.stringify({ defaultView: "2d" })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const render = Map3DView.prototype.render;
    Map3DView.prototype.render = function (...args) {
      render.apply(this, args);
      this.lens.updateMatrixWorld();
      const position = this.taxi.position.clone().add(new THREE.Vector3(0, .8, 0)).project(this.lens);
      const bounds = new THREE.Box3().setFromObject(this.taxi);
      const corners = [];
      for (const x of [bounds.min.x, bounds.max.x])
        for (const y of [bounds.min.y, bounds.max.y])
          for (const z of [bounds.min.z, bounds.max.z])
            corners.push(new THREE.Vector3(x, y, z).project(this.lens));
      window.cameraView = this;
      window.taxiFraming = {
        x: (position.x + 1) * innerWidth / 2, y: (1 - position.y) * innerHeight / 2,
        distance: this.lens.position.distanceTo(this.taxi.position),
        angle: Math.atan2(this.lens.position.y - this.lookAt.y,
          Math.hypot(this.lens.position.x - this.lookAt.x, this.lens.position.z - this.lookAt.z)),
        bottom: Math.max(...corners.map(point => (1 - point.y) * innerHeight / 2)),
        dashboardTop: document.querySelector(".dashboard").getBoundingClientRect().top,
      };
    };
  });
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect.poll(() => page.evaluate(() => window.cameraView?.chaseDistanceScale)).toBe(.7);
  const angle = await page.evaluate(() => window.taxiFraming.angle);
  expect(angle).toBeGreaterThan(.46);
  expect(angle).toBeLessThan(.52);
  const check = async () => {
    await expect.poll(() => page.evaluate(() => Boolean(window.taxiFraming))).toBe(true);
    const framing = await page.evaluate(() => window.taxiFraming);
    expect(Math.abs(framing.x - page.viewportSize().width / 2)).toBeLessThan(page.viewportSize().width * .08);
    const centeredY = Math.min(page.viewportSize().height * .46, framing.dashboardTop - (framing.bottom - framing.y) - 8);
    expect(Math.abs(framing.y - centeredY)).toBeLessThan(8);
    expect(framing.bottom).toBeLessThan(framing.dashboardTop);
  };
  for (const [zoom, distance] of [[1.65, .5], [3.5, .5], [1.65, .7], [1.65, 1.5]]) {
    await page.evaluate(([zoom, distance]) => {
      window.cameraView.zoom = zoom;
      window.cameraView.chaseDistanceScale = distance;
      window.cameraView.cameraReady = false;
      window.taxiFraming = null;
    }, [zoom, distance]);
    await check();
    if (zoom === 1.65) {
      const actual = await page.evaluate(() => window.taxiFraming.distance);
      expect(actual).toBeCloseTo((48 * 5 / 7) * distance * Math.hypot(.9, .6), 3);
    }
  }
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(() => page.evaluate(() => window.cameraView.lens.aspect)).toBeCloseTo(844 / 390, 2);
  await page.evaluate(() => {
    window.cameraView.zoom = 3.5;
    window.cameraView.chaseDistanceScale = .5;
    window.cameraView.cameraReady = false;
    window.taxiFraming = null;
  });
  await check();
  await page.keyboard.down("w");
  await expect.poll(async () => Number(await page.locator("#speed").textContent())).toBeGreaterThan(15);
  await check();
  await page.keyboard.up("w");
});

test("right drag orbits around the taxi, clamps the low angle and eases back on release", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Mouse-only control");
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    Map3DView.prototype.render = function (...args) {
      render.apply(this, args);
      const direction = this.lens.position.clone().sub(this.lookAt);
      window.chasePose = {
        angle: Math.atan2(direction.y, Math.hypot(direction.x, direction.z)),
        yaw: this.orbitYaw, drag: Boolean(this.cameraDrag),
        targetOffset: Math.hypot(this.lookAt.x - this.taxi.position.x, this.lookAt.z - this.taxi.position.z),
      };
    };
  });
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect.poll(() => page.evaluate(() => window.chasePose?.angle ?? 0)).toBeGreaterThan(.31);
  const { width, height } = page.viewportSize();
  const point = await page.locator("#map-3d").evaluate(canvas => {
    for (const y of [.65, .5, .35]) for (const x of [.3, .45, .6]) {
      if (document.elementFromPoint(innerWidth * x, innerHeight * y) === canvas) {
        return { x: innerWidth * x, y: innerHeight * y };
      }
    }
    return null;
  });
  expect(point).not.toBeNull();
  await page.mouse.move(point.x, point.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(point.x + width * .2, height * .1, { steps: 4 });
  await expect.poll(() => page.evaluate(() => window.chasePose.drag)).toBe(true);
  await expect.poll(() => page.evaluate(() => window.chasePose.angle)).toBeLessThan(.35);
  const orbit = await page.evaluate(() => window.chasePose);
  expect(orbit.yaw).toBeGreaterThan(.5);
  expect(orbit.angle).toBeGreaterThan(.31);
  expect(orbit.targetOffset).toBeLessThan(.001);
  await page.mouse.up({ button: "right" });
  await expect.poll(() => page.evaluate(() => Math.abs(window.chasePose.yaw))).toBeLessThan(.03);
  await expect.poll(() => page.evaluate(() => window.chasePose.targetOffset)).toBeLessThan(.001);
});

test("right-click preserves the visible chase angle and returns smoothly", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Mouse-only control");
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    Map3DView.prototype.render = function (...args) {
      render.apply(this, args);
      window.transitionView = this;
      if (window.transitionCapture && this.cameraDrag && window.transitionCapture.after === undefined) {
        const dx = this.lens.position.x - this.taxi.position.x;
        const dz = this.lens.position.z - this.taxi.position.z;
        window.transitionCapture.after = Math.atan2(-dz, -dx);
        window.transitionCapture.afterPitch = Math.atan2(
          this.lens.position.y - this.taxi.position.y, Math.hypot(dx, dz));
      }
      if (window.transitionCapture?.released && !this.cameraDrag && window.transitionCapture.afterRelease === undefined) {
        const dx = this.lens.position.x - this.taxi.position.x;
        const dz = this.lens.position.z - this.taxi.position.z;
        window.transitionCapture.afterRelease = Math.atan2(-dz, -dx);
      }
    };
  });
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect.poll(() => page.evaluate(() => Boolean(window.transitionView?.cameraReady))).toBe(true);
  const point = await page.locator("#map-3d").evaluate(canvas => {
    for (const y of [.65, .5, .35]) for (const x of [.3, .45, .6]) {
      if (document.elementFromPoint(innerWidth * x, innerHeight * y) === canvas) {
        return { x: innerWidth * x, y: innerHeight * y };
      }
    }
    return null;
  });
  expect(point).not.toBeNull();
  await page.mouse.move(point.x, point.y);
  await page.evaluate(() => {
    document.querySelector("#map-3d").addEventListener("pointerdown", () => {
      const view = window.transitionView;
      const radius = Math.hypot(view.lens.position.x - view.taxi.position.x, view.lens.position.z - view.taxi.position.z);
      const heading = view.cameraHeading + 1;
      view.lens.position.x = view.taxi.position.x - Math.cos(heading) * radius;
      view.lens.position.z = view.taxi.position.z - Math.sin(heading) * radius;
      view.lens.position.y = view.taxi.position.y + Math.tan(.45) * radius;
      window.transitionCapture = { before: heading, pitch: .45 };
    }, { capture: true, once: true });
  });
  await page.mouse.down({ button: "right" });
  await expect.poll(() => page.evaluate(() => window.transitionCapture?.after)).toBeDefined();
  const angleDifference = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
  const start = await page.evaluate(() => window.transitionCapture);
  expect(angleDifference(start.after, start.before)).toBeLessThan(.05);
  expect(angleDifference(start.afterPitch, start.pitch)).toBeLessThan(.05);
  await page.waitForTimeout(300);
  const held = await page.evaluate(() => {
    const view = window.transitionView;
    const dx = view.lens.position.x - view.taxi.position.x;
    const dz = view.lens.position.z - view.taxi.position.z;
    return {
      yaw: Math.atan2(-dz, -dx),
      pitch: Math.atan2(view.lens.position.y - view.taxi.position.y, Math.hypot(dx, dz)),
    };
  });
  expect(angleDifference(held.yaw, start.before)).toBeLessThan(.08);
  expect(angleDifference(held.pitch, start.pitch)).toBeLessThan(.08);
  await page.evaluate(() => { window.transitionCapture.released = true; });
  await page.mouse.up({ button: "right" });
  await expect.poll(() => page.evaluate(() => window.transitionCapture.afterRelease)).toBeDefined();
  const end = await page.evaluate(() => window.transitionCapture);
  expect(angleDifference(end.afterRelease, held.yaw)).toBeLessThan(.2);
  await expect.poll(() => page.evaluate(() => Math.abs(window.transitionView.orbitYaw))).toBeLessThan(.03);
});

test("a brake tap stays clean; sustained braking draws tracks that fade", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "One WebGL geometry check is sufficient");
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    const updateSkids = Map3DView.prototype.updateSkids;
    Map3DView.prototype.updateSkids = function (now) {
      if (this.skids.length && window.skidPhase === "fade") now = this.skids[0].expires - .75;
      if (this.skids.length && window.skidPhase === "expired") now = this.skids.at(-1).expires + .01;
      updateSkids.call(this, now);
    };
    Map3DView.prototype.render = function (...args) {
      render.apply(this, args);
      const { geometry } = this.skidMesh;
      window.skidView = this;
      window.skidFrame = { count: geometry.drawRange.count, alpha: geometry.attributes.color.getW(0) };
    };
  });
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect.poll(() => page.evaluate(() => window.skidFrame?.count)).toBe(0);
  await page.keyboard.down("w");
  await expect.poll(async () => Number(await page.locator("#speed").textContent())).toBeGreaterThan(30);
  await page.keyboard.press("s", { delay: 50 });
  expect(await page.evaluate(() => window.skidFrame.count)).toBe(0);
  await page.keyboard.up("w");
  await page.keyboard.down("s");
  await expect.poll(() => page.evaluate(() => window.skidFrame.count)).toBeGreaterThanOrEqual(12);
  await page.keyboard.up("s");
  await expect.poll(() => page.evaluate(() => window.skidFrame.alpha)).toBeGreaterThan(.6);
  await page.evaluate(() => {
    const marks = window.skidView.skids;
    while (marks.length < 300) marks.push({ ...marks.at(-1) });
  });
  await expect.poll(() => page.evaluate(() => window.skidFrame.count)).toBeGreaterThanOrEqual(300 * 12);
  await page.evaluate(() => { window.skidPhase = "fade"; });
  await expect.poll(() => page.evaluate(() => window.skidFrame.alpha)).toBeLessThan(.5);
  await page.evaluate(() => { window.skidPhase = "expired"; });
  await expect.poll(() => page.evaluate(() => window.skidFrame.count)).toBe(0);
});

test("3D street name is horizontally centered on the screen", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect(page.locator(".road-label")).toBeVisible();
  const streetLabel = await page.locator(".road-label").boundingBox();
  expect(Math.abs(streetLabel.x + streetLabel.width / 2 - page.viewportSize().width / 2)).toBeLessThan(1);
});

test("3D minimap follows the taxi, fits around the HUD, and hides in 2D", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("night-shift-hk.settings.v1",
    JSON.stringify({ defaultView: "2d", minimapSize: "medium" })));
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=smooth-loading-2");
    const render = MapView.prototype.render;
    MapView.prototype.render = function (...args) {
      const result = render.apply(this, args);
      if (this.compact) {
        window.minimapSample = {
          car: { ...args[0] }, camera: { ...this.camera }, width: this.width,
          height: this.height, ratio: this.ratio, overview: this.overview, backdropScale: this.backdropScale, zoom: this.zoom,
        };
        window.minimapFrames = (window.minimapFrames || 0) + 1;
      }
      return result;
    };
  });
  await expect(page.locator("#minimap-panel")).toBeHidden();
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect(page.locator("#minimap-panel")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.minimapFrames || 0)).toBeGreaterThan(1);
  const checkMap = async () => {
    const result = await page.evaluate(() => {
      const canvas = document.getElementById("minimap");
      const { width, height, ratio, car, camera, overview, backdropScale, zoom } = window.minimapSample;
      const center = canvas.getContext("2d").getImageData(
        Math.floor(width * ratio / 2), Math.floor(height * ratio / 2), 1, 1).data;
      const rect = canvas.getBoundingClientRect();
      const overlaps = selector => {
        const other = document.querySelector(selector);
        if (getComputedStyle(other).display === "none") return false;
        const b = other.getBoundingClientRect();
        return rect.left < b.right && rect.right > b.left && rect.top < b.bottom && rect.bottom > b.top;
      };
      return { width, height, ratio, car, camera, overview, backdropScale, zoom, dpr: devicePixelRatio, center: [...center],
        buffer: [canvas.width, canvas.height], viewport: [innerWidth, innerHeight],
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        overlaps: [".phone-screen", ".dashboard", ".touch-controls", ".map-tools"].map(overlaps) };
    });
    expect(result.camera).toEqual({ x: result.car.x, y: result.car.y });
    expect(result.width).toBeLessThanOrEqual((result.viewport[0] > 800 ? 240 : 168) - 4);
    expect(result.height).toBeLessThanOrEqual((result.viewport[0] > 800 ? 168 : 120) - 4);
    expect(result.ratio).toBe(Math.max(2, result.dpr));
    expect(result.backdropScale).toBe(result.zoom * result.ratio);
    expect(result.overview).toBe(false);
    expect(result.buffer).toEqual([Math.ceil(result.width * result.ratio), Math.ceil(result.height * result.ratio)]);
    expect(result.center[0]).toBeGreaterThan(100);
    expect(result.overlaps).toEqual([false, false, false, false]);
    expect(result.rect.left).toBeGreaterThanOrEqual(0);
    expect(result.rect.bottom).toBeLessThanOrEqual(result.viewport[1]);
    return result;
  };
  const before = await checkMap();
  await page.keyboard.down("w");
  await expect.poll(() => page.evaluate(start => {
    const { car } = window.minimapSample;
    return Math.hypot(car.x - start.x, car.y - start.y);
  }, before.car)).toBeGreaterThan(0.5);
  await page.keyboard.up("w");
  await checkMap();
  await page.locator("#zoom-out").click();
  await checkMap();
  await page.setViewportSize({ width: before.viewport[0] + 20, height: before.viewport[1] + 20 });
  await expect.poll(() => page.evaluate(() => window.minimapFrames)).toBeGreaterThan(3);
  await checkMap();
  await page.screenshot({ path: testInfo.outputPath("3d-minimap.png") });
  await toggleDrivingView(page);
  await expect(page.locator("#minimap-panel")).toBeHidden();
  const frames = await page.evaluate(() => window.minimapFrames);
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => window.minimapFrames)).toBe(frames);
});

test("chase heading eases turns, takes the shortest angle, and resets on activation", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const simulate = hz => {
      const view = Object.create(Map3DView.prototype);
      view.updateCameraHeading(0, 0);
      view.cameraReady = true;
      let maxStep = 0;
      for (let i = 0; i < hz * 4; i++) {
        const before = view.cameraHeading;
        view.updateCameraHeading(Math.PI / 2, 1 / hz);
        maxStep = Math.max(maxStep, Math.abs(view.cameraHeading - before));
      }
      return { heading: view.cameraHeading, speed: maxStep * hz };
    };
    const view = Object.create(Map3DView.prototype);
    view.updateCameraHeading(Math.PI - 0.02, 0);
    view.cameraReady = true;
    view.updateCameraHeading(-Math.PI + 0.02, 1 / 60);
    const wrapped = view.cameraHeading;
    view.cameraReady = false;
    view.updateCameraHeading(-1, 1 / 60);
    return { slow: simulate(30), fast: simulate(120), wrapped, reset: view.cameraHeading };
  });
  for (const sample of [result.slow, result.fast]) {
    expect(sample.speed).toBeLessThanOrEqual(0.900001);
    expect(sample.heading).toBeCloseTo(Math.PI / 2, 2);
  }
  expect(result.slow.heading).toBeCloseTo(result.fast.heading, 3);
  expect(result.wrapped).toBeGreaterThan(Math.PI - 0.02);
  expect(result.wrapped).toBeLessThan(Math.PI + 0.02);
  expect(result.reset).toBe(-1);
});

test("GPS route progress reuses traffic geometry and completed route segments", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const view = Object.create(Map3DView.prototype);
    view.nodes = { a: [0, 0], b: [20, 0], c: [40, 0], d: [60, 0] };
    view.data = { nodes: view.nodes, driving: { widths: {} } };
    view.elevation = { node_heights: { a: 10, b: 12, c: 14, d: 16 } };
    const edges = [
      { id: "one", a: "a", b: "b", way: 1 },
      { id: "two", a: "b", b: "c", way: 2 },
      { id: "three", a: "c", b: "d", way: 3 },
    ];
    view.data.edges = edges;
    view.edges = new Map(edges.map(edge => [edge.id, edge]));
    view.overlays = new THREE.Group();
    const state = { closed: [], traffic: { 1: .5 }, phase: "onboard", route: edges.map(edge => edge.id) };
    let builds = 0;
    const geometry = view.ribbonGeometry;
    view.ribbonGeometry = function (...args) { builds++; return geometry.apply(this, args); };
    view.updateOverlays(state, null, null);
    const initialBuilds = builds;
    const traffic = view.overlays.children.find(mesh => mesh.material.color.getHexString() === "ff975e");
    const route = view.overlays.children.find(mesh => mesh.material.color.getHexString() === "f3c047");
    const count = route.geometry.getAttribute("position").count;
    view.updateOverlays({ ...state, route: ["two", "three"] }, null, null);
    const progressBuilds = builds - initialBuilds;
    const trafficReused = traffic.parent === view.overlays;
    const routeReused = route.parent === view.overlays;
    const range = { ...route.geometry.drawRange };
    view.updateOverlays(state, null, null);
    const restored = route.geometry.drawRange.start === 0;
    view.updateOverlays({ ...state, route: ["three", "two"] }, null, null);
    const rerouteBuilds = builds - initialBuilds - progressBuilds;
    view.updateOverlays({ ...state, route: null }, null, null);
    const cleared = !view.overlays.children.some(mesh => mesh.material.color.getHexString() === "f3c047");
    for (const mesh of view.overlays.children) { mesh.geometry.dispose(); mesh.material.dispose(); }
    return { progressBuilds, rerouteBuilds, trafficReused, routeReused, range, count, cleared, restored };
  });
  expect(result.progressBuilds).toBe(0);
  expect(result.trafficReused && result.routeReused && result.cleared && result.restored).toBe(true);
  expect(result.range.start).toBeGreaterThan(0);
  expect(result.range.start + result.range.count).toBe(result.count);
  expect(result.rerouteBuilds).toBe(1);
});

test("congestion markings stop before the crossing road at a junction", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const nodes = { a: [-40, 0], b: [0, 0], c: [0, 30] };
    const edges = [
      { id: "main", a: "a", b: "b", way: 1, width: 12, layer: "0" },
      { id: "cross", a: "b", b: "c", way: 2, width: 10, layer: "0" },
    ];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { nodes, edges, driving: { widths: {} } },
      edges: new Map(edges.map(edge => [edge.id, edge])),
    });
    const geometry = view.trafficGeometry([edges[0]], .14);
    const positions = geometry.getAttribute("position");
    const xs = Array.from({ length: positions.count }, (_, i) => positions.getX(i));
    const zs = Array.from({ length: positions.count }, (_, i) => positions.getZ(i));
    const route = view.ribbonGeometry([edges[0]], .8, .22);
    const routePositions = route.getAttribute("position");
    const routeMax = Math.max(...Array.from({ length: routePositions.count }, (_, i) => routePositions.getX(i)));
    geometry.dispose();
    route.dispose();
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs), routeMax };
  });
  expect(result.minX).toBe(-40);
  expect(result.maxX).toBeLessThanOrEqual(-5);
  expect(result.minZ).toBe(-6);
  expect(result.maxZ).toBe(6);
  expect(result.routeMax).toBeGreaterThanOrEqual(0);
});

test("closed roads have striped barriers at exposed ends outside junctions", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const nodes = { a: [-40, 0], b: [-20, 0], c: [40, 0], d: [0, -30], e: [0, 30] };
    const edges = [
      { id: "one", a: "a", b: "b", way: 1, width: 12 },
      { id: "one-reverse", a: "b", b: "a", way: 1, width: 12 },
      { id: "two", a: "b", b: "c", way: 1, width: 12 },
      { id: "cross", a: "d", b: "e", way: 2, width: 10 },
    ];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { nodes, edges, driving: { widths: {} } },
      edges: new Map(edges.map(edge => [edge.id, edge])), overlays: new THREE.Group(), scene: new THREE.Scene(),
      elevation: { node_heights: { a: 0, b: 2, c: 8, d: 4, e: 4 } },
    });
    const state = { closed: [1], traffic: {}, route: null, phase: "available" };
    view.updateOverlays(state, null, null);
    const layer = view.overlayLayers.get("closed"), geometry = layer.mesh.geometry;
    const position = geometry.getAttribute("position"), color = geometry.getAttribute("color");
    const xs = [...new Set(Array.from({ length: position.count }, (_, i) => position.getX(i)))].sort((a, b) => a - b);
    const ys = Array.from({ length: position.count }, (_, i) => position.getY(i) - (position.getX(i) + 40) / 10);
    const colors = new Set(Array.from({ length: color.count }, (_, i) =>
      [color.getX(i), color.getY(i), color.getZ(i)].join(",")));
    const ids = layer.ids, vertexColors = layer.mesh.material.vertexColors;
    view.updateOverlays({ ...state, closed: [] }, null, null);
    return { xs, minY: Math.min(...ys), maxY: Math.max(...ys), colors: colors.size, ids,
      vertexColors, removed: !view.overlayLayers.has("closed") };
  });
  expect(result.xs).toEqual([-40, -5, 5, 40]);
  expect(result.minY).toBeCloseTo(0, 5);
  expect(result.maxY).toBeCloseTo(3.1, 5);
  expect(result.colors).toBe(2);
  expect(result.ids).toEqual(["one", "two"]);
  expect(result.vertexColors && result.removed).toBe(true);
});

test("closure barriers render alternating yellow and black stripes", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const nodes = { a: [0, 0], b: [20, 0] };
    const edges = [{ id: "road", a: "a", b: "b", way: 1, width: 12 }];
    const renderer = new THREE.WebGLRenderer({ alpha: true });
    renderer.setSize(320, 80);
    const depth = new THREE.WebGLRenderTarget(320, 80, { depthTexture: new THREE.DepthTexture(320, 80) });
    const output = new THREE.WebGLRenderTarget(320, 80);
    const camera = new THREE.OrthographicCamera(-8, 8, 2, -2, .1, 100);
    camera.position.set(-10, .8, 0); camera.lookAt(0, .8, 0);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { nodes, edges, driving: { widths: {} } },
      edges: new Map(edges.map(edge => [edge.id, edge])), overlays: new THREE.Group(), scene: new THREE.Scene(),
      sceneTarget: depth, outputSize: new THREE.Vector2(320, 80), sceneSize: new THREE.Vector2(320, 80),
    });
    view.updateOverlays({ closed: [1], traffic: {}, route: null, phase: "available" }, null, null);
    const scene = view.scene;
    scene.add(view.overlays);
    try {
      renderer.setRenderTarget(depth); renderer.clear();
      renderer.setRenderTarget(output); renderer.clear(); renderer.render(scene, camera);
      const pixels = new Uint8Array(320 * 4);
      renderer.readRenderTargetPixels(output, 0, 40, 320, 1, pixels);
      const lit = Array.from({ length: 240 }, (_, i) => pixels[(i + 40) * 4]);
      return { min: Math.min(...lit), max: Math.max(...lit),
        transitions: lit.slice(1).filter((value, i) => (value > 100) !== (lit[i] > 100)).length };
    } finally {
      scene.traverse(mesh => { mesh.geometry?.dispose(); mesh.material?.dispose(); });
      depth.dispose(); output.dispose(); renderer.dispose(); renderer.forceContextLoss();
    }
  });
  expect(result.max).toBeGreaterThan(100);
  expect(result.min).toBeLessThan(50);
  expect(result.transitions).toBeGreaterThanOrEqual(19);
});

test("junction clipping preserves road continuations and grade-separated crossings", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { roadMarkingRanges } = await import("/road-markings.mjs");
    const nodes = { a: [0, 0], b: [80, 0], c: [40, -30], d: [40, 30], e: [100, 20], f: [40, 6] };
    const main = { id: "main", a: "a", b: "b", way: 1, width: 12, layer: "0" };
    const cross = { id: "cross", a: "c", b: "d", way: 2, width: 10, layer: "0" };
    const continuation = { id: "bend", a: "b", b: "e", way: 1, width: 12, layer: "0" };
    const data = edges => ({ nodes, edges, driving: { widths: {} } });
    const ground = roadMarkingRanges(data([main, cross]), main);
    const bridge = roadMarkingRanges(data([main, { ...cross, bridge: "yes", layer: "1" }]), main);
    const bend = roadMarkingRanges(data([main, continuation]), main);
    const touching = roadMarkingRanges(data([main, { ...cross, a: "f" }]), main);
    const raised = data([main, cross]);
    raised.elevation = { node_heights: { a: 0, b: 0, c: 10, d: 10, e: 0, f: 10 } };
    const heightSeparated = roadMarkingRanges(raised, main);
    return { ground, bridge, bend, touching, heightSeparated };
  });
  expect(result.ground).toEqual([[0, .4375], [.5625, 1]]);
  expect(result.bridge).toEqual([[0, 1]]);
  expect(result.bend).toEqual([[0, 1]]);
  expect(result.touching).toEqual([[0, 1]]);
  expect(result.heightSeparated).toEqual([[0, 1]]);
});

test("congestion chevrons follow the road surface and exclude closed and duplicate edges", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const nodes = { a: [0, 0], b: [40, 0], c: [80, 0], d: [120, 0] };
    const edges = [
      { id: "forward", a: "a", b: "b", way: 1, width: 12 },
      { id: "reverse", a: "b", b: "a", way: 1, width: 12 },
      { id: "narrow", a: "b", b: "c", way: 3, kind: "service" },
      { id: "closed", a: "c", b: "d", way: 2 },
    ];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { nodes, edges, driving: { widths: { service: 6 } } }, edges: new Map(edges.map(edge => [edge.id, edge])),
      elevation: { node_heights: { a: 0, b: 4, c: 8, d: 12 } },
      overlays: new THREE.Group(), scene: new THREE.Scene(),
    });
    const state = { closed: [2], traffic: { 1: .5, 2: .5, 3: .5 }, route: ["forward"], phase: "onboard" };
    view.updateOverlays(state, null, null);
    const layer = view.overlayLayers.get("traffic");
    const positions = layer.mesh.geometry.getAttribute("position");
    const coordinates = layer.mesh.geometry.getAttribute("trafficCoord");
    const followsSlope = Array.from({ length: positions.count }, (_, i) =>
      Math.abs(positions.getY(i) - (positions.getX(i) / 10 + .22)) < 1e-5).every(Boolean);
    const bounds = Array.from({ length: coordinates.count }, (_, i) => coordinates.getY(i));
    const ids = layer.ids;
    const hasRoute = view.overlayLayers.has("route");
    view.updateOverlays({ ...state, closed: [1, 2, 3] }, null, null);
    const removed = !view.overlayLayers.has("traffic");
    for (const group of [view.overlays, view.scene])
      for (const mesh of group.children) { mesh.geometry.dispose(); mesh.material.dispose(); }
    return { ids, followsSlope, wide: bounds.slice(0, 6), narrow: bounds.slice(6), hasRoute, removed };
  });
  expect(result.ids).toEqual(["forward", "narrow"]);
  expect(result.followsSlope && result.hasRoute && result.removed).toBe(true);
  expect(Math.min(...result.wide)).toBe(-6);
  expect(Math.max(...result.wide)).toBe(6);
  expect(Math.min(...result.narrow)).toBe(-3);
  expect(Math.max(...result.narrow)).toBe(3);
});

test("congestion material renders distinct chevrons and a translucent background", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const nodes = { a: [0, 0], b: [40, 0] };
    const edge = { id: "road", a: "a", b: "b", way: 1, width: 3.2 };
    const renderer = new THREE.WebGLRenderer({ alpha: true });
    renderer.setSize(400, 80);
    renderer.setClearColor(0, 0);
    const depth = new THREE.WebGLRenderTarget(400, 80, { depthTexture: new THREE.DepthTexture(400, 80) });
    const output = new THREE.WebGLRenderTarget(400, 80);
    const camera = new THREE.OrthographicCamera(-20, 20, 4, -4, .1, 200);
    camera.position.set(20, 100, 0); camera.up.set(0, 0, -1); camera.lookAt(20, 0, 0);
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes, data: { nodes, edges: [edge], driving: { widths: {} } }, sceneTarget: depth,
      outputSize: new THREE.Vector2(400, 80), sceneSize: new THREE.Vector2(400, 80),
    });
    const geometry = view.trafficGeometry([edge], .14);
    const material = view.trafficMaterial("#ff975e");
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(geometry, material));
    try {
      renderer.setRenderTarget(depth); renderer.clear();
      renderer.setRenderTarget(output); renderer.render(scene, camera);
      const pixels = new Uint8Array(400 * 4);
      renderer.readRenderTargetPixels(output, 0, 40, 400, 1, pixels);
      const alpha = Array.from({ length: 380 }, (_, i) => pixels[(i + 10) * 4 + 3]);
      return { min: Math.min(...alpha), max: Math.max(...alpha) };
    } finally {
      geometry.dispose(); material.dispose(); depth.dispose(); output.dispose();
      renderer.dispose(); renderer.forceContextLoss();
    }
  });
  expect(result.min).toBeGreaterThan(0);
  expect(result.max).toBeGreaterThan(result.min * 3);
});

test("real passenger GPS progress does not rebuild geometry at road transitions", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const data = await (await fetch("/api/map")).json();
    const session = await (await fetch("/api/sessions", { method: "POST" })).json();
    const response = await fetch(`/api/sessions/${session.id}/commands`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seq: 1, command: { action: "accept", order: session.offers[0].id } }),
    });
    if (!response.ok) throw new Error(await response.text());
    const state = await response.json();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data, nodes: data.nodes, elevation: data.elevation,
      edges: new Map(data.edges.map(edge => [edge.id, edge])), overlays: new THREE.Group(),
    });
    const samples = [];
    let builds = 0;
    const geometry = view.ribbonGeometry;
    view.ribbonGeometry = function (...args) { builds++; return geometry.apply(this, args); };
    const started = performance.now();
    view.updateOverlays({ ...state, phase: "onboard" }, null, null);
    const initialMs = performance.now() - started;
    const initialBuilds = builds;
    let segmentBuilds = 0;
    const round = view.roundLineGeometry;
    view.roundLineGeometry = function (...args) { segmentBuilds++; return round.apply(this, args); };
    for (let i = 1; i < Math.min(20, state.route.length); i++) {
      const start = performance.now();
      view.updateOverlays({ ...state, phase: "onboard", route: state.route.slice(i) }, null, null);
      samples.push(performance.now() - start);
    }
    const progressBuilds = builds - initialBuilds;
    const rerouteSamples = [];
    for (let i = 1; i < Math.min(10, state.route.length); i++) {
      const start = performance.now();
      const route = [...state.route.slice(i), ...state.route.slice(0, i)];
      view.updateOverlays({ ...state, phase: "onboard", route }, null, null);
      rerouteSamples.push(performance.now() - start);
    }
    for (const mesh of view.overlays.children) { mesh.geometry.dispose(); mesh.material.dispose(); }
    return { initialMs, maxProgressMs: Math.max(...samples), transitions: samples.length,
      progressBuilds, segmentBuilds, reroutes: rerouteSamples.length, maxRerouteMs: Math.max(...rerouteSamples) };
  });
  console.log(`Passenger GPS update timing ${JSON.stringify(result)}`);
  expect(result.transitions).toBeGreaterThan(0);
  expect(result.progressBuilds).toBe(0);
  expect(result.maxProgressMs).toBeLessThan(16.7);
  expect(result.reroutes).toBeGreaterThan(0);
  expect(result.segmentBuilds).toBe(0);
  expect(result.maxRerouteMs).toBeLessThan(16.7);
});

test("3D guides retain routes and selected previews without current-road or available-exit ribbons", async ({ page }) => {
  await page.goto("/");
  const results = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const edge = { id: "in", a: "a", b: "b", way: 1 };
    const exit = { id: "exit", a: "b", b: "c", way: 2 };
    const normal = { id: "normal", a: "b", b: "d", way: 3 };
    const view = Object.create(Map3DView.prototype);
    view.data = { nodes: { a: [0, 0], b: [20, 0], c: [40, 0], d: [20, 20] } };
    view.edges = new Map([edge, exit, normal].map(e => [e.id, e]));
    view.overlays = new THREE.Group();
    const approach = { edges: [edge], incoming: "in",
      exits: [exit, normal].map(e => ({ edge: e, path: { edges: [e] } })) };
    const state = { closed: [], traffic: {}, route: ["in", "exit"], phase: "pickup", selected_exit: null };
    const snapshots = [];
    for (const [phase, selected, preview] of [["pickup", null, null], ["onboard", "exit", null], ["pickup", null, "exit"]]) {
      view.updateOverlays({ ...state, phase, selected_exit: selected }, approach, preview);
      snapshots.push(view.overlays.children.map(mesh => ({
        color: `#${mesh.material.color.getHexString()}`, order: mesh.renderOrder,
        height: mesh.geometry.getAttribute("position").count ? mesh.geometry.getAttribute("position").getY(0) : 0,
        smoothed: Boolean(mesh.geometry.getAttribute("boundaryCoord")),
      })));
    }
    view.updateOverlays({ ...state, route: null, phase: "available" }, approach, null);
    if (view.overlays.children.some(mesh => mesh.geometry.getAttribute("position").count)) {
      throw new Error("Unselected road guides must not be drawn.");
    }
    for (const mesh of view.overlays.children) { mesh.geometry.dispose(); mesh.material.dispose(); }
    return snapshots;
  });
  const order = (snapshot, color) => Math.max(...snapshot.filter(item => item.color === color).map(item => item.order));
  expect(results[0].filter(item => item.height).map(item => item.color)).toEqual(["#24ca72"]);
  expect(order(results[1], "#55e9ff")).toBeGreaterThan(order(results[1], "#f3c047"));
  expect(order(results[2], "#55e9ff")).toBeGreaterThan(order(results[2], "#24ca72"));
  for (const snapshot of results) {
    expect(snapshot.some(item => item.color === "#92d7b6" || item.color === "#f5c65a")).toBe(false);
    for (const item of snapshot.filter(item => item.height)) {
      expect(item.height).toBeCloseTo(item.order / 100);
      expect(item.smoothed).toBe(true);
    }
  }
});

test("legacy flat 3D fallback renders locally and toggles without resetting the shift", async ({ page }, testInfo) => {
  const errors = [], external = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    if (!request.url().startsWith("http://127.0.0.1:8765")) external.push(request.url());
  });
  await page.route("**/api/map*", async route => {
    const response = await route.fetch(), data = await response.json();
    data.elevation = null;
    await route.fulfill({ response, json: data });
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const render = Map3DView.prototype.render;
    Map3DView.prototype.render = function (...args) {
      window.threeView = this;
      window.threeCar = { ...args[0] };
      if (window.threeHeadingOffset) args[0] = { ...args[0], heading: args[0].heading + window.threeHeadingOffset };
      return render.apply(this, args);
    };
  });
  await page.locator("#start").click();
  await expect(page.locator("#welcome")).not.toBeVisible();
  await toggleDrivingView(page);
  await expect(page.locator("#map-3d")).toBeVisible();
  await expect(page.locator("#view-mode")).toHaveText("M");
  await expect(page.locator("#view-mode")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#view-error")).not.toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(window.threeView))).toBe(true);
  const before = await page.evaluate(() => ({
    x: window.threeCar.x, y: window.threeCar.y, heading: window.threeCar.heading,
  }));
  const result = await page.evaluate(() => {
    const view = window.threeView;
    return {
      buildings: view.buildingCount, blocks: view.buildings.length,
      triangles: view.renderer.info.render.triangles,
      taxi: view.taxi.position.toArray(), rotation: view.taxi.rotation.y,
      faded: view.buildings.filter(mesh => mesh.visible && mesh.material.opacity < 1).length,
      cameraHeight: view.lens.position.y, ground: Boolean(view.scene.getObjectByName("district-roads")),
      geometries: view.renderer.info.memory.geometries,
    };
  });
  expect(result.buildings).toBeGreaterThan(3000);
  expect(result.blocks).toBeLessThan(1500);
  expect(result.triangles).toBeGreaterThan(1000);
  expect(result.taxi).toEqual([before.x, 0, before.y]);
  expect(result.rotation).toBe(-before.heading);
  expect(result.faded).toBeGreaterThan(0);
  expect(result.cameraHeight).toBeGreaterThan(10);
  expect(result.ground).toBe(true);
  const arrows = await page.evaluate(() => {
    const view = window.threeView;
    return { nativePass: view.directionLines.parent === view.boundaryScene,
      smoothed: Boolean(view.directionLines.geometry.getAttribute("boundaryCoord")),
      vertices: view.directionLines.geometry.getAttribute("position").count,
      noForwardRibbon: !view.forwardRibbon };
  });
  expect(arrows.nativePass && arrows.smoothed && arrows.noForwardRibbon).toBe(true);
  expect(arrows.vertices).toBeGreaterThan(0);
  const boundaryAreas = await page.evaluate(async () => {
    const view = window.threeView;
    const results = [];
    try {
      const roads = view.groundMap.collisionLines.roads;
      for (const edge of [...roads.edges.values()].slice(0, 4)) {
        const a = roads.nodes[edge.a], b = roads.nodes[edge.b];
        const car = { edge: edge.id, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
        view.updateBoundaries(car);
        const { COLLISION_LINE_WIDTH } = await import("/collision-lines.mjs?v=parabolic-steering-1");
        const expected = view.boundaryLines.reduce((sum, { a, b }) =>
          sum + Math.hypot(b[0] - a[0], b[1] - a[1]) * COLLISION_LINE_WIDTH
            + 8 * Math.sin(Math.PI / 8) * (COLLISION_LINE_WIDTH / 2) ** 2, 0);
        const vertices = view.boundaryOutline.geometry.getAttribute("position");
        let actual = 0;
        for (let i = 0; i < vertices.count; i += 3) {
          actual += Math.abs((vertices.getX(i + 1) - vertices.getX(i)) * (vertices.getZ(i + 2) - vertices.getZ(i))
            - (vertices.getZ(i + 1) - vertices.getZ(i)) * (vertices.getX(i + 2) - vertices.getX(i))) / 2;
        }
        const bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
        for (let i = 0; i < vertices.count; i++) {
          bounds.minX = Math.min(bounds.minX, vertices.getX(i));
          bounds.maxX = Math.max(bounds.maxX, vertices.getX(i));
          bounds.minY = Math.min(bounds.minY, vertices.getZ(i));
          bounds.maxY = Math.max(bounds.maxY, vertices.getZ(i));
        }
        const [left, top, right, bottom] = view.data.bounds;
        results.push({ expected, actual, contained: bounds.minX >= left - .126
          && bounds.maxX <= right + .126 && bounds.minY >= top - .126 && bounds.maxY <= bottom + .126 });
      }
    } finally {
      view.updateBoundaries(window.threeCar);
    }
    return results;
  });
  for (const { expected, actual, contained } of boundaryAreas) {
    expect(expected).toBeGreaterThan(0);
    expect(Math.abs(actual - expected)).toBeLessThan(expected * 0.0001);
    expect(contained).toBe(true);
  }
  const markerDepth = await page.evaluate(() => {
    const view = window.threeView;
    const visibleMarkers = view.markers.filter(item => item.marker.visible);
    const capture = document.createElement("canvas");
    capture.width = view.canvas.width; capture.height = view.canvas.height;
    const context = capture.getContext("2d");
    const sample = () => {
      view.drawScene();
      context.drawImage(view.canvas, 0, 0);
      return context.getImageData(0, 0, capture.width, capture.height).data;
    };
    const withMarkers = sample();
    visibleMarkers.forEach(item => { item.marker.visible = false; });
    const withoutMarkers = sample();
    visibleMarkers.forEach(item => { item.marker.visible = true; });
    view.drawScene();
    let roofDifferences = 0, markerPixels = 0;
    for (let x = -4; x <= 4; x++) {
      for (let z = -4; z <= 4; z++) {
        const point = view.taxi.position.clone().set(
          x / 4 * view.data.driving.taxi_length * 0.2, 2.07,
          z / 4 * view.data.driving.taxi_width * 0.3);
        view.taxi.localToWorld(point);
        point.project(view.lens);
        const px = Math.floor((point.x + 1) * capture.width / 2);
        const py = Math.floor((1 - point.y) * capture.height / 2);
        const index = (py * capture.width + px) * 4;
        if ([0, 1, 2].some(channel => withMarkers[index + channel] !== withoutMarkers[index + channel])) roofDifferences++;
      }
    }
    for (let i = 0; i < withMarkers.length; i += 4) {
      if (withMarkers[i] !== withoutMarkers[i]) markerPixels++;
    }
    return { roofDifferences, markerPixels, depthTest: view.markers.every(item =>
      item.ring.material.depthTest && item.beacon.material.depthTest) };
  });
  expect(markerDepth.depthTest).toBe(true);
  expect(markerDepth.markerPixels).toBeGreaterThan(0);
  expect(markerDepth.roofDifferences).toBe(0);
  const detail = await page.evaluate(() => ({
    scale: window.threeView.detailMap.backdropScale,
    overviewScale: window.threeView.groundMap.backdropScale,
    visible: window.threeView.groundDetail.visible,
  }));
  expect(detail.scale).toBeGreaterThanOrEqual(5);
  expect(detail.scale / detail.overviewScale).toBeGreaterThan(3);
  expect(detail.visible).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("3d-chase.png") });
  await page.evaluate(() => { window.threeHeadingOffset = 0.4; });
  await expect.poll(() => page.evaluate(() =>
    window.threeView.lens.position.x - window.threeCar.x)).toBeLessThan(-8);
  await page.screenshot({ path: testInfo.outputPath("3d-diagonal-boundaries.png") });
  await page.evaluate(() => { window.threeHeadingOffset = 0; });

  await page.locator("#language").click();
  await expect(page.locator("#view-status")).toBeHidden();
  await expect(page.locator("#view-mode")).toHaveAttribute("aria-label", "地區地圖");
  await page.locator("#zoom-in").click();
  await page.evaluate(() => { window.threeView.overview = true; });
  await expect.poll(() => page.evaluate(() => window.threeView.overview)).toBe(true);
  await expect.poll(() => page.evaluate(() =>
    window.threeView.ground.material.map === window.threeView.overviewTexture)).toBe(true);
  await expect.poll(() => page.evaluate(() => window.threeView.groundDetail.visible)).toBe(false);
  await expect.poll(() => page.evaluate(() => window.threeView.directionLines.visible)).toBe(false);
  await expect.poll(() => page.evaluate(() => window.threeView.lens.position.y)).toBeGreaterThan(500);
  await page.evaluate(() => { window.threeView.overview = false; });
  await expect.poll(() => page.evaluate(() => window.threeView.ground.material.map === window.threeView.chaseTexture)).toBe(true);
  const originalSize = page.viewportSize();
  await page.setViewportSize({ width: originalSize.width - 30, height: originalSize.height - 30 });
  await expect.poll(() => page.evaluate(() => window.threeView.lens.aspect))
    .toBeCloseTo((originalSize.width - 30) / (originalSize.height - 30), 5);
  await page.setViewportSize(originalSize);
  for (let i = 0; i < 3; i++) {
    await toggleDrivingView(page);
    await expect(page.locator("#map")).toBeVisible();
    await expect(page.locator(".world-label")).not.toBeVisible();
    await toggleDrivingView(page);
    await expect(page.locator("#map-3d")).toBeVisible();
  }
  const after = await page.evaluate(() => ({
    x: window.threeCar.x, y: window.threeCar.y, heading: window.threeCar.heading,
  }));
  expect(after).toEqual(before);
  await page.keyboard.down("w");
  await expect(page.locator("#speed")).not.toHaveText("0");
  await page.keyboard.up("w");
  await expect(page.locator("#error-dialog")).not.toBeVisible();
  await page.evaluate(() => {
    document.querySelector("#map-3d").dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  });
  await expect(page.locator("#map")).toBeVisible();
  await expect(page.locator("#view-error")).toBeVisible();
  await expect(page.locator(".road-label")).toHaveCount(0);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test("3D boundary detail preserves physical edges and refreshes without accumulating textures", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=transport-paint-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const data = {
      nodes: { a: [-100, 0], b: [0, 0], c: [100, 0], d: [0, 100] },
      edges: [["a", "b"], ["b", "c"], ["b", "d"]].map(([a, b], i) => ({
        id: `${i}`, a, b, way: i, kind: "residential", length: 100,
        name: "Local road", layer: "0",
      })),
      backdrop: [], bounds: [-500, -500, 500, 500],
      driving: { taxi_radius: 3, taxi_length: 5.4, taxi_width: 2.6, widths: { residential: 10 } },
    };
    const canvas = document.createElement("canvas");
    canvas.hidden = true;
    document.body.append(canvas);
    const view = new Map3DView(canvas, data, []);
    try {
      view.updateGroundDetail({ x: 0, y: 0 });
      view.updateBoundaries({ x: 0, y: 0, edge: "0" });
      view.taxi.visible = false;
      const { backdrop } = view.detailMap;
      const cutOutline = view.lineGeometry([[
        [[-20, -20], [20, -20], [20, 20], [-20, 20], [-20, -20]],
        [[-19, -19], [-19, 19], [19, 19], [19, -19], [-19, -19]],
      ]]);
      const cutPositions = cutOutline.getAttribute("position"), cutCoverage = cutOutline.getAttribute("boundaryCoord");
      let internalFades = 0;
      for (let i = 0; i < cutPositions.count; i += 3) {
        for (let component = 0; component < 3; component++) {
          const a = i + (component + 1) % 3, b = i + (component + 2) % 3;
          if (cutCoverage.array[a * 3 + component] !== 0 || cutCoverage.array[b * 3 + component] !== 0) continue;
          const x = (cutPositions.getX(a) + cutPositions.getX(b)) / 2;
          const y = (cutPositions.getZ(a) + cutPositions.getZ(b)) / 2;
          if (![19, 20].some(edge => Math.abs(Math.abs(x) - edge) < 0.001
              || Math.abs(Math.abs(y) - edge) < 0.001)) internalFades++;
        }
      }
      cutOutline.dispose();
      view.lens.position.set(0, 140, 0);
      view.lens.lookAt(0, 0, 0);
      view.drawScene();
      const capture = document.createElement("canvas");
      capture.width = canvas.width; capture.height = canvas.height;
      const c = capture.getContext("2d");
      c.drawImage(canvas, 0, 0);
      const pixel = (x, y, strongestRed = false) => {
        const point = view.groundDetail.position.clone().set(x, 0.14, y).project(view.lens);
        const px = Math.round((point.x + 1) * capture.width / 2),
          py = Math.round((1 - point.y) * capture.height / 2);
        if (!strongestRed) return [...c.getImageData(px, py, 1, 1).data];
        const samples = c.getImageData(px - 1, py - 1, 3, 3).data;
        const pixels = Array.from({ length: 9 }, (_, i) => [...samples.slice(i * 4, i * 4 + 4)]);
        return pixels.sort((a, b) => (b[0] - b[1]) - (a[0] - a[1]))[0];
      };
      const edges = [pixel(-12, -5, true), pixel(5, 12, true)];
      const openings = [pixel(1, 1), pixel(0, 3), pixel(-12, 0), pixel(-12, -7)];
      view.quality = 0.55;
      view.resize();
      view.lens.position.set(15, 70, 50);
      view.lens.lookAt(0, 0, 0);
      view.drawScene();
      c.drawImage(canvas, 0, 0);
      const continuous = Array.from({ length: 30 }, (_, i) => pixel(-25 + i * 0.5, -5, true));
      const guide = view.ribbon([data.edges[0], data.edges[2]], "#24ca72", 1.4, 0.25);
      view.drawScene();
      c.drawImage(canvas, 0, 0);
      const guidePixels = [
        ...Array.from({ length: 21 }, (_, i) => pixel(-10 + i * 0.5, 0)),
        ...Array.from({ length: 20 }, (_, i) => pixel(0, 0.5 + i * 0.5)),
      ];
      const vertices = guide.geometry.getAttribute("position");
      let joinsMatch = true;
      for (let i = 0; i < vertices.count; i++) {
        const x = vertices.getX(i), z = vertices.getZ(i);
        const distance = Math.min(Math.hypot(x - Math.max(-100, Math.min(0, x)), z),
          Math.hypot(x, z - Math.max(0, Math.min(100, z))));
        if (distance > 0.701) joinsMatch = false;
      }
      const bounds = new THREE.Box3().setFromObject(guide);
      const roundedCaps = bounds.min.x < -100.69 && bounds.max.z > 100.69;
      const guideInNativePass = guide.parent.parent === view.boundaryScene;
      guide.visible = false;
      const nativeResolution = canvas.width > view.sceneTarget.width;
      const blocker = new THREE.Mesh(new THREE.BoxGeometry(6, 8, 6),
        new THREE.MeshBasicMaterial({ color: "#003399" }));
      blocker.position.set(-12, 4, -5);
      view.scene.add(blocker);
      view.drawScene();
      c.drawImage(canvas, 0, 0);
      const occluded = pixel(-12, -5);
      const roadSamples = () => [[-30, 0], [40, 0], [0, 40], [20, 40]].map(([x, y]) => pixel(x, y));
      const beforeRefresh = roadSamples();
      const pixelTexture = view.groundDetail.material.map;
      const canvasTexture = new THREE.CanvasTexture(backdrop);
      canvasTexture.colorSpace = pixelTexture.colorSpace;
      canvasTexture.anisotropy = pixelTexture.anisotropy;
      view.groundDetail.material.map = canvasTexture;
      view.drawScene();
      c.drawImage(canvas, 0, 0);
      const legacyPixels = roadSamples();
      view.groundDetail.material.map = pixelTexture;
      canvasTexture.dispose();
      const textureCount = view.renderer.info.memory.textures;
      const cachedBounds = view.detailMap.backdropBounds;
      const texture = view.groundDetail.material.map, mesh = view.groundDetail;
      const resources = view.resources.length;
      let mainThreadRedraws = 0;
      const buildBackdrop = view.detailMap.buildBackdrop;
      view.detailMap.buildBackdrop = function (...args) {
        mainThreadRedraws++;
        return buildBackdrop.apply(this, args);
      };
      view.updateGroundDetail({ x: 10, y: 10 });
      const cached = view.detailMap.backdropBounds === cachedBounds;
      view.updateGroundDetail({ x: 80, y: 0 });
      const oldDetailVisible = view.groundDetail.position.x === 0 && view.detailPending;
      await new Promise(resolve => view.detailWorker.addEventListener("message", resolve, { once: true }));
      const image = view.readyDetail.image;
      view.updateGroundDetail({ x: 80, y: 0 });
      const transferredPixels = texture.isDataTexture && texture.image === image
        && image.data.byteLength === image.width * image.height * 4;
      view.drawScene();
      c.drawImage(canvas, 0, 0);
      const afterRefresh = roadSamples();
      const textureCountStable = view.renderer.info.memory.textures === textureCount;
      const shifted = view.groundDetail.position.x === 64 && view.detailMap.backdropBounds !== cachedBounds;
      view.overview = true;
      view.updateGroundDetail({ x: 200, y: 0 });
      const hidden = !view.groundDetail.visible;
      view.overview = false;
      view.updateGroundDetail({ x: -80, y: -80 });
      await new Promise(resolve => view.detailWorker.addEventListener("message", resolve, { once: true }));
      view.updateGroundDetail({ x: -80, y: -80 });
      return {
        edges, openings, continuous, guidePixels, joinsMatch, roundedCaps, guideInNativePass, nativeResolution, occluded, cached, shifted, hidden, oldDetailVisible, internalFades, mainThreadRedraws, transferredPixels, beforeRefresh, afterRefresh, legacyPixels, textureCountStable,
        antialias: Boolean(view.boundaryOutline.geometry.getAttribute("boundaryCoord")),
        pixelRatio: view.renderer.getPixelRatio(),
        vectorVertices: view.boundaryOutline.geometry.getAttribute("position").count,
        restored: view.groundDetail.visible && view.groundDetail.position.x === -64,
        reused: view.groundDetail === mesh && view.groundDetail.material.map === texture
          && view.resources.length === resources,
        textureWidth: backdrop.width, limit: view.renderer.capabilities.maxTextureSize,
      };
    } finally {
      view.dispose();
      view.renderer.forceContextLoss();
      canvas.remove();
    }
  });
  for (const point of result.edges) expect(point[0], JSON.stringify(result)).toBeGreaterThan(point[1] + 30);
  for (const point of result.openings) expect(point[0], JSON.stringify(result)).toBeLessThan(point[1]);
  for (const point of result.continuous) expect(point[0], JSON.stringify(result)).toBeGreaterThan(point[1] + 30);
  for (const point of result.guidePixels) expect(point[1]).toBeGreaterThan(point[0] + 30);
  expect(result.joinsMatch && result.guideInNativePass).toBe(true);
  expect(result.roundedCaps).toBe(true);
  expect(result.oldDetailVisible).toBe(true);
  expect(result.mainThreadRedraws).toBe(0);
  expect(result.transferredPixels).toBe(true);
  expect(result.afterRefresh).toEqual(result.beforeRefresh);
  expect(result.beforeRefresh).toEqual(result.legacyPixels);
  expect(result.textureCountStable).toBe(true);
  expect(result.internalFades).toBe(0);
  expect(result.occluded[2]).toBeGreaterThan(result.occluded[0] + 30);
  expect(result.nativeResolution).toBe(true);
  expect(result.antialias).toBe(true);
  expect(result.pixelRatio).toBeGreaterThanOrEqual(1);
  expect(result.vectorVertices).toBeGreaterThan(100);
  expect(result.textureWidth).toBeLessThanOrEqual(result.limit);
  expect(result.cached && result.shifted && result.hidden && result.restored && result.reused).toBe(true);
});

test.describe("3D animation", () => {
  test("chase view stays responsive with the real district geometry", async ({ page }, testInfo) => {
    await page.goto("/");
    await expect(page.locator("#start")).toBeEnabled();
    await page.locator("#start").click();
    await toggleDrivingView(page);
    await expect(page.locator("#map-3d")).toBeVisible();
    await page.keyboard.down("w");
    const fps = await page.evaluate(() => new Promise(resolve => {
      const intervals = [];
      let previous;
      function sample(now) {
        if (previous) intervals.push(now - previous);
        previous = now;
        if (intervals.length < 60) requestAnimationFrame(sample);
        else resolve(1000 / (intervals.reduce((a, b) => a + b, 0) / intervals.length));
      }
      requestAnimationFrame(sample);
    }));
    await page.keyboard.up("w");
    console.log(`${testInfo.project.name} 3D chase FPS: ${fps.toFixed(1)}`);
    expect(fps).toBeGreaterThanOrEqual(24);
    await expect(page.locator("#error-dialog")).not.toBeVisible();
  });
});

test("unsupported WebGL keeps 2D usable and reports the initialization error", async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type === "webgl2") return null;
      return getContext.call(this, type, ...args);
    };
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect(page.locator("#view-error")).toContainText("Could not start 3D");
  await expect(page.locator("#map")).toBeVisible();
  await expect(page.locator("#map-3d")).not.toBeVisible();
  await expect(page.locator("#view-mode")).toBeEnabled();
  await page.keyboard.down("w");
  await expect(page.locator("#speed")).not.toHaveText("0");
  await page.keyboard.up("w");
});
