import { surfacePose, slopeSpeedLimit } from "./elevation.mjs?v=gas-forecourts-1";
import { roadWidth } from "./road-width.mjs";
import { colliderSegments } from "./straight-lines.mjs";
import { pointInBay, taxiQueueClear } from "./taxi-bays.mjs";
import { closureBarriers, closureToken, segmentKey } from "./road-markings.mjs?v=segment-closures-6";

export function angleDifference(a, b) {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}
export const STEERING_SENSITIVITY = 2;
export const STEERING_RESPONSE_SECONDS = 0.2;
export const STEERING_RETURN_SECONDS = 0.08;
export const NARROW_ROAD_ASSIST_SECONDS = 0.25;
export const BOUNDARY_DRAG = 1;
const DRIFT_GRIP_SECONDS = .60;
const DRIFT_ENTRY_SECONDS = .20;
const DRIFT_ENTRY_YAW = .40;
const DRIFT_STEERING_MULTIPLIER = 1.4;
const BRAKE_GRIP = .65;
const HANDBRAKE_GRIP = .30;
export function project(point, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((point.x - a[0]) * dx + (point.y - a[1]) * dy) / (dx * dx + dy * dy)));
  const x = a[0] + dx * t, y = a[1] + dy * t;
  return { x, y, t, distance: Math.hypot(point.x - x, point.y - y) };
}

export class RoadNetwork {
  constructor(data) {
    this.data = data;
    this.nodes = data.nodes;
    this.elevation = data.elevation;
    this.edges = new Map(data.edges.map(e => [e.id, e]));
    this.driving = data.driving;
    this.bounds = data.bounds;
    this.baysByEdge = new Map();
    this.gasBaysByEdge = new Map();
    this.queueTaxis = [];
    for (const bay of [...(data.taxi_bays ?? []), ...(data.gas_bays ?? [])]) for (const id of bay.edges) {
      if (!this.baysByEdge.has(id)) this.baysByEdge.set(id, []);
      this.baysByEdge.get(id).push(bay);
    }
    for (const bay of data.gas_bays ?? []) for (const id of bay.edges) {
      if (!this.gasBaysByEdge.has(id)) this.gasBaysByEdge.set(id, []);
      this.gasBaysByEdge.get(id).push(bay);
    }
    this.maxRadius = data.edges.reduce((maximum, edge) => Math.max(maximum, this.radius(edge)), -Infinity);
    this.branchLevels = data.branch_levels;
    this.outgoing = new Map();
    for (const edge of this.edges.values()) {
      if (!this.outgoing.has(edge.a)) this.outgoing.set(edge.a, []);
      this.outgoing.get(edge.a).push(edge);
    }
  }
  angle(edge) {
    const a = this.nodes[edge.a], b = this.nodes[edge.b];
    return Math.atan2(b[1] - a[1], b[0] - a[0]);
  }
  radius(edge) {
    return roadWidth(this.driving, edge) / 2
      - (this.driving.taxi_length ? 0 : this.driving.taxi_radius);
  }
  queueClear(point, heading, edge) {
    if (!this.queueTaxis.length) return true;
    const height = surfacePose(this, edge, point, heading).height;
    const taxis = this.queueTaxis.filter(taxi =>
      Math.hypot(taxi.point[0] - point.x, taxi.point[1] - point.y)
        <= this.driving.taxi_length + this.driving.taxi_width + .3
      && Math.abs(height - surfacePose(this, this.edges.get(taxi.edge), point, heading).height) <= .35);
    return taxiQueueClear(point, heading, taxis, this.driving);
  }
  closureBarriers(closed) {
    const key = [...closed].sort().join(",");
    if (this.closureKey === key) return this.closureLines;
    this.closureKey = key;
    const seen = new Set();
    const edges = [...this.edges.values()].filter(edge => {
      const id = segmentKey(edge);
      if (closureToken(edge, closed) === null || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    this.closureLines = closureBarriers(this.data, edges).map(({ edge, fraction, direction }) => {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      const x = a[0] + dx * fraction, y = a[1] + dy * fraction;
      const nx = dx / length, ny = dy / length, half = roadWidth(this.driving, edge) / 2;
      return { edge, wholeWay: closed.has(edge.way), x, y, nx: nx * direction, ny: ny * direction,
        a: [x - ny * half, y + nx * half], b: [x + ny * half, y - nx * half] };
    });
    return this.closureLines;
  }
  closureBlocked(old, point, heading, previous, barriers, oldHeading = heading) {
    const halfLength = (this.driving.taxi_length ?? this.driving.taxi_radius * 2) / 2;
    const halfWidth = (this.driving.taxi_width ?? this.driving.taxi_radius * 2) / 2;
    const intersects = (position, angle, barrier) => {
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const local = ([x, y]) => [(x - position.x) * cos + (y - position.y) * sin,
        -(x - position.x) * sin + (y - position.y) * cos];
      const a = local(barrier.a), b = local(barrier.b);
      let first = 0, last = 1;
      for (const [axis, half] of [[0, halfLength], [1, halfWidth]]) {
        const delta = b[axis] - a[axis];
        if (Math.abs(delta) < 1e-10) {
          if (Math.abs(a[axis]) >= half) return false;
        } else {
          const t1 = (-half - a[axis]) / delta, t2 = (half - a[axis]) / delta;
          first = Math.max(first, Math.min(t1, t2));
          last = Math.min(last, Math.max(t1, t2));
          if (first >= last) return false;
        }
      }
      return true;
    };
    for (const barrier of barriers) {
      if (segmentKey(barrier.edge) === segmentKey(previous)
          || (barrier.wholeWay && barrier.edge.way === previous.way)) continue;
      if (Math.hypot(point.x - barrier.x, point.y - barrier.y)
          > roadWidth(this.driving, barrier.edge) / 2 + Math.hypot(halfLength, halfWidth)) continue;
      if (this.elevation && Math.abs(surfacePose(this, previous, point, heading).height
          - surfacePose(this, barrier.edge, point, heading).height) > .35) continue;
      if (!intersects(point, heading, barrier)) continue;
      const front = (position, angle) => (position.x - barrier.x) * barrier.nx
        + (position.y - barrier.y) * barrier.ny
        + halfLength * Math.abs(Math.cos(angle) * barrier.nx + Math.sin(angle) * barrier.ny)
        + halfWidth * Math.abs(-Math.sin(angle) * barrier.nx + Math.cos(angle) * barrier.ny);
      const before = front(old, oldHeading), after = front(point, heading);
      if (oldHeading !== heading && intersects(old, oldHeading, barrier)) continue;
      const oldCenter = (old.x - barrier.x) * barrier.nx + (old.y - barrier.y) * barrier.ny;
      if (after > before + 1e-8 || (!intersects(old, oldHeading, barrier) && oldCenter <= 0)) return true;
    }
    return false;
  }
  bodyFits(point, heading, previous, padding = 0, allowance = 0) {
    if (!this.driving.taxi_length) return true;
    const halfLength = this.driving.taxi_length / 2 + padding, halfWidth = this.driving.taxi_width / 2 + padding;
    const cos = Math.cos(heading), sin = Math.sin(heading);
    const edges = this.candidates(point, previous);
    const bays = [...new Set(edges.flatMap(edge => this.baysByEdge.get(edge.id) ?? []))];
    this.colliderCache ??= new Map();
    const key = edges.map(edge => edge.id).sort().join(",");
    let colliders = this.colliderCache.get(key);
    if (!colliders) {
      colliders = colliderSegments(this, edges);
      if (this.colliderCache.size >= 512) this.colliderCache.delete(this.colliderCache.keys().next().value);
      this.colliderCache.set(key, colliders);
    }
    const [left, top, right, bottom] = this.bounds;
    const world = (x, y) => ({ x: point.x + x * cos - y * sin, y: point.y + x * sin + y * cos });
    const inside = (p, collider) => project(p, collider.a, collider.b).distance <= collider.radius + allowance + 1e-6;
    const covered = (x0, y0, x1, y1, depth) => {
      const corners = [world(x0, y0), world(x1, y0), world(x1, y1), world(x0, y1)];
      if (corners.some(p => p.x < left - allowance || p.x > right + allowance
          || p.y < top - allowance || p.y > bottom + allowance)) return false;
      // A road capsule is convex: covering all four corners covers the whole cell.
      if (colliders.some(collider => corners.every(p => inside(p, collider)))) return true;
      if (bays.some(bay => corners.every(p => pointInBay(p, bay)))) return true;
      if (depth === 0 || corners.some(p => !colliders.some(collider => inside(p, collider))
          && !bays.some(bay => pointInBay(p, bay)))) return false;
      const x = (x0 + x1) / 2, y = (y0 + y1) / 2;
      return covered(x0, y0, x, y, depth - 1) && covered(x, y0, x1, y, depth - 1)
        && covered(x0, y, x, y1, depth - 1) && covered(x, y, x1, y1, depth - 1);
    };
    return covered(-halfLength, -halfWidth, halfLength, halfWidth, 6);
  }
  penetration(point, heading, previous) {
    if (this.bodyFits(point, heading, previous)) return 0;
    let low = 0, high = Math.hypot(this.driving.taxi_length, this.driving.taxi_width);
    for (let i = 0; i < 32; i++) {
      const middle = (low + high) / 2;
      if (this.bodyFits(point, heading, previous, 0, middle)) high = middle;
      else low = middle;
    }
    return high;
  }
  rotationFits(point, from, to, previous) {
    const angle = angleDifference(to, from), steps = Math.max(1, Math.ceil(Math.abs(angle) / 0.02));
    if (angle === 0) return this.bodyFits(point, from, previous) && this.queueClear(point, from, previous);
    // Enclose the angular sweep between samples, not only the endpoint poses.
    const padding = Math.hypot(this.driving.taxi_length || 0, this.driving.taxi_width || 0)
      * Math.abs(angle) / (4 * steps);
    for (let i = 1; i <= steps; i++) {
      const heading = from + angle * (i - .5) / steps;
      if (!this.bodyFits(point, heading, previous, padding) || !this.queueClear(point, heading, previous)) return false;
    }
    return true;
  }
  candidates(point, previous, selectedExit = null, selectedJunction = null) {
    const found = new Map([[previous.id, previous]]), stack = [previous];
    const reach = this.driving.taxi_length
      ? Math.hypot(this.driving.taxi_length, this.driving.taxi_width) / 2 : 1;
    // Search one road half-width beyond the body. Short connector pieces can
    // leave the body neighbourhood before joining a main road that covers it.
    const junctionReach = reach + this.maxRadius;
    while (stack.length) {
      const edge = stack.pop();
      const onSurface = project(point, this.nodes[edge.a], this.nodes[edge.b]).distance <= this.radius(edge) + junctionReach;
      for (const node of [edge.a, edge.b]) {
        const [x, y] = this.nodes[node];
        const nearNode = Math.hypot(point.x - x, point.y - y) <= this.radius(edge) + reach;
        for (const next of this.outgoing.get(node) || []) {
          if (found.has(next.id)) continue;
          if (node === selectedJunction && next.id !== selectedExit) continue;
          // Acute and unequal-width junction openings extend beyond the node's
          // radius. Join their overlapping surfaces, not unrelated crossings.
          if (!nearNode && !(onSurface
              && ["layer", "bridge", "tunnel"].every(tag => edge[tag] === next[tag])
              && project(point, this.nodes[next.a], this.nodes[next.b]).distance <= this.radius(next) + junctionReach)) continue;
          found.set(next.id, next);
          stack.push(next);
        }
      }
    }
    for (const [id, edge] of found) {
      if (id !== previous.id
          && project(point, this.nodes[edge.a], this.nodes[edge.b]).distance > this.radius(edge) + reach)
        found.delete(id);
    }
    for (const edge of this.outgoing.get(previous.b) || []) {
      if (edge.a === selectedJunction && edge.id !== selectedExit) continue;
      if (edge.b === previous.a && edge.way === previous.way) found.set(edge.id, edge);
    }
    return [...found.values()];
  }
  match(point, heading, previous, selectedExit = null, selectedJunction = null, allowance = 0, closed = null) {
    if (!this.bodyFits(point, heading, previous, 0, allowance)) return null;
    const gasEdges = new Set((this.gasBaysByEdge.get(previous.id) ?? [])
      .filter(bay => pointInBay(point, bay)).flatMap(bay => bay.edges));
    let best = null, bestGas = false;
    for (const edge of this.candidates(point, previous, selectedExit, selectedJunction)) {
      if (closureToken(edge, closed) !== null) continue;
      if (selectedJunction != null && edge.a === selectedJunction && edge.id !== selectedExit) continue;
      const projection = project(point, this.nodes[edge.a], this.nodes[edge.b]);
      if (projection.distance > this.radius(edge) + 1e-6
          && !(this.baysByEdge.get(edge.id) ?? []).some(bay => pointInBay(point, bay))) continue;
      if (this.elevation && edge.id !== previous.id
          && Math.abs(surfacePose(this, edge, point, heading).height
            - surfacePose(this, previous, point, heading).height) > .35) continue;
      const score = projection.distance + (1 - Math.cos(heading - this.angle(edge))) * 0.15;
      if (edge.id === previous.id && edge.b === selectedJunction && projection.t < 1
          && Math.cos(heading - this.angle(edge)) > 0.35) return { ...projection, edge, score };
      const gas = gasEdges.has(edge.id);
      if (!best || (gas && !bestGas) || (gas === bestGas
          && (score < best.score || (score === best.score && edge.id < best.edge.id)))) {
        best = { ...projection, edge, score };
        bestGas = gas;
      }
    }
    return best;
  }
  constrain(old, desired, heading, previous, closed, selectedExit = null, selectedJunction = null) {
    const radius = this.driving.taxi_length ? 0 : this.driving.taxi_radius;
    const [left, top, right, bottom] = this.bounds;
    const inBounds = p => p.x >= left + radius && p.x <= right - radius && p.y >= top + radius && p.y <= bottom - radius;
    const approachingSelection = previous.b === selectedJunction
      && project(desired, this.nodes[previous.a], this.nodes[previous.b]).t < 1
      && Math.cos(heading - this.angle(previous)) > 0.35;
    const allowance = this.driving.taxi_length ? this.penetration(old, heading, previous) : 0;
    const desiredFits = this.driving.taxi_length && this.bodyFits(desired, heading, previous, 0, allowance);
    const barriers = closed.size ? this.closureBarriers(closed) : [];
    let best = null, sawClosed = false;
    const consider = (point, spacing = 0.4) => {
      if (!inBounds(point)) return;
      const travel = Math.hypot(point.x - old.x, point.y - old.y);
      if (travel > Math.hypot(desired.x - old.x, desired.y - old.y) + 1e-6) return;
      const steps = Math.max(1, Math.ceil(travel / spacing));
      let current = previous, match = null, cursor = old;
      const escaping = closureToken(previous, closed);
      let blockedWays = escaping !== null ? new Set([...closed].filter(token => token !== escaping)) : closed;
      for (let i = 1; i <= steps; i++) {
        const sample = { x: old.x + (point.x - old.x) * i / steps,
          y: old.y + (point.y - old.y) * i / steps };
        if (!this.queueClear(sample, heading, current)) return;
        if (this.closureBlocked(cursor, sample, heading, current, barriers)) {
          sawClosed = true;
          return;
        }
        const tolerance = this.driving.taxi_length ? this.penetration(cursor, heading, current) : 0;
        match = this.match(sample, heading, current, selectedExit, selectedJunction, tolerance, blockedWays);
        if (!match) {
          const physical = this.match(sample, heading, current, selectedExit, selectedJunction, tolerance);
          if (physical && closureToken(physical.edge, closed) !== null) sawClosed = true;
          return;
        }
        if (escaping !== match.edge.way && escaping !== segmentKey(match.edge)) blockedWays = closed;
        current = match.edge;
        cursor = sample;
      }
      const error = Math.hypot(desired.x - point.x, desired.y - point.y);
      if (!best || error < best.error - 1e-8 || (Math.abs(error - best.error) < 1e-8 && match.score < best.match.score)) {
        best = { ...point, error, match };
      }
    };
    for (const edge of this.candidates(desired, previous, selectedExit, selectedJunction)) {
      // Overlapping exit corridors must not bypass the full-width junction arrival.
      if (approachingSelection && edge.id !== previous.id) continue;
      if (selectedJunction != null && edge.a === selectedJunction && edge.id !== selectedExit) continue;
      if (closureToken(edge, closed) !== null && segmentKey(edge) !== segmentKey(previous)
          && !(closed.has(edge.way) && edge.way === previous.way)) continue;
      const p = project(desired, this.nodes[edge.a], this.nodes[edge.b]);
      const relative = heading - this.angle(edge);
      const support = this.driving.taxi_length
        ? Math.abs(Math.sin(relative)) * this.driving.taxi_length / 2
          + Math.abs(Math.cos(relative)) * this.driving.taxi_width / 2 : 0;
      const limit = Math.max(0, this.radius(edge) - support + allowance);
      const scale = p.distance > limit ? limit / p.distance : 1;
      const point = desiredFits
        ? desired : { x: p.x + (desired.x - p.x) * scale, y: p.y + (desired.y - p.y) * scale };
      consider(point);
    }
    if (this.driving.taxi_length && (!best || best.error > 1e-6)) {
      const edges = this.candidates(desired, previous);
      const cos = Math.cos(heading), sin = Math.sin(heading);
      const halfLength = this.driving.taxi_length / 2, halfWidth = this.driving.taxi_width / 2;
      const point = { ...desired };
      // Resolve footprint contacts against capsule normals, not a shrunken centreline.
      // Validate every proposed slide with the same swept-path checks as ordinary movement.
      for (let iteration = 0; iteration < 4; iteration++) {
        const before = { ...point };
        for (const x of [-halfLength, 0, halfLength]) {
          for (const y of [-halfWidth, 0, halfWidth]) {
            const corner = { x: point.x + x * cos - y * sin, y: point.y + x * sin + y * cos };
            let nearest = null;
            for (const edge of edges) {
              const p = project(corner, this.nodes[edge.a], this.nodes[edge.b]);
              const excess = p.distance - this.radius(edge) - allowance;
              if (!nearest || excess < nearest.excess) nearest = { ...p, excess };
            }
            if (nearest && nearest.excess > 0) {
              const correction = (nearest.excess + 1e-7) / nearest.distance;
              point.x -= (corner.x - nearest.x) * correction;
              point.y -= (corner.y - nearest.y) * correction;
            }
            point.x += Math.max(0, left - allowance - corner.x) - Math.max(0, corner.x - right - allowance);
            point.y += Math.max(0, top - allowance - corner.y) - Math.max(0, corner.y - bottom - allowance);
          }
        }
        consider(point);
        if (best?.error < 1e-6 || Math.hypot(point.x - before.x, point.y - before.y) < 1e-8) break;
      }
      if (!best || Math.hypot(best.x - old.x, best.y - old.y) < 1e-7) {
        const dx = desired.x - old.x, dy = desired.y - old.y;
        // At concave joins, different corners can choose conflicting capsule normals.
        // Find a clear forward slide without adding speed or reversing the input.
        for (const degrees of [15, 30, 45, 60, 75, 85]) {
          const angle = degrees * Math.PI / 180;
          const cos = Math.cos(angle), sin = Math.sin(angle);
          for (const side of [-1, 1]) {
            const point = {
              x: old.x + (dx * cos - side * dy * sin) * cos,
              y: old.y + (side * dx * sin + dy * cos) * cos,
            };
            if (this.bodyFits(point, heading, previous, 0, allowance)) consider(point, 0.05);
          }
          if (best && Math.hypot(best.x - old.x, best.y - old.y) > 1e-7) break;
        }
      }
    }
    if (!best) return { x: old.x, y: old.y, edge: previous.id, blocked: true, closed: sawClosed };
    return { x: best.x, y: best.y, edge: best.match.edge.id, blocked: best.error > 1e-6,
      closed: sawClosed && best.error > 1e-6 };
  }
  approach(car, closed = new Set()) {
    const edge = this.edges.get(car.edge);
    if (!edge || car.speed <= 0.6 || Math.cos(car.heading - this.angle(edge)) <= 0.35) return null;
    const node = this.nodes[edge.b];
    const projection = project(car, this.nodes[edge.a], node);
    if (projection.distance > this.radius(edge) + 1e-6
        || (1 - projection.t) * edge.length > Math.min(60, edge.length * 0.8)) return null;
    const options = (this.outgoing.get(edge.b) || []).filter(e => e.b !== edge.a && closureToken(e, closed) === null);
    if (options.length < 2) return null;
    const levels = new Set(options.map(e => JSON.stringify(this.branchLevels[e.id])));
    return { node: edge.b, incoming: edge.id, options, stacked: levels.size > 1 };
  }
  traceRoad(edge, start, closed, visited = new Set()) {
    const edges = [], seen = new Set(visited);
    seen.add(edge.a);
    let options = [];
    while (closureToken(edge, closed) === null) {
      edges.push(edge);
      if (seen.has(edge.b)) break;
      seen.add(edge.b);
      options = (this.outgoing.get(edge.b) || []).filter(e => e.b !== edge.a && closureToken(e, closed) === null);
      if (options.length !== 1) break;
      edge = options[0];
      options = [];
    }
    return { start, edges, node: edge.b, incoming: edge.id, options };
  }
  preview(car, closed = new Set()) {
    const edge = this.edges.get(car.edge);
    if (!edge || closureToken(edge, closed) !== null || car.speed < 0 || Math.cos(car.heading - this.angle(edge)) <= 0.35) return null;
    const start = project(car, this.nodes[edge.a], this.nodes[edge.b]);
    const path = this.traceRoad(edge, start, closed);
    const visited = new Set(path.edges.flatMap(e => [e.a, e.b]));
    return {
      ...path,
      exits: path.options.map(edge => ({ edge, path: this.traceRoad(edge, null, closed, visited) })),
    };
  }
}

export function stepCar(car, input, dt, {
  roads, maxSpeed = roads.driving.max_speed, acceleration = roads.driving.acceleration,
  traffic = 1, fuel = 100, closed = new Set(), selectedExit = null, selectedJunction = null,
  steeringSensitivity = STEERING_SENSITIVITY, brakingPower = 19, brakeGrip = BRAKE_GRIP,
  durability = 0,
} = {}) {
  const step = Math.min(Math.max(dt, 0), 1 / 30);
  const surface = roads?.edges.has(car.edge)
    ? surfacePose(roads, roads.edges.get(car.edge), car, car.heading) : { grade: 0 };
  const gravity = 9.81 * surface.grade / Math.sqrt(1 + surface.grade ** 2);
  const drivingMaxSpeed = maxSpeed;
  maxSpeed = slopeSpeedLimit(maxSpeed, surface.grade);
  const brakePower = Math.max(1, brakingPower);
  const brakeStrength = brakePower / 19;
  brakeGrip = Math.max(BRAKE_GRIP, Math.min(1, brakeGrip));
  const beforePedal = car.speed;
  const steeringTarget = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  const handbrake = Boolean(input.handbrake || input.handbrakePressed);
  const startSlide = handbrake && !car.handbrakeDown && steeringTarget && beforePedal >= 8
    && !car.slip && !car.driftEntry;
  car.handbrakeDown = Boolean(input.handbrake);
  if (handbrake) {
    car.speed = Math.sign(car.speed) * Math.max(0, Math.abs(car.speed) - 28 * step);
  } else if (input.brake) {
    car.speed = car.speed > 0 ? Math.max(0, car.speed - brakePower * step)
      : car.speed < 0 ? Math.max(-4 * traffic, car.speed - 3 * brakeStrength * step)
      : fuel > 0 ? -3 * brakeStrength * step : 0;
  } else if (input.gas && fuel > 0) {
    car.speed = car.speed < 0 ? Math.min(0, car.speed + 19 * step) : Math.min(maxSpeed * traffic, car.speed + acceleration * step);
  } else {
    car.speed = Math.sign(car.speed) * Math.max(0, Math.abs(car.speed) - 2.8 * step);
  }
  if (Math.abs(beforePedal) > .05 || input.gas || input.brake) {
    const adjusted = car.speed - gravity * step;
    // Pedal braking must stop, not turn into downhill rolling or automatic reverse.
    car.speed = handbrake || (input.brake && beforePedal > 0)
      || (input.gas && beforePedal < 0)
      ? Math.sign(beforePedal) * Math.max(0, Math.sign(beforePedal) * adjusted) : adjusted;
  }
  car.speed = Math.max(-4 * traffic, Math.min(maxSpeed * traffic, car.speed));
  if (fuel <= 0) {
    car.speed = Math.sign(beforePedal) * Math.min(
      Math.max(0, Math.abs(beforePedal) - 2.8 * step),
      Math.max(0, Math.sign(beforePedal) * car.speed),
    );
  }
  const brakingAtSpeed = Math.max(0, Math.min(1, (beforePedal - 3) / 5));
  const pedalGrip = 1 - brakingAtSpeed * (1 - (handbrake ? HANDBRAKE_GRIP : input.brake ? brakeGrip : 1));
  const slideGrip = 1 - (1 - HANDBRAKE_GRIP) * Math.min(1, Math.abs(car.slip ?? 0) / DRIFT_ENTRY_YAW);
  const targetGrip = Math.min(pedalGrip, slideGrip);
  const grip = car.grip ?? 1;
  car.grip = Math.max(grip - 5 * step, Math.min(grip + 2 * step, targetGrip));
  const steeringBefore = car.steeringInput ?? 0;
  let steeringTravel;
  if (steeringTarget === 0) {
    const eased = -Math.expm1(-step / STEERING_RETURN_SECONDS);
    car.steeringInput = steeringBefore * (1 - eased);
    steeringTravel = steeringBefore * STEERING_RETURN_SECONDS * eased;
    car.steeringTarget = 0;
  } else {
    if (car.steeringTarget !== steeringTarget) {
      car.steeringTarget = steeringTarget;
      car.steeringStart = steeringBefore;
      car.steeringElapsed = 0;
    }
    const duration = STEERING_RESPONSE_SECONDS;
    const from = car.steeringElapsed, to = Math.min(duration, from + step);
    const rampStep = to - from;
    const change = steeringTarget - car.steeringStart;
    car.steeringInput = car.steeringStart + change * (to / duration) ** 2;
    // Integrate the parabola so heading changes do not depend on frame rate.
    steeringTravel = car.steeringStart * rampStep
      + change * (to ** 3 - from ** 3) / (3 * duration ** 2)
      + steeringTarget * (step - rampStep);
    car.steeringElapsed = to;
  }
  const previous = roads?.edges.get(car.edge);
  const previousHeading = car.heading;
  if (Math.abs(car.speed) > 0.05) {
    const drifting = handbrake || Math.abs(car.slip ?? 0) >= .02 || Boolean(car.driftEntry);
    let manualSteering = steeringTravel * steeringSensitivity
      * (drifting ? DRIFT_STEERING_MULTIPLIER : 1) * car.grip
      * Math.max(-1, Math.min(1, car.speed / 3));
    if (previous && roadWidth(roads.driving, previous) <= roads.driving.taxi_width * 2) {
      const a = roads.nodes[previous.a], b = roads.nodes[previous.b];
      const fraction = project(car, a, b).t;
      const towardsEnd = car.speed * Math.cos(car.heading - roads.angle(previous)) > 0;
      const distanceToEnd = (towardsEnd ? 1 - fraction : fraction) * Math.hypot(b[0] - a[0], b[1] - a[1]);
      let alignment = angleDifference(roads.angle(previous), car.heading);
      if (Math.abs(alignment) > Math.PI / 2) {
        alignment = angleDifference(roads.angle(previous) + Math.PI, car.heading);
      }
      // Angle wrapping must not pull exactly 30 degrees inside the threshold.
      if ((!roads.driving.taxi_length || distanceToEnd > roads.driving.taxi_length)
          && Math.abs(alignment) < Math.PI / 6 - 1e-12 && steeringTarget * Math.sign(car.speed) * alignment > 0) {
        const rotation = Math.sign(alignment) * Math.min(Math.abs(alignment),
          Math.max(0, manualSteering * Math.sign(alignment))
          + car.grip * Math.abs(alignment) * -Math.expm1(-step / NARROW_ROAD_ASSIST_SECONDS));
        if (roads.rotationFits(car, car.heading, car.heading + rotation, previous)) {
          manualSteering = rotation;
        }
      }
    }
    car.heading += manualSteering;
  }
  let slip = car.slip ?? 0;
  const countersteering = steeringTarget * slip > 0;
  slip *= Math.exp(-step / (countersteering ? DRIFT_GRIP_SECONDS / 3.3 : DRIFT_GRIP_SECONDS));
  if (startSlide) car.driftEntry = steeringTarget * DRIFT_ENTRY_SECONDS;
  if (car.speed < 3) car.driftEntry = 0;
  if (car.driftEntry) {
    const remaining = Math.abs(car.driftEntry);
    const next = Math.max(0, remaining - step);
    const direction = Math.sign(car.driftEntry);
    const ease = time => time * time * (3 - 2 * time);
    // Ease body rotation in without redirecting the taxi's velocity.
    const yaw = direction * DRIFT_ENTRY_YAW
      * (ease(remaining / DRIFT_ENTRY_SECONDS) - ease(next / DRIFT_ENTRY_SECONDS));
    car.heading += yaw;
    slip -= yaw;
    car.driftEntry = direction * next;
  }
  if (roads && closed.size && car.heading !== previousHeading) {
    const barriers = roads.closureBarriers(closed);
    const change = angleDifference(car.heading, previousHeading);
    const steps = Math.max(1, Math.ceil(Math.abs(change) / .02));
    for (let i = 1; i <= steps; i++) {
      const before = previousHeading + change * (i - 1) / steps, after = previousHeading + change * i / steps;
      if (roads.closureBlocked(car, car, after, previous, barriers, before)) {
        car.heading = before;
        break;
      }
    }
  }
  const lateralSpeed = car.speed * Math.abs(Math.sin(slip));
  car.slip = car.driftEntry || lateralSpeed >= .25 ? slip : 0;
  const brakeTime = car.brakeTime ?? 0;
  car.brakeTime = (input.brake || input.handbrake) && car.speed >= 3
    && (brakeTime > 0 || beforePedal >= 7) ? Math.min(.2, brakeTime + step) : 0;
  const skidding = lateralSpeed >= .65 || car.brakeTime >= .2 - 1e-9;
  const old = { x: car.x, y: car.y };
  const collisionDrag = BOUNDARY_DRAG * (1 - .1 * Math.max(0, Math.min(3, durability)));
  const touching = roads?.driving.taxi_length && !roads.bodyFits(car, car.heading, previous, 0.02);
  if (touching) car.speed *= Math.exp(-collisionDrag * step * (car.speed < 0 ? 2 : 1));
  const travelHeading = car.heading + car.slip;
  const desired = { x: car.x + Math.cos(travelHeading) * car.speed * step,
    y: car.y + Math.sin(travelHeading) * car.speed * step };
  const exit = roads?.edges.get(selectedExit);
  if (exit && previous.b === selectedJunction && exit.a === selectedJunction
      && car.speed > 0 && closureToken(exit, closed) === null) {
    const [x, y] = roads.nodes[selectedJunction];
    const incomingAngle = roads.angle(previous);
    const distance = (x - car.x) * Math.cos(incomingAngle) + (y - car.y) * Math.sin(incomingAngle);
    const travel = car.speed * step;
    const forwardTravel = (desired.x - car.x) * Math.cos(incomingAngle)
      + (desired.y - car.y) * Math.sin(incomingAngle);
    if (distance >= -1e-8 && distance <= forwardTravel + 1e-8 && forwardTravel > 0) {
      const arrival = roads.constrain(old, { x, y }, car.heading, previous, closed, selectedExit, selectedJunction);
      if (!arrival.blocked && roads.rotationFits({ x, y }, car.heading, roads.angle(exit), previous)) {
        const heading = roads.angle(exit);
        const remaining = Math.max(0, travel - distance);
        const departure = roads.constrain({ x, y }, {
          x: x + Math.cos(heading) * remaining, y: y + Math.sin(heading) * remaining,
        }, heading, exit, closed, selectedExit, selectedJunction);
        car.x = departure.x; car.y = departure.y;
        car.edge = departure.blocked ? departure.edge : exit.id;
        const junctionPoint = { x, y, heading: car.heading };
        car.heading = heading;
        car.slip = 0;
        car.driftEntry = 0;
        car.speed = Math.min(car.speed, slopeSpeedLimit(drivingMaxSpeed,
          surfacePose(roads, roads.edges.get(car.edge), car, car.heading).grade) * traffic);
        return { ...departure, edge: car.edge, junctionPoint };
      }
    }
  }
  const constrained = roads
    ? roads.constrain(old, desired, car.heading, previous, closed, selectedExit, selectedJunction)
    : { ...desired, edge: car.edge, blocked: false, closed: false };
  car.x = constrained.x; car.y = constrained.y; car.edge = constrained.edge;
  if (roads) car.speed = Math.min(car.speed, slopeSpeedLimit(drivingMaxSpeed,
    surfacePose(roads, roads.edges.get(car.edge), car, car.heading).grade) * traffic);
  const contact = touching || (roads?.driving.taxi_length
    && !roads.bodyFits(car, car.heading, roads.edges.get(car.edge), 0.02));
  if (roads?.driving.taxi_length && !touching && (contact || constrained.blocked) && !constrained.closed) {
    car.speed *= Math.exp(-collisionDrag * step * (car.speed < 0 ? 2 : 1));
  }
  if (constrained.blocked) {
    car.slip = 0;
    car.driftEntry = 0;
    const travel = Math.hypot(car.x - old.x, car.y - old.y);
    if (travel < 1e-7) {
      // Retain crawl-speed steering authority without moving through the obstruction.
      car.speed = roads?.driving.taxi_length ? Math.sign(car.speed) * Math.min(Math.abs(car.speed), 3) : 0;
    }
  }
  return { ...constrained, contact: Boolean(contact), skidding };
}
