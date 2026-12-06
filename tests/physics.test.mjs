import test from "node:test";
import assert from "node:assert/strict";
import {
  stepCar, RoadNetwork, project, angleDifference, STEERING_SENSITIVITY, STEERING_RESPONSE_SECONDS, BOUNDARY_DRAG,
} from "../web/physics.mjs";

function network({ stacked = false, crossing = false, body = false, taxiBays = [], gasBays = [] } = {}) {
  const nodes = { a: [0, 0], b: [60, 0], c: [120, 0], d: [60, 60], x: [30, -60], y: [30, 60] };
  const edges = [
    { id: "ab", a: "a", b: "b", way: 1, kind: "residential", length: 60 },
    { id: "bc", a: "b", b: "c", way: 2, kind: "residential", length: 60 },
    { id: "bd", a: "b", b: "d", way: 3, kind: "residential", length: 60 },
  ];
  if (crossing) edges.push({ id: "xy", a: "x", b: "y", way: 4, kind: "primary", layer: "1", length: 120 });
  for (const e of [...edges]) edges.push({ ...e, id: `~${e.id}`, a: e.b, b: e.a, wrongway: true });
  return new RoadNetwork({
    nodes, edges, bounds: [-100, -100, 200, 200], taxi_bays: taxiBays, gas_bays: gasBays,
    branch_levels: Object.fromEntries(edges.map(e => [e.id, [stacked && e.way === 3 ? "1" : "0", "no", "no"]])),
    driving: { taxi_radius: 2.5, ...(body ? { taxi_length: 5.4, taxi_width: 2.6 } : {}),
      widths: { residential: 10, primary: 16 },
      max_speed: 160 / 3.6, acceleration: 7, upgraded_acceleration: 9.1 },
  });
}
const carAt = (x = 20, y = 0) => ({ x, y, speed: 0, heading: 0, edge: "ab" });
const freeDriving = { maxSpeed: 160 / 3.6, acceleration: 7 };

test("road network initializes with hundreds of thousands of edges", () => {
  const edge = { id: "ab", a: "a", b: "b", way: 1, kind: "residential", length: 60 };
  const roads = new RoadNetwork({
    nodes: { a: [0, 0], b: [60, 0] },
    edges: Array.from({ length: 200_000 }, (_, i) => ({ ...edge, id: `edge-${i}` })),
    bounds: [0, 0, 60, 0], branch_levels: {},
    driving: { taxi_radius: 2.5, widths: { residential: 10 } },
  });
  assert.equal(roads.maxRadius, 2.5);
});

test("taxi bays extend the connected driving surface but queued taxis block movement", () => {
  const bay = { id: "stand", edge: "ab", edges: ["ab", "~ab"],
    polygon: [[15, 4.9], [18, 8], [42, 8], [45, 4.9]] };
  const roads = network({ body: true, taxiBays: [bay] });
  const edge = roads.edges.get("ab");
  assert.ok(roads.bodyFits({ x: 30, y: 6.5 }, 0, edge));
  assert.ok(roads.match({ x: 30, y: 6.5 }, 0, edge));
  assert.equal(roads.bodyFits({ x: 30, y: 9 }, 0, edge), false);
  const entered = roads.constrain({ x: 30, y: 0 }, { x: 30, y: 6.5 }, 0, edge, new Set());
  assert.ok(Math.abs(entered.y - 6.5) < 1e-6);
  roads.queueTaxis = [{ id: "npc", edge: "ab", point: [35, 6.5], heading: 0 }];
  assert.equal(roads.queueClear({ x: 35, y: 6.5 }, 0, edge), false);
  const stopped = roads.constrain({ x: 25, y: 6.5 }, { x: 40, y: 6.5 }, 0, edge, new Set());
  assert.ok(roads.queueClear(stopped, 0, edge));
  assert.ok(stopped.x < 35, "the swept path cannot jump through the taxi ahead");
});

test("gas station access connects the road to the forecourt without opening unrelated roads", () => {
  const bay = { id: "fuel", edge: "ab", edges: ["ab", "~ab"],
    polygon: [[24, 0], [24, 30], [36, 30], [36, 0]] };
  const roads = network({ body: true, gasBays: [bay] });
  const edge = roads.edges.get("ab");
  assert.ok(roads.bodyFits({ x: 30, y: 25 }, Math.PI / 2, edge));
  assert.ok(roads.match({ x: 30, y: 25 }, Math.PI / 2, edge));
  const entered = roads.constrain({ x: 30, y: 0 }, { x: 30, y: 25 }, Math.PI / 2, edge, new Set());
  assert.ok(Math.abs(entered.y - 25) < 1e-6);
  assert.equal(roads.bodyFits({ x: 40, y: 25 }, Math.PI / 2, edge), false);
  assert.equal(roads.match({ x: 30, y: 25 }, 0, roads.edges.get("bc")), null);
});

test("gas driveway retains its parent road when crossing a connected junction", () => {
  const bay = { id: "fuel", edge: "ab", edges: ["ab", "~ab"],
    polygon: [[54, -2], [54, 35], [66, 35], [66, -2]] };
  const roads = network({ body: true, gasBays: [bay] });
  let edge = roads.edges.get("ab");
  for (let y = 0; y <= 30; y++) {
    const match = roads.match({ x: 60, y }, Math.PI / 2, edge);
    assert.ok(match, `lost the driveway at ${y} m`);
    edge = match.edge;
  }
  assert.ok(bay.edges.includes(edge.id));
});

test("a handbrake tap starts a momentum-driven slide that countersteering can shorten", () => {
  const dt = 1 / 60;
  const sliding = { ...carAt(), speed: 15 };
  const straight = { ...sliding }, slow = { ...sliding, speed: 5 };
  assert.equal(stepCar(sliding, { handbrakePressed: true, right: true }, dt, freeDriving).skidding, false);
  assert.ok(sliding.heading > 0 && sliding.heading < .025);
  stepCar(straight, { handbrake: true }, dt, freeDriving);
  stepCar(slow, { handbrake: true, right: true }, dt, freeDriving);
  assert.equal(straight.slip, 0);
  assert.equal(slow.slip, 0);
  // Adding steering to an already-held straight-line brake must not retrigger it.
  stepCar(straight, { handbrake: true, right: true }, dt, freeDriving);
  assert.equal(straight.slip, 0);
  let leftMarks = false;
  for (let frame = 0; frame < 12; frame++) {
    const heading = sliding.heading;
    leftMarks = stepCar(sliding, {}, dt, freeDriving).skidding || leftMarks;
    assert.ok(Math.abs(sliding.heading - heading) < .05);
  }
  assert.equal(leftMarks, true);
  assert.ok(sliding.grip < .7, "sideways slip reduces steering even after Space is released");
  const { x, y } = sliding;
  assert.equal(stepCar(sliding, {}, dt, freeDriving).skidding, true);
  assert.ok(sliding.heading - Math.atan2(sliding.y - y, sliding.x - x) > .12);
  const carrying = { ...sliding };
  for (let frame = 0; frame < 36; frame++) stepCar(carrying, {}, dt, freeDriving);
  assert.ok(Math.abs(carrying.slip) > .075);
  const framesUntilGrip = (car, input) => {
    let frames = 0;
    while (car.slip && frames < 120) {
      stepCar(car, input, dt, freeDriving);
      frames++;
    }
    assert.equal(car.slip, 0);
    assert.ok(car.speed > 5);
    for (let frame = 0; frame < 30; frame++) stepCar(car, {}, dt, freeDriving);
    assert.equal(car.grip, 1);
    return frames;
  };
  assert.ok(framesUntilGrip({ ...sliding }, { left: true }) < framesUntilGrip(sliding, {}));
});

test("drifting adds steering authority and more entry rotation", () => {
  const dt = 1 / 60;
  const drifting = { ...carAt(), speed: 15 };
  const normal = { ...carAt(), speed: 15 };
  stepCar(drifting, { handbrakePressed: true, right: true }, dt, freeDriving);
  for (let frame = 0; frame < 24; frame++) {
    stepCar(drifting, { right: true }, dt, freeDriving);
    stepCar(normal, { right: true }, dt, freeDriving);
  }
  assert.ok(drifting.heading > normal.heading,
    "the drift should turn further than steering alone over the same input duration");
});

test("brakes progressively reduce steering authority at speed, and release restores it", () => {
  const dt = 1 / 60;
  const car = { ...carAt(), speed: 20 };
  const brake = { ...car }, handbrake = { ...car };
  // Apply Space straight first so the comparison isolates steering from drift-entry yaw.
  stepCar(handbrake, { handbrake: true }, dt, freeDriving);
  assert.ok(handbrake.grip > .8 && handbrake.grip < 1);
  for (let frame = 0; frame < 12; frame++) {
    stepCar(car, { right: true }, dt, freeDriving);
    stepCar(brake, { right: true, brake: true }, dt, freeDriving);
    stepCar(handbrake, { right: true, handbrake: true }, dt, freeDriving);
  }
  assert.equal(car.grip, 1);
  assert.ok(handbrake.heading > 0 && handbrake.heading < brake.heading && brake.heading < car.heading);
  assert.ok(handbrake.grip < brake.grip && brake.grip < 1);
  stepCar(handbrake, {}, dt, freeDriving);
  assert.ok(handbrake.grip < 1);
  for (let frame = 0; frame < 30; frame++) stepCar(handbrake, {}, dt, freeDriving);
  assert.equal(handbrake.grip, 1);
  const reversing = { ...carAt(), speed: -2 };
  stepCar(reversing, { left: true, brake: true }, dt, freeDriving);
  assert.equal(reversing.grip, 1);
});

test("brake marks wait for 0.2 continuous seconds and don't appear at low speed", () => {
  const dt = 1 / 60;
  const car = { ...carAt(), speed: 18 };
  const brake = car => stepCar(car, { brake: true }, dt, freeDriving).skidding;
  for (let i = 0; i < 10; i++) assert.equal(brake(car), false);
  assert.equal(stepCar(car, {}, dt, freeDriving).skidding, false);
  for (let i = 0; i < 11; i++) assert.equal(brake(car), false);
  assert.equal(brake(car), true);
  assert.equal(stepCar(car, {}, dt, freeDriving).skidding, false);
  const slow = { ...carAt(), speed: 5 };
  for (let i = 0; i < 20; i++) assert.equal(brake(slow), false);
});

test("manual turn-in follows a capped parabola with an exact integrated heading", () => {
  const car = { ...carAt(), speed: 10 };
  const dt = STEERING_RESPONSE_SECONDS / 12;
  for (let frame = 1; frame <= 12; frame++) {
    stepCar(car, { right: true }, dt, freeDriving);
    assert.ok(Math.abs(car.steeringInput - (frame / 12) ** 2) < 1e-10);
  }
  assert.ok(Math.abs(car.heading - STEERING_SENSITIVITY * STEERING_RESPONSE_SECONDS / 3) < 1e-10);
  stepCar(car, { right: true }, dt, freeDriving);
  assert.equal(car.steeringInput, 1);
  stepCar(car, {}, dt, freeDriving);
  const released = car.steeringInput;
  stepCar(car, { right: true }, dt, freeDriving);
  assert.ok(Math.abs(car.steeringInput - (released + (1 - released) / 144)) < 1e-10);
});

test("manual steering eases in, reverses smoothly and returns toward centre", () => {
  const car = { ...carAt(), speed: 10 };
  stepCar(car, { right: true }, 1 / 60, freeDriving);
  assert.ok(car.steeringInput > 0 && car.steeringInput < .2);
  assert.ok(car.heading > 0 && car.heading < STEERING_SENSITIVITY / 60 * .2);
  for (let i = 0; i < 29; i++) stepCar(car, { right: true }, 1 / 60, freeDriving);
  assert.ok(car.steeringInput > .98);
  const before = car.steeringInput;
  stepCar(car, { left: true }, 1 / 60, freeDriving);
  assert.ok(car.steeringInput > 0 && car.steeringInput < before);
  for (let i = 0; i < 29; i++) stepCar(car, { left: true }, 1 / 60, freeDriving);
  assert.ok(car.steeringInput < -.96);
  stepCar(car, {}, 1 / 60, freeDriving);
  assert.ok(car.steeringInput < 0 && car.steeringInput > -.96);
  for (let i = 0; i < 29; i++) stepCar(car, {}, 1 / 60, freeDriving);
  assert.ok(Math.abs(car.steeringInput) < .002);
});

test("steering smoothing is timestep independent and preserves reverse and stationary behavior", () => {
  const simulate = (hz, speed) => {
    const car = { ...carAt(), speed };
    for (let i = 0; i < hz; i++) stepCar(car, { right: true }, 1 / hz, freeDriving);
    return car;
  };
  const reference = simulate(60, 10);
  for (const hz of [30, 120]) {
    const car = simulate(hz, 10);
    assert.ok(Math.abs(car.heading - reference.heading) < 1e-10);
    assert.ok(Math.abs(car.steeringInput - reference.steeringInput) < 1e-10);
  }
  assert.ok(simulate(60, -4).heading < 0);
  assert.equal(simulate(60, 0).heading, 0);
});

test("narrow-road assist smoothly aligns toward either road direction in forward and reverse", () => {
  for (const facing of [0, Math.PI]) {
    for (const speed of [3, -3]) {
      for (const side of [-1, 1]) {
        const roads = network({ body: true });
        roads.driving.widths.residential = roads.driving.taxi_width * 2;
        const car = { ...carAt(), heading: facing + side * .15, speed };
        const input = side * Math.sign(speed) > 0 ? { left: true } : { right: true };
        const reference = { ...car };
        stepCar(reference, input, 1 / 60, freeDriving);
        stepCar(car, input, 1 / 60, { roads });
        const error = Math.abs(angleDifference(facing, car.heading));
        assert.ok(error < Math.abs(angleDifference(facing, reference.heading)), "assist must add rotation");
        assert.ok(error > 0, "assist must not snap");
        assert.ok(roads.bodyFits(car, car.heading, roads.edges.get(car.edge)));
        assert.ok(Math.abs(car.x - (20 + Math.cos(car.heading) * car.speed / 60)) < 1e-10);
        assert.ok(Math.abs(car.y - Math.sin(car.heading) * car.speed / 60) < 1e-10,
          "assist must not add sideways displacement");
      }
    }
  }
});

test("narrow-road assist releases steering near the end in both travel directions", () => {
  for (const { x, heading, speed, input } of [
    { x: 58, heading: -.15, speed: 3, input: { right: true } },
    { x: 58, heading: Math.PI - .15, speed: -3, input: { left: true } },
    { x: 2, heading: -.15, speed: -3, input: { left: true } },
    { x: 2, heading: Math.PI - .15, speed: 3, input: { right: true } },
  ]) {
    const roads = network({ body: true });
    roads.edges.get("ab").width = roads.edges.get("~ab").width = 3.9;
    const car = { ...carAt(x), heading, speed };
    const reference = { ...car };
    stepCar(reference, input, 1 / 60, freeDriving);
    stepCar(car, input, 1 / 60, { roads });
    assert.ok(Math.abs(angleDifference(car.heading, reference.heading)) < 1e-10,
      `steering should remain manual near the end: ${JSON.stringify({ x, heading, speed })}`);
  }
});

test("narrow-road assist only releases within one taxi length in the direction of travel", () => {
  for (const { x, speed, assisted } of [
    { x: 54.59, speed: 3, assisted: true },
    { x: 54.61, speed: 3, assisted: false },
    { x: 58, speed: -3, assisted: true },
  ]) {
    const roads = network({ body: true });
    roads.edges.get("ab").width = roads.edges.get("~ab").width = 3.9;
    const car = { ...carAt(x), heading: -.15, speed };
    const input = speed > 0 ? { right: true } : { left: true };
    const reference = { ...car };
    stepCar(reference, input, 1 / 60, freeDriving);
    stepCar(car, input, 1 / 60, { roads });
    const extraRotation = angleDifference(car.heading, reference.heading);
    assert.equal(extraRotation > 1e-8, assisted, JSON.stringify({ x, speed }));
  }
});

test("manual steering turns safely from a narrow road into a junction", () => {
  const roads = network({ body: true });
  roads.edges.get("ab").width = roads.edges.get("~ab").width = 3.9;
  const car = { ...carAt(57), heading: -.15, speed: 3 };
  for (let frame = 0; frame < 40; frame++) {
    stepCar(car, { gas: true, right: true }, 1 / 60, { roads });
    assert.ok(roads.bodyFits(car, car.heading, roads.edges.get(car.edge)));
  }
  assert.equal(car.edge, "bd");
});

test("narrow-road assist checks the exact angle threshold and has a timestep-independent response", () => {
  for (const angle of [Math.PI / 6 - 1e-6, Math.PI / 6, Math.PI / 6 + 1e-6]) {
    const roads = network({ body: true });
    roads.driving.widths.residential = 3.9;
    let checks = 0;
    roads.rotationFits = () => { checks++; return false; };
    stepCar({ ...carAt(), heading: -angle, speed: 3 }, { right: true }, 1 / 60, { roads });
    assert.equal(checks, angle < Math.PI / 6 ? 1 : 0);
  }
  for (const hz of [30, 60, 120]) {
    const roads = network({ body: true });
    roads.driving.widths.residential = 3.9;
    const car = { ...carAt(), heading: .15, speed: 3 };
    for (let frame = 0; frame < hz; frame++) {
      stepCar(car, { gas: true, left: true }, 1 / hz, { roads, steeringSensitivity: 0 });
    }
    assert.ok(Math.abs(car.heading - .15 * Math.exp(-1 / .25)) < 1e-10);
  }
});

test("narrow-road assist respects width, strict 30-degree threshold, controls and stationary state", () => {
  for (const scenario of [
    { width: 5.201, heading: -.15, speed: 3, input: { right: true } },
    { width: 3.9, heading: -Math.PI / 6, speed: 3, input: { right: true } },
    { width: 3.9, heading: -.6, speed: 3, input: { right: true } },
    { width: 3.9, heading: -.15, speed: 3, input: { left: true } },
    { width: 3.9, heading: -.15, speed: 3, input: {} },
    { width: 3.9, heading: -.15, speed: 3, input: { left: true, right: true } },
    { width: 3.9, heading: -.15, speed: 0, input: { right: true } },
  ]) {
    const roads = network({ body: true });
    for (const edge of roads.edges.values()) edge.width = scenario.width;
    const car = { ...carAt(), heading: scenario.heading, speed: scenario.speed };
    const reference = { ...car };
    stepCar(reference, scenario.input, 1 / 60, freeDriving);
    stepCar(car, scenario.input, 1 / 60, { roads });
    assert.equal(car.heading, reference.heading, JSON.stringify(scenario));
  }
});

test("narrow-road assist never adds an unsafe rotation or bypasses a closure", () => {
  const roads = network({ body: true });
  roads.driving.widths.residential = 3.9;
  const car = { ...carAt(20, 1.8), heading: -.15, speed: 3 };
  const reference = { ...car };
  stepCar(reference, { right: true }, 1 / 60, freeDriving);
  stepCar(car, { right: true }, 1 / 60, { roads });
  assert.equal(car.heading, reference.heading, "existing unsafe overlap must not gain unchecked rotation");
  const approaching = { ...carAt(57, 0), heading: -.01, speed: 3 };
  for (let frame = 0; frame < 60; frame++) {
    stepCar(approaching, { gas: true, right: true }, 1 / 60, { roads, closed: new Set([2]) });
    assert.notEqual(approaching.edge, "bc");
    assert.notEqual(approaching.edge, "~bc");
  }
});

test("rectangular body permits side clearance but rejects nose and corner overlaps at every heading", () => {
  const roads = network({ body: true }), edge = roads.edges.get("ab");
  for (const heading of [0, Math.PI / 6, Math.PI / 4, Math.PI / 2, Math.PI, -Math.PI / 4]) {
    const support = Math.abs(Math.sin(heading)) * 2.7 + Math.abs(Math.cos(heading)) * 1.3;
    for (const side of [-1, 1]) {
      assert.equal(roads.bodyFits({ x: 25, y: side * (5 - support - 0.001) }, heading, edge), true);
      assert.equal(roads.bodyFits({ x: 25, y: side * (5 - support + 0.001) }, heading, edge), false);
    }
  }
  assert.equal(roads.bodyFits({ x: 25, y: 3.6 }, 0, edge), true, "use body width, not a circular radius");
  assert.equal(roads.bodyFits({ x: 25, y: 3.6 }, Math.PI / 2, edge), false, "nose must not cross the wall");
});

test("wall contact permits steering overlap and sliding without deeper penetration", () => {
  const roads = network({ body: true }), car = carAt(20, 3.7);
  car.speed = 8;
  const result = stepCar(car, { gas: true, right: true }, 1 / 60, { roads });
  assert.ok(car.heading > 0, "wall must not cancel manual rotation");
  assert.equal(roads.bodyFits(car, car.heading, roads.edges.get(car.edge)), false);
  assert.equal(result.blocked, true);
  assert.ok(car.x > 20);
  assert.ok(car.y <= 3.7 + 1e-5);
  assert.ok(car.speed < 8, "contact drag must outweigh acceleration at this speed");
  stepCar(car, { gas: true, left: true }, 1 / 60, { roads });
  assert.ok(car.heading < 0.05, "steering back must still work while overlapping");
  car.heading = 0;
  for (let frame = 0; frame < 60; frame++) stepCar(car, { gas: true }, 1 / 60, { roads });
  assert.ok(car.x > 20);
  const before = car.x;
  for (let frame = 0; frame < 180; frame++) {
    stepCar(car, { brake: true }, 1 / 60, { roads });
    assert.ok(roads.bodyFits(car, car.heading, roads.edges.get(car.edge)));
  }
  assert.ok(car.x < before);
  assert.ok(car.speed < 0 && car.speed > -4, "reverse also slows while touching the wall");
});

test("body containment uses connected junction surfaces but not disconnected flyovers or concave gaps", () => {
  const roads = network({ body: true, crossing: true }), edge = roads.edges.get("ab");
  for (let heading = 0; heading < Math.PI * 2; heading += 0.1) {
    assert.ok(roads.bodyFits({ x: 60, y: 0 }, heading, edge));
  }
  assert.equal(roads.bodyFits({ x: 30, y: 4 }, Math.PI / 2, edge), false);
  assert.equal(roads.bodyFits({ x: 55, y: 5 }, Math.PI / 4, edge), false);
  assert.equal(roads.bodyFits({ x: 60, y: 1 }, Math.PI / 2, edge), true);
});

test("body-shaped movement cannot tunnel at top speed or cross district bounds", () => {
  const roads = network({ body: true });
  roads.bounds = [0, -10, 120, 10];
  const car = carAt(10, 0);
  car.speed = roads.driving.max_speed;
  for (let frame = 0; frame < 240; frame++) {
    stepCar(car, { gas: true }, 1 / 30, { roads });
    assert.ok(roads.bodyFits(car, car.heading, roads.edges.get(car.edge)));
    assert.ok(car.x + 2.7 <= 120 + 1e-6);
  }
  assert.ok(car.speed < 4, "continued wall contact must reduce speed even with the accelerator held");
});

test("overlapping taxi can slide, drive inward and reverse inward but cannot penetrate deeper", () => {
  const roads = network({ body: true }), edge = roads.edges.get("ab");
  const old = { x: 25, y: 3.7 }, heading = Math.PI / 4;
  const initial = roads.penetration(old, heading, edge);
  for (const desired of [{ x: 25.2, y: 3.7 }, { x: 25.2, y: 3.5 }, { x: 24.8, y: 3.5 }]) {
    const result = roads.constrain(old, desired, heading, edge, new Set());
    assert.ok(Math.hypot(result.x - old.x, result.y - old.y) > 0.1);
    assert.ok(roads.penetration(result, heading, edge) <= initial + 1e-5);
  }
  const outward = roads.constrain(old, { x: 25.2, y: 3.9 }, heading, edge, new Set());
  assert.ok(outward.x > old.x, "retain tangent movement");
  assert.ok(outward.y <= old.y + 1e-5, "remove outward movement");
});

test("boundary drag is continuous, symmetric in reverse and independent of frame rate", () => {
  for (const speed of [-4, 10]) {
    const speeds = [];
    for (const dt of [1 / 60, 1 / 30]) {
      const roads = network({ body: true }), car = carAt(25, 3.7);
      car.speed = speed;
      for (let frame = 0; frame < Math.round(1 / dt); frame++) {
        stepCar(car, { gas: speed > 0, brake: speed < 0 }, dt, {
          roads, acceleration: 0,
        });
      }
      speeds.push(Math.abs(car.speed));
    }
    if (speed > 0) {
      for (const value of speeds) assert.ok(Math.abs(value - speed * Math.exp(-BOUNDARY_DRAG)) < 1e-8);
    } else {
      for (const value of speeds) assert.ok(value < 2 && value > 0);
      assert.ok(Math.abs(speeds[0] - speeds[1]) < 0.2, "reverse wall deceleration must match at 30 Hz and 60 Hz");
    }
  }
});

test("sustained wall sliding does not creep through the boundary or onto a disconnected crossing", () => {
  const roads = network({ body: true, crossing: true }), car = carAt(20, 3.7);
  car.heading = Math.PI / 4; car.speed = 8;
  for (let frame = 0; frame < 300; frame++) {
    stepCar(car, { gas: true }, 1 / 60, { roads });
    assert.ok(car.y <= 3.7 + 1e-5);
    assert.notEqual(car.edge, "xy");
    assert.notEqual(car.edge, "~xy");
  }
  assert.ok(car.x > 20);
});

test("body-shaped queued turns preserve speed and fit throughout the snap", () => {
  const roads = network({ body: true }), car = carAt(55, 1);
  car.speed = 10;
  let snaps = 0;
  for (let frame = 0; frame < 90; frame++) {
    const result = stepCar(car, { gas: true }, 1 / 60, {
      roads, acceleration: 0, selectedExit: "bd", selectedJunction: "b",
    });
    if (result.junctionPoint) snaps++;
    assert.ok(roads.bodyFits(car, car.heading, roads.edges.get(car.edge)));
    assert.equal(car.speed, 10);
  }
  assert.equal(snaps, 1);
  assert.equal(car.edge, "bd");
  assert.equal(car.heading, Math.PI / 2);
});

test("accelerate and steer, brake to a stop, then hold for low-speed reverse", () => {
  const car = carAt();
  for (let i = 0; i < 180; i++) stepCar(car, { gas: true }, 1 / 60, freeDriving);
  assert.ok(car.speed > 20 && car.speed <= 160 / 3.6);
  while (car.speed > 0) stepCar(car, { brake: true }, 1 / 60, freeDriving);
  assert.equal(car.speed, 0);
  const x = car.x;
  for (let i = 0; i < 100; i++) stepCar(car, { brake: true }, 1 / 60, freeDriving);
  assert.equal(car.speed, -4); assert.ok(car.x < x);
  const heading = car.heading;
  stepCar(car, { brake: true, right: true }, 1 / 60, freeDriving);
  assert.ok(car.heading < heading);
  for (let i = 0; i < 100; i++) stepCar(car, {}, 1 / 60, freeDriving);
  assert.equal(Math.abs(car.speed), 0);
});

test("handbrake rapidly slows the taxi without reversing", () => {
  const car = carAt();
  car.speed = 12;
  for (let i = 0; i < 60; i++) stepCar(car, { handbrake: true }, 1 / 60, freeDriving);
  assert.equal(car.speed, 0);
  for (let i = 0; i < 60; i++) stepCar(car, { handbrake: true }, 1 / 60, freeDriving);
  assert.equal(car.speed, 0);
});

test("the full conservative footprint remains inside road and slides along its edge", () => {
  const roads = network(), car = carAt(20, roads.radius(roads.edges.get("ab")));
  car.heading = Math.PI / 4; car.speed = 10;
  const x = car.x;
  for (let i = 0; i < 90; i++) {
    stepCar(car, { gas: true }, 1 / 60, { roads });
    const p = project(car, roads.nodes.a, roads.nodes.b);
    assert.ok(p.distance + roads.driving.taxi_radius <= 5 + 1e-6);
  }
  assert.ok(car.x > x + 1);
  assert.ok(Math.abs(car.heading - Math.PI / 4) < 1e-10, "boundary collision must not auto-steer");
});

test("crossing an unconnected flyover cannot change the road or level", () => {
  const roads = network({ crossing: true }), car = carAt(30, 0);
  car.heading = Math.PI / 2;
  for (let i = 0; i < 300; i++) stepCar(car, { gas: true }, 1 / 60, { roads });
  assert.ok(Math.abs(car.y) <= 2.5 + 1e-6);
  assert.ok(["ab", "~ab"].includes(car.edge));
  assert.equal(roads.approach(car), null);
});

test("normal two-exit forks stay manual while stacked forks request a choice", () => {
  const roads = network(), car = carAt(45);
  car.speed = 3;
  const approach = roads.approach(car);
  assert.equal(approach.stacked, false);
  assert.deepEqual(approach.options.map(e => e.id), ["bc", "bd"]);
  const early = carAt(15);
  early.speed = 3;
  assert.equal(roads.approach(early).node, "b", "choice should be available well before reaching the junction");
  const stacked = network({ stacked: true });
  assert.equal(stacked.approach(car).stacked, true);
  car.x = 59; car.speed = 5;
  for (let i = 0; i < 90; i++) stepCar(car, { gas: true }, 1 / 60, { roads: stacked });
  assert.equal(car.edge, "bc");
  assert.equal(car.heading, 0);
});

test("selected exits never add steering assist or raise manual sensitivity", () => {
  const roads = network();
  for (const [x, y, edge, heading] of [[52, 0, "ab", 0], [60, 1, "bd", Math.PI / 2],
    [60, 10, "bd", Math.PI / 2]]) {
    for (const direction of [-1, 0, 1]) {
      const car = { ...carAt(x, y), edge, heading };
      car.steeringInput = direction;
      car.speed = 10;
      stepCar(car, { gas: true, left: direction < 0, right: direction > 0 }, 1 / 60, {
        roads, acceleration: 0, selectedExit: "bd", selectedJunction: "b",
      });
      assert.ok(Math.abs(car.heading - (heading + direction * STEERING_SENSITIVITY / 60)) < 1e-10);
      assert.equal(car.speed, 10);
    }
  }
});

test("a taxi snapped onto the selected road continues straight without assist", () => {
  const roads = network();
  const car = { ...carAt(60, 2), edge: "bd", heading: Math.PI / 2 };
  car.speed = 10;
  for (let i = 0; i < 60; i++) {
    stepCar(car, { gas: true }, 1 / 60, {
      roads, selectedExit: "bd", selectedJunction: "b",
    });
  }
  assert.equal(car.edge, "bd");
  assert.equal(car.heading, Math.PI / 2);
  assert.equal(car.x, 60);
  assert.ok(car.y > 12);
});

test("queued turns snap only on junction arrival and preserve speed across sharp exits", () => {
  for (const angle of [0, Math.PI / 2, -Math.PI / 2, Math.PI - 0.1, -Math.PI + 0.1]) {
    for (const offset of [-2.5, -1, 0, 1, 2.5]) {
      const roads = network(), car = carAt(45, offset);
      roads.nodes.d = [60 + Math.cos(angle) * 60, Math.sin(angle) * 60];
      car.speed = 10;
      const options = { roads, acceleration: 0, selectedExit: "bd", selectedJunction: "b" };
      for (let frame = 0; frame < 88; frame++) {
        const result = stepCar(car, { gas: true }, 1 / 60, options);
        assert.equal(result.junctionPoint, undefined);
        assert.equal(car.heading, 0);
        assert.equal(car.edge, "ab");
        assert.ok(Math.abs(car.y - offset) < 1e-10);
      }
      let snapped = null;
      for (let frame = 0; frame < 4; frame++) {
        const result = stepCar(car, { gas: true }, 1 / 60, options);
        if (result.junctionPoint) { snapped = result; break; }
      }
      assert.ok(snapped, `turn must snap at arrival: angle=${angle}, offset=${offset}`);
      assert.deepEqual(snapped.junctionPoint, { x: 60, y: 0, heading: 0 });
      assert.ok(Math.abs(angleDifference(car.heading, angle)) < 1e-10);
      assert.equal(car.edge, "bd");
      assert.equal(car.speed, 10);
    }
  }
});

test("queued junction arrival covers both road boundaries even while steering into an overlapping exit", () => {
  for (const width of [10, 14, 16]) {
    for (const side of [-1, 1]) {
      for (const heading of [-0.2, 0.2]) {
        const roads = network();
        roads.driving.widths.residential = width;
        const radius = roads.radius(roads.edges.get("ab"));
        const car = carAt(45, side * radius);
        car.heading = heading; car.speed = 10;
        let snapped;
        for (let frame = 0; frame < 120; frame++) {
          const before = { ...car };
          const result = stepCar(car, { gas: true }, 1 / 60, {
            roads, acceleration: 0, selectedExit: "bd", selectedJunction: "b",
          });
          if (result.junctionPoint) {
            snapped = result;
            assert.ok(before.x < 60 && before.x + Math.cos(heading) * 10 / 60 >= 60 - 1e-8);
            break;
          }
          assert.equal(car.edge, "ab", "an overlapping exit must not steal the queued arrival");
          assert.equal(car.heading, heading, "approach must retain manual steering");
          assert.ok(Math.abs(car.y) <= radius + 1e-6);
        }
        assert.ok(snapped, `width=${width}, side=${side}, heading=${heading}`);
        assert.deepEqual(snapped.junctionPoint, { x: 60, y: 0, heading });
        assert.equal(car.edge, "bd");
        assert.equal(car.heading, Math.PI / 2);
        assert.equal(car.speed, 10);
      }
    }
  }
});

test("short-road junction detection spans the full drivable width, not a centre-point circle", () => {
  const roads = network({ stacked: true });
  roads.nodes.a = [59, 0];
  roads.edges.get("ab").length = 1;
  for (const offset of [-2.5, 0, 2.5]) {
    const car = carAt(59.3, offset);
    car.speed = 3;
    assert.equal(roads.approach(car)?.node, "b");
    car.x = 59.1;
    assert.equal(roads.approach(car), null, "must not extend the approach distance");
    car.x = 59.3; car.y = Math.sign(offset || 1) * 2.51;
    assert.equal(roads.approach(car), null, "must not extend beyond the road corridor");
  }
});

test("stopping, reversing, or closing the exit does not execute a queued snap", () => {
  for (const [speed, closed] of [[0, new Set()], [-4, new Set()], [10, new Set([3])]]) {
    const roads = network(), car = carAt(59.99);
    car.speed = speed;
    const result = stepCar(car, {}, 1 / 60, {
      roads, closed, selectedExit: "bd", selectedJunction: "b",
    });
    assert.equal(result.junctionPoint, undefined);
    assert.equal(car.heading, 0);
  }
});

test("dead-end reverse remains in the road footprint and reverses out", () => {
  const roads = network(), car = carAt(119, 0);
  car.edge = "bc"; car.speed = 8;
  for (let i = 0; i < 120; i++) stepCar(car, { gas: true }, 1 / 60, { roads });
  assert.ok(car.x <= 122.5 + 1e-6);
  const end = car.x;
  for (let i = 0; i < 180; i++) stepCar(car, { brake: true }, 1 / 60, { roads });
  assert.ok(car.x < end - 3);
  assert.ok(car.speed < 0 && car.speed >= -4);
});

test("rounded endpoint contact slides along its tangent instead of catching the taxi", () => {
  const roads = network({ body: true }), edge = roads.edges.get("bc");
  for (const angle of [0.4, 0.7, 1, 1.3]) {
    for (const side of [-1, 1]) {
      const old = { x: 120 + 5 * Math.cos(angle) - 2.7, y: side * (5 * Math.sin(angle) - 1.3) };
      assert.ok(roads.bodyFits(old, 0, edge));
      const result = roads.constrain(old, { x: old.x + 0.2, y: old.y }, 0, edge, new Set());
      assert.ok(result.x > old.x + 0.005, "retain forward tangent movement around the cap");
      assert.ok(side * (result.y - old.y) < 0, "slide inward around the rounded boundary");
      assert.ok(roads.bodyFits(result, 0, roads.edges.get(result.edge)));
      assert.ok(Math.hypot(result.x - old.x, result.y - old.y) <= 0.200001);
    }
  }
});

test("tight junction corners retain valid sliding movement in forward and reverse", () => {
  const base = network({ body: true });
  const edges = [...base.edges.values()].filter(edge => edge.way !== 2);
  const roads = new RoadNetwork({
    nodes: base.nodes, edges, driving: base.driving, bounds: base.bounds,
  });
  for (const [x, y, heading] of [[55.5, 3.5, 0.9], [56.5, 2.5, 2], [57, 3, 2.5], [57.5, 3.5, 2.5]]) {
    for (const reverse of [false, true]) {
      const direction = heading, bodyHeading = reverse ? heading + Math.PI : heading;
      const old = { x, y }, previous = roads.edges.get("ab");
      assert.ok(roads.bodyFits(old, bodyHeading, previous));
      const desired = { x: x + 0.3 * Math.cos(direction), y: y + 0.3 * Math.sin(direction) };
      const result = roads.constrain(old, desired, bodyHeading, previous, new Set());
      const dx = result.x - x, dy = result.y - y;
      assert.ok(Math.hypot(dx, dy) > 0.01, `stuck at ${x},${y},${bodyHeading}`);
      assert.ok(dx * (desired.x - x) + dy * (desired.y - y) > 0, "do not push opposite to the driver's input");
      assert.ok(Math.hypot(dx, dy) <= 0.300001);
      let current = previous;
      for (let i = 1; i <= 8; i++) {
        const point = { x: x + dx * i / 8, y: y + dy * i / 8 };
        assert.ok(roads.bodyFits(point, bodyHeading, current), "slide must not cut the concave corner");
        const match = roads.match(point, bodyHeading, current);
        assert.ok(match);
        current = match.edge;
      }
    }
  }
});

test("a nearby closure does not kill steering at a boundary and reversing remains available", () => {
  const roads = network({ body: true }), car = carAt(59.99, 3.7);
  car.edge = "ab"; car.speed = 8; car.heading = Math.PI / 4;
  const closed = new Set([2, 3]);
  stepCar(car, { gas: true, right: true }, 1 / 60, { roads, closed });
  assert.ok(car.speed > 0, "collision must retain steering authority");
  const heading = car.heading, start = { ...car };
  for (let i = 0; i < 3; i++) stepCar(car, { gas: true, left: true }, 1 / 60, { roads, closed });
  assert.ok(car.heading < heading);
  car.heading = 0;
  for (let i = 0; i < 180; i++) stepCar(car, { brake: true }, 1 / 60, { roads, closed });
  assert.ok(car.x < start.x - 1);
  assert.equal(roads.edges.get(car.edge).way, 1);
});

test("head-on closure contact blocks entry without disabling steering or reverse", () => {
  const roads = network({ body: true }), car = carAt(65);
  car.speed = 8;
  const closed = new Set([2, 3]);
  const result = stepCar(car, { gas: true }, 1 / 60, { roads, closed });
  assert.ok(result.closed && result.blocked);
  assert.equal(car.x, 65, "contact must stay in the open corridor");
  assert.ok(car.speed > 0 && car.speed <= 3);
  stepCar(car, { gas: true, right: true }, 1 / 60, { roads, closed });
  assert.ok(car.heading > 0);
  car.heading = 0;
  for (let i = 0; i < 180; i++) stepCar(car, { brake: true }, 1 / 60, { roads, closed });
  assert.ok(car.x < 63);
  assert.equal(roads.edges.get(car.edge).way, 1);
});

test("the taxi body stops before the visible barrier at a closed junction exit", () => {
  const roads = network({ body: true }), car = carAt(60);
  car.speed = 8;
  for (let i = 0; i < 60; i++) stepCar(car, { gas: true }, 1 / 60, { roads, closed: new Set([2]) });
  assert.ok(car.x + roads.driving.taxi_length / 2 <= 65 + 1e-6,
    `taxi front ${car.x + roads.driving.taxi_length / 2} crossed the barrier at x=65`);
});

test("a segment closure blocks both directions without closing the adjacent same-way road", () => {
  const roads = network({ body: true });
  for (const id of ["bc", "~bc"]) roads.edges.get(id).way = 1;
  const closed = new Set(["1:b:c"]), car = { ...carAt(50), speed: 8 };
  const gate = roads.closureBarriers(closed).filter(barrier => barrier.edge.id === "bc")
    .sort((a, b) => a.x - b.x)[0];
  assert.ok(gate);
  for (let i = 0; i < 120; i++) stepCar(car, { gas: true }, 1 / 60, { roads, closed });
  assert.ok(car.x + roads.driving.taxi_length / 2 <= gate.x + 1e-6,
    "the taxi cannot cross the closed segment's exposed barrier");
  assert.notEqual(car.edge, "bc");
  assert.equal(roads.match({ x: 90, y: 0 }, 0, roads.edges.get("bc"), null, null, 0, closed), null);
  assert.equal(roads.match({ x: 90, y: 0 }, Math.PI, roads.edges.get("~bc"), null, null, 0, closed), null);
});

test("overlapping closed roads retain gates without blocking an open crossing", () => {
  const nodes = { a: [0, 0], b: [-2.37, 2.79], c: [-4.54, .99], d: [-.85, -2.26],
    x: [-30, -30], y: [30, 30] };
  const edges = [
    { id: "ab", a: "a", b: "b", way: 1, kind: "service", width: 3 },
    { id: "cd", a: "c", b: "d", way: 2, kind: "service", width: 3 },
  ];
  const data = { nodes, edges, bounds: [-40, -40, 40, 40], driving: network({ body: true }).driving };
  const roads = new RoadNetwork(data), closed = new Set(["1:a:b", "2:c:d"]);
  const gates = roads.closureBarriers(closed);
  assert.ok(gates.some(gate => gate.edge.id === "ab"));
  assert.ok(gates.some(gate => gate.edge.id === "cd"));

  const crossing = { id: "xy", a: "x", b: "y", way: 3, kind: "primary", width: 20 };
  const crossingRoads = new RoadNetwork({ ...data, edges: [...edges, crossing] });
  assert.equal(crossingRoads.closureBarriers(closed).length, 0,
    "open crossing footprints still suppress obstructive gates");
});

test("closure barriers stop reversing entry but leave the crossing road clear", () => {
  const roads = network({ body: true }), closed = new Set([2]);
  const reverse = { ...carAt(60), heading: Math.PI, speed: -4 };
  for (let i = 0; i < 120; i++) stepCar(reverse, { brake: true }, 1 / 60, { roads, closed });
  assert.ok(reverse.x + roads.driving.taxi_length / 2 <= 65 + 1e-6);
  const crossing = { ...carAt(60, 25), edge: "bd", heading: -Math.PI / 2, speed: 5 };
  for (let i = 0; i < 90; i++) stepCar(crossing, { gas: true }, 1 / 60, { roads, closed });
  assert.ok(crossing.y < 15, "the open crossing remains driveable");
});

test("rotating a taxi into a closure barrier is blocked", () => {
  const roads = network({ body: true }), closed = new Set([2]), edge = roads.edges.get("ab");
  const barriers = roads.closureBarriers(closed), car = { x: 63.5, y: 0 };
  assert.equal(roads.closureBlocked(car, car, 0, edge, barriers, Math.PI / 2), true);
  assert.equal(roads.closureBlocked(car, car, Math.PI / 2, edge, barriers, 0), false);
  const turning = { ...carAt(63.5), heading: Math.PI / 2, speed: 2 };
  for (let i = 0; i < 15; i++) stepCar(turning, { left: true }, 1 / 60, { roads, closed });
  const front = Math.abs(Math.cos(turning.heading)) * roads.driving.taxi_length / 2
    + Math.abs(Math.sin(turning.heading)) * roads.driving.taxi_width / 2;
  assert.ok(turning.x + front <= 65 + 1e-6);
});

test("closure barriers do not obstruct roads at a different elevation", () => {
  const nodes = { a: [0, 0], b: [100, 0], c: [60, 0], d: [100, 0] };
  const edges = [
    { id: "open", a: "a", b: "b", way: 1, kind: "residential" },
    { id: "closed", a: "c", b: "d", way: 2, kind: "residential" },
  ];
  const data = { nodes, edges, bounds: [-10, -10, 110, 10], driving: network({ body: true }).driving,
    elevation: { node_heights: { a: 10, b: 10, c: 0, d: 0 } } };
  const roads = new RoadNetwork(data), barriers = roads.closureBarriers(new Set([2]));
  assert.equal(roads.closureBlocked({ x: 57, y: 0 }, { x: 58, y: 0 }, 0, edges[0], barriers), false);
  roads.elevation.node_heights.a = roads.elevation.node_heights.b = 0;
  assert.equal(roads.closureBlocked({ x: 57, y: 0 }, { x: 58, y: 0 }, 0, edges[0], barriers), true);
});

test("closures block entry but a taxi already on a newly closed way can drive out", () => {
  const roads = network({ body: true }), car = carAt(20);
  const closed = new Set([1]);
  for (let i = 0; i < 30; i++) stepCar(car, { brake: true }, 1 / 60, { roads, closed });
  assert.ok(car.x < 19.8, "reverse out of an occupied closure");
  car.x = 59; car.speed = 8;
  for (let i = 0; i < 120; i++) stepCar(car, { gas: true }, 1 / 60, { roads, closed });
  assert.equal(roads.edges.get(car.edge).way, 2);
  const stopped = { ...car };
  for (let i = 0; i < 480; i++) stepCar(car, { brake: true }, 1 / 60, { roads, closed });
  assert.ok(car.x < stopped.x);
  assert.equal(roads.edges.get(car.edge).way, 2, "cannot re-enter after leaving");
});

test("traffic, fuel, closed roads, and world bounds constrain both forward and reverse", () => {
  const roads = network(), car = carAt();
  car.speed = roads.driving.max_speed;
  stepCar(car, { gas: true }, 1 / 60, { traffic: 0.5, roads });
  assert.equal(car.speed, roads.driving.max_speed / 2);
  car.speed = 0;
  for (let i = 0; i < 60; i++) stepCar(car, { brake: true }, 1 / 60, { fuel: 0, roads });
  assert.equal(Math.abs(car.speed), 0);
  car.x = 59.99; car.speed = 8;
  stepCar(car, { gas: true }, 1 / 60, { roads, closed: new Set([2, 3]) });
  assert.equal(roads.edges.get(car.edge).way, 1);
  car.x = 21; roads.bounds = [0, -10, 24, 10]; car.speed = 18;
  for (let i = 0; i < 120; i++) stepCar(car, { gas: true }, 1 / 60, { roads });
  assert.ok(car.x + 2.5 <= 24 + 1e-6);
});

test("an empty tank coasts to a stop without throttle or reverse", () => {
  const roads = network();
  for (const speed of [8, -3]) {
    const car = carAt();
    car.speed = speed;
    const start = car.x;
    stepCar(car, { gas: true }, 1 / 60, { fuel: 0, roads });
    assert.ok(Math.abs(car.speed) > 0 && Math.abs(car.speed) < Math.abs(speed));
    assert.notEqual(car.x, start);
    for (let i = 0; i < 300; i++) stepCar(car, { gas: true }, 1 / 60, { fuel: 0, roads });
    assert.equal(Math.abs(car.speed), 0);
    const stopped = car.x;
    for (let i = 0; i < 30; i++) stepCar(car, { gas: true, brake: true }, 1 / 60, { fuel: 0, roads });
    assert.equal(car.x, stopped);
  }
});

test("projection and heading wrap are well defined", () => {
  assert.deepEqual(project({ x: 5, y: 3 }, [0, 0], [10, 0]), { x: 5, y: 0, t: 0.5, distance: 3 });
  assert.ok(Math.abs(angleDifference(-Math.PI + 0.1, Math.PI - 0.1) - 0.2) < 1e-10);
});

test("extended manual steering and reverse never leave the conservative road footprint", () => {
  const roads = network({ crossing: true }), car = carAt();
  for (let i = 0; i < 6000; i++) {
    const reverse = Math.floor(i / 240) % 3 === 2;
    stepCar(car, {
      gas: !reverse, brake: reverse,
      right: Math.floor(i / 100) % 3 === 0, left: Math.floor(i / 100) % 3 === 1,
    }, 1 / 60, { roads });
    const edge = roads.edges.get(car.edge);
    const p = project(car, roads.nodes[edge.a], roads.nodes[edge.b]);
    assert.ok(p.distance <= roads.radius(edge) + 1e-6, `outside road at frame ${i}`);
    assert.notEqual(edge.way, 4, "must not switch onto the disconnected flyover");
  }
});

test("engine tiers improve acceleration and raise maximum speed to 175 km/h", () => {
  const normal = carAt(), upgraded = carAt();
  const upgradedDriving = { ...freeDriving, acceleration: 9.1, maxSpeed: 175 / 3.6 };
  for (let i = 0; i < 60; i++) {
    stepCar(normal, { gas: true }, 1 / 60, freeDriving);
    stepCar(upgraded, { gas: true }, 1 / 60, upgradedDriving);
  }
  assert.ok(Math.abs(upgraded.speed / normal.speed - 1.3) < 1e-9);
  for (let i = 0; i < 1200; i++) {
    stepCar(normal, { gas: true }, 1 / 60, freeDriving);
    stepCar(upgraded, { gas: true }, 1 / 60, upgradedDriving);
  }
  assert.equal(normal.speed * 3.6, 160);
  assert.equal(upgraded.speed * 3.6, 175);
});

test("brake upgrades shorten stops while preserving more grip", () => {
  const normal = { ...carAt(), speed: 20 }, upgraded = { ...carAt(), speed: 20 };
  for (let frame = 0; frame < 30; frame++) {
    stepCar(normal, { brake: true }, 1 / 60, freeDriving);
    stepCar(upgraded, { brake: true }, 1 / 60, {
      ...freeDriving, brakingPower: 24.7, brakeGrip: .86,
    });
  }
  assert.ok(upgraded.speed < normal.speed);
  assert.ok(upgraded.grip > normal.grip);
});

test("durability upgrade reduces speed lost on road-edge contact", () => {
  const roads = network({ body: true });
  for (const speed of [8, -4]) {
    const standard = { ...carAt(20, 3.7), speed };
    const reinforced = { ...standard };
    for (let frame = 0; frame < 20; frame++) {
      const input = { gas: speed > 0, brake: speed < 0 };
      stepCar(standard, input, 1 / 60, { roads, acceleration: 0 });
      stepCar(reinforced, input, 1 / 60, { roads, acceleration: 0, durability: 3 });
    }
    assert.ok(Math.abs(reinforced.speed) > Math.abs(standard.speed));
  }
});

test("preview highlights the full road ahead even stopped or beyond the old horizon, without advancing popup timing", () => {
  const roads = network({ stacked: true });
  roads.nodes.a = [-200, 0]; roads.edges.get("ab").length = 260;
  const car = carAt(-100); car.speed = 40;
  assert.equal(roads.preview(car).start.x, -100);
  assert.deepEqual(roads.preview(car).edges.map(e => e.id), ["ab"]);
  assert.equal(roads.preview(car).node, "b");
  assert.equal(roads.approach(car), null);
  car.x = -101;
  assert.equal(roads.preview(car).node, "b");
  car.speed = 60; car.x = -120;
  assert.equal(roads.preview(car).node, "b");
  car.x = -121;
  assert.equal(roads.preview(car).node, "b");
  car.speed = 0;
  assert.equal(roads.preview(car).start.x, -121);
  car.speed = -1;
  assert.equal(roads.preview(car), null);
});

test("preview follows connected bends across short segments but stops at closures and dead ends", () => {
  const roads = network();
  roads.nodes.start = [-20, -40];
  const start = { id: "start", a: "start", b: "a", way: 8, length: Math.hypot(20, 40), kind: "residential" };
  roads.edges.set("start", start);
  const car = { x: -10, y: -20, heading: roads.angle(start), speed: 25, edge: "start" };
  const preview = roads.preview(car);
  assert.equal(preview.incoming, "ab");
  assert.deepEqual(preview.edges.map(e => e.id), ["start", "ab"]);
  assert.equal(preview.start.x, -10);
  assert.deepEqual(roads.preview(car, new Set([1])).edges.map(e => e.id), ["start"]);
  assert.deepEqual(roads.preview(car, new Set([2])).edges.map(e => e.id), ["start", "ab", "bd"]);
  assert.equal(roads.preview(car, new Set([8])), null);
  car.heading += Math.PI;
  assert.equal(roads.preview(car), null);
});

test("each possible exit follows its bends and short segments only to the following junction", () => {
  const roads = network();
  roads.nodes.e = [150, 30]; roads.nodes.f = [180, 30]; roads.nodes.g = [150, 60];
  const add = (id, a, b, way) => {
    const edge = { id, a, b, way, kind: "residential", length: 42 };
    roads.edges.set(id, edge);
    roads.outgoing.set(a, [...(roads.outgoing.get(a) || []), edge]);
  };
  add("ce", "c", "e", 5); add("ef", "e", "f", 6); add("eg", "e", "g", 7);
  const car = carAt(); car.speed = 0;
  const preview = roads.preview(car);
  assert.deepEqual(preview.exits.map(exit => exit.path.edges.map(e => e.id)), [["bc", "ce"], ["bd"]]);
  assert.equal(preview.exits[0].path.node, "e");
  assert.deepEqual(preview.exits[0].path.options.map(e => e.id), ["ef", "eg"]);
  assert.deepEqual(roads.preview(car, new Set([5])).exits[0].path.edges.map(e => e.id), ["bc"]);
});

test("preview ignores disconnected flyovers and terminates on a connected loop", () => {
  const roads = network({ crossing: true }), car = carAt(20);
  car.speed = 10;
  assert.equal(roads.preview(car).node, "b");
  assert.deepEqual(roads.preview(car).options.map(e => e.id), ["bc", "bd"]);
  roads.nodes.c = [70, 0]; roads.edges.get("bc").length = 10;
  roads.outgoing.set("b", [roads.edges.get("bc"), roads.edges.get("~ab")]);
  const back = { id: "ca", a: "c", b: "a", way: 5, length: 70, kind: "residential" };
  roads.outgoing.set("c", [roads.edges.get("~bc"), back]);
  car.speed = 100;
  assert.deepEqual(roads.preview(car).edges.map(e => e.id), ["ab", "bc", "ca"]);
  assert.deepEqual(roads.preview(car).exits, []);
});

test("160 km/h movement crosses short connected segments without jumping road corridors", () => {
  const nodes = {}, edges = [];
  for (let i = 0; i <= 20; i++) nodes[i] = [i * 5, 0];
  for (let i = 0; i < 20; i++) {
    const edge = { id: `e${i}`, a: i, b: i + 1, way: 1, length: 5, kind: "residential" };
    edges.push(edge, { ...edge, id: `~e${i}`, a: i + 1, b: i, wrongway: true });
  }
  const roads = new RoadNetwork({ nodes, edges, driving: network().driving, bounds: [-10, -10, 110, 10] });
  const car = { ...carAt(1), edge: "e0", speed: roads.driving.max_speed };
  for (let i = 0; i < 100; i++) {
    const old = car.x;
    stepCar(car, { gas: true }, 1 / 60, { roads });
    assert.equal(car.speed, roads.driving.max_speed);
    assert.ok(Math.abs(car.x - old - car.speed / 60) < 1e-9);
    assert.equal(car.y, 0);
  }
  assert.ok(Number(car.edge.slice(1)) > 10);
});

test("boundary sliding cannot cut outside a concave connected-road corner between valid endpoints", () => {
  const nodes = { a: [-2.07, 435.21], b: [-3.38, 439.51], c: [-6.65, 442.92] };
  const edges = [
    { id: "ab", a: "a", b: "b", way: 1, kind: "secondary", length: 4.5 },
    { id: "bc", a: "b", b: "c", way: 1, kind: "secondary", length: 4.7 },
  ];
  for (const edge of [...edges]) edges.push({ ...edge, id: `~${edge.id}`, a: edge.b, b: edge.a });
  const roads = new RoadNetwork({ nodes, edges, bounds: [-100, 400, 100, 500],
    driving: { taxi_radius: 2.5, widths: { secondary: 14 } } });
  const old = { x: -7.354127361445913, y: 437.1135950866321 };
  const desired = { x: -7.68115699260194, y: 437.4936843546785 };
  const heading = 2.5402007220180094, previous = roads.edges.get("ab");
  assert.ok(roads.match(old, heading, previous));
  assert.ok(roads.match(desired, heading, previous));
  const midpoint = { x: (old.x + desired.x) / 2, y: (old.y + desired.y) / 2 };
  assert.equal(roads.match(midpoint, heading, previous), null, "fixture must reproduce an off-road interior point");
  const result = roads.constrain(old, desired, heading, previous, new Set());
  const steps = Math.max(1, Math.ceil(Math.hypot(result.x - old.x, result.y - old.y) / 0.4));
  let current = previous;
  for (let i = 1; i <= steps; i++) {
    const match = roads.match({ x: old.x + (result.x - old.x) * i / steps,
      y: old.y + (result.y - old.y) * i / steps }, heading, current);
    assert.ok(match, "every movement substep must be server-valid");
    current = match.edge;
  }
});
