import { RoadNetwork, project } from "./physics.mjs?v=gas-forecourts-1";
import { surfacePose, surfaceSegments } from "./elevation.mjs?v=gas-forecourts-1";
import { straightJoin } from "./straight-lines.mjs";
import { bayIntervals } from "./taxi-bays.mjs";
import { SpatialGrid, pointBounds } from "./spatial-grid.mjs";
import { subtractIntervals } from "./intervals.mjs";

export { subtractIntervals } from "./intervals.mjs";

const mapLines = new WeakMap();
export const COLLISION_LINE_WIDTH = .25;
const pointAt = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

export function rectangleInterval(a, b, bounds) {
  let low = 0, high = 1;
  for (let axis = 0; axis < 2; axis++) {
    const delta = b[axis] - a[axis];
    if (Math.abs(delta) < 1e-10) {
      if (a[axis] < bounds[axis] || a[axis] > bounds[axis + 2]) return [];
    } else {
      const first = (bounds[axis] - a[axis]) / delta, last = (bounds[axis + 2] - a[axis]) / delta;
      low = Math.max(low, Math.min(first, last));
      high = Math.min(high, Math.max(first, last));
    }
  }
  return high > low ? [[low, high]] : [];
}

export function capsuleIntervals(a, b, roads, edge, inset = 0) {
  const start = roads.nodes[edge.a], end = roads.nodes[edge.b], radius = roads.radius(edge) - inset;
  const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
  const ux = (end[0] - start[0]) / length, uy = (end[1] - start[1]) / length;
  const local = p => [(p[0] - start[0]) * ux + (p[1] - start[1]) * uy,
    -(p[0] - start[0]) * uy + (p[1] - start[1]) * ux];
  const intervals = rectangleInterval(local(a), local(b), [0, -radius, length, radius]);
  const dx = b[0] - a[0], dy = b[1] - a[1], aa = dx * dx + dy * dy;
  for (const centre of [start, end]) {
    const x = a[0] - centre[0], y = a[1] - centre[1];
    const bb = 2 * (x * dx + y * dy), cc = x * x + y * y - radius * radius;
    const discriminant = bb * bb - 4 * aa * cc;
    if (discriminant < 0 || aa === 0) continue;
    const root = Math.sqrt(discriminant);
    const low = Math.max(0, (-bb - root) / (2 * aa)), high = Math.min(1, (-bb + root) / (2 * aa));
    if (high > low) intervals.push([low, high]);
  }
  return intervals;
}

const physicalKey = edge => `${edge.width ?? edge.kind}:${[edge.a, edge.b].sort().join(":")}`;
const WAY_CACHE_LINES = 20000;
const WAY_CACHE_COUNT = 64;

export class CollisionLines {
  constructor(data) {
    this.roads = new RoadNetwork(data);
    this.bays = [...(data.taxi_bays ?? []), ...(data.gas_bays ?? [])];
  }
  all() {
    if (this.lines) return this.lines;
    this.lines = this.build(this.edges(), this.bays);
    return this.lines;
  }
  edges() {
    this.physicalEdges ??= [...new Map([...this.roads.edges.values()]
      .map(edge => [physicalKey(edge), edge])).values()];
    return this.physicalEdges;
  }
  forEdge(edge) {
    if (!this.waysByKey) {
      this.waysByKey = new Map();
      this.edgesByWay = new Map();
      this.baysByWay = new Map();
      this.wayCache = new Map();
      this.wayCacheLines = 0;
      const addWay = item => {
        const key = physicalKey(item);
        if (!this.waysByKey.has(key)) this.waysByKey.set(key, new Set());
        this.waysByKey.get(key).add(item.way);
      };
      for (const item of this.edges()) {
        if (!this.edgesByWay.has(item.way)) this.edgesByWay.set(item.way, []);
        this.edgesByWay.get(item.way).push(item);
        addWay(item);
      }
      for (const bay of this.bays) {
        const parent = this.roads.edges.get(bay.edge);
        if (!parent) throw new Error(`Taxi bay ${bay.id} has unknown parent edge ${bay.edge}`);
        if (!this.baysByWay.has(parent.way)) this.baysByWay.set(parent.way, []);
        this.baysByWay.get(parent.way).push(bay);
        addWay(parent);
      }
    }
    const key = physicalKey(edge), result = [];
    for (const way of this.waysByKey.get(key) ?? []) {
      let entry = this.wayCache.get(way);
      if (entry) {
        this.wayCache.delete(way);
      } else {
        const lines = this.build(this.edgesByWay.get(way) ?? [], this.baysByWay.get(way) ?? []);
        const byKey = new Map();
        for (const line of lines) {
          const lineKey = physicalKey(line.edge);
          if (!byKey.has(lineKey)) byKey.set(lineKey, []);
          byKey.get(lineKey).push(line);
        }
        entry = { byKey, count: lines.length };
        if (entry.count <= WAY_CACHE_LINES) this.wayCacheLines += entry.count;
      }
      if (entry.count <= WAY_CACHE_LINES) {
        this.wayCache.set(way, entry);
        while (this.wayCacheLines > WAY_CACHE_LINES || this.wayCache.size > WAY_CACHE_COUNT) {
          const oldest = this.wayCache.keys().next().value;
          this.wayCacheLines -= this.wayCache.get(oldest).count;
          this.wayCache.delete(oldest);
        }
      }
      for (const line of entry.byKey.get(key) ?? []) result.push(line);
    }
    return result;
  }
  inBounds(bounds) {
    this.edgeIndex ??= new SpatialGrid(this.edges(), edge => pointBounds(
      [this.roads.nodes[edge.a], this.roads.nodes[edge.b]], this.roads.radius(edge)), 256);
    this.bayIndex ??= new SpatialGrid(this.bays, bay => pointBounds(bay.polygon), 32);
    return this.build(this.edgeIndex.query(bounds), this.bayIndex.query(bounds))
      .flatMap(line => {
        const { a, b } = line;
        if ((a[0] === bounds[2] && b[0] === bounds[2])
            || (a[1] === bounds[3] && b[1] === bounds[3])) return [];
        const clipped = rectangleInterval(a, b, bounds);
        if (!clipped.length) return [];
        const [first, last] = clipped[0];
        return [{ ...line, a: pointAt(a, b, first), b: pointAt(a, b, last),
          startCap: first === 0, endCap: last === 1 }];
      });
  }
  build(edges, bays) {
    const roads = this.roads;
    const [left, top, right, bottom] = roads.bounds;
    const bounds = roads.bounds;
    const lines = [];
    const bayIndex = this.bayIndex ??= new SpatialGrid(this.bays, bay => pointBounds(bay.polygon), 32);
    const add = (a, b, edge, border = false, boundaryBay = null) => {
      const clipped = rectangleInterval(a, b, bounds);
      if (!clipped.length) return;
      const originalA = a, originalB = b;
      a = pointAt(originalA, originalB, clipped[0][0]);
      b = pointAt(originalA, originalB, clipped[0][1]);
      const firstLine = lines.length;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const profile = roads.elevation?.road_profiles?.[edge.id];
      const grade = roads.elevation
        ? (roads.elevation.node_heights[edge.b] - roads.elevation.node_heights[edge.a])
          / Math.hypot(roads.nodes[edge.b][0] - roads.nodes[edge.a][0],
            roads.nodes[edge.b][1] - roads.nodes[edge.a][1]) : 0;
      const curved = !!roads.elevation?.tunnel_profiles?.[edge.id]
        || (profile && profile.some(value => Math.abs(value - grade) > 1e-9));
      const steps = Math.max(1, Math.ceil(length / 2));
      const segments = curved ? surfaceSegments(roads, edge, a, b)
        : Array.from({ length: steps }, (_, i) => [pointAt(a, b, i / steps), pointAt(a, b, (i + 1) / steps)]);
      for (const [start, end] of segments) {
        let intervals = rectangleInterval(start, end, bounds);
        if (!intervals.length) continue;
        if (border) intervals = intervals.flatMap(([low, high]) =>
          capsuleIntervals(start, end, roads, edge).map(([a, b]) => [Math.max(low, a), Math.min(high, b)])
            .filter(([a, b]) => b > a));
        else {
          const middle = pointAt(start, end, .5), point = { x: middle[0], y: middle[1] };
          const height = surfacePose(roads, edge, point, 0).height;
          // Use the physics candidate set at the boundary, not a district-wide
          // road union: disconnected overlaps must not erase a blocking edge.
          for (const next of roads.candidates(point, edge)) {
            if (!boundaryBay && physicalKey(next) === physicalKey(edge)) continue;
            const joinedSurface = [edge.a, edge.b].some(node => node === next.a || node === next.b)
              && ["layer", "bridge", "tunnel"].every(tag => edge[tag] === next[tag]);
            if (!joinedSurface && roads.elevation
                && Math.abs(surfacePose(roads, next, point, 0).height - height) > .35) continue;
            // Coincident outer edges are still walls, not junction openings.
            intervals = subtractIntervals(intervals, capsuleIntervals(start, end, roads, next, .01));
          }
          for (const bay of bayIndex.query(pointBounds([start, end], .01))) {
            if (bay === boundaryBay) continue;
            if (boundaryBay || bay.edges?.includes(edge.id) || bay.edge === edge.id)
              intervals = subtractIntervals(intervals, bayIntervals(start, end, bay, boundaryBay ? .01 : -.001));
          }
        }
        for (const [low, high] of intervals) {
          const first = pointAt(start, end, low), last = pointAt(start, end, high);
          if (Math.hypot(last[0] - first[0], last[1] - first[1]) > .01) {
            const previous = lines.length > firstLine ? lines[lines.length - 1] : null;
            if (previous && !curved
                && Math.hypot(previous.b[0] - first[0], previous.b[1] - first[1]) < 1e-7)
              previous.b = last;
            else lines.push({ a: first, b: last, edge });
          }
        }
      }
    };
    for (const edge of edges) {
      const a = roads.nodes[edge.a], b = roads.nodes[edge.b], r = roads.radius(edge);
      const arcSteps = Math.max(8, Math.ceil(Math.PI / Math.acos(Math.max(-1, 1 - .01 / r))));
      const angle = roads.angle(edge), ring = [];
      for (const [centre, start] of [[b, angle - Math.PI / 2], [a, angle + Math.PI / 2]]) {
        for (let i = 0; i <= arcSteps; i++) {
          const theta = start + i * Math.PI / arcSteps;
          ring.push([centre[0] + r * Math.cos(theta), centre[1] + r * Math.sin(theta)]);
        }
      }
      ring.push(ring[0]);
      for (let i = 1; i < ring.length; i++) add(ring[i - 1], ring[i], edge);
      for (const [start, end] of [
        [[left, top], [right, top]], [[right, top], [right, bottom]],
        [[right, bottom], [left, bottom]], [[left, bottom], [left, top]],
      ]) {
        if (Math.max(a[0], b[0]) + r < Math.min(start[0], end[0])
            || Math.min(a[0], b[0]) - r > Math.max(start[0], end[0])
            || Math.max(a[1], b[1]) + r < Math.min(start[1], end[1])
            || Math.min(a[1], b[1]) - r > Math.max(start[1], end[1])) continue;
        const clipped = rectangleInterval(start, end, bounds);
        for (const [low, high] of clipped) add(pointAt(start, end, low), pointAt(start, end, high), edge, true);
      }
    }
    for (const bay of bays) {
      const edge = roads.edges.get(bay.edge);
      if (!edge) throw new Error(`Taxi bay ${bay.id} has unknown parent edge ${bay.edge}`);
      for (let i = 0; i < bay.polygon.length - 1; i++)
        add(bay.polygon[i], bay.polygon[i + 1], edge, false, bay);
    }
    const endpoint = p => p.map(value => Math.round(value * 1e6)).join(",");
    const starts = new Map();
    for (const line of lines) {
      const key = endpoint(line.a);
      if (!starts.has(key)) starts.set(key, []);
      starts.get(key).push(line);
    }
    const removed = new Set();
    for (const line of lines) {
      if (removed.has(line)) continue;
      const points = [line.a, line.b];
      const samples = [];
      while (true) {
        const next = (starts.get(endpoint(line.b)) ?? []).filter(candidate =>
          candidate !== line && !removed.has(candidate) && candidate.edge.way === line.edge.way
          && roads.radius(candidate.edge) === roads.radius(line.edge)
          && ["layer", "bridge", "tunnel"].every(tag => candidate.edge[tag] === line.edge[tag])
          && straightJoin(points, candidate.b));
        if (next.length !== 1) break;
        const candidate = next[0];
        if (roads.elevation?.road_junctions?.[line.edge.id]
            || roads.elevation?.road_junctions?.[candidate.edge.id]) break;
        const height = (edge, p) => surfacePose(roads, edge, { x: p[0], y: p[1] }, 0).height;
        const h0 = line.heights?.[0] ?? height(line.edge, line.a);
        const h1 = line.heights?.[1] ?? height(line.edge, line.b);
        const h2 = height(candidate.edge, candidate.b);
        const length = Math.hypot(candidate.b[0] - line.a[0], candidate.b[1] - line.a[1]);
        const fraction = Math.hypot(line.b[0] - line.a[0], line.b[1] - line.a[1]) / length;
        if (!samples.length) samples.push([line.a, h0], [pointAt(line.a, line.b, .5),
          height(line.edge, pointAt(line.a, line.b, .5))], [line.b, h1]);
        if (Math.abs(h1 - height(candidate.edge, candidate.a)) > .001
            || Math.abs(h1 - (h0 + (h2 - h0) * fraction)) > .001
            || samples.some(([p, h]) => Math.abs(h - (h0 + (h2 - h0)
              * project({ x: p[0], y: p[1] }, line.a, candidate.b).t)) > .001)
            || Math.abs(height(candidate.edge, pointAt(candidate.a, candidate.b, .5))
              - (h1 + h2) / 2) > .001) break;
        const nx = -(candidate.b[1] - line.a[1]) / length * COLLISION_LINE_WIDTH / 2;
        const ny = (candidate.b[0] - line.a[0]) / length * COLLISION_LINE_WIDTH / 2;
        if ([line.a, line.b, candidate.b].some(p => [-1, 1].some(side => {
          const point = [p[0] + nx * side, p[1] + ny * side];
          const expected = h0 + (h2 - h0) * project({ x: point[0], y: point[1] }, line.a, candidate.b).t;
          return Math.abs(height(line.edge, point) - expected) > .0005;
        }))) break;
        line.b = candidate.b;
        line.heights = [h0, h2];
        points.push(candidate.b);
        samples.push([candidate.b, h2]);
        removed.add(candidate);
      }
    }
    return lines.filter(line => !removed.has(line));
  }
}

export function staticCollisionLines(data) {
  if (!mapLines.has(data)) mapLines.set(data, new CollisionLines(data));
  return mapLines.get(data);
}
