import { test, expect } from "@playwright/test";

test("the Langham Place stand has a usable extra lane with queued taxi models", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const data = await (await fetch("/api/map")).json();
    const state = await (await fetch("/api/sessions", { method: "POST" })).json();
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { RoadNetwork, project } = await import("/physics.mjs");
    const { SpatialGrid } = await import("/spatial-grid.mjs");
    const THREE = await import("/vendor/three/three.module.min.js");
    const bay = data.taxi_bays.find(item => item.id === "osm-node-3230280737");
    const roads = new RoadNetwork(data), edge = roads.edges.get(bay.edge);
    const rear = bay.slots.at(-1), point = { x: rear[0], y: rear[1] };
    const centre = project(point, data.nodes[edge.a], data.nodes[edge.b]);
    const entered = roads.constrain(centre, point, bay.heading, edge, new Set());
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { ...data, taxi_bays: [bay], transport: data.transport.filter(item => item.id === bay.id) },
      nodes: data.nodes, edges: roads.edges, elevation: data.elevation,
      groundMap: { spatialIndexes() {}, roadIndex: new SpatialGrid([edge], () => data.bounds) },
      scene: new THREE.Scene(), resources: [],
    });
    view.buildTaxiBays(); view.buildTransport(); view.buildTaxi();
    const taxis = state.taxi_queue_taxis.filter(taxi => taxi.bay === bay.id);
    view.updateQueueTaxis({ taxi_queue_taxis: taxis }, point, .1);
    return { road: edge.name, length: bay.length, capacity: bay.capacity, models: view.queueTaxiPool.length,
      entered: Math.hypot(entered.x - point.x, entered.y - point.y) < 1e-6,
      slotsFit: bay.slots.every(([x, y]) => roads.bodyFits({ x, y }, bay.heading, edge)),
      asphalt: Boolean(view.scene.getObjectByName("taxi-bay-asphalt")) };
  });
  expect(result).toEqual({ road: "Portland Street", length: 30, capacity: 4,
    models: 3, entered: true, slotsFit: true, asphalt: true });
});

test("taxi bays open the curb and place their surface and sign at the mapped bay", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { SpatialGrid } = await import("/spatial-grid.mjs");
    const THREE = await import("/vendor/three/three.module.min.js");
    const edge = { id: "road", way: 1, a: "a", b: "b", kind: "residential" };
    const nodes = { a: [-100, 0], b: [0, 0] };
    const bay = { id: "stand", edge: "road", edges: ["road"], length: 30, heading: 0,
      point: [-55, 6.5], sign_point: [-55, 8.5],
      polygon: [[-80, 4.9], [-77, 8], [-53, 8], [-50, 4.9]] };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { nodes, bounds: [-200, -200, 200, 200], driving: { widths: { residential: 10 } },
        taxi_bays: [bay], transport: [{ id: "stand", kind: "taxi", point: [-70, 3] }] },
      nodes, edges: new Map([[edge.id, edge]]),
      groundMap: { unique: [edge], spatialIndexes() {},
        roadIndex: new SpatialGrid([edge], () => [-124, -24, 24, 24]) },
      scene: new THREE.Scene(), resources: [],
    });
    const task = view.curbMarkings();
    let result;
    do { result = task.next(); } while (!result.done);
    let cutsBay = false;
    for (let i = 0; i < result.value.length; i += 18) {
      const xs = [0, 3, 6, 9, 12, 15].map(offset => result.value[i + offset]);
      const ys = [2, 5, 8, 11, 14, 17].map(offset => result.value[i + offset]);
      if (Math.min(...xs) < -65 && Math.max(...xs) > -65
          && Math.min(...ys) < 5.5 && Math.max(...ys) > 4.5) cutsBay = true;
    }
    view.buildTaxiBays();
    view.buildTransport();
    const matrix = new THREE.Matrix4();
    view.scene.getObjectByName("transport-taxi-signs").getMatrixAt(0, matrix);
    const position = new THREE.Vector3().setFromMatrixPosition(matrix);
    return { cutsBay, asphalt: Boolean(view.scene.getObjectByName("taxi-bay-asphalt")),
      labels: view.scene.getObjectByName("taxi-bay-labels").count, sign: [position.x, position.z] };
  });
  expect(result).toEqual({ cutsBay: false, asphalt: true, labels: 1, sign: [-55, 8.5] });
});

test("queue taxi models move smoothly and reuse their pool", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const edge = { id: "road", a: "a", b: "b" };
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: { taxi_length: 4.7, taxi_width: 1.7 } },
      edges: new Map([[edge.id, edge]]), nodes: { a: [0, 0], b: [100, 0] }, scene: new THREE.Scene(),
    });
    view.buildTaxi();
    const door = new THREE.Object3D();
    door.name = "taxi-door"; door.visible = true; view.taxi.add(door);
    const taxi = { id: "first", edge: "road", point: [5, 3], heading: 0 };
    view.updateQueueTaxis({ taxi_queue_taxis: [taxi] }, { x: 0, y: 0 }, .1);
    const mesh = view.queueTaxiPool[0].mesh;
    view.updateQueueTaxis({ taxi_queue_taxis: [{ ...taxi, point: [10, 3] }] }, { x: 0, y: 0 }, .1);
    const x = mesh.position.x;
    view.updateQueueTaxis({ taxi_queue_taxis: [{ ...taxi, id: "second" }] }, { x: 0, y: 0 }, .1);
    return { smooth: x > 5 && x < 10, reused: view.queueTaxiPool.length === 1 && view.queueTaxiPool[0].mesh === mesh,
      npcDoor: Boolean(mesh.getObjectByName("taxi-door")), playerDoor: door.visible };
  });
  expect(result).toEqual({ smooth: true, reused: true, npcDoor: false, playerDoor: true });
});

test("the 2D map draws queue taxis without traffic", async ({ page }) => {
  await page.goto("/");
  const pixel = await page.evaluate(async () => {
    const { MapView } = await import("/map.mjs?v=destination-labels-1");
    const canvas = document.createElement("canvas"), ratio = Math.max(2, devicePixelRatio || 1);
    canvas.width = canvas.height = 200 * ratio;
    const view = Object.assign(Object.create(MapView.prototype), {
      canvas, ctx: canvas.getContext("2d"), width: 200, height: 200, ratio, compact: true,
      interactive: false, zoom: 1, overview: false, camera: { x: 0, y: 0 },
      data: { bounds: [-100, -100, 100, 100], driving: { taxi_length: 4.7, taxi_width: 1.7 } },
      unique: [], stops: [], drawTiles() {}, drawTransport() {},
    });
    view.render({ x: 0, y: 0, heading: 0 }, {
      closed: [], traffic: {}, taxi_queue_taxis: [{ point: [20, 0], heading: 0 }],
    }, "en", null);
    return [...view.ctx.getImageData(Math.round(121.8 * ratio), 100 * ratio, 1, 1).data];
  });
  expect(pixel[0]).toBeGreaterThan(pixel[1]);
});

test("stand passenger groups appear in both views and use their NPC taxi's road level", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const [{ Map3DView }, { MapView }, THREE] = await Promise.all([
      import("/map3d.mjs?v=tunnel-local-fade-1"), import("/map.mjs?v=destination-labels-1"),
      import("/vendor/three/three.module.min.js"),
    ]);
    const edge = { id: "stand-road", a: "a", b: "b" };
    const scene = new THREE.Scene();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data: { driving: {} }, nodes: { a: [-100, 0], b: [100, 0] },
      edges: new Map([[edge.id, edge]]), stops: [],
      elevation: { node_heights: { a: 10, b: 10 } },
      scene, taxi: new THREE.Group(), resources: [],
    });
    view.buildCitizens();
    const state = {
      elapsed: 0, citizens_at: 0,
      stand_passengers: Array.from({ length: 4 }, (_, i) => ({
        id: `member-${i}`, group: i < 2 ? "group-a" : "group-b",
        stand: "stand", edge: edge.id, point: [10 + Math.floor(i / 2) * 3, 5 + (i % 2 - .5)],
        traits: { luggage: i === 1 ? 2 : 0, animal: i === 2 ? "bird" : "" },
        hailing: false, walking: false,
      })),
    };
    const car = { x: 0, y: 0, heading: 0, edge: edge.id };
    view.updateCitizens(state, car);
    const initial = view.people.filter(item => item.group.visible)
      .map(item => ({ id: item.id, height: item.group.position.y, bubble: item.bubble.visible,
        point: [item.group.position.x, item.group.position.z] }));
    const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
    canvas.width = canvas.height = 200;
    const map = Object.assign(Object.create(MapView.prototype), {
      canvas, ctx, width: 200, height: 200, ratio: 1, compact: true, interactive: false,
      zoom: 1, overview: false, camera: { x: 0, y: 0 },
      data: { bounds: [-100, -100, 100, 100], driving: {} },
      unique: [], stops: [], drawTiles() {}, drawTransport() {},
    });
    let heads = 0;
    const arc = ctx.arc.bind(ctx);
    ctx.arc = (...args) => { if (args[2] === 1) heads++; return arc(...args); };
    map.render(car, { ...state, closed: [], traffic: {} }, "en");
    const members = state.stand_passengers.splice(0, 2);
    state.stand_boardings = [{
      point: [10, 5], starts: 0, ends: 2.15, members,
      vehicle: { x: 8, y: 0, heading: 0, edge: edge.id },
    }];
    state.elapsed = .7;
    view.updateCitizens(state, { ...car, edge: "player-on-another-level" });
    const boardingHeights = view.people.filter(item => item.group.visible).map(item => item.group.position.y);
    for (const resource of view.resources) resource.dispose();
    view.door.geometry.dispose(); view.door.material.dispose();
    return { initial, heads, boardingHeights };
  });
  expect(result.heads).toBe(4);
  expect(result.initial.map(item => item.id)).toEqual(["member-0", "member-1", "member-2", "member-3"]);
  expect(result.initial.map(item => item.point)).toEqual([[10, 4.5], [10, 5.5], [13, 4.5], [13, 5.5]]);
  expect(result.initial.every(item => !item.bubble)).toBe(true);
  for (const height of [...result.initial.map(item => item.height), ...result.boardingHeights])
    expect(height).toBeCloseTo(10.1);
});
