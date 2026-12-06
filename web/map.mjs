import { doorSide, peopleOnMap, drawHailBubble, drawCitizen, HAIL_BUBBLE, pedestrianSignal } from "./citizens.mjs?v=pedestrian-network-1";
import { en, zh } from "./i18n.mjs?v=gas-service-1";
import { staticCollisionLines, COLLISION_LINE_WIDTH } from "./collision-lines.mjs?v=gas-forecourts-1";
import { roadWidth } from "./road-width.mjs";
import { closureToken, roadMarkingRanges } from "./road-markings.mjs?v=segment-closures-6";
import { WORLD_SCALE } from "./world-scale.mjs";
import { visualStream } from "./map-stream.mjs?v=camera-chunks-1";
import { SpatialGrid, pointBounds } from "./spatial-grid.mjs";
import { roadLayer, isElevatedRoad, isTunnelRoad } from "./elevation.mjs?v=gas-forecourts-1";

export const TAXI_ICON_MIN_LENGTH = { map: 20, minimap: 20 };
export const MAP_TILE_PIXELS = 256;
export const MAP_TILE_CACHE_LIMIT = 128;
export const TRANSPORT_STYLES = {
  mtr: { color: "#db3346", label: "M", sign: "MTR" },
  taxi: { color: "#d85a45", label: "T", sign: "TAXI" },
  bus: { color: "#3988c2", label: "B", sign: "BUS" },
};
const MAP_LABEL_PRIORITY = { estate: 0, carpark: 1, hotel: 2, block: 3 };
const OVERVIEW_LABEL_PRIORITY = {
  suburb: 0, neighbourhood: 1, quarter: 1,
  "tourism=attraction": 2, "tourism=museum": 2, "shop=mall": 3, "railway=station": 4,
};

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [x, y] = polygon[i], [px, py] = polygon[j];
    if ((y > point[1]) !== (py > point[1])
        && point[0] < (px - x) * (point[1] - y) / (py - y) + x) inside = !inside;
  }
  return inside;
}

function orientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(a, b, point) {
  return Math.abs(orientation(a, b, point)) < 1e-7
    && point[0] >= Math.min(a[0], b[0]) - 1e-7 && point[0] <= Math.max(a[0], b[0]) + 1e-7
    && point[1] >= Math.min(a[1], b[1]) - 1e-7 && point[1] <= Math.max(a[1], b[1]) + 1e-7;
}

function segmentsIntersect(a, b, c, d) {
  const abC = orientation(a, b, c), abD = orientation(a, b, d);
  const cdA = orientation(c, d, a), cdB = orientation(c, d, b);
  return (abC > 0) !== (abD > 0) && (cdA > 0) !== (cdB > 0)
    || onSegment(a, b, c) || onSegment(a, b, d)
    || onSegment(c, d, a) || onSegment(c, d, b);
}

function roadOverlapsPolygon(segment, polygon) {
  if (!polygon || polygon.length < 3) return false;
  if (pointInPolygon(segment[0], polygon) || pointInPolygon(segment[1], polygon)) return true;
  for (let i = 0; i < polygon.length; i++) {
    if (segmentsIntersect(segment[0], segment[1], polygon[i], polygon[(i + 1) % polygon.length])) return true;
  }
  return false;
}

function polygonArea(polygon) {
  return Math.abs(polygon.reduce((area, [x, y], i) => {
    const [nextX, nextY] = polygon[(i + 1) % polygon.length];
    return area + x * nextY - nextX * y;
  }, 0)) / 2;
}

export function roadAreaLabel(edge, segment, labels, lang) {
  const roadName = edge?.[lang === "zh" ? "zh" : "name"] ?? "";
  if (edge?.name !== "Local road") return roadName;
  let match = null, matchArea = Infinity;
  for (const label of labels ?? []) {
    if (!roadOverlapsPolygon(segment, label.polygon)) continue;
    const area = polygonArea(label.polygon);
    if (area > 0 && area < matchArea) { match = label; matchArea = area; }
  }
  return match ? (lang === "zh" ? match.zh : match.name) : roadName;
}

const BUILDING_COLORS = {
  apartments: "#34494f", residential: "#38484a", house: "#4b4b42",
  commercial: "#51473d", retail: "#584438", hotel: "#354e58", office: "#344d56",
  industrial: "#414944", warehouse: "#414944", school: "#534b3a",
  hospital: "#54413f", church: "#59503d", temple: "#59503d", mosque: "#504938",
};
const ROAD_COLORS = {
  motorway: "#536166", motorway_link: "#4e5e62", trunk: "#505f63", trunk_link: "#4c5a5f",
  primary: "#4c5b5e", primary_link: "#49585b", secondary: "#465558", secondary_link: "#445255",
  tertiary: "#425355", tertiary_link: "#405052", residential: "#3d4d4f",
  living_street: "#45544c", unclassified: "#3e5050", service: "#39484a",
};

function buildingColor(shape) {
  const building = shape.building ?? {};
  const type = building.building_type ?? shape.building_type;
  const use = building.building_use ?? shape.building_use;
  return BUILDING_COLORS[type] ?? BUILDING_COLORS[use] ?? "#354649";
}

function drawBusIcon(c, x, y, unit) {
  c.fillStyle = "#ffffff";
  c.beginPath(); c.roundRect(x - 4 * unit, y - 5 * unit, 8 * unit, 10 * unit, 2 * unit); c.fill();
  c.fillStyle = "#3988c2"; c.fillRect(x - 2.8 * unit, y - 3.4 * unit, 5.6 * unit, 3.2 * unit);
  c.fillStyle = "#ffffff"; c.fillRect(x - 2.8 * unit, y + 1.1 * unit, 5.6 * unit, 1.4 * unit);
  c.fillStyle = "#13252b";
  for (const wheel of [-2.4, 2.4]) {
    c.beginPath(); c.arc(x + wheel * unit, y + 4.1 * unit, .65 * unit, 0, Math.PI * 2); c.fill();
  }
}

function drawFuelIcon(c, x, y, unit) {
  c.save();
  c.strokeStyle = "#ffffff"; c.lineWidth = 1.5 * unit; c.lineCap = "round"; c.lineJoin = "round";
  c.beginPath();
  c.rect(x - 2.6 * unit, y - 4 * unit, 4.5 * unit, 8 * unit);
  c.moveTo(x - 1.5 * unit, y - 2.4 * unit); c.lineTo(x + .8 * unit, y - 2.4 * unit);
  c.moveTo(x + 1.9 * unit, y - 2.5 * unit); c.lineTo(x + 3.1 * unit, y - 1.4 * unit);
  c.lineTo(x + 3.1 * unit, y + 1.8 * unit); c.lineTo(x + 2.1 * unit, y + 1.8 * unit);
  c.moveTo(x - 3.2 * unit, y + 4.2 * unit); c.lineTo(x + 2.5 * unit, y + 4.2 * unit);
  c.stroke();
  c.restore();
}

export class MapView {
  constructor(canvas, data, stops, { compact = false, interactive = false } = {}) {
    this.canvas = canvas;
    this.compact = compact;
    this.interactive = interactive;
    this.ctx = canvas.getContext("2d");
    this.data = data;
    this.stream = visualStream(data);
    this.tileCache = new Map();
    this.collisionLines = staticCollisionLines(data);
    this.edges = new Map(data.edges.map(e => [e.id, e]));
    this.stops = stops;
    this.zoom = 1.65;
    this.overview = false;
    this.camera = { x: 0, y: 0 };
    this.backdrop = document.createElement("canvas");
    const seen = new Set();
    this.unique = this.data.edges.filter(e => {
      const key = `${e.way}:${[e.a, e.b].sort().join(":")}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
    this.resize();
    window.addEventListener("resize", () => this.resize());
  }
  spatialIndexes() {
    if (this.indexedRoads !== this.unique) {
      this.indexedRoads = this.unique;
      this.roadIndex = new SpatialGrid(this.unique,
        edge => pointBounds([this.data.nodes[edge.a], this.data.nodes[edge.b]], 24));
    }
    if (this.indexedShapes !== this.data.backdrop) {
      this.indexedShapes = this.data.backdrop;
      if (this.shapeIndex) this.shapeIndex.update(this.data.backdrop);
      else this.shapeIndex = new SpatialGrid(this.data.backdrop, shape => pointBounds(shape.points));
      this.loadedShapeIds = new Set(this.data.backdrop.map(shape => shape.id));
    }
    if (this.data.overview && !this.overviewIndex)
      this.overviewIndex = new SpatialGrid(this.data.overview, shape => pointBounds(shape.points));
    if (this.indexedMapLabels !== this.data.mapLabels) {
      this.indexedMapLabels = this.data.mapLabels;
      this.mapLabelIndex = this.data.mapLabels?.length
        ? new SpatialGrid(this.data.mapLabels, label => pointBounds([label.point])) : null;
    }
    if (this.indexedOverviewLabels !== this.data.overviewLabels) {
      this.indexedOverviewLabels = this.data.overviewLabels;
      this.overviewLabelIndex = this.data.overviewLabels?.length
        ? new SpatialGrid(this.data.overviewLabels, label => pointBounds([label.point])) : null;
    }
    if (this.data.transport && this.indexedTransport !== this.data.transport) {
      this.indexedTransport = this.data.transport;
      const bays = new Map((this.data.taxi_bays ?? []).map(bay => [bay.id, bay]));
      this.transportIndex = new SpatialGrid(this.data.transport.map(item =>
        item.kind === "taxi" && bays.has(item.id) ? { ...item, point: bays.get(item.id).sign_point } : item),
      item => pointBounds([item.point]));
    }
    this.bayIndex ??= new SpatialGrid(this.data.taxi_bays ?? [], bay => pointBounds(bay.polygon), 64);
    this.gasBayIndex ??= new SpatialGrid(this.data.gas_bays ?? [], bay => pointBounds(bay.polygon), 64);
    this.legalDirections ??= this.data.edges.filter(edge => !edge.wrongway);
    this.directionKeys ??= new Set(this.legalDirections.map(edge => `${edge.way}:${edge.a}:${edge.b}`));
    this.directionIndex ??= new SpatialGrid(this.legalDirections,
      edge => pointBounds([this.data.nodes[edge.a], this.data.nodes[edge.b]], 10));
  }
  resize() {
    this.width = this.compact ? this.canvas.clientWidth : innerWidth;
    this.height = this.compact ? this.canvas.clientHeight : innerHeight;
    this.ratio = this.compact ? Math.max(2, devicePixelRatio || 1) : devicePixelRatio || 1;
    this.canvas.width = Math.ceil(this.width * this.ratio);
    this.canvas.height = Math.ceil(this.height * this.ratio);
  }
  buildBackdrop(bounds, s) {
    this.spatialIndexes();
    const [left, top, right, bottom] = bounds;
    this.backdropBounds = bounds;
    this.backdropScale = s;
    this.backdrop.width = Math.ceil((right - left) * s);
    this.backdrop.height = Math.ceil((bottom - top) * s);
    const c = this.backdrop.getContext("2d");
    c.fillStyle = this.backdropColor ?? "#1a2c30";
    c.fillRect(0, 0, this.backdrop.width, this.backdrop.height);
    c.scale(s, s); c.translate(-left, -top);
    c.lineWidth = 0.5;
    const shapes = this.shapeIndex.query(bounds);
    const overview = (this.overviewIndex?.query(bounds) ?? []).filter(shape => !this.loadedShapeIds.has(shape.id));
    for (const shape of [...overview, ...shapes]) {
      if (shape.model_reference) continue;
      if (this.suppressElevatedParks && shape.kind === "park" && Number(shape.layer) > 0) continue;
      c.beginPath();
      shape.points.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y));
      c.closePath();
      c.fillStyle = shape.kind === "park" ? "#28483c" : buildingColor(shape);
      c.strokeStyle = shape.kind === "park" ? "#355743" : "#425356";
      c.fill(); c.stroke();
    }
    c.lineCap = "round"; c.lineJoin = "round";
    const levels = new Map();
    for (const edge of this.roadIndex.query(bounds)) {
      const layer = roadLayer(edge) || (isElevatedRoad(edge) ? 1
        : isTunnelRoad(edge) && edge.tunnel !== "building_passage" ? -1 : 0);
      if (!levels.has(layer)) levels.set(layer, []);
      levels.get(layer).push(edge);
    }
    for (const level of [...levels.keys()].sort((a, b) => a - b)) {
      for (const border of [true, false]) for (const e of levels.get(level)) {
        const a = this.data.nodes[e.a], b = this.data.nodes[e.b];
        c.lineWidth = roadWidth(this.data.driving, e) + (border ? .2 : 0);
        const surface = e.surface === "concrete" ? "#526166"
          : e.surface === "paving_stones" ? "#4b514c" : ROAD_COLORS[e.kind] ?? "#3b504f";
        c.strokeStyle = border ? "#17292d" : level !== 0 ? "#52605b" : surface;
        c.beginPath(); c.moveTo(...a); c.lineTo(...b); c.stroke();
      }
    }
    for (const bay of this.gasBayIndex.query(bounds)) {
      c.beginPath(); bay.polygon.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y));
      c.closePath(); c.fillStyle = "#526166"; c.fill();
    }
    for (const bay of this.bayIndex.query(bounds)) {
      const polygon = bay.polygon;
      c.beginPath(); polygon.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y));
      c.closePath(); c.fillStyle = "#3d4d4f"; c.fill();
      c.beginPath(); c.moveTo(...polygon[0]);
      for (let i = 1; i < polygon.length; i++) c.lineTo(...polygon[i]);
      c.lineWidth = .16; c.strokeStyle = "#e3e7d8"; c.lineCap = "butt"; c.stroke();
      c.save(); c.translate(...bay.point); c.rotate(bay.heading);
      c.fillStyle = "#e3e7d8"; c.font = "bold 1.1px system-ui"; c.textAlign = "center";
      c.fillText("TAXI", 0, .35); c.restore();
    }
    this.drawCollisionLines(c, bounds);
    this.drawRoadDirections(c, bounds);
    const labelled = new Set();
    const occupied = new Set();
    const localLabels = this.roadIndex.query(bounds.map((v, i) => v + (i < 2 ? -80 : 80)))
      .sort((a, b) => b.length - a.length);
    for (const e of localLabels) {
      if (e.length < 36 || e.name === "Local road") continue;
      const a = this.data.nodes[e.a], b = this.data.nodes[e.b], x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
      const cell = `${Math.round(x / 90)},${Math.round(y / 60)}`;
      if (occupied.has(cell) || labelled.has(`${e.way}:${Math.round(x / 220)},${Math.round(y / 220)}`)) continue;
      occupied.add(cell); labelled.add(`${e.way}:${Math.round(x / 220)},${Math.round(y / 220)}`);
      let angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      if (angle > Math.PI / 2 || angle < -Math.PI / 2) angle += Math.PI;
      c.save(); c.translate(x, y); c.rotate(angle);
      c.textAlign = "center"; c.font = "8px system-ui"; c.fillStyle = "#b8c3ae";
      c.strokeStyle = "#344947"; c.lineWidth = 2;
      c.strokeText(e.name, 0, -3); c.fillText(e.name, 0, -3);
      c.font = "7px system-ui"; c.fillStyle = "#9daea1"; c.fillText(e.zh, 0, 6);
      c.restore();
    }
    this.drawMapLabels(c, bounds, s);
  }
  drawMapLabels(c, bounds, scale) {
    const zoom = scale / this.ratio;
    if ((this.compact && !this.interactive) || (this.labelZoom ?? zoom) <= .9 || !this.mapLabelIndex) return;
    const labels = this.mapLabelIndex.query(bounds)
      .filter(label => label.kind !== "block" || zoom >= 1.45)
      .sort((a, b) => MAP_LABEL_PRIORITY[a.kind] - MAP_LABEL_PRIORITY[b.kind]);
    const occupied = new Set();
    for (const label of labels) {
      const text = this.lang === "zh" ? label.zh : label.name;
      if (!text) continue;
      c.font = `${label.kind === "block" ? 7 : 9}px system-ui`;
      const [x, y] = label.point, width = c.measureText(text).width;
      const left = Math.floor((x - width / 2) / 36), right = Math.floor((x + width / 2) / 36);
      const top = Math.floor((y - 8) / 22), bottom = Math.floor((y + 8) / 22);
      const cells = [];
      for (let cx = left; cx <= right; cx++) for (let cy = top; cy <= bottom; cy++) cells.push(`${cx}:${cy}`);
      if (cells.some(cell => occupied.has(cell))) continue;
      cells.forEach(cell => occupied.add(cell));
      c.textAlign = "center"; c.fillStyle = "#e1ece2";
      c.strokeStyle = "#15282b"; c.lineWidth = 2;
      c.strokeText(text, x, y); c.fillText(text, x, y);
    }
  }
  drawOverviewLabels(c, bounds, zoom) {
    if (zoom > .9 || !this.overviewLabelIndex) return;
    const labels = this.overviewLabelIndex.query(bounds)
      .filter(({ point: [x, y] }) => x >= bounds[0] && x <= bounds[2] && y >= bounds[1] && y <= bounds[3])
      .sort((a, b) => OVERVIEW_LABEL_PRIORITY[a.kind ?? a.category] - OVERVIEW_LABEL_PRIORITY[b.kind ?? b.category]
        || a.id.localeCompare(b.id));
    const occupied = [];
    c.save();
    c.textAlign = "center"; c.textBaseline = "middle";
    for (const label of labels) {
      const text = this.lang === "zh" ? label.zh : label.name;
      if (!text) continue;
      const district = label.kind != null;
      c.font = `${district ? "bold " : ""}${(district ? 12 : 10) / zoom}px system-ui`;
      const [x, y] = label.point, halfWidth = c.measureText(text).width / 2 + 5 / zoom;
      const halfHeight = (district ? 10 : 9) / zoom;
      const box = [x - halfWidth, y - halfHeight, x + halfWidth, y + halfHeight];
      if (occupied.some(other => box[0] < other[2] && box[2] > other[0]
          && box[1] < other[3] && box[3] > other[1])) continue;
      occupied.push(box);
      c.fillStyle = district ? "#f5d992" : "#e1ece2";
      c.strokeStyle = "#15282b"; c.lineWidth = 3 / zoom;
      c.strokeText(text, x, y); c.fillText(text, x, y);
    }
    c.restore();
  }
  roadPath(c, e) {
    c.moveTo(...this.data.nodes[e.a]); c.lineTo(...this.data.nodes[e.b]);
  }
  drawCollisionLines(c, bounds) {
    // Collider boundaries remain active for physics but are not drawn.
  }
  drawTransport(c, bounds, zoom) {
    if (!this.transportIndex) return;
    c.save();
    const occupied = new Set();
    const [left, top, right, bottom] = bounds;
    const features = this.transportIndex.query(bounds)
      .filter(({ point: [x, y] }) => x >= left && x <= right && y >= top && y <= bottom)
      .sort((a, b) => ["mtr", "taxi", "bus"].indexOf(a.kind) - ["mtr", "taxi", "bus"].indexOf(b.kind));
    for (const feature of features) {
      const style = TRANSPORT_STYLES[feature.kind];
      if (!style) continue;
      const [x, y] = feature.point, key = `${Math.floor(x * zoom / 22)}:${Math.floor(y * zoom / 22)}`;
      if (occupied.has(key)) continue;
      occupied.add(key);
      c.fillStyle = style.color;
      c.strokeStyle = "#13252b";
      c.lineWidth = 2 / zoom;
      c.beginPath(); c.arc(x, y, 7 / zoom, 0, Math.PI * 2); c.fill(); c.stroke();
      if (feature.kind === "bus") drawBusIcon(c, x, y, 1 / zoom);
      else {
        c.fillStyle = "#ffffff";
        c.font = `bold ${9 / zoom}px system-ui`;
        c.textAlign = "center"; c.textBaseline = "middle";
        c.fillText(style.label, x, y);
      }
    }
    c.restore();
  }
  *directionArrows(bounds) {
    this.legalDirections ??= this.data.edges.filter(edge => !edge.wrongway);
    this.directionKeys ??= new Set(this.legalDirections.map(edge => `${edge.way}:${edge.a}:${edge.b}`));
    const legal = this.legalDirections, directions = this.directionKeys;
    if (bounds && !this.directionIndex) this.directionIndex = new SpatialGrid(legal,
      edge => pointBounds([this.data.nodes[edge.a], this.data.nodes[edge.b]], 10));
    for (const edge of bounds ? this.directionIndex.query(bounds) : legal) {
      if (edge.length < 16) continue;
      const a = this.data.nodes[edge.a], b = this.data.nodes[edge.b];
      const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const offset = directions.has(`${edge.way}:${edge.b}:${edge.a}`)
        ? roadWidth(this.data.driving, edge) / 4 : 0;
      const count = Math.max(1, Math.floor(edge.length / 55));
      for (let i = 0; i < count; i++) {
        const t = (i + 0.5) / count;
        const halfLength = WORLD_SCALE.arrowLength / (2 * edge.length);
        if (!roadMarkingRanges(this.data, edge).some(([first, last]) =>
          t - halfLength >= first && t + halfLength <= last)) continue;
        yield { x: a[0] + (b[0] - a[0]) * t + Math.sin(angle) * offset,
          y: a[1] + (b[1] - a[1]) * t - Math.cos(angle) * offset, angle };
      }
    }
  }
  drawRoadDirections(c, bounds) {
    c.save(); c.strokeStyle = "#c2d0bf"; c.lineWidth = WORLD_SCALE.markingWidth;
    for (const { x, y, angle } of this.directionArrows(bounds)) {
      c.save(); c.translate(x, y); c.rotate(angle);
      const tip = WORLD_SCALE.arrowLength / 2, halfWidth = WORLD_SCALE.arrowWidth / 2;
      c.beginPath(); c.moveTo(-tip, 0); c.lineTo(tip, 0);
      c.moveTo(0, -halfWidth); c.lineTo(tip, 0); c.lineTo(0, halfWidth); c.stroke();
      c.restore();
    }
    c.restore();
  }
  drawTiles(c, bounds, zoom) {
    const revision = `${this.stream?.revision ?? 0}:${this.lang ?? "en"}:${zoom <= .9}`;
    const rasterScale = 2 ** (Math.round(Math.log2(zoom * this.ratio) * 2) / 2);
    const span = MAP_TILE_PIXELS / rasterScale, gutter = 2 / rasterScale;
    const scales = [...new Set([...this.tileCache.keys()].map(key => Number(key.split(":")[0])))];
    const fallback = scales.filter(scale => scale !== rasterScale)
      .sort((a, b) => Math.abs(Math.log2(a / rasterScale)) - Math.abs(Math.log2(b / rasterScale)))[0];
    if (fallback) {
      const fallbackSpan = MAP_TILE_PIXELS / fallback;
      for (const [key, tile] of this.tileCache) {
        const [scale, x, y] = key.split(":").map(Number);
        if (scale !== fallback || (x + 1) * fallbackSpan < bounds[0] || x * fallbackSpan > bounds[2]
            || (y + 1) * fallbackSpan < bounds[1] || y * fallbackSpan > bounds[3]) continue;
        c.drawImage(tile.canvas, 2, 2, MAP_TILE_PIXELS, MAP_TILE_PIXELS,
          x * fallbackSpan, y * fallbackSpan, fallbackSpan, fallbackSpan);
      }
    }
    let budget = 2;
    const tiles = [];
    for (let x = Math.floor(bounds[0] / span); x <= Math.floor(bounds[2] / span); x++)
      for (let y = Math.floor(bounds[1] / span); y <= Math.floor(bounds[3] / span); y++)
        tiles.push({ x, y });
    const cx = (bounds[0] + bounds[2]) / 2, cy = (bounds[1] + bounds[3]) / 2;
    tiles.sort((a, b) => Math.hypot((a.x + .5) * span - cx, (a.y + .5) * span - cy)
      - Math.hypot((b.x + .5) * span - cx, (b.y + .5) * span - cy));
    this.spatialIndexes();
    for (const { x, y } of tiles) {
      const key = `${rasterScale}:${x}:${y}`;
      let tile = this.tileCache.get(key);
      if ((!tile || tile.revision !== revision) && budget > 0) {
        const painter = Object.create(this);
        painter.backdrop = document.createElement("canvas");
        painter.labelZoom = zoom;
        painter.buildBackdrop([x * span - gutter, y * span - gutter,
          (x + 1) * span + gutter, (y + 1) * span + gutter], rasterScale);
        tile = { canvas: painter.backdrop, revision };
        this.tileCache.set(key, tile); budget--;
      }
      if (tile) {
        this.tileCache.delete(key); this.tileCache.set(key, tile);
        c.drawImage(tile.canvas, 2, 2, MAP_TILE_PIXELS, MAP_TILE_PIXELS, x * span, y * span, span, span);
      }
    }
    while (this.tileCache.size > MAP_TILE_CACHE_LIMIT) this.tileCache.delete(this.tileCache.keys().next().value);
    this.backdropBounds = bounds;
    this.backdropScale = zoom * this.ratio;
  }
  activeRoadOverlays(state) {
    const key = JSON.stringify([state.closed, state.traffic]);
    if (this.overlayRoadKey !== key || this.overlayRoadSource !== this.unique) {
      const closed = new Set(state.closed);
      this.overlayRoads = this.unique.filter(edge => closureToken(edge, closed) !== null || state.traffic[edge.way]);
      this.overlayRoadKey = key;
      this.overlayRoadSource = this.unique;
    }
    return this.overlayRoads;
  }
  render(car, state, lang, approach, previewExit = null) {
    this.lang = lang;
    const ratio = this.compact ? Math.max(2, devicePixelRatio || 1) : devicePixelRatio || 1;
    if (this.ratio !== ratio) this.resize();
    const c = this.ctx, w = this.width, h = this.height;
    const [left, top, right, bottom] = this.data.bounds;
    const zoom = this.overview ? Math.min((w - 25) / (right - left), (h - 180) / (bottom - top)) : this.zoom;
    const target = this.interactive ? this.camera
      : this.overview ? { x: (left + right) / 2, y: (top + bottom) / 2 } : car;
    this.camera.x += (target.x - this.camera.x) * 0.12;
    this.camera.y += (target.y - this.camera.y) * 0.12;
    const cx = w / 2;
    const cy = this.compact ? h / 2 : this.overview ? h * 0.5 : h * 0.61;
    if (this.compact) {
      this.camera.x = target.x;
      this.camera.y = target.y;
    }
    c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    c.fillStyle = "#15262c"; c.fillRect(0, 0, w, h);
    c.translate(cx, cy); c.scale(zoom, zoom); c.translate(-this.camera.x, -this.camera.y);
    const visibleLeft = Math.max(left, this.camera.x - cx / zoom);
    const visibleTop = Math.max(top, this.camera.y - cy / zoom);
    const visibleRight = Math.min(right, this.camera.x + (w - cx) / zoom);
    const visibleBottom = Math.min(bottom, this.camera.y + (h - cy) / zoom);
    if (this.stream && zoom >= .5) {
      this.stream.interest(this.interactive ? "popup" : this.compact ? "minimap" : "map",
        [visibleLeft - 48, visibleTop - 48, visibleRight + 48, visibleBottom + 48]);
    }
    if (visibleRight > visibleLeft && visibleBottom > visibleTop) {
      this.drawTiles(c, [visibleLeft, visibleTop, visibleRight, visibleBottom], zoom);
      this.drawOverviewLabels(c, [visibleLeft, visibleTop, visibleRight, visibleBottom], zoom);
      this.drawTransport(c, [visibleLeft, visibleTop, visibleRight, visibleBottom], zoom);
    }
    c.lineWidth = 1 / zoom; c.strokeStyle = "#f5c65a55"; c.setLineDash([6 / zoom, 5 / zoom]);
    c.strokeRect(left, top, right - left, bottom - top); c.setLineDash([]);
    if (state) {
      const closed = new Set(state.closed);
      c.lineCap = "round";
      for (const e of this.activeRoadOverlays(state)) {
        if (closureToken(e, closed) !== null) {
          const a = this.data.nodes[e.a], b = this.data.nodes[e.b];
          const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
          if (!length) continue;
          const width = roadWidth(this.data.driving, e), halfWidth = width / 2;
          const ranges = roadMarkingRanges(this.data, e);
          c.save(); c.lineCap = "butt"; c.lineWidth = width;
          c.beginPath();
          for (const [first, last] of ranges) {
            c.moveTo(a[0] + dx * first, a[1] + dy * first);
            c.lineTo(a[0] + dx * last, a[1] + dy * last);
          }
          c.strokeStyle = "#1a1d1b"; c.stroke();
          c.translate(...a); c.rotate(Math.atan2(dy, dx));
          c.beginPath();
          for (const [first, last] of ranges) c.rect(length * first, -halfWidth, length * (last - first), width);
          c.clip();
          c.strokeStyle = "#edc653"; c.lineWidth = 1.5 / Math.SQRT2; c.beginPath();
          const extent = halfWidth + 2;
          for (let distance = -extent; distance < length + extent; distance += 3) {
            c.moveTo(distance - extent, -extent);
            c.lineTo(distance + extent, extent);
          }
          c.stroke();
          c.restore();
          continue;
        }
        const a = this.data.nodes[e.a], b = this.data.nodes[e.b];
        const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
        if (!length) continue;
        const width = roadWidth(this.data.driving, e), halfWidth = width / 2;
        const ranges = roadMarkingRanges(this.data, e);
        if (!ranges.length) continue;
        c.save(); c.lineCap = "butt";
        c.strokeStyle = "#ff975e"; c.globalAlpha = .12; c.lineWidth = width;
        c.beginPath();
        for (const [first, last] of ranges) {
          c.moveTo(a[0] + dx * first, a[1] + dy * first);
          c.lineTo(a[0] + dx * last, a[1] + dy * last);
        }
        c.stroke();
        if (width * zoom >= 3) {
          c.translate(...a); c.rotate(Math.atan2(dy, dx));
          c.beginPath();
          for (const [first, last] of ranges) c.rect(length * first, -halfWidth, length * (last - first), width);
          c.clip();
          c.globalAlpha = .18; c.lineWidth = 1 / zoom; c.beginPath();
          for (let distance = -width; distance < length; distance += Math.max(4, 8 / zoom)) {
            c.moveTo(distance, -halfWidth); c.lineTo(distance + width, halfWidth);
          }
          c.stroke();
          c.globalAlpha = .85; c.lineWidth = 1.5 / zoom; c.beginPath();
          const size = Math.min(halfWidth, length / 2);
          for (let distance = Math.min(10 / zoom, length / 2); distance < length; distance += 20 / zoom) {
            c.moveTo(distance - size, -halfWidth); c.lineTo(distance, 0);
            c.lineTo(distance - size, halfWidth);
          }
          c.stroke();
        }
        c.restore();
      }
      if (state.route) {
        c.lineWidth = 5 / zoom; c.strokeStyle = "#f5c65a22"; c.beginPath();
        for (const id of state.route) this.roadPath(c, this.edges.get(id));
        c.stroke(); c.lineWidth = 2.5 / zoom; c.strokeStyle = state.phase === "pickup" ? "#92d7b6" : "#f5c65a"; c.stroke();
      }
      if (state.selected_exit && state.selected_junction && car.edge === state.edge) {
        const node = this.data.nodes[state.selected_junction];
        const current = this.edges.get(car.edge);
        if (current.a !== state.selected_junction && Math.hypot(car.x - node[0], car.y - node[1]) <= 61.5) {
          const path = approach?.exits.find(exit => exit.edge.id === state.selected_exit)?.path;
          this.highlightExit(c, this.edges.get(state.selected_exit), "#55e9ff", zoom, path);
        }
      }
      const preview = approach?.exits.find(exit => exit.edge.id === previewExit);
      if (preview) this.highlightExit(c, preview.edge, "#55e9ff", zoom, preview.path);
      for (const stop of this.stops) {
        const active = state.phase === "pickup" ? stop.id === state.pickup : state.phase === "onboard" ? stop.id === state.destination : false;
        const fuelStation = stop.kind === "fuel" || stop.id.startsWith("fuel-");
        if (!active && stop.id !== "depot" && !fuelStation) continue;
        if (fuelStation) {
          const [x, y] = stop.point;
          c.save();
          c.fillStyle = "#d88735"; c.strokeStyle = "#13252b"; c.lineWidth = 2 / zoom;
          c.beginPath(); c.arc(x, y, 7 / zoom, 0, Math.PI * 2); c.fill(); c.stroke();
          drawFuelIcon(c, x, y, 1 / zoom);
          c.restore();
          continue;
        }
        const point = active ? (state.phase === "pickup" ? state.pickup_point : state.destination_point) : null;
        const [x, y] = point || stop.point, color = stop.id === "depot" ? "#85bada" : state.phase === "pickup" ? "#92d7b6" : "#f5c65a";
        c.fillStyle = color + "20"; c.beginPath(); c.arc(x, y, 18 / zoom, 0, Math.PI * 2); c.fill();
        c.fillStyle = color; c.strokeStyle = "#13252b"; c.lineWidth = 3 / zoom;
        c.beginPath(); c.arc(x, y, 7 / zoom, 0, Math.PI * 2); c.fill(); c.stroke();
        c.font = `${11 / zoom}px system-ui`; c.textAlign = "center"; c.fillStyle = "#e1ece2";
        c.strokeStyle = "#15282b"; c.lineWidth = 4 / zoom;
        const label = (active && state.phase === "onboard"
          && state[lang === "zh" ? "destination_zh" : "destination_name"])
          || (lang === "zh" ? stop.zh : stop.name);
        c.strokeText(label, x, y - 28 / zoom); c.fillText(label, x, y - 28 / zoom);
      }
    }
    for (const taxi of state?.taxi_queue_taxis ?? []) {
      c.save(); c.translate(...taxi.point); c.rotate(taxi.heading);
      const length = this.data.driving.taxi_length ?? 4.7, width = this.data.driving.taxi_width ?? 1.7;
      c.fillStyle = "#bb343a"; c.strokeStyle = "#f4e3d1"; c.lineWidth = .15;
      c.beginPath(); c.roundRect(-length / 2, -width / 2, length, width, .35); c.fill(); c.stroke();
      c.fillStyle = "#dbe6dd"; c.fillRect(-length * .25, -width * .38, length * .5, width * .76);
      c.restore();
    }
    for (const crossing of state?.pedestrian_crossings ?? []) {
      c.save();
      c.strokeStyle = "#ece6d0"; c.lineWidth = 2.2; c.setLineDash([.45, .8]);
      c.beginPath(); c.moveTo(...crossing.points[0]); c.lineTo(...crossing.points[1]); c.stroke();
      if (crossing.signalized) {
        c.fillStyle = pedestrianSignal(crossing, state.elapsed) ? "#5fd19b" : "#e9655f";
        for (const point of crossing.points) {
          c.beginPath(); c.arc(...point, .4, 0, Math.PI * 2); c.fill();
        }
      }
      c.restore();
    }
    for (const person of peopleOnMap(state ?? {}, car)) {
      const [x, y] = person.point;
      const opacity = person.id === "customer" || person.boarding ? 1
        : Math.max(0, Math.min(1, (320 - Math.hypot(x - car.x, y - car.y)) / 60));
      if (!opacity) continue;
      c.save(); c.globalAlpha *= opacity;
      // Body is ~2 m at true scale; the hail ring stays screen-sized so hails remain easy to spot.
      const size = Math.max(0.5, 0.8 / zoom) * (person.scale ?? 1);
      if (person.hailing) {
        c.strokeStyle = "#ffac6e"; c.lineWidth = 1.5 / zoom;
        c.beginPath(); c.arc(x, y, 7 / zoom, 0, Math.PI * 2); c.stroke();
      }
      c.save(); c.translate(x, y); c.scale(size, size);
      drawCitizen(c, person, state?.elapsed ?? 0);
      c.restore();
      if (person.hailing && person.id !== "customer" && !person.boarding && !this.compact && !this.overview) {
        c.save();
        const scale = 24 / HAIL_BUBBLE.canvasWidth / zoom;
        const tipX = HAIL_BUBBLE.x + HAIL_BUBBLE.width / 2,
          tipY = HAIL_BUBBLE.y + HAIL_BUBBLE.height + HAIL_BUBBLE.tailHeight;
        c.translate(x - tipX * scale, y - 5 / zoom - tipY * scale);
        c.scale(scale, scale);
        drawHailBubble(c, (lang === "zh" ? zh : en).hailTaxi);
        c.restore();
      }
      c.restore();
    }
    c.save(); c.translate(car.x, car.y); c.rotate(car.heading);
    const body = this.data.driving;
    const minLength = this.compact && !this.interactive
      ? TAXI_ICON_MIN_LENGTH.minimap : TAXI_ICON_MIN_LENGTH.map;
    const iconScale = Math.max(1, minLength / (body.taxi_length ? body.taxi_length * 26 / 27 * zoom : 26));
    c.scale(iconScale, iconScale);
    if (body.taxi_length) c.scale(body.taxi_length / 27, body.taxi_width / 13);
    const s = body.taxi_length ? 1 : 1 / zoom;
    c.fillStyle = "#f5c65a1f";
    c.beginPath(); c.arc(0, 0, 22 * s, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#060d1490"; c.fillRect(-11 * s, -4 * s, 26 * s, 12 * s);
    c.fillStyle = "#f7cc65"; c.strokeStyle = "#fff0ba"; c.lineWidth = s;
    c.beginPath(); c.roundRect(-13 * s, -6 * s, 26 * s, 12 * s, 3 * s); c.fill(); c.stroke();
    c.fillStyle = "#253e42"; c.fillRect(-5 * s, -5 * s, 10 * s, 10 * s);
    c.fillStyle = "#e4e8d6"; c.fillRect(-2 * s, -3 * s, 4 * s, 6 * s);
    c.fillStyle = "#ffffbd"; c.fillRect(10 * s, -5 * s, 2 * s, 2 * s); c.fillRect(10 * s, 3 * s, 2 * s, 2 * s);
    if (state?.boarding) {
      const side = doorSide(state, car);
      c.strokeStyle = "#fff0ba"; c.lineWidth = 1.5 * s;
      c.beginPath(); c.moveTo(-5 * s, 6 * s * side); c.lineTo(-8 * s, 13 * s * side); c.stroke();
    }
    c.restore();
    c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    const nx = this.compact ? w - 15 : w - 35;
    const ny = this.compact ? 30 : h - (matchMedia("(pointer:coarse)").matches ? 240 : 210);
    c.fillStyle = "#c2d0bf"; c.font = "10px system-ui"; c.textAlign = "center"; c.fillText("N", nx, ny - 15);
    c.beginPath(); c.moveTo(nx, ny - 7); c.lineTo(nx - 4, ny + 7); c.lineTo(nx + 4, ny + 7); c.closePath(); c.fill();
  }
  highlightExit(c, edge, color, zoom, path) {
    const start = path?.start;
    c.strokeStyle = color; c.lineWidth = 4 / zoom;
    c.beginPath();
    if (start) c.moveTo(start.x, start.y);
    else c.moveTo(...this.data.nodes[edge.a]);
    for (const segment of path?.edges ?? [edge]) c.lineTo(...this.data.nodes[segment.b]);
    c.stroke();
  }
}
