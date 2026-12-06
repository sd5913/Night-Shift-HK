import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { toggleDrivingView, useLegacyInitialView } from "./driving-view.mjs";
test.beforeEach(async ({ page }) => useLegacyInitialView(page));

test.use({ trace: "off" });

for (const modelId of ["R0_742", "R0_721"]) {
  test(`Park Avenue renders ${modelId} as an open platform and fades only over a lower taxi`, async ({ page }) => {
    await page.goto("/");
    const feature = JSON.parse(readFileSync(new URL("../../data/building-models.json", import.meta.url)))
      .features.find(feature => feature.building.model_id.endsWith(modelId));
    const result = await page.evaluate(async feature => {
      const { Map3DView } = await import("/map3d.mjs?v=official-buildings-8");
      const THREE = await import("/vendor/three/three.module.min.js");
      const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
      renderer.setSize(64, 64);
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.15;
      const view = Object.assign(Object.create(Map3DView.prototype), {
        renderer, scene: new THREE.Scene(), resources: [], data: { backdrop: [feature] },
        sceneSize: new THREE.Vector2(64, 64), taxi: new THREE.Mesh(new THREE.BoxGeometry(2, 1.2, 4)),
      });
      view.taxi.geometry.translate(0, .7, 0);
      view.scene.background = new THREE.Color("#ffffff");
      view.buildCity();
      const podium = feature.building.visual_type === "podium";
      const mesh = view.buildings[0];
      if (podium ? !mesh.userData.cityPodium || mesh.material !== view.cityMaterial
        : mesh.name !== "open-platform" || mesh.material.map !== null)
        throw new Error("Park Avenue platform has the wrong visual role or material");
      const [x, z] = podium ? [-645.3991798178698, -223.33471643375583] : [-641, -288];
      mesh.updateWorldMatrix(true, false);
      const surface = new THREE.Raycaster(new THREE.Vector3(x, 30, z), new THREE.Vector3(0, -1, 0))
        .intersectObject(mesh, false)[0];
      if (!surface) throw new Error("Platform sample has no filled surface");
      const taxiHeight = surface.point.y + .08;
      const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, .1, 100);
      camera.position.set(x, 30, z);
      camera.up.set(0, 0, -1);
      camera.lookAt(x, 0, z);
      const target = new THREE.WebGLRenderTarget(64, 64), output = new THREE.Scene();
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: target.texture }));
      output.add(quad);
      Object.assign(view, { lens: camera, sceneTarget: target, outputScene: output, outputCamera: new THREE.Camera(),
        boundaryScene: new THREE.Scene(), bubbleScene: new THREE.Scene() });
      view.resources.push(target, quad.geometry, quad.material);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const context = canvas.getContext("2d");
      const sample = () => {
        view.drawScene();
        context.drawImage(renderer.domElement, 0, 0);
        return [...context.getImageData(32, 32, 1, 1).data];
      };
      const pixel = sample();
      view.taxi.position.set(x, taxiHeight, z);
      view.updateBuildingFades(view.taxi.position);
      const onTop = sample(), onTopFaded = view.buildings[0].userData.cityFadeRanges[0].feature.faded;
      camera.position.y = 4;
      camera.lookAt(x, taxiHeight + 1, z);
      view.updateBuildingFades(view.taxi.position);
      const lowCameraFaded = view.buildings[0].userData.cityFadeRanges[0].feature.faded;
      camera.position.y = 30;
      camera.lookAt(x, 0, z);
      view.taxi.position.y = 5;
      view.updateBuildingFades(view.taxi.position);
      const underneath = sample(), underneathFaded = view.buildings[0].userData.cityFadeRanges[0].feature.faded;
      view.taxi.position.y = taxiHeight;
      view.updateBuildingFades(view.taxi.position, undefined, 1000);
      view.updateBuildingFades(view.taxi.position, undefined, 1100);
      const halfRestored = sample();
      view.updateBuildingFades(view.taxi.position, undefined, 1200);
      const restored = sample();
      view.taxi.geometry.dispose();
      view.scene.traverse(object => { object.geometry?.dispose(); object.material?.dispose(); });
      view.resources.forEach(resource => resource.dispose());
      renderer.dispose(); renderer.forceContextLoss();
      return { pixel, onTop, onTopFaded, lowCameraFaded, underneath, underneathFaded, halfRestored, restored };
    }, feature);
    expect(Math.min(...result.pixel.slice(0, 3))).toBeGreaterThan(65);
    expect(result.onTopFaded).toBe(false);
    expect(result.lowCameraFaded).toBe(false);
    expect(result.onTop).toEqual(result.pixel);
    expect(result.underneathFaded).toBe(true);
    expect(result.underneath.slice(0, 3).every((channel, i) => channel > result.pixel[i] + 30)).toBe(true);
    expect(result.halfRestored.slice(0, 3).every((channel, i) =>
      channel > result.pixel[i] + 10 && channel < result.underneath[i] - 10)).toBe(true);
    expect(result.restored).toEqual(result.pixel);
  });
}

test("selected whole buildings fade beyond the 2x taxi selection region at different scene resolutions", async ({ page }) => {
  await page.goto("/");
  const results = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=official-buildings-8");
    const THREE = await import("/vendor/three/three.module.min.js");
    const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
    const lens = new THREE.PerspectiveCamera(50, 1, .1, 100);
    lens.position.set(0, 10, 30); lens.lookAt(0, .6, 0);
    const wall = new THREE.BoxGeometry(40, 40, .2);
    wall.translate(0, 10, 12);
    const feature = { kind: "building", points: [[-20, 11], [20, 11], [20, 13], [-20, 13]],
      building: { base: -10, height: 40, model: {
        positions: [...wall.getAttribute("position").array], indices: [...wall.index.array],
      } } };
    wall.dispose();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      renderer, lens, scene: new THREE.Scene(), resources: [], data: { backdrop: [feature] },
      sceneSize: new THREE.Vector2(), taxi: new THREE.Mesh(new THREE.BoxGeometry(2, 1.2, 4)),
    });
    view.taxi.geometry.translate(0, .6, 0);
    view.scene.background = new THREE.Color("#ffffff");
    view.buildCity();
    const target = new THREE.WebGLRenderTarget(1, 1), output = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: target.texture }));
    output.add(quad);
    Object.assign(view, { sceneTarget: target, outputScene: output, outputCamera: new THREE.Camera(),
      boundaryScene: new THREE.Scene(), bubbleScene: new THREE.Scene() });
    view.resources.push(target, quad.geometry, quad.material);
    const mesh = view.buildings[0], canvas = document.createElement("canvas"), context = canvas.getContext("2d");
    const results = [];
    for (const [width, height, scale, heading] of [[240, 160, 1, 0], [160, 240, .5, .7]]) {
      lens.aspect = width / height; lens.updateProjectionMatrix();
      view.taxi.rotation.y = heading;
      renderer.setSize(width, height);
      target.setSize(width * scale, height * scale);
      view.sceneSize.set(width * scale, height * scale);
      canvas.width = width; canvas.height = height;
      view.updateBuildingFadeWindow();
      const window = view.buildingFadeUniforms.buildingFadeWindow.value;
      const sample = offset => {
        const x = Math.floor((window.x + offset * window.z + 1) * canvas.width / 2);
        const y = Math.floor((1 - window.y) * canvas.height / 2);
        return [...context.getImageData(x, y, 1, 1).data].slice(0, 3);
      };
      view.drawScene(); context.drawImage(renderer.domElement, 0, 0);
      const originalInside = sample(.7), originalOutside = sample(1.2);
      view.updateBuildingFades(view.taxi.position);
      view.drawScene(); context.drawImage(renderer.domElement, 0, 0);
      const inside = sample(.7), outside = sample(1.2);
      const blocker = new THREE.Raycaster(lens.position,
        view.taxi.position.clone().sub(lens.position).normalize()).intersectObject(mesh, false)[0];
      const targetDepth = -view.taxi.position.clone().applyMatrix4(lens.matrixWorldInverse).z;
      results.push({ originalInside, originalOutside, inside, outside, opacity: mesh.material.opacity,
        depthWrite: mesh.material.depthWrite,
        outsideDepth: blocker ? -blocker.point.clone().applyMatrix4(lens.matrixWorldInverse).z < targetDepth : false });
      mesh.geometry.translate(0, 0, -40);
      const restoringPixel = time => {
        view.updateBuildingFades(view.taxi.position, undefined, time);
        view.drawScene(); context.drawImage(renderer.domElement, 0, 0);
        return sample(.7);
      };
      results.at(-1).returnStart = restoringPixel(1000);
      results.at(-1).returnMid = restoringPixel(1100);
      results.at(-1).returnEnd = restoringPixel(1200);
      results.at(-1).behindFade = mesh.userData.buildingFadeOverlay.visible;
      mesh.geometry.translate(0, 0, 40);
      view.overview = true; view.updateBuildingFades(view.taxi.position); view.overview = false;
    }
    view.taxi.geometry.dispose();
    view.scene.traverse(object => object.geometry?.dispose());
    view.resources.forEach(resource => resource.dispose());
    renderer.dispose(); renderer.forceContextLoss();
    return results;
  });
  for (const result of results) {
    expect(result.inside.every((channel, i) => channel > result.originalInside[i] + 30)).toBe(true);
    expect(result.outside.every((channel, i) => channel > result.originalOutside[i] + 30)).toBe(true);
    expect(result.opacity).toBe(1);
    expect(result.depthWrite).toBe(true);
    expect(result.outsideDepth).toBe(true);
    expect(result.returnStart.every((channel, i) =>
      channel > result.returnMid[i] + 10 && result.returnMid[i] > result.returnEnd[i] + 10)).toBe(true);
    expect(result.behindFade).toBe(false);
  }
});

test("official building reference supports the roundabout within the 10% frame-time budget", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const external = [];
  page.on("request", request => {
    if (request.url().includes("data.map.gov.hk")) external.push(request.url());
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  const original = {
    backdrop: JSON.parse(readFileSync(new URL("../../data/district.json", import.meta.url))).backdrop,
    buildings: JSON.parse(readFileSync(new URL("../../data/elevation.json", import.meta.url))).buildings,
  };
  const result = await page.evaluate(async original => {
    document.querySelector("#welcome").close();
    const [source, stops] = await Promise.all(["/api/map", "/api/stops"].map(url =>
      fetch(url).then(response => response.json())));
    const { Map3DView } = await import("/map3d.mjs?v=official-buildings-8");
    const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
    const { roadWidth } = await import("/road-width.mjs");
    const THREE = await import("/vendor/three/three.module.min.js");
    const data = { ...source, backdrop: original.backdrop,
      elevation: { ...source.elevation, buildings: original.buildings } };
    const canvas = document.createElement("canvas");
    canvas.id = "building-reference-check";
    canvas.style.cssText = "position:fixed;inset:0;z-index:10000;width:100vw;height:100vh";
    document.body.append(canvas);
    const view = new Map3DView(canvas, data, stops);
    window.buildingReferenceView = view;
    const ring = data.edges.filter(edge => edge.way === 114389325 && !edge.wrongway);
    const route = data.edges.filter(edge => !edge.wrongway && (edge.way === 114389325
      || edge.way === 30148986 && data.nodes[edge.a][0] > -872 && data.nodes[edge.a][0] < -577));
    const carAt = i => {
      const edge = route[Math.floor(i / 6) % route.length], a = data.nodes[edge.a], b = data.nodes[edge.b];
      const t = (i % 6) / 5;
      return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t,
        heading: Math.atan2(b[1] - a[1], b[0] - a[0]), edge: edge.id, speed: 6 };
    };
    const measure = async () => {
      const frames = [], draw = [];
      let previous;
      for (let i = -60; i < 180; i++) {
        const now = await new Promise(resolve => requestAnimationFrame(resolve));
        const start = performance.now();
        view.render(carAt(i + 60), null, "en", null);
        if (i >= 0) {
          frames.push(now - previous);
          draw.push(performance.now() - start);
        }
        previous = now;
      }
      frames.sort((a, b) => a - b);
      draw.sort((a, b) => a - b);
      return { p95: frames[Math.floor(frames.length * .95)], renderP95: draw[Math.floor(draw.length * .95)],
        samples: frames.length };
    };
    const baseline = await measure();
    for (const mesh of view.buildings) { view.scene.remove(mesh); mesh.geometry.dispose(); }
    data.backdrop = source.backdrop;
    data.elevation.buildings = source.elevation.buildings;
    view.buildCity();
    const reference = await measure();
    const gaps = [];
    for (const edge of ring) {
      const a = data.nodes[edge.a], b = data.nodes[edge.b];
      const point = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
      const deck = surfacePose(view, edge, point, 0).height + .08;
      const hits = new THREE.Raycaster(new THREE.Vector3(point.x, deck + .6, point.y),
        new THREE.Vector3(0, -1, 0), 0, 1.2)
        .intersectObjects(view.buildings.filter(mesh => mesh.name === "building-block"));
      if (!hits.length) throw new Error(`No rendered podium below ${edge.id}`);
      gaps.push(deck - hits[0].point.y);
    }
    const packageData = await (await fetch("/api/building-models")).json();
    const heading = Math.atan2(-32.076, -10.498);
    view.cameraSmoothness = 1;
    view.cameraReady = true;
    view.lastRender = document.timeline.currentTime;
    view.lens.position.set(-653.2168, 39.7643, -261.8348);
    view.cameraHeading = heading;
    view.orbitYaw = 0;
    view.render({ x: -663.7148, y: -293.9106, heading, edge: "185084430:0:1172166409", speed: 0 },
      null, "en", null);
    const wholeBatchFades = view.buildings.filter(mesh => mesh.visible && !mesh.userData.cityCanopy
      && mesh.material.transparent).length;
    const platformRay = new THREE.Raycaster(new THREE.Vector3(-641, 30, -288), new THREE.Vector3(0, -1, 0), 0, 30);
    const platform = platformRay.intersectObjects(view.buildings.filter(mesh => mesh.name === "open-platform"))[0];
    if (!platform) throw new Error("Park Avenue platform is not rendered");
    const platformMetadata = source.elevation.buildings.find(building => building.model_id?.endsWith("R0_742"));
    const joins = new Map(), positions = platform.object.geometry.getAttribute("position");
    for (const edge of data.edges.filter(edge => edge.name === "Hoi Ting Road"
      && Number(edge.layer) === 0 && !edge.wrongway)) {
      const a = data.nodes[edge.a], b = data.nodes[edge.b], dx = b[0] - a[0], dz = b[1] - a[1];
      for (let i = 0; i < positions.count; i++) {
        const point = new THREE.Vector3().fromBufferAttribute(positions, i);
        if (point.y <= platformMetadata.base + .1) continue;
        const t = ((point.x - a[0]) * dx + (point.z - a[1]) * dz) / (dx * dx + dz * dz);
        if (t <= .1 || t >= .9) continue;
        const distance = Math.hypot(point.x - a[0] - t * dx, point.z - a[1] - t * dz);
        if (Math.abs(distance - roadWidth(data.driving, edge) / 2 - .05) < .002)
          joins.set(`${point.x}:${point.z}`, point);
      }
    }
    view.ground.updateWorldMatrix(true, false);
    const groundClearances = [...joins.values()].sort((a, b) => a.y - b.y).slice(0, 5).map(point => {
      const ground = new THREE.Raycaster(new THREE.Vector3(point.x, 30, point.z),
        new THREE.Vector3(0, -1, 0), 0, 40).intersectObject(view.ground, false)[0];
      if (!ground) throw new Error("No rendered terrain beneath the platform-road connection");
      return point.y - ground.point.y;
    });
    return { baseline, reference, minGap: Math.min(...gaps), maxGap: Math.max(...gaps),
      models: source.building_models.features, triangles: source.building_models.triangles,
      packageBytes: new TextEncoder().encode(JSON.stringify(packageData)).length,
      wholeBatchFades, platformHeight: platform.point.y,
      platformRoof: platformMetadata.base + platformMetadata.height,
      platformConnections: groundClearances.length, minPlatformGroundClearance: Math.min(...groundClearances),
      platformOpacity: platform.object.material.opacity };
  }, original);
  console.log(`${testInfo.project.name} official building reference: ${JSON.stringify(result)}`);
  await testInfo.attach("building-reference-comparison", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.minGap).toBeGreaterThanOrEqual(-.002);
  expect(result.maxGap).toBeLessThan(.05);
  expect(result.reference.p95).toBeLessThanOrEqual(result.baseline.p95 * 1.10);
  expect(result.packageBytes).toBeLessThanOrEqual(2000000);
  expect(result.triangles).toBeLessThanOrEqual(20000);
  expect(result.models).toBeGreaterThan(0);
  expect(result.wholeBatchFades).toBe(0);
  expect(Math.abs(result.platformHeight - result.platformRoof)).toBeLessThan(.02);
  expect(result.platformOpacity).toBe(1);
  expect(result.platformConnections).toBeGreaterThan(0);
  expect(result.minPlatformGroundClearance).toBeGreaterThanOrEqual(0);
  expect(external).toEqual([]);
  await page.locator("#building-reference-check").screenshot({ path: testInfo.outputPath("official-building-reference.png") });
  await page.evaluate(() => {
    window.buildingReferenceView.dispose();
    window.buildingReferenceView.renderer.forceContextLoss();
    document.querySelector("#building-reference-check").remove();
  });
});
test("layer-only OSM roads build an elevated deck instead of a ground road", async ({ page }) => {
  await page.goto("/");
  const tile = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const edge = { id: "layer-one", a: "a", b: "b", way: 1, kind: "primary", width: 10,
      layer: "1", bridge: "no", tunnel: "no", oneway: true };
    const tiles = [];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes: { a: [0, 0], b: [100, 0] },
      data: { driving: { widths: { primary: 16 } } },
      elevation: { node_heights: { a: 6, b: 6 }, road_profiles: {}, road_junctions: {},
        pilot: { triangles: [] } },
      groundMap: { unique: [edge], collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null, resources: [], structures: [],
      addRoadTile(road) { tiles.push(road); }, scene: { add() {} },
    });
    Object.assign(view.data, { nodes: view.nodes, edges: [edge], elevation: view.elevation });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    return { deck: tiles[0].deck.length, elevatedDeck: tiles[0].elevatedDeck.length };
  });
  expect(tile.deck).toBe(0);
  expect(tile.elevatedDeck).toBeGreaterThan(0);
});

test("Olympian Park renders above the restored station road without hiding the taxi", async ({ page }, testInfo) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    document.querySelector("#welcome").close();
    const data = await (await fetch("/api/map")).json();
    const stops = await (await fetch("/api/stops")).json();
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
    const canvas = document.createElement("canvas");
    canvas.id = "park-check";
    canvas.style.cssText = "position:fixed;inset:0;z-index:10000;width:100vw;height:100vh";
    document.body.append(canvas);
    const view = new Map3DView(canvas, data, stops);
    const edge = view.edges.get("185084381:0:1956604432");
    const a = data.nodes[edge.a], b = data.nodes[edge.b];
    const car = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2,
      heading: Math.atan2(b[1] - a[1], b[0] - a[0]), edge: edge.id, speed: 0 };
    for (let i = 0; i < 80 && (i === 0 || view.roadBuildTask); i++) view.render(car, null, "en", null);
    view.render(car, null, "en", null);
    const park = view.buildings.find(mesh => mesh.name === "elevated-park");
    const pillars = view.buildings.find(mesh => mesh.name === "park-pillars");
    park.geometry.computeBoundingBox();
    const terminal = view.edges.get("314017142:6:11068357605");
    const street = view.edges.get("30148986:16:1172166326");
    const comparison = { x: -699.925, y: -152.995 };
    window.parkView = view;
    return { built: !view.roadBuildTask, visible: park.visible,
      clearance: park.geometry.boundingBox.min.y - surfacePose(view, edge, car, 0).height,
      faded: park.userData.buildingFadeOverlay.visible,
      pillars: pillars?.geometry.getAttribute("position").count ?? 0,
      roadDifference: Math.abs(surfacePose(view, terminal, comparison, 0).height
        - surfacePose(view, street, comparison, 0).height) };
  });
  expect(result.built).toBe(true);
  expect(result.visible).toBe(true);
  expect(result.clearance).toBeGreaterThan(5.19);
  expect(result.faded).toBe(true);
  expect(result.pillars).toBeGreaterThan(0);
  expect(result.roadDifference).toBeLessThan(1);
  await page.locator("#park-check").screenshot({ path: testInfo.outputPath("olympian-park.png") });
});

test("Nathan Road stays drivable beneath the Gascoigne flyover", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const data = await (await fetch("/api/map")).json();
    const { RoadNetwork } = await import("/physics.mjs?v=tunnel-clearance-1");
    const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const roads = new RoadNetwork(data);
    const previous = roads.edges.get("436371172:1:9891388476");
    const following = roads.edges.get("987256904:0:5057028185");
    const stopped = { x: 193.14069793709123, y: 478.4369422355976 };
    const fits = roads.bodyFits(stopped, 1.0668896195141204, previous);
    const a = roads.nodes[following.a], b = roads.nodes[following.b];
    let current = previous, matched = true;
    for (const distance of [.2, .5, 1, 2, 4]) {
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const point = { x: a[0] + (b[0] - a[0]) * distance / length,
        y: a[1] + (b[1] - a[1]) * distance / length };
      const match = roads.match(point, roads.angle(following), current);
      if (!match) { matched = false; break; }
      current = match.edge;
    }
    const upper = roads.edges.get("452590572:1:1172166368");
    const lower = roads.edges.get("102506132:4:4353485231");
    const crossing = { x: 174.75, y: 539.13 };
    const side = roads.edges.get("485635353:3:9803283485");
    const owner = roads.edges.get("1079255096:0:9803283485");
    const junction = { x: -164.1981486034351, y: 438.7093830072998 };
    const tiles = [];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes: roads.nodes, data, elevation: data.elevation,
      groundMap: { unique: [upper, lower], collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null,
      resources: [], structures: [], addRoadTile(tile) { tiles.push(tile); }, scene: { add() {} },
    });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    return { fits, matched, final: current.id,
      clearance: surfacePose(roads, upper, crossing, 0).height - surfacePose(roads, lower, crossing, 0).height,
      separated: !roads.candidates(crossing, lower).some(edge => edge.id === upper.id),
      junctionDifference: Math.abs(surfacePose(roads, side, junction, 0).height
        - surfacePose(roads, owner, junction, 0).height),
      upperDeck: tiles.reduce((sum, tile) => sum + (tile.elevatedDeck?.length ?? 0), 0),
      lowerDeck: tiles.reduce((sum, tile) => sum + (tile.deck?.length ?? 0), 0) };
  });
  expect(result.fits).toBe(true);
  expect(result.matched).toBe(true);
  expect(result.final).toBe("987256904:0:5057028185");
  expect(result.clearance).toBeGreaterThan(5.65);
  expect(result.separated).toBe(true);
  expect(result.junctionDifference).toBeLessThan(.005);
  expect(result.upperDeck).toBeGreaterThan(0);
  expect(result.lowerDeck).toBeGreaterThan(0);
});

test("tunnel terrain locally reveals the taxi and road after entering and restores on exit", async ({ page }) => {
  await page.goto("/data-license.html");
  const samples = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const tunnel = { id: "tunnel", a: "a", b: "b", tunnel: "yes", kind: "service" };
    const surface = { ...tunnel, id: "surface", tunnel: "no" };
    const nodes = { a: [-10, 0], b: [10, 0] };
    const elevation = { node_heights: { a: 0, b: 0 }, road_profiles: {}, road_junctions: {},
      terrain: { origin: [-100, -100], spacing: 200, width: 2, height: 2, values: [5, 5, 5, 5] } };
    const renderer = new THREE.WebGLRenderer();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { bounds: [-100, -100, 100, 100], nodes, edges: [], backdrop: [], driving: { widths: {} } },
      nodes, elevation, edges: new Map([[tunnel.id, tunnel], [surface.id, surface]]),
      renderer, scene: new THREE.Scene(), lens: new THREE.PerspectiveCamera(), resources: [],
      camera: { x: 0, y: 0 }, cameraSmoothness: 0, chaseDistanceScale: 1, zoom: 1.65,
      cameraHeading: 0, cameraRotationSpeed: .9, orbitYaw: 0, orbitPitch: Math.atan2(.6, .9),
      boundaryOutline: { children: [] }, directionLines: {}, taxi: new THREE.Object3D(), roadLabel: {},
      updateGroundDetail() {}, updateSkids() {}, updateRain() {}, updateRipples() {},
      updateQueueTaxis() {}, updateVisualInterest() {}, updateStreamedCity() {},
      updateBuildingFades() {}, updateRoadFades() {}, drawScene() {},
    });
    view.scene.fog = new THREE.Fog("#101a21", 0, 100);
    view.scene.background = new THREE.Color();
    view.buildGround();
    const car = { x: 0, y: 0, heading: 0, edge: tunnel.id, speed: 0 };
    const probe = new THREE.Scene();
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), view.ground.material);
    ground.geometry.rotateX(-Math.PI / 2);
    ground.position.set(car.x, 5, car.y);
    const road = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshBasicMaterial({ color: "red" }));
    road.geometry.rotateX(-Math.PI / 2);
    road.position.set(car.x, 0, car.y);
    const taxi = new THREE.Mesh(new THREE.BoxGeometry(8, 2, 8), new THREE.MeshBasicMaterial({ color: "blue" }));
    taxi.position.set(car.x, 1, car.y);
    probe.add(ground, road, taxi);
    const camera = new THREE.OrthographicCamera(-100, 100, 100, -100, .1, 200);
    camera.position.set(car.x, 100, car.y); camera.up.set(0, 0, -1); camera.lookAt(car.x, 0, car.y);
    const target = new THREE.WebGLRenderTarget(200, 200);
    const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    white.needsUpdate = true;
    const sample = () => {
      view.ground.material.map = white;
      view.terrainDetailEnabled.value = 0;
      view.renderer.setRenderTarget(target);
      view.renderer.render(probe, camera);
      const read = (x, y) => {
        const pixel = new Uint8Array(4);
        view.renderer.readRenderTargetPixels(target, x, y, 1, 1, pixel);
        return [...pixel];
      };
      const result = { taxi: read(100, 100), road: read(130, 100),
        transition: read(100, 123), distant: read(100, 170) };
      view.renderer.setRenderTarget(null);
      return result;
    };
    view.render({ ...car, edge: surface.id }, null, "en", null);
    const before = sample();
    view.render(car, null, "en", null);
    const inside = sample();
    view.cameraDrag = { id: 1 };
    view.orbitYaw = Math.PI / 2;
    view.render(car, null, "en", null);
    const rotated = sample();
    view.cameraDrag = null;
    view.render({ ...car, edge: surface.id }, null, "en", null);
    const after = sample();
    view.overview = true;
    view.render(car, null, "en", null);
    const overview = sample();
    ground.geometry.dispose(); road.geometry.dispose(); road.material.dispose();
    taxi.geometry.dispose(); taxi.material.dispose(); white.dispose(); target.dispose();
    view.ground.geometry.dispose(); view.ground.material.dispose();
    view.terrainTiles.forEach(tile => tile.geometry.dispose());
    view.groundDetail.geometry.dispose(); view.groundDetail.material.dispose();
    view.resources.forEach(resource => resource.dispose());
    renderer.dispose(); renderer.forceContextLoss();
    return { before, inside, rotated, after, overview };
  });
  expect(samples.before.taxi[1]).toBeGreaterThan(200);
  expect(samples.inside.taxi[2]).toBeGreaterThan(samples.inside.taxi[1] + 100);
  expect(samples.inside.road[0]).toBeGreaterThan(samples.inside.road[1] + 100);
  expect(samples.inside.transition[1]).toBeGreaterThan(samples.inside.road[1] + 10);
  expect(samples.inside.transition[1]).toBeLessThan(samples.inside.distant[1] - 10);
  expect(samples.inside.distant[1]).toBeGreaterThan(200);
  expect(samples.rotated.taxi[2]).toBeGreaterThan(samples.rotated.taxi[1] + 100);
  expect(samples.rotated.road[0]).toBeGreaterThan(samples.rotated.road[1] + 100);
  expect(samples.after.taxi[1]).toBeGreaterThan(200);
  expect(samples.overview.taxi[1]).toBeGreaterThan(200);
});

test("the Wuhu Street underground taxi remains visible through the terrain", async ({ page }) => {
  await page.goto("/data-license.html");
  const visibility = await page.evaluate(async () => {
    const data = await (await fetch("/api/map?stream=true")).json();
    const cache = await (await fetch("/api/road-geometry")).json();
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "width:800px;height:600px";
    document.body.append(canvas);
    const view = new Map3DView(canvas, data, [], cache.available === false ? null : cache);
    view.reducedMotion = true;
    const car = { x: 1570.945, y: 492.821, heading: 6.326, edge: "151396680:10:7158320631", speed: 0 };
    const surface = data.edges.find(edge => edge.tunnel === "no");
    view.render({ ...car, edge: surface.id }, null, "en", null);
    view.render(car, null, "en", null);
    const projected = view.taxi.position.clone().add(new THREE.Vector3(0, 1, 0)).project(view.lens);
    const x = Math.round((projected.x + 1) * view.sceneTarget.width / 2);
    const y = Math.round((projected.y + 1) * view.sceneTarget.height / 2);
    const width = view.sceneTarget.width, height = view.sceneTarget.height;
    const pixels = () => {
      view.drawScene();
      const output = new Uint8Array(width * height * 4);
      view.renderer.readRenderTargetPixels(view.sceneTarget, 0, 0, width, height, output);
      return output;
    };
    const difference = () => {
      view.taxi.visible = true;
      const withTaxi = pixels();
      view.taxi.visible = false;
      const withoutTaxi = pixels();
      let total = 0;
      for (let py = Math.max(0, y - 30); py < Math.min(height, y + 30); py++)
        for (let px = Math.max(0, x - 30); px < Math.min(width, x + 30); px++) {
          const index = (py * width + px) * 4;
          for (let channel = 0; channel < 3; channel++)
            total += Math.abs(withTaxi[index + channel] - withoutTaxi[index + channel]);
        }
      return total;
    };
    const throughTerrain = difference();
    view.terrainTiles.forEach(tile => { tile.visible = false; });
    const unobstructed = difference();
    view.dispose(); view.renderer.forceContextLoss(); canvas.remove();
    return { throughTerrain, unobstructed };
  });
  expect(visibility.unobstructed).toBeGreaterThan(1000);
  expect(visibility.throughTerrain / visibility.unobstructed).toBeGreaterThan(.6);
});

test("Wuhu Street tunnel approach stays above the rendered terrain", async ({ page }) => {
  await page.goto("/");
  const excess = await page.evaluate(async () => {
    const data = await (await fetch("/api/map")).json();
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
    const edge = data.edges.find(item => item.id === "844368172:2:12735971071");
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data, nodes: data.nodes, elevation: data.elevation,
    });
    view.prepareTunnelTerrainOpenings(data.edges);
    const [a, b] = [data.nodes[edge.a], data.nodes[edge.b]], t = .359065717353122;
    const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
    const grid = data.elevation.terrain, [left, top, right, bottom] = data.bounds,
      stepX = (right - left) / (grid.width - 1), stepY = (bottom - top) / (grid.height - 1),
      u = (x - left) / stepX, v = (y - top) / stepY;
    const col = Math.floor(u), row = Math.floor(v), dx = u - col, dy = v - row;
    const height = (i, j) => view.groundSurfaceHeight(left + i * stepX, top + j * stepY, [edge]);
    const h00 = height(col, row), h10 = height(col + 1, row),
      h01 = height(col, row + 1), h11 = height(col + 1, row + 1);
    const terrain = dx + dy <= 1 ? h00 + (h10 - h00) * dx + (h01 - h00) * dy
      : h11 + (h01 - h11) * (1 - dx) + (h10 - h11) * (1 - dy);
    return terrain - surfacePose(view, edge, { x, y }, 0).height - .08;
  });
  expect(excess).toBeLessThan(0);
});

test("road openings render through ordinary and source-model buildings", async ({ page }) => {
  await page.goto("/data-license.html");
  const pixels = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const box = new THREE.BoxGeometry(20, 20, 20);
    box.translate(10, 10, 10);
    const model = { positions: [...box.getAttribute("position").array], indices: [...box.index.array] };
    box.dispose();
    const edge = { id: "road", a: "a", b: "b", kind: "service", width: 4, layer: "-1", tunnel: "yes" };
    const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
    renderer.setSize(128, 128);
    const result = [];
    for (const source of [false, true]) {
      const scene = new THREE.Scene();
      scene.background = new THREE.Color("black");
      const view = Object.assign(Object.create(Map3DView.prototype), {
        data: { driving: { widths: {} } }, nodes: { a: [-5, 10], b: [25, 10] },
        elevation: { buildings: [], node_heights: { a: 6, b: 6 } },
        groundMap: { roadIndex: { query: () => [edge] } }, scene,
        cityMaterial: new THREE.MeshBasicMaterial(),
        landmarkMaterial: new THREE.MeshBasicMaterial(), advertMaterial: new THREE.MeshBasicMaterial(),
      });
      const task = view.cityGeometry([{ kind: "building",
        points: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]],
        building: { base: 0, height: 20, ...(source ? { model } : {}) } }]);
      let next;
      do { next = task.next(); } while (!next.done);
      const mesh = next.value.find(item => item.name === "building-block");
      const material = new THREE.MeshBasicMaterial({ color: "red", side: THREE.DoubleSide });
      mesh.material = material;
      scene.add(mesh);
      const camera = new THREE.OrthographicCamera(-12, 12, 12, -12, .1, 100);
      camera.position.set(-30, 8, 10); camera.lookAt(10, 8, 10);
      renderer.render(scene, camera);
      const gl = renderer.getContext(), pixel = (x, y) => {
        const rgba = new Uint8Array(4);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return rgba[0];
      };
      result.push({ opening: pixel(64, 64), above: pixel(64, 100),
        below: pixel(64, 40), side: pixel(104, 64) });
      for (const item of next.value) item.geometry.dispose();
      material.dispose(); view.cityMaterial.dispose(); view.landmarkMaterial.dispose(); view.advertMaterial.dispose();
    }
    renderer.dispose();
    return result;
  });
  for (const sample of pixels) {
    expect(sample.opening).toBeLessThan(10);
    expect(sample.above).toBeGreaterThan(200);
    expect(sample.below).toBeGreaterThan(200);
    expect(sample.side).toBeGreaterThan(200);
  }
});

test("Central Kowloon Bypass roof remains below the overlapping ground road", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const data = await (await fetch("/api/map")).json();
    const { RoadNetwork, project } = await import("/physics.mjs?v=tunnel-clearance-1");
    const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const roads = new RoadNetwork(data);
    const tunnel = roads.edges.get("504423499:2:13108582004");
    const ground = roads.edges.get("1389172580:0:12859244962");
    const tiles = [];
    const view = Object.assign(Object.create(Map3DView.prototype), {
      nodes: roads.nodes, data, elevation: data.elevation,
      groundMap: { unique: [tunnel], collisionLines: { all: () => [] } },
      camera: { x: 0, y: 0 }, stream: null,
      resources: [], structures: [], addRoadTile(tile) { tiles.push(tile); }, scene: { add() {} },
    });
    const task = view.roadSurfaceGeometry();
    while (!task.next().done) {}
    let minCover = Infinity, count = 0;
    const a = roads.nodes[tunnel.a], b = roads.nodes[tunnel.b];
    const poses = [.1, .4, .7, .875, .95].map(t => surfacePose(roads, tunnel,
      { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t }, 0));
    for (const tile of tiles) for (let i = 0; i < tile.shell.length; i += 3) {
      const x = tile.shell[i], height = tile.shell[i + 1], y = tile.shell[i + 2];
      const point = { x, y };
      if (project(point, roads.nodes[ground.a], roads.nodes[ground.b]).distance > roads.radius(ground)) continue;
      if (Math.abs(height - surfacePose(roads, tunnel, point, 0).height - 5.08) > 1e-6) continue;
      minCover = Math.min(minCover, surfacePose(roads, ground, point, 0).height + .08 - height);
      count++;
    }
    return { minCover, count, poses };
  });
  expect(result.count).toBeGreaterThan(0);
  expect(result.minCover).toBeGreaterThanOrEqual(1);
  const serverPoses = [
    [7.606316148111775, .022512461205141405],
    [10.895408916826604, .017774919822485236],
    [12.426778154142125, -.003978422500163229],
    [12.197212, 0],
    [13.949974521326423, .10386694043327568],
  ];
  result.poses.forEach((pose, i) => {
    expect(pose.height).toBeCloseTo(serverPoses[i][0], 8);
    expect(pose.grade).toBeCloseTo(serverPoses[i][1], 8);
  });
});

test("elevation preview retains the same-machine legacy renderer frame budget", async ({ page }) => {
  const rates = {};
  for (const mode of ["legacy", "elevation"]) {
    if (mode === "elevation") await page.evaluate(() => localStorage.removeItem("night-shift-hk.settings.v1"));
    await page.route("**/api/map*", async route => {
      const response = await route.fetch(), data = await response.json();
      if (mode === "legacy") data.elevation = null;
      await route.fulfill({ response, json: data });
    });
    await page.goto("/");
    await expect(page.locator("#start")).toBeEnabled();
    await page.locator("#start").click();
    await toggleDrivingView(page);
    await expect(page.locator("#map-3d")).toBeVisible();
    await page.keyboard.down("w");
    rates[mode] = await page.evaluate(() => new Promise(resolve => {
      const durations = [];
      let previous;
      function frame(now) {
        if (previous) durations.push(now - previous);
        previous = now;
        if (durations.length < 45) requestAnimationFrame(frame);
        else resolve(1000 / (durations.reduce((a, b) => a + b, 0) / durations.length));
      }
      requestAnimationFrame(frame);
    }));
    await page.keyboard.up("w");
    await page.unroute("**/api/map*");
  }
  console.log(`Same-machine renderer FPS ${JSON.stringify(rates)}`);
  expect(rates.elevation / rates.legacy).toBeGreaterThanOrEqual(.7);
});

test("elevated driving keeps bounded geometry work while preserving the shift", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { RoadNetwork } = await import("/physics.mjs?v=gas-forecourts-1");
    window.elevationTiming = {};
    for (const [prototype, name] of [[Map3DView.prototype, "render"], [Map3DView.prototype, "ribbonGeometry"],
      [RoadNetwork.prototype, "constrain"], [RoadNetwork.prototype, "bodyFits"]]) {
      const original = prototype[name];
      prototype[name] = function (...args) {
        const started = performance.now();
        const result = original.apply(this, args);
        const entry = window.elevationTiming[name] ??= { calls: 0, total: 0, max: 0 };
        const duration = performance.now() - started;
        entry.calls++; entry.total += duration; entry.max = Math.max(entry.max, duration);
        return result;
      };
    }
  });
  await page.locator("#start").click();
  await toggleDrivingView(page);
  await expect(page.locator("#map-3d")).toBeVisible();
  await page.keyboard.down("w");
  await page.waitForTimeout(2000);
  await page.keyboard.up("w");
  console.log(`Elevated driving timing ${JSON.stringify(await page.evaluate(() => window.elevationTiming))}`);
  await expect(page.locator("#error-dialog")).not.toBeVisible();
  await toggleDrivingView(page);
  await expect(page.locator("#map")).toBeVisible();
});

test("offline terrain, source bridge, taxi poses and road-surface guides remain readable", async ({ page }) => {
  const errors = [], external = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    if (!new URL(request.url()).hostname.match(/^(127\.0\.0\.1|localhost)$/)) external.push(request.url());
  });
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { surfacePose } = await import("/elevation.mjs?v=gas-forecourts-1");
    const data = await (await fetch("/api/map")).json();
    const stops = await (await fetch("/api/stops")).json();
    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    const view = new Map3DView(canvas, data, stops);
    view.renderer.info.autoReset = false;
    const pilot = data.elevation.pilot;
    const car = edge => {
      const a = data.nodes[edge.a], b = data.nodes[edge.b];
      return { x: pilot.point[0], y: pilot.point[1], heading: Math.atan2(b[1] - a[1], b[0] - a[0]),
        edge: edge.id, speed: 0 };
    };
    const upper = car(view.edges.get(pilot.bridge)), lower = car(view.edges.get(pilot.ground));
    view.render(upper, null, "en", null);
    const bridgeHeight = view.taxi.position.y;
    const pitch = view.taxi.rotation.z;
    const boundaryPositions = view.boundaryOutline.geometry.getAttribute("position");
    let boundaryError = 0;
    for (const [index, { edge }] of view.boundaryLines.entries()) {
      for (let i = index * 54; i < index * 54 + 54; i++) {
        const expected = surfacePose(view, edge,
          { x: boundaryPositions.getX(i), y: boundaryPositions.getZ(i) }, 0).height + .14;
        boundaryError = Math.max(boundaryError, Math.abs(boundaryPositions.getY(i) - expected));
      }
    }
    const boundariesVisible = view.boundaryOutline.visible;
    const boundaryTiles = view.boundaryOutline.children;
    view.renderer.info.reset();
    view.renderer.render(view.boundaryScene, view.lens);
    const visibleBoundaryTriangles = view.renderer.info.render.triangles;
    const staticBoundaryTriangles = boundaryPositions.count / 3;
    const upperLines = view.boundaryLines;
    const geometry = view.ribbonGeometry([view.edges.get(pilot.bridge)], 1, .3);
    const positions = geometry.getAttribute("position");
    let guideError = 0;
    for (let i = 0; i < positions.count; i++) {
      const expected = surfacePose(view, view.edges.get(pilot.bridge),
        { x: positions.getX(i), y: positions.getZ(i) }, 0).height + .38;
      guideError = Math.max(guideError, Math.abs(positions.getY(i) - expected));
    }
    geometry.dispose();
    view.cameraReady = false;
    view.render(lower, null, "en", null);
    const groundHeight = view.taxi.position.y;
    const boundaryGeometry = view.boundaryOutline.geometry;
    const boundaryLines = view.boundaryLines;
    const sourceModel = view.scene.getObjectByName("official-LandsD-pilot-bridge-estimated-datum-alignment");
    const started = performance.now(), frames = [];
    for (let i = 0; i < 30; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const before = performance.now();
      view.renderer.info.reset();
      view.render(lower, null, "en", null);
      frames.push(performance.now() - before);
    }
    const transportCounts = Object.fromEntries(["taxi", "bus", "mtr"].map(kind => [kind,
      view.transportGroup.children.filter(mesh => mesh.name === `transport-${kind}-signs`)
        .reduce((sum, mesh) => sum + mesh.count, 0)]));
    const expectedTransport = Object.fromEntries(["taxi", "bus", "mtr"].map(kind => [kind,
      data.transport.filter(feature => feature.kind === kind).length]));
    const sample = { bridgeHeight, groundHeight, pitch, guideError, boundaryError, boundariesVisible,
      transportCounts, expectedTransport,
      visibleBoundaryTriangles, staticBoundaryTriangles,
      boundaryTileCount: boundaryTiles.length,
      boundaryVertices: boundaryPositions.count,
      allLevelsStatic: upperLines === view.boundaryLines
        && view.boundaryLines.some(line => line.edge.way === view.edges.get(pilot.ground).way)
        && view.boundaryLines.some(line => line.edge.way === view.edges.get(pilot.bridge).way),
      boundaryCacheStable: view.boundaryOutline.geometry === boundaryGeometry
        && view.boundaryLines === boundaryLines,
      groundVertices: view.ground.geometry.getAttribute("position").count,
      sourceModelVertices: sourceModel.geometry.getAttribute("position").count,
      buildings: view.buildingCount, drawCalls: view.renderer.info.render.calls,
      maxRenderMs: Math.max(...frames), elapsedMs: performance.now() - started };
    view.dispose(); canvas.remove();
    return sample;
  });
  expect(result.bridgeHeight - result.groundHeight).toBeGreaterThan(4);
  expect(result.transportCounts).toEqual(result.expectedTransport);
  expect(Object.values(result.transportCounts).every(count => count > 0)).toBe(true);
  expect(Math.abs(result.pitch)).toBeGreaterThan(0);
  expect(result.guideError).toBeLessThan(.001);
  expect(result.boundaryError).toBeLessThan(.001);
  expect(result.boundaryVertices).toBeGreaterThan(0);
  expect(result.boundariesVisible).toBe(false);
  expect(result.boundaryTileCount).toBeGreaterThan(10);
  expect(result.visibleBoundaryTriangles).toBe(0);
  expect(result.allLevelsStatic).toBe(true);
  expect(result.boundaryCacheStable).toBe(true);
  expect(result.groundVertices).toBeGreaterThan(30000);
  expect(result.sourceModelVertices).toBeGreaterThan(300);
  expect(result.buildings).toBeGreaterThan(3000);
  expect(result.drawCalls).toBeGreaterThan(0);
  expect(result.drawCalls).toBeLessThan(1200);
  expect(result.maxRenderMs).toBeLessThan(250);
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
  console.log(JSON.stringify(result));
});
