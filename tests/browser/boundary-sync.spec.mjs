import { test, expect } from "@playwright/test";

test("width-conflict segments are closed with visible barriers", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { RoadNetwork } = await import("/physics.mjs?v=gas-forecourts-1");
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const { closureToken, segmentKey } = await import("/road-markings.mjs?v=segment-closures-6");
    const data = await (await fetch("/api/map")).json();
    const roads = new RoadNetwork(data);
    const state = await (await fetch("/api/sessions", { method: "POST" })).json();
    const closed = new Set(state.closed), seen = new Set();
    const edges = data.edges.filter(edge => {
      const key = segmentKey(edge);
      if (closureToken(edge, closed) === null || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const view = Object.assign(Object.create(Map3DView.prototype),
      { data, nodes: data.nodes, elevation: data.elevation });
    const geometry = view.closureGeometry(edges);
    const vertices = geometry.getAttribute("position").count;
    geometry.dispose();
    return {
      closed: state.closed,
      vertices,
      barriers: roads.closureBarriers(closed).map(barrier =>
        `${barrier.edge.way}:${[barrier.edge.a, barrier.edge.b].sort().join(":")}`),
    };
  });
  expect(result.vertices).toBeGreaterThan(0);
  for (const way of [111048522, 1018505752]) {
    const segments = result.closed.filter(token => typeof token === "string" && token.startsWith(`${way}:`));
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.some(segment => result.barriers.includes(segment))).toBe(true);
  }
});

test("mapped map-edge road ends receive physical 3D gates", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { Map3DView } = await import("/map3d.mjs?v=tunnel-local-fade-1");
    const THREE = await import("/vendor/three/three.module.min.js");
    const data = await (await fetch("/api/map")).json();
    const view = Object.assign(Object.create(Map3DView.prototype), {
      data, nodes: data.nodes, elevation: data.elevation,
      edges: new Map(data.edges.map(edge => [edge.id, edge])),
      scene: new THREE.Scene(), overlays: new THREE.Group(),
    });
    view.updateOverlays({ closed: [], traffic: {}, route: null, phase: "available" }, null, null);
    const gate = view.overlayLayers.get("map-boundary");
    const result = { ends: data.boundary_ends.length, vertices: gate?.mesh.geometry.getAttribute("position").count,
      physical: gate?.mesh.parent === view.scene && gate.mesh.material.depthTest };
    gate.mesh.geometry.dispose();
    gate.mesh.material.dispose();
    return result;
  });
  expect(result.ends).toBeGreaterThan(0);
  expect(result.vertices).toBeGreaterThan(result.ends * 6);
  expect(result.physical).toBe(true);
});

test("handbrake slide trails pass server movement validation", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  const slips = await page.evaluate(async () => {
    const { RoadNetwork, stepCar } = await import("/physics.mjs?v=gas-forecourts-1");
    const roads = new RoadNetwork(await (await fetch("/api/map")).json());
    let state = await (await fetch("/api/sessions", { method: "POST" })).json();
    const send = async command => {
      const response = await fetch(`/api/sessions/${state.id}/commands`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seq: state.seq + 1, command }),
      });
      state = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(state));
    };
    await send({ action: "pause", paused: false });
    const car = { ...state };
    let slips = 0;
    for (let batch = 0; batch < 10; batch++) {
      const trail = [];
      for (let frame = 0; frame < 18; frame++) {
        const tap = batch === 5 && frame === 0;
        stepCar(car, { gas: batch < 5, handbrake: tap, right: tap }, 1 / 60, {
          roads, closed: new Set(state.closed), fuel: state.fuel, traffic: state.traffic[roads.edges.get(car.edge).way] || 1,
        });
        if (!tap && Math.abs(car.slip) > .02) slips++;
        trail.push({ x: car.x, y: car.y, heading: car.heading });
      }
      await send({ action: "move", x: car.x, y: car.y, heading: car.heading, speed: car.speed, dt: 0.3, trail });
    }
    return slips;
  });
  expect(slips).toBeGreaterThan(0);
});

test("boundary sliding trails remain accepted by server movement validation", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#start")).toBeEnabled();
  const result = await page.evaluate(async () => {
    const { RoadNetwork, stepCar } = await import("/physics.mjs");
    const map = await (await fetch("/api/map")).json();
    const roads = new RoadNetwork(map);
    let contacts = 0;
    for (let seed = 0; seed < 12; seed++) {
      let state = await (await fetch("/api/sessions", { method: "POST" })).json();
      const send = async command => {
        const response = await fetch(`/api/sessions/${state.id}/commands`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ seq: state.seq + 1, command }),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(JSON.stringify({ seed, status: response.status, body, command, state }));
        state = body;
      };
      await send({ action: "pause", paused: false });
      const car = { x: state.x, y: state.y, heading: state.heading, edge: state.edge, speed: 0 };
      for (let batch = 0; batch < 24; batch++) {
        const trail = [];
        for (let frame = 0; frame < 18; frame++) {
          const index = batch * 18 + frame;
          const reverse = seed > 5 && index > 220;
          const result = stepCar(car, {
            gas: !reverse, brake: reverse,
            left: seed % 2 === 0 && index % (60 + seed * 7) < 45,
            right: seed % 2 === 1 && index % (60 + seed * 7) < 45,
          }, 1 / 60, { roads, closed: new Set(state.closed), fuel: state.fuel });
          if (result.blocked) contacts++;
          trail.push({ x: car.x, y: car.y, heading: car.heading });
        }
        await send({ action: "move", x: car.x, y: car.y, heading: car.heading, speed: car.speed, dt: 0.3, trail });
      }
    }
    return { contacts };
  });
  expect(result.contacts).toBeGreaterThan(100);
  await expect(page.locator("#error-dialog")).not.toBeVisible();
});
