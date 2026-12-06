import { pointInBay } from "./taxi-bays.mjs";

export function terrainHeight(data, x, y) {
  const grid = data?.terrain;
  if (!grid) return 0;
  const u = Math.max(0, Math.min(grid.width - 1, (x - grid.origin[0]) / grid.spacing));
  const v = Math.max(0, Math.min(grid.height - 1, (y - grid.origin[1]) / grid.spacing));
  const i = Math.min(Math.floor(u), grid.width - 2), j = Math.min(Math.floor(v), grid.height - 2);
  const a = j * grid.width + i, b = a + grid.width, dx = u - i, dy = v - j;
  return ((1 - dx) * grid.values[a] + dx * grid.values[a + 1]) * (1 - dy)
    + ((1 - dx) * grid.values[b] + dx * grid.values[b + 1]) * dy;
}

export function roadLayer(edge) {
  const layer = Number(edge.layer);
  return Number.isInteger(layer) ? layer : 0;
}

function hasLevelTag(value) {
  return value !== undefined && value !== null && !["", "0", "no"].includes(String(value));
}

export function isElevatedRoad(edge) {
  return hasLevelTag(edge.bridge) || roadLayer(edge) > 0;
}

export function isTunnelRoad(edge) {
  return hasLevelTag(edge.tunnel) || roadLayer(edge) < 0;
}

export function isGroundRoad(edge) {
  return !isElevatedRoad(edge) && !isTunnelRoad(edge);
}

function surface(roads, id, start, end, point, profile) {
  const a = roads.nodes[start], b = roads.nodes[end];
  const heights = roads.elevation.node_heights;
  const za = heights[start], zb = heights[end];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const projection = ((point.x - a[0]) * dx + (point.y - a[1]) * dy) / (dx * dx + dy * dy);
  const t = Math.max(0, Math.min(1, projection));
  const length = Math.hypot(dx, dy);
  let height = za + (zb - za) * t, grade = (zb - za) / length;
  const pieces = roads.elevation.tunnel_profiles?.[id];
  if (pieces) {
    for (let i = 1; i < pieces.length; i++) {
      const [t0, z0] = pieces[i - 1], [t1, z1] = pieces[i];
      if (t <= t1) {
        const u = (t - t0) / (t1 - t0);
        height = z0 + (z1 - z0) * u * u * (3 - 2 * u);
        grade = (z1 - z0) * 6 * u * (1 - u) / ((t1 - t0) * length);
        break;
      }
    }
  } else if (profile) {
    const m0 = profile[0] * length, m1 = profile[1] * length, delta = zb - za;
    height = za + m0 * t + (3 * delta - 2 * m0 - m1) * t * t + (m0 + m1 - 2 * delta) * t * t * t;
    grade = (m0 + 2 * (3 * delta - 2 * m0 - m1) * t + 3 * (m0 + m1 - 2 * delta) * t * t) / length;
  }
  if (projection < 0 || projection > 1) grade = 0;
  return { height, gx: grade * dx / length, gy: grade * dy / length };
}

function blendedSurface(roads, id, start, end, point, profile) {
  let { height, gx, gy } = surface(roads, id, start, end, point, profile);
  const ownersByPriority = new Map();
  for (const owner of roads.elevation.road_junctions?.[id] ?? []) {
    const a = roads.nodes[owner.a], b = roads.nodes[owner.b];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((point.x - a[0]) * dx + (point.y - a[1]) * dy) / (dx * dx + dy * dy)));
    const ox = point.x - a[0] - t * dx, oy = point.y - a[1] - t * dy;
    const distance = Math.hypot(ox, oy), gap = Math.max(0, distance - owner.radius - .2);
    const closest = ownersByPriority.get(owner.priority);
    if (!closest || distance - owner.radius < closest.distance - closest.owner.radius
        || (distance - owner.radius === closest.distance - closest.owner.radius && owner.id < closest.owner.id))
      ownersByPriority.set(owner.priority, { gap, distance, ox, oy, owner });
  }
  for (const priority of [...ownersByPriority.keys()].sort((a, b) => b - a)) {
    const closest = ownersByPriority.get(priority);
    if (closest.gap >= 8) continue;
    const { gap, distance, ox, oy, owner } = closest;
    // A fully covered intermediate owner already includes its own parent.
    if ([...ownersByPriority].some(([otherPriority, other]) => otherPriority > priority && other.gap === 0
        && (roads.elevation.road_junctions?.[other.owner.id] ?? []).some(parent => parent.id === owner.id)))
      continue;
    const main = blendedSurface(roads, owner.id, owner.a, owner.b, point, owner.profile);
    const t = gap / 8, weight = 1 - t * t * (3 - 2 * t), derivative = -6 * t * (1 - t) / 8;
    const wx = distance ? derivative * ox / distance : 0, wy = distance ? derivative * oy / distance : 0;
    gx = gx * (1 - weight) + main.gx * weight + (main.height - height) * wx;
    gy = gy * (1 - weight) + main.gy * weight + (main.height - height) * wy;
    height += (main.height - height) * weight;
  }
  return { height, gx, gy };
}

export function surfacePose(roads, edge, point, heading) {
  if (!roads.elevation?.node_heights) return { height: 0, grade: 0, pitch: 0 };
  const { height, gx, gy } = blendedSurface(roads, edge.id, edge.a, edge.b, point,
    roads.elevation.road_profiles?.[edge.id]);
  let grade = gx * Math.cos(heading) + gy * Math.sin(heading);
  if (!roads.gasBaysByEdge) {
    roads.gasBaysByEdge = new Map();
    for (const bay of roads.data?.gas_bays ?? []) for (const id of bay.edges) {
      if (!roads.gasBaysByEdge.has(id)) roads.gasBaysByEdge.set(id, []);
      roads.gasBaysByEdge.get(id).push(bay);
    }
  }
  const bays = (roads.gasBaysByEdge.get(edge.id) ?? []).filter(bay =>
    bay.distance > bay.radius && pointInBay(point, bay));
  if (!bays.length) return { height, grade, pitch: Math.atan(grade) };
  const distance = bay => {
    const dx = bay.point[0] - bay.start[0], dy = bay.point[1] - bay.start[1];
    const t = Math.max(0, Math.min(1, ((point.x - bay.start[0]) * dx + (point.y - bay.start[1]) * dy)
      / (dx * dx + dy * dy)));
    return Math.hypot(point.x - bay.start[0] - t * dx, point.y - bay.start[1] - t * dy);
  };
  const bay = bays.reduce((best, candidate) => distance(candidate) < distance(best) ? candidate : best);
  const along = (point.x - bay.start[0]) * Math.cos(bay.heading) + (point.y - bay.start[1]) * Math.sin(bay.heading);
  const span = bay.distance - bay.radius, t = Math.max(0, Math.min(1, (along - bay.radius) / span));
  grade *= 1 - t;
  if (t > 0 && t < 1) grade += (bay.height - height) / span * Math.cos(heading - bay.heading);
  return { height: (1 - t) * height + t * bay.height, grade, pitch: Math.atan(grade) };
}

export function surfaceSegments(roads, edge, a = roads.nodes[edge.a], b = roads.nodes[edge.b]) {
  const profile = roads.elevation?.road_profiles?.[edge.id];
  const start = roads.nodes[edge.a], end = roads.nodes[edge.b];
  const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
  const delta = roads.elevation
    ? roads.elevation.node_heights[edge.b] - roads.elevation.node_heights[edge.a] : 0;
  let steps = 1;
  if (profile && profile.some(value => Math.abs(value - delta / length) > 1e-9)) {
    const m0 = profile[0] * length, m1 = profile[1] * length;
    const curvature = Math.max(Math.abs(6 * delta - 4 * m0 - 2 * m1), Math.abs(-6 * delta + 2 * m0 + 4 * m1));
    const span = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Linear interpolation error is at most max(|h''|) * step² / 8.
    steps = Math.max(1, Math.ceil(span / 2), Math.ceil(Math.sqrt(curvature / .04) * span / length));
  }
  const fractions = Array.from({ length: steps + 1 }, (_, i) => i / steps);
  const pieces = roads.elevation?.tunnel_profiles?.[edge.id];
  if (pieces) {
    const dx = end[0] - start[0], dy = end[1] - start[1];
    const projection = p => ((p[0] - start[0]) * dx + (p[1] - start[1]) * dy) / (length * length);
    const first = projection(a), last = projection(b);
    if (Math.abs(last - first) > 1e-12) {
      for (const [t] of pieces) {
        const fraction = (t - first) / (last - first);
        if (fraction > 0 && fraction < 1) fractions.push(fraction);
      }
    }
  }
  fractions.sort((a, b) => a - b);
  const point = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const segments = fractions.slice(1).map((t, i) => [point(fractions[i]), point(t)]);
  if (!pieces && !roads.elevation?.road_junctions?.[edge.id]) return segments;
  const radius = (edge.width ?? roads.data?.driving?.widths?.[edge.kind] ?? 10) / 2;
  const nx = -(end[1] - start[1]) / length, ny = (end[0] - start[0]) / length;
  const refined = [];
  const split = (a, b, depth) => {
    const at = (p, side) => surfacePose(roads, edge, { x: p[0] + nx * radius * side,
      y: p[1] + ny * radius * side }, 0).height;
    const inaccurate = [-1, 0, 1].some(side => {
      const za = at(a, side), zb = at(b, side);
      return [.25, .5, .75].some(t => {
        const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        return Math.abs(at(p, side) - za * (1 - t) - zb * t) > .002;
      });
    });
    if (depth < 14 && (Math.hypot(b[0] - a[0], b[1] - a[1]) > 2 || inaccurate)) {
      const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      split(a, middle, depth + 1); split(middle, b, depth + 1);
    } else refined.push([a, b]);
  };
  for (const [a, b] of segments) split(a, b, 0);
  return refined;
}

export function slopeSpeedLimit(maximum, grade) {
  return maximum * (1 - 2 * Math.min(.12, Math.abs(grade)));
}
