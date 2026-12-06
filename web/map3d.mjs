import * as THREE from "./vendor/three/three.module.min.js";
import { MapView, TRANSPORT_STYLES, roadAreaLabel } from "./map.mjs?v=smooth-loading-2";
import { doorSide, peopleOnMap, drawHailBubble, HAIL_BUBBLE, citizenHitLean, pedestrianSignal } from "./citizens.mjs?v=pedestrian-network-1";
import { en, zh } from "./i18n.mjs?v=gas-service-1";
import polygonClipping from "./vendor/polygon-clipping/polygon-clipping.mjs";
import { surfacePose, surfaceSegments, terrainHeight, roadLayer, isElevatedRoad, isGroundRoad, isTunnelRoad }
  from "./elevation.mjs?v=gas-forecourts-1";
import { staticCollisionLines, COLLISION_LINE_WIDTH, capsuleIntervals, rectangleInterval, subtractIntervals }
  from "./collision-lines.mjs?v=gas-forecourts-1";
import { roadWidth } from "./road-width.mjs";
import { closureBarriers, closureToken, roadMarkingRanges, segmentKey } from "./road-markings.mjs?v=segment-closures-6";
import { WORLD_SCALE } from "./world-scale.mjs";
import { mergeStraightSegments, straightJoin } from "./straight-lines.mjs";
import { project } from "./physics.mjs?v=gas-forecourts-1";
import { visualStream } from "./map-stream.mjs?v=camera-chunks-1";
import { decodeRoadGeometry } from "./road-geometry-cache.mjs?v=road-cache-1";
import { SpatialGrid, pointBounds } from "./spatial-grid.mjs";
import { facilityTexture, appendFacilityFacade } from "./facility-facades.mjs";
import { advertTexture, advertStyle, advertSize, advertProjects, appendAdvertSign }
  from "./advertisement-signs.mjs?v=advert-face-wear-1";

const CHASE_PITCH = Math.atan2(.52, .9);
const MIN_CHASE_PITCH = Math.PI / 10;
const MAX_CHASE_PITCH = Math.PI * .4;
const MIN_CHASE_GRADE = Math.tan(MIN_CHASE_PITCH);
const DEFAULT_CHASE_DISTANCE = 48 * 5 / 7;
const TUNNEL_APPROACH_LENGTH = 30;
const SKID_LIFETIME = 60;
const SKID_FADE_TIME = 1.5;
const SKID_INITIAL_CAPACITY = 256;
const RAIN_RADIUS = 150;
const RAIN_TILE_SIZE = 32;
const RAIN_DETAIL_RADIUS = 50;
const RAIN_NEAR_DROPS = 24;
const RAIN_FAR_DROPS = 4;
const RAIN_MAX_DROPS = 4096;
const RAIN_GRAVITY = 9.81;
const RAIN_TERMINAL_SPEED = 32;
const RAIN_RIPPLE_COUNT = 32;
const RAIN_RIPPLE_SEGMENTS = 16;
const RAIN_RIPPLE_DIRECTIONS = Array.from({ length: RAIN_RIPPLE_SEGMENTS }, (_, segment) => {
  const angle = segment * Math.PI * 2 / RAIN_RIPPLE_SEGMENTS;
  return [Math.cos(angle), Math.sin(angle)];
});
const RAIN_RIPPLE_INTERVAL = .12;
const RAIN_RIPPLE_LIFETIME = 1.05;
const RAIN_RIPPLE_EXPANSION = .65;
const SIDEWALK_COLOR = "#687873";
const BUILDING_TINTS = {
  apartments: "#a9c2c2", residential: "#b9ad96", house: "#c5ad8f",
  commercial: "#c7a77e", retail: "#d0a16c", hotel: "#93bdc1", office: "#91b5bd",
  industrial: "#a0a9a2", warehouse: "#a0a9a2", school: "#c6bb98",
  hospital: "#c9a7a1", church: "#d1ba86", temple: "#d1ba86", mosque: "#c8b27f",
};
const ROAD_TINTS = {
  motorway: "#35444a", motorway_link: "#344349", trunk: "#34454b", trunk_link: "#34434a",
  primary: "#36464b", primary_link: "#35444a", secondary: "#34454a", secondary_link: "#34444a",
  tertiary: "#334347", tertiary_link: "#334247", residential: "#303e40",
  living_street: "#39463e", unclassified: "#313f3f", service: "#2d393b",
};
// Keep surface ownership aligned with elevation.py's road_priority.
const ROAD_PRIORITY = ["motorway", "trunk", "primary", "secondary", "tertiary",
  "unclassified", "residential", "service"];
function roadPriority(edge) {
  const kind = edge.kind.replace(/_link$/, ""), rank = ROAD_PRIORITY.indexOf(kind);
  return (rank < 0 ? ROAD_PRIORITY.length : rank) * 2 + Number(edge.kind.endsWith("_link"));
}
// Confirmed location from the supplied street image; dimensions use mapped road widths.
const VERIFIED_YELLOW_BOXES = [
  { road: "Argyle Street", crossing: "Nathan Road", nodes: ["1151084860", "308473424"] },
];

function hasTunnelShell(edge) {
  return isTunnelRoad(edge) && !(edge.tunnel === "building_passage" && Number(edge.layer || 0) >= 0);
}

function isGarageShell(edge) {
  return edge?.kind === "service" && edge.restricted && hasTunnelShell(edge);
}

function isSurfaceRoad(edge) {
  return isGroundRoad(edge) || (!isElevatedRoad(edge) && edge.tunnel === "building_passage" && Number(edge.layer || 0) === 0);
}

function roadFootprint(view, edge) {
  const a = view.nodes[edge.a], b = view.nodes[edge.b];
  const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
  if (!length) return null;
  const radius = roadWidth(view.data.driving, edge) / 2 + .05;
  const nx = -dy / length * radius, ny = dx / length * radius;
  const ex = dx / length * radius, ey = dy / length * radius;
  const points = [[a[0] - ex - nx, a[1] - ey - ny], [a[0] - ex + nx, a[1] - ey + ny],
    [b[0] + ex + nx, b[1] + ey + ny], [b[0] + ex - nx, b[1] + ey - ny]];
  return [...points, points[0]];
}

function* clipBuildingModel(geometry, clearances) {
  // Source meshes need not be closed solids, so retain their surviving faces without inventing caps.
  const positions = geometry.getAttribute("position"), normals = geometry.getAttribute("normal");
  const cuts = clearances.map(clearance => {
    const { ring, low, high } = clearance;
    return { ...clearance, planes: [
      point => point[1] - low,
      point => high - point[1],
      ...ring.slice(1).map((end, index) => {
        const start = ring[index], dx = end[0] - start[0], dy = end[1] - start[1];
        return point => (dy * (point[0] - start[0]) - dx * (point[2] - start[1])) / Math.hypot(dx, dy);
      }),
    ] };
  });
  const index = new SpatialGrid(cuts, cut => cut.bounds, 32);
  const clippedPositions = [], clippedNormals = [];
  for (let i = 0; i < positions.count; i += 3) {
    if (i && i % 768 === 0) yield;
    let polygons = [[0, 1, 2].map(j => ({
      point: [positions.getX(i + j), positions.getY(i + j), positions.getZ(i + j)],
      normal: [normals.getX(i + j), normals.getY(i + j), normals.getZ(i + j)],
    }))];
    const triangleBounds = pointBounds(polygons[0].map(({ point }) => [point[0], point[2]]));
    for (const { planes, exactLow, exactHigh, bounds } of index.query(triangleBounds)) {
      const remaining = [];
      for (const polygon of polygons) {
        if (polygon.every(({ point }) => point[0] < bounds[0])
            || polygon.every(({ point }) => point[0] > bounds[2])
            || polygon.every(({ point }) => point[2] < bounds[1])
            || polygon.every(({ point }) => point[2] > bounds[3])
            || polygon.every(({ point }) => point[1] < exactLow)
            || polygon.every(({ point }) => point[1] > exactHigh)) {
          remaining.push(polygon);
          continue;
        }
        let inside = polygon;
        for (const plane of planes) {
          if (!inside.length) break;
          const distances = inside.map(vertex => plane(vertex.point));
          if (distances.every(distance => distance >= -1e-8)) continue;
          if (distances.every(distance => distance <= 1e-8)) {
            remaining.push(inside); inside = []; break;
          }
          const positive = [], negative = [];
          for (let j = 0; j < inside.length; j++) {
            const current = inside[j], previous = inside[(j + inside.length - 1) % inside.length];
            const distance = distances[j], previousDistance = distances[(j + inside.length - 1) % inside.length];
            if ((distance > 0 && previousDistance < 0) || (distance < 0 && previousDistance > 0)) {
              const t = previousDistance / (previousDistance - distance);
              const interpolate = key => previous[key].map((value, k) => value + (current[key][k] - value) * t);
              const crossing = { point: interpolate("point"), normal: interpolate("normal") };
              positive.push(crossing); negative.push(crossing);
            }
            if (distance >= 0) positive.push(current);
            if (distance <= 0) negative.push(current);
          }
          if (negative.length >= 3) remaining.push(negative);
          inside = positive.length >= 3 ? positive : [];
        }
      }
      polygons = remaining;
    }
    for (const polygon of polygons) for (let j = 1; j + 1 < polygon.length; j++) {
      for (const vertex of [polygon[0], polygon[j], polygon[j + 1]]) {
        clippedPositions.push(...vertex.point);
        clippedNormals.push(...vertex.normal);
      }
    }
  }
  const result = new THREE.BufferGeometry();
  result.setAttribute("position", new THREE.Float32BufferAttribute(clippedPositions, 3));
  result.setAttribute("normal", new THREE.Float32BufferAttribute(clippedNormals, 3));
  return result;
}

function elevatedParkBottom(view, park) {
  const points = park.points;
  let surface = Math.max(...points.map(([x, y]) => terrainHeight(view.elevation, x, y)));
  if (!view.groundMap.roadIndex) {
    view.groundMap.spatialIndexes?.();
  }
  for (const edge of view.groundMap.roadIndex?.query(pointBounds(points)) ?? []) {
    if (isElevatedRoad(edge) || hasTunnelShell(edge)) continue;
    const road = roadFootprint(view, edge);
    if (!road) continue;
    for (const polygon of polygonClipping.intersection([points], [road]))
      for (const ring of polygon) for (const [x, y] of ring)
        surface = Math.max(surface, surfacePose(view, edge, { x, y }, 0).height);
  }
  return surface + 5.2;
}

function pointInFootprint(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [x, y] = polygon[i], [px, py] = polygon[j];
    if ((y > point[1]) !== (py > point[1])
        && point[0] < (px - x) * (point[1] - y) / (py - y) + x) inside = !inside;
  }
  return inside;
}

function cameraInsideBuilding(view, car) {
  if (!view.data?.backdrop) return false;
  const candidates = view.rippleBlockedFootprintIndex?.query([car.x, car.y, car.x, car.y]) ?? view.data.backdrop;
  return candidates.some(shape => shape.kind === "building"
    && shape.points?.length >= 3
    && pointInFootprint([car.x, car.y], shape.points));
}

function canopyRainCeiling(view, points) {
  let height = Math.max(...points.map(([x, z]) => terrainHeight(view.elevation, x, z))) + 2.8;
  if (!view.groundMap.roadIndex) {
    view.groundMap.spatialIndexes?.();
  }
  for (const edge of view.groundMap.roadIndex?.query(pointBounds(points, 12)) ?? []) {
    if (hasTunnelShell(edge)) continue;
    const a = view.nodes[edge.a], b = view.nodes[edge.b];
    const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz);
    if (!length) continue;
    const radius = roadWidth(view.data.driving, edge) / 2 + COLLISION_LINE_WIDTH / 2;
    const raise = (x, z) => {
      height = Math.max(height, surfacePose(view, edge, { x, y: z }, 0).height + 5.2);
    };
    for (const [x, z] of points)
      if (project({ x, y: z }, a, b).distance <= radius) raise(x, z);
    const count = Math.ceil(length / 2);
    for (let i = 0; i <= count; i++) {
      const x = a[0] + dx * i / count, z = a[1] + dz * i / count;
      for (const side of [-1, -.5, 0, .5, 1]) {
        const px = x - dz / length * radius * side, pz = z + dx / length * radius * side;
        if (pointInFootprint([px, pz], points)) raise(px, pz);
      }
    }
  }
  return height + 1.8;
}

function rippleIntersectsFootprint(point, radius, polygon) {
  if (pointInFootprint(point, polygon)) return true;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 0
        && project({ x: point[0], y: point[1] }, a, b).distance <= radius) return true;
  }
  return false;
}

function rainRandom(tile) {
  tile.seed = (Math.imul(tile.seed, 1664525) + 1013904223) >>> 0;
  return tile.seed / 4294967296;
}

function roadTint(edge) {
  if (edge.surface === "concrete") return new THREE.Color("#3b484b");
  if (edge.surface === "paving_stones") return new THREE.Color("#403b35");
  return new THREE.Color(ROAD_TINTS[edge.kind] ?? "#303d40");
}

function taxiBayEdge(view, bay) {
  const edge = view.edges.get(bay.edge);
  if (!edge) throw new Error(`Taxi bay ${bay.id} has unknown parent edge ${bay.edge}`);
  return edge;
}

export class Map3DView {
  constructor(canvas, data, stops, roadCache = null) {
    this.canvas = canvas;
    this.data = data;
    this.stops = stops;
    this.zoom = 1.65;
    this.overview = false;
    this.camera = { x: 0, y: 0 };
    this.edges = new Map(data.edges.map(edge => [edge.id, edge]));
    this.nodes = data.nodes;
    this.mapLabelIndex = data.mapLabels?.length
      ? new SpatialGrid(data.mapLabels, label => pointBounds(label.polygon ?? [label.point])) : null;
    this.elevation = data.elevation;
    this.stream = visualStream(data);
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(1);
    this.quality = 1;
    this.graphicsMode = "auto";
    this.minimumQuality = .55;
    this.maximumQuality = 1;
    this.cameraSmoothness = 0.6;
    this.cameraRotationSpeed = 0.9;
    this.chaseDistanceScale = 1;
    this.reducedMotion = false;
    this.frameTimes = [];
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#101a21");
    this.scene.fog = new THREE.Fog("#101a21", 180, 600);
    this.lens = new THREE.PerspectiveCamera(48, 1, 0.3, 5000);
    this.orbitYaw = 0;
    this.orbitPitch = CHASE_PITCH;
    this.cameraDrag = null;
    this.cameraEvents = new AbortController();
    const listen = { signal: this.cameraEvents.signal };
    canvas.addEventListener("contextmenu", event => event.preventDefault(), listen);
    canvas.addEventListener("pointerdown", event => {
      if (event.button !== 2 || event.pointerType !== "mouse") return;
      event.preventDefault();
      if (this.chaseCameraSmoothed) {
        const offset = this.lens.position.clone().sub(this.taxi.position);
        this.orbitYaw = THREE.MathUtils.euclideanModulo(
          Math.atan2(-offset.z, -offset.x) - this.cameraHeading + Math.PI, Math.PI * 2) - Math.PI;
        this.orbitPitch = Math.atan2(offset.y, Math.hypot(offset.x, offset.z));
      }
      this.cameraDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId);
    }, listen);
    const endDrag = () => {
      const id = this.cameraDrag?.id;
      this.cameraDrag = null;
      if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    };
    canvas.addEventListener("pointermove", event => {
      const drag = this.cameraDrag;
      if (drag?.id !== event.pointerId) return;
      if (!(event.buttons & 2)) { endDrag(); return; }
      this.orbitYaw = THREE.MathUtils.euclideanModulo(this.orbitYaw + (event.clientX - drag.x) * .007 + Math.PI,
        Math.PI * 2) - Math.PI;
      this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch + (event.clientY - drag.y) * .006,
        MIN_CHASE_PITCH, MAX_CHASE_PITCH);
      drag.x = event.clientX; drag.y = event.clientY;
    }, listen);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      canvas.addEventListener(type, event => {
        if (event.pointerId === this.cameraDrag?.id) endDrag();
      }, listen);
    }
    window.addEventListener("blur", endDrag, listen);
    this.skids = [];
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(SKID_INITIAL_CAPACITY * 12 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(SKID_INITIAL_CAPACITY * 12 * 4), 4).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    this.skidMesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
      transparent: true, depthWrite: false, vertexColors: true, side: THREE.DoubleSide,
    }));
    this.skidMesh.frustumCulled = false;
    this.scene.add(this.skidMesh);
    this.buildRain();
    this.scene.add(new THREE.HemisphereLight("#9eb8c8", "#202a2d", 1.1));
    const sun = new THREE.DirectionalLight("#9bb2c4", 0.65);
    sun.position.set(-100, 180, -60);
    this.scene.add(sun);
    this.resources = [];
    this.sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
      depthTexture: new THREE.DepthTexture(1, 1),
      samples: Math.min(4, this.renderer.capabilities.maxSamples),
    });
    const outputMaterial = new THREE.MeshBasicMaterial({ map: this.sceneTarget.texture, depthTest: false, depthWrite: false });
    this.outputSize = new THREE.Vector2();
    this.sceneSize = new THREE.Vector2();
    const output = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), outputMaterial);
    this.outputScene = new THREE.Scene();
    this.outputScene.add(output);
    this.outputCamera = new THREE.Camera();
    this.boundaryScene = new THREE.Scene();
    this.boundaryScene.fog = this.scene.fog;
    this.resources.push(this.sceneTarget, output.geometry, outputMaterial);
    try {
      this.buildGround();
      this.buildBoundaries();
      if (this.elevation) {
        if (this.stream) {
          this.structures = [];
          if (roadCache) {
            this.roadCache = { manifest: roadCache, records: null, done: false, error: null,
              controller: new AbortController() };
            this.roadBuildTask = this.cachedRoadSurfaceGeometry();
            this.loadRoadGeometry();
          } else this.roadBuildTask = this.roadSurfaceGeometry();
        }
        else this.buildRoadSurfaces();
      }
      this.buildCity();
      this.buildTaxiBays();
      this.buildTransport();
      this.buildTaxi();
      this.buildCitizens();
      this.overlays = new THREE.Group();
      this.boundaryScene.add(this.overlays);
      this.overlayKey = null;
      this.buildMarkers();
      this.detailWorker = new Worker(new URL("./map3d-worker.mjs?v=transport-paint-1", import.meta.url), { type: "module" });
      this.curbWorkerPending = Boolean(this.roadBuildTask) && !this.roadCache;
      this.detailWorker.postMessage({ type: "init", map: this.data,
        edges: this.elevation ? this.groundMap.unique.filter(isSurfaceRoad)
          : this.groundMap.unique,
        size: this.detailSize, scale: this.detailScale, backdropColor: this.detailMap.backdropColor,
        curbs: this.curbWorkerPending,
        revision: this.stream?.revision ?? 0 });
      this.detailWorker.onmessage = ({ data }) => {
        if (data.type === "curbs") {
          try {
            for (const yellow of data.tiles) this.addRoadTile({ yellow });
            this.detailWorker.postMessage({ type: "curbs-next" });
          } catch (error) {
            console.error("3D curb construction failed", error);
            this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail: error.message }));
          }
          return;
        }
        if (data.type === "curbs-complete") {
          this.curbWorkerDone = true;
          this.curbWorkerPending = false;
          return;
        }
        if (data.type === "route") {
          if (data.request === this.pendingRoute?.request) this.readyRoute = data;
          return;
        }
        this.detailPending = false;
        this.readyDetail = { ...data, shapes: this.pendingDetail?.shapes,
          checkedRevision: this.pendingDetail?.checkedRevision,
          requestedAt: this.pendingDetail?.requestedAt, receivedAt: performance.now() };
        this.pendingDetail = null;
      };
      this.detailWorker.onerror = event => {
        console.error("3D detail worker failed", event.message);
        this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail: event.message }));
      };
      if (this.stream) {
        this.cityWorker = new Worker(new URL("./map3d-worker.mjs?v=transport-paint-1", import.meta.url), { type: "module" });
        this.cityWorker.onmessage = ({ data }) => this.receiveCityOverlaps(data);
        this.cityWorker.onerror = event => {
          console.error("3D city worker failed", event.message);
          this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail: event.message }));
        };
        this.cityWorker.postMessage({ type: "city-init",
          map: { nodes: this.nodes, edges: this.data.edges, driving: this.data.driving, elevation: this.elevation },
          edges: this.groundMap.unique });
      }
      this.unsubscribeStream = this.stream?.subscribe(() => this.onStreamUpdate());
    } catch (error) {
      this.dispose();
      throw error;
    }
    this.cameraReady = false;
    this.onResize = () => this.resize();
    window.addEventListener("resize", this.onResize);
    this.resize();
  }
  applyPreferences(preferences) {
    const presets = {
      auto: [1, .55],
      quality: [1, 1],
      performance: [0.75, 0.5],
    };
    const [quality, minimum] = presets[preferences.graphics] || presets.auto;
    const previousQuality = this.quality;
    const resizeNeeded = preferences.graphics !== this.graphicsMode;
    this.quality = resizeNeeded ? quality : Math.max(minimum, this.quality);
    this.graphicsMode = preferences.graphics;
    this.minimumQuality = minimum;
    this.maximumQuality = quality;
    this.cameraSmoothness = preferences.cameraSmoothness / 100;
    this.cameraRotationSpeed = preferences.cameraRotationSpeed / 100;
    this.chaseDistanceScale = preferences.chaseDistance / 100;
    this.reducedMotion = preferences.reducedMotion;
    this.rainLowDetail = preferences.graphics === "performance" || matchMedia("(pointer: coarse)").matches;
    this.frameTimes = [];
    this.qualityRecoveryTime = 0;
    if (resizeNeeded || this.quality !== previousQuality) this.resize();
  }
  updateAdaptiveQuality(dt) {
    this.frameTimes.push(dt);
    if (this.frameTimes.length < 12) return;
    const elapsed = this.frameTimes.reduce((sum, value) => sum + value, 0);
    const average = elapsed / this.frameTimes.length;
    this.frameTimes = [];
    if (average > 1 / 28) {
      this.qualityRecoveryTime = 0;
      if (this.quality > this.minimumQuality) {
        this.quality = Math.max(this.minimumQuality, this.quality * Math.sqrt((1 / 36) / average));
        this.resize();
      }
    } else if (average <= 1 / 55 && this.quality < this.maximumQuality) {
      this.qualityRecoveryTime = (this.qualityRecoveryTime ?? 0) + elapsed;
      if (this.qualityRecoveryTime >= 4) {
        this.quality = Math.min(this.maximumQuality, this.quality + .05);
        this.qualityRecoveryTime = 0;
        this.resize();
      }
    } else {
      this.qualityRecoveryTime = 0;
    }
  }
  resize() {
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.renderer.setSize(innerWidth, innerHeight, false);
    this.renderer.getDrawingBufferSize(this.outputSize);
    this.sceneTarget.setSize(Math.ceil(this.outputSize.x * this.quality), Math.ceil(this.outputSize.y * this.quality));
    this.sceneSize.set(this.sceneTarget.width, this.sceneTarget.height);
    this.lens.aspect = innerWidth / innerHeight;
    this.lens.updateProjectionMatrix();
  }
  buildGround() {
    const [left, top, right, bottom] = this.data.bounds;
    const map = Object.create(MapView.prototype);
    map.data = this.data;
    map.suppressElevatedParks = true;
    map.collisionLines = staticCollisionLines(this.data);
    map.drawCollisionLines = () => {};
    map.backdrop = document.createElement("canvas");
    const seen = new Set();
    map.unique = this.data.edges.filter(edge => {
      const key = `${edge.way}:${[edge.a, edge.b].sort().join(":")}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
    const allRoads = map.unique;
    if (this.elevation) {
      map.unique = allRoads.filter(isSurfaceRoad);
      map.drawRoadDirections = () => {};
    }
    const scale = Math.min(1.5, 4096 / Math.max(right - left, bottom - top));
    // Road names are shown in the HUD; metre-sized canvas text overwhelms the chase view.
    const context = map.backdrop.getContext("2d");
    context.fillText = () => {};
    context.strokeText = () => {};
    map.buildBackdrop(this.data.bounds, scale);
    const texture = new THREE.CanvasTexture(map.backdrop);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.resources.push(texture);
    this.overviewTexture = texture;
    map.backdropColor = SIDEWALK_COLOR;
    map.backdrop = document.createElement("canvas");
    const chaseContext = map.backdrop.getContext("2d");
    chaseContext.fillText = () => {};
    chaseContext.strokeText = () => {};
    map.drawRoadDirections = () => {};
    const chaseLimit = Math.min(8192, this.renderer.capabilities.maxTextureSize);
    const chaseScale = this.elevation
      ? Math.min(3, chaseLimit / Math.max(right - left, bottom - top)) : scale;
    map.buildBackdrop(this.data.bounds, chaseScale);
    map.unique = allRoads;
    this.chaseTexture = new THREE.CanvasTexture(map.backdrop);
    this.chaseTexture.colorSpace = THREE.SRGBColorSpace;
    this.chaseTexture.anisotropy = texture.anisotropy;
    this.chaseTexture.name = "high-detail-terrain";
    this.resources.push(this.chaseTexture);
    const geometry = new THREE.PlaneGeometry(right - left, bottom - top,
      this.elevation ? this.elevation.terrain.width - 1 : 1,
      this.elevation ? this.elevation.terrain.height - 1 : 1);
    geometry.rotateX(-Math.PI / 2);
    if (this.elevation) {
      this.prepareTunnelTerrainOpenings(map.unique);
      const positions = geometry.getAttribute("position");
      const cells = new Map();
      for (const edge of map.unique) {
        const portal = this.tunnelTerrainOpenings.get(edge.id)?.length;
        if (!isSurfaceRoad(edge) && !portal && !this.elevation.tunnel_open_ranges?.[edge.id]?.length) continue;
        const a = this.nodes[edge.a], b = this.nodes[edge.b];
        const margin = portal ? roadWidth(this.data.driving, edge) / 2 + 3 * this.elevation.terrain.spacing
          : this.elevation.tunnel_open_ranges?.[edge.id]?.length
            ? Math.max(20, roadWidth(this.data.driving, edge) / 2 + 12) : 20;
        for (let i = Math.floor((Math.min(a[0], b[0]) - margin) / 40); i <= Math.floor((Math.max(a[0], b[0]) + margin) / 40); i++)
          for (let j = Math.floor((Math.min(a[1], b[1]) - margin) / 40); j <= Math.floor((Math.max(a[1], b[1]) + margin) / 40); j++) {
            const key = `${i}:${j}`;
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push(edge);
          }
      }
      for (let i = 0; i < positions.count; i++) {
        const x = positions.getX(i) + (left + right) / 2, y = positions.getZ(i) + (top + bottom) / 2;
        positions.setY(i, this.groundSurfaceHeight(x, y,
          cells.get(`${Math.floor(x / 40)}:${Math.floor(y / 40)}`) || []));
      }
      geometry.computeVertexNormals();
    }
    const ground = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ map: texture }));
    ground.position.set((left + right) / 2, 0, (top + bottom) / 2);
    ground.name = "district-roads";
    this.ground = ground;
    this.scene.add(ground);
    this.terrainTiles = [];
    if (this.elevation) {
      const { width, height } = this.elevation.terrain;
      for (let j = 0; j < height - 1; j += 20) for (let i = 0; i < width - 1; i += 20) {
        const indices = [];
        for (let row = j; row < Math.min(j + 20, height - 1); row++)
          for (let col = i; col < Math.min(i + 20, width - 1); col++) {
            const a = row * width + col, b = a + width;
            indices.push(a, b, a + 1, b, b + 1, a + 1);
          }
        const tileGeometry = new THREE.BufferGeometry();
        for (const [key, attribute] of Object.entries(geometry.attributes)) tileGeometry.setAttribute(key, attribute);
        tileGeometry.setIndex(indices);
        const box = new THREE.Box3(), point = new THREE.Vector3();
        for (const index of indices) box.expandByPoint(point.fromBufferAttribute(geometry.getAttribute("position"), index));
        tileGeometry.boundingBox = box;
        tileGeometry.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
        const tile = new THREE.Mesh(tileGeometry, ground.material);
        tile.position.copy(ground.position);
        tile.updateMatrix();
        tile.matrixAutoUpdate = false;
        tile.name = "culled-terrain-tile";
        this.scene.add(tile); this.terrainTiles.push(tile);
      }
    }
    this.groundMap = map;
    this.detailMap = Object.create(map);
    if (this.elevation) {
      this.detailMap.unique = allRoads.filter(isSurfaceRoad);
    }
    this.detailMap.drawRoadDirections = () => {};
    this.detailMap.backdrop = document.createElement("canvas");
    this.detailMap.backdropBounds = null;
    const detailContext = this.detailMap.backdrop.getContext("2d", { willReadFrequently: true });
    detailContext.fillText = () => {};
    detailContext.strokeText = () => {};
    const asphalt = document.createElement("canvas");
    asphalt.width = asphalt.height = 64;
    const asphaltPaint = asphalt.getContext("2d");
    asphaltPaint.fillStyle = "#d9d9d1"; asphaltPaint.fillRect(0, 0, 64, 64);
    let noise = 17;
    for (let i = 0; i < 400; i++) {
      noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
      const shade = 168 + (noise % 48);
      asphaltPaint.fillStyle = `rgb(${shade},${shade},${shade})`;
      asphaltPaint.fillRect((noise >>> 8) % 64, (noise >>> 16) % 64, 1, 1);
    }
    this.asphaltTexture = new THREE.CanvasTexture(asphalt);
    this.asphaltTexture.wrapS = this.asphaltTexture.wrapT = THREE.RepeatWrapping;
    this.asphaltTexture.colorSpace = THREE.SRGBColorSpace;
    this.resources.push(this.asphaltTexture);
    this.detailSize = 256;
    this.detailScale = Math.min(14, this.renderer.capabilities.maxTextureSize / this.detailSize);
    const detailTexture = new THREE.DataTexture();
    detailTexture.flipY = true;
    detailTexture.generateMipmaps = true;
    detailTexture.magFilter = THREE.LinearFilter;
    detailTexture.minFilter = THREE.LinearMipmapLinearFilter;
    detailTexture.colorSpace = THREE.SRGBColorSpace;
    detailTexture.anisotropy = texture.anisotropy;
    this.resources.push(detailTexture);
    const detailGeometry = new THREE.PlaneGeometry(this.detailSize, this.detailSize);
    detailGeometry.rotateX(-Math.PI / 2);
    this.groundDetail = new THREE.Mesh(detailGeometry, new THREE.MeshBasicMaterial({ map: detailTexture }));
    this.groundDetail.name = "district-roads-detail";
    this.groundDetail.visible = false;
    this.scene.add(this.groundDetail);
    if (this.elevation) {
      this.terrainDetailTexture = { value: detailTexture };
      this.terrainDetailBounds = new THREE.Vector4(0, 0, this.detailSize, this.detailSize);
      this.terrainDetailEnabled = { value: 0 };
      this.terrainFade = {
        segment: { value: new THREE.Vector4() },
        camera: { value: new THREE.Vector2() },
        enabled: { value: 0 },
      };
      ground.material.onBeforeCompile = shader => {
        shader.uniforms.terrainDetail = this.terrainDetailTexture;
        shader.uniforms.terrainDetailBounds = { value: this.terrainDetailBounds };
        shader.uniforms.terrainDetailEnabled = this.terrainDetailEnabled;
        shader.uniforms.terrainFadeSegment = this.terrainFade.segment;
        shader.uniforms.terrainFadeCamera = this.terrainFade.camera;
        shader.uniforms.terrainFadeEnabled = this.terrainFade.enabled;
        shader.vertexShader = `varying vec2 vTerrainPoint;\n${shader.vertexShader}`
          .replace("#include <begin_vertex>", `#include <begin_vertex>
            vTerrainPoint = (modelMatrix * vec4(transformed, 1.0)).xz;`);
        shader.fragmentShader = `uniform sampler2D terrainDetail;
          uniform vec4 terrainDetailBounds;
          uniform float terrainDetailEnabled;
          uniform vec4 terrainFadeSegment;
          uniform vec2 terrainFadeCamera;
          uniform float terrainFadeEnabled;
          varying vec2 vTerrainPoint;\n${shader.fragmentShader}`
          .replace("#include <map_fragment>", `#include <map_fragment>
            vec2 detailUV = (vTerrainPoint - terrainDetailBounds.xy) / terrainDetailBounds.zw;
            vec2 border = min(detailUV, 1.0 - detailUV) * terrainDetailBounds.zw;
            float detailWeight = smoothstep(0.0, 16.0, min(border.x, border.y)) * terrainDetailEnabled;
            vec4 detailColor = texture2D(terrainDetail, vec2(detailUV.x, 1.0 - detailUV.y));
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuse * detailColor.rgb, detailWeight);
            vec2 fadeStart = terrainFadeSegment.xy, fadeLine = terrainFadeSegment.zw - fadeStart;
            float fadeAlong = clamp(dot(vTerrainPoint - fadeStart, fadeLine) / max(dot(fadeLine, fadeLine), 0.0001), 0.0, 1.0);
            float fadeDistance = length(vTerrainPoint - fadeStart - fadeAlong * fadeLine);
            vec2 cameraLine = fadeStart - terrainFadeCamera;
            float cameraAlong = clamp(dot(vTerrainPoint - terrainFadeCamera, cameraLine) / max(dot(cameraLine, cameraLine), 0.0001), 0.0, 1.0);
            fadeDistance = min(fadeDistance, length(vTerrainPoint - terrainFadeCamera - cameraAlong * cameraLine));
            diffuseColor.a *= mix(1.0, mix(0.08, 1.0, smoothstep(18.0, 30.0, fadeDistance)), terrainFadeEnabled);`);
      };
      ground.material.customProgramCacheKey = () => "terrain-detail-fade-1";
    }
  }
  detailTile(x, y) {
    const half = this.detailSize / 2;
    this.detailMap.spatialIndexes();
    const shapes = this.detailMap.shapeIndex.query([x - half - 1, y - half - 1, x + half + 1, y + half + 1])
      .filter(shape => {
        const [left, top, right, bottom] = pointBounds(shape.points);
        return right >= x - half - 1 && left <= x + half + 1
          && bottom >= y - half - 1 && top <= y + half + 1;
      });
    return { x, y, shapes, checkedRevision: this.stream?.revision ?? 0 };
  }
  detailTileCurrent(tile) {
    if (!this.stream || tile.checkedRevision === this.stream.revision) return true;
    const current = this.detailTile(tile.x, tile.y);
    const shapes = new Set(tile.shapes);
    if (shapes.size !== current.shapes.length || current.shapes.some(shape => !shapes.has(shape))) return false;
    tile.checkedRevision = current.checkedRevision;
    return true;
  }
  updateGroundDetail(car, now = performance.now()) {
    this.groundDetail.visible = !this.overview && !this.elevation;
    if (this.elevation) {
      this.terrainDetailEnabled.value = !this.overview && this.detailMap.backdropBounds ? 1 : 0;
    }
    if (this.overview) return;
    const frameSeconds = (now - this.detailFrameAt) / 1000;
    if (frameSeconds > 0 && frameSeconds < .25)
      this.detailFrameSeconds = (this.detailFrameSeconds ?? frameSeconds) * .9 + frameSeconds * .1;
    this.detailFrameAt = now;
    if (this.readyDetail?.requestedAt !== undefined && this.readyDetail.receivedAt !== undefined)
      this.detailPrepareSeconds = Math.max(0, (this.readyDetail.receivedAt - this.readyDetail.requestedAt) / 1000);
    const half = this.detailSize / 2;
    const covers = (tile, point, margin) =>
      Math.abs(point.x - tile.x) <= half - margin && Math.abs(point.y - tile.y) <= half - margin;
    const ahead = this.elevation ? Math.max(-half / 2, Math.min(half / 2, (car.speed ?? 0) * 2)) : 0;
    const heading = (car.heading ?? 0) + (car.slip ?? 0);
    let target = { x: car.x + Math.cos(heading) * ahead, y: car.y + Math.sin(heading) * ahead };
    const velocity = { x: Math.cos(heading) * (car.speed ?? 0), y: Math.sin(heading) * (car.speed ?? 0) };
    const uploadSeconds = tile => {
      let bytes = (this.detailSize * this.detailScale) ** 2 * 4 * 4 / 3;
      if (tile?.levels) bytes = tile.levels.slice(tile.level).reduce((sum, image, index) =>
        sum + image.width * (image.height - (index === 0 ? tile.row : 0)) * 4, 0);
      return Math.max(0, Math.ceil(bytes / (2 * 1024 * 1024)) - 1) * (this.detailFrameSeconds ?? 1 / 30);
    };
    const futureCar = seconds => ({ x: car.x + velocity.x * seconds, y: car.y + velocity.y * seconds });
    let requiredCar = target, requiredFront = target;
    if (this.elevation && this.lens && this.scene.fog) {
      const direction = this.lens.getWorldDirection(new THREE.Vector3());
      const front = this.cameraReady === false ? {
        x: car.x + Math.cos(heading) * this.scene.fog.far * .5,
        y: car.y + Math.sin(heading) * this.scene.fog.far * .5,
      } : {
        x: this.lens.position.x + direction.x * this.scene.fog.far * .8,
        y: this.lens.position.z + direction.z * this.scene.fog.far * .8,
      };
      const offsetX = Math.max(-half - 32, Math.min(half + 32, front.x - car.x));
      const offsetY = Math.max(-half - 32, Math.min(half + 32, front.y - car.y));
      // Include preparation, all upload frames and a small scheduling margin before the view arrives.
      requiredCar = futureCar((this.detailPrepareSeconds ?? .2) + uploadSeconds() + .1);
      requiredFront = { x: requiredCar.x + offsetX, y: requiredCar.y + offsetY };
      target = { x: requiredCar.x + offsetX / 2, y: requiredCar.y + offsetY / 2 };
    }
    if (this.elevation && this.detailUpload
        && (!covers(this.detailUpload, futureCar(uploadSeconds(this.detailUpload)), 16)
          || !this.detailTileCurrent(this.detailUpload))) {
      this.detailUpload = null;
    }
    if (this.detailUpload) {
      this.uploadGroundDetail();
      return;
    }
    if (this.readyDetail) {
      if (this.elevation ? !covers(this.readyDetail, futureCar(uploadSeconds()), 16)
        || !this.detailTileCurrent(this.readyDetail)
        : this.stream && this.readyDetail.revision !== this.stream.revision) {
        this.readyDetail = null;
        this.detailPending = false;
      }
    }
    if (this.readyDetail) {
      const { x, y, buffers, image, mipmaps, revision, shapes, checkedRevision } = this.readyDetail;
      this.readyDetail = null;
      if (this.elevation && image) {
        this.detailUpload = { x, y, levels: [image, ...mipmaps], level: 0, row: 0,
          revision, shapes, checkedRevision };
        this.uploadGroundDetail();
        return;
      }
      for (const [index, attributes] of buffers.entries()) {
        const mesh = [this.directionLines][index];
        const geometry = new THREE.BufferGeometry();
        for (const [name, array] of Object.entries(attributes)) {
          geometry.setAttribute(name, new THREE.BufferAttribute(array, 3));
        }
        mesh.geometry.dispose();
        mesh.geometry = geometry;
      }
      this.refreshGroundDetail(x, y, image);
      this.detailVisualRevision = revision;
      if (this.elevation) this.installedDetail = { x, y, shapes, checkedRevision };
    }
    const x = Math.round(target.x / 64) * 64, y = Math.round(target.y / 64) * 64;
    if (this.elevation ? this.installedDetail && covers(this.installedDetail, requiredCar, 32)
      && covers(this.installedDetail, requiredFront, 16)
      && this.detailTileCurrent(this.installedDetail)
      : this.groundDetail.position.x === x && this.groundDetail.position.z === y
        && this.detailMap.backdropBounds && (!this.stream || this.detailVisualRevision === this.stream.revision)) return;
    if (this.detailWorker && this.detailMap.backdropBounds) {
      if (!this.detailPending) {
        this.detailPending = true;
        const tile = this.detailTile(x, y);
        if (this.elevation) this.pendingDetail = { ...tile, requestedAt: now };
        this.detailWorker.postMessage({ type: "update", x, y, backdrop: tile.shapes,
          revision: this.stream?.revision ?? 0 });
      }
      return;
    }
    this.refreshGroundDetail(x, y);
    this.detailVisualRevision = this.stream?.revision ?? 0;
    if (this.elevation) this.installedDetail = this.detailTile(x, y);
    if (this.directionLines && !this.elevation) this.updateDirections(x, y);
  }
  buildRoadSurfaces() {
    this.structures = [];
    const task = this.roadSurfaceGeometry();
    while (!task.next().done) {}
  }
  *curbMarkings(streamTiles = false) {
    const roads = [...new Map(this.groundMap.unique.filter(isSurfaceRoad).map(edge =>
      [`${roadWidth(this.data.driving, edge)}:${[edge.a, edge.b].sort().join(":")}`, edge])).values()];
    if (!roads.length) return [];
    // The halo covers the offset stripes and keeps seam junctions in both unions.
    const tileSize = 128, halo = 1, tiles = new Map();
    const [left, top, right, bottom] = this.data.bounds;
    const addRing = ring => {
      const bounds = pointBounds(ring, halo);
      for (let x = Math.floor(Math.max(left, bounds[0]) / tileSize);
        x <= Math.floor(Math.min(right, bounds[2]) / tileSize); x++)
        for (let y = Math.floor(Math.max(top, bounds[1]) / tileSize);
          y <= Math.floor(Math.min(bottom, bounds[3]) / tileSize); y++) {
          const key = `${x}:${y}`;
          if (!tiles.has(key)) tiles.set(key, []);
          tiles.get(key).push(ring);
        }
    };
    for (const edge of roads) {
      const a = this.nodes[edge.a], b = this.nodes[edge.b], r = roadWidth(this.data.driving, edge) / 2;
      const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const steps = Math.max(8, Math.ceil(Math.PI / Math.acos(Math.max(-1, 1 - .01 / r))));
      const ring = [];
      for (const [p, start] of [[b, angle - Math.PI / 2], [a, angle + Math.PI / 2]])
        for (let i = 0; i <= steps; i++) {
          const theta = start + i * Math.PI / steps;
          // Millimetre snapping avoids near-coincident capsule edges in the union.
          ring.push([p[0] + r * Math.cos(theta), p[1] + r * Math.sin(theta)]
            .map(v => Math.round(v * 1000) / 1000));
        }
      ring.push(ring[0]);
      addRing(ring);
    }
    const bays = (this.data.taxi_bays ?? []).filter(bay => isSurfaceRoad(taxiBayEdge(this, bay)));
    for (const bay of bays) {
      const ring = bay.polygon.map(p => p.map(v => Math.round(v * 1000) / 1000));
      ring.push(ring[0]);
      addRing(ring);
    }
    const roadIndex = new SpatialGrid(roads, edge =>
      pointBounds([this.nodes[edge.a], this.nodes[edge.b]], roadWidth(this.data.driving, edge) / 2 + 1), 32);
    const bayIndex = new SpatialGrid(bays, bay => pointBounds(bay.polygon, .02), 32);
    const nodeDegrees = new Map();
    for (const edge of roads) for (const node of [edge.a, edge.b])
      nodeDegrees.set(node, (nodeDegrees.get(node) ?? 0) + 1);
    const owner = p => {
      for (const bay of bayIndex.query([p[0], p[1], p[0], p[1]])) {
        if (bay.polygon.some((a, i) => project({ x: p[0], y: p[1] }, a,
          bay.polygon[(i + 1) % bay.polygon.length]).distance < .02)) return this.edges.get(bay.edge);
      }
      let nearest, distance = Infinity;
      for (const edge of roadIndex.query([p[0], p[1], p[0], p[1]])) {
        const gap = Math.abs(project({ x: p[0], y: p[1] }, this.nodes[edge.a], this.nodes[edge.b]).distance
          - roadWidth(this.data.driving, edge) / 2);
        if (gap < distance) { nearest = edge; distance = gap; }
      }
      if (!nearest) throw new Error(`No ground road owns curb at ${p.join(",")}`);
      return nearest;
    };
    const sample = p => ({ p, edge: owner(p) });
    const vertex = ({ p, edge }, inset, normal) => {
      const x = p[0] + normal[0] * inset, y = p[1] + normal[1] * inset;
      let height = surfacePose(this, edge, { x, y }, 0).height;
      for (const next of roadIndex.query([x, y, x, y]))
        if (project({ x, y }, this.nodes[next.a], this.nodes[next.b]).distance <= roadWidth(this.data.driving, next) / 2 + .02)
          height = Math.max(height, surfacePose(this, next, { x, y }, 0).height);
      return [x, height + .12, y];
    };
    const positions = [];
    const insets = [.14, .28], halfWidth = .03;
    const strip = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);
    for (const [key, rings] of tiles) {
      const [tileX, tileY] = key.split(":").map(value => Number(value) * tileSize);
      const tileBounds = [Math.max(left, tileX), Math.max(top, tileY),
        Math.min(right, tileX + tileSize), Math.min(bottom, tileY + tileSize)];
      if (tileBounds[0] >= tileBounds[2] || tileBounds[1] >= tileBounds[3]) continue;
      rings.sort((a, b) => a[0][0] - b[0][0] || a[0][1] - b[0][1]);
      // Local integer millimetres avoid large-coordinate rounding failures.
      let polygons = rings.map(ring => [[ring.map(([x, y]) =>
        [Math.round(x * 1000) - tileX * 1000, Math.round(y * 1000) - tileY * 1000])]]);
      while (polygons.length > 1) {
        const next = [];
        for (let i = 0; i < polygons.length; i += 2)
          next.push(polygonClipping.union(...polygons.slice(i, i + 2)));
        polygons = next;
      }
      if (tileBounds[0] === left || tileBounds[1] === top
          || tileBounds[2] === right || tileBounds[3] === bottom) {
        const l = (left - tileX) * 1000, t = (top - tileY) * 1000;
        const r = (right - tileX) * 1000, b = (bottom - tileY) * 1000;
        polygons[0] = polygonClipping.intersection(polygons[0], [[[l, t], [r, t], [r, b], [l, b], [l, t]]]);
      }
      for (const polygon of polygons[0]) for (const localRing of polygon) {
        const ring = localRing.map(([x, y]) => [x / 1000 + tileX, y / 1000 + tileY]);
        const segments = [], first = sample(ring[0]);
        let previous = first;
        for (let i = 1; i < ring.length; i++) {
          const a = ring[i - 1], b = ring[i], dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
          if (length < 1e-9) continue;
          // Union rings keep pavement on the left, including around traffic islands.
          const normal = [-dy / length, dx / length];
          const midpoint = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], edge = owner(midpoint);
          const startNode = this.nodes[edge.a], endNode = this.nodes[edge.b];
          const ex = endNode[0] - startNode[0], ey = endNode[1] - startNode[1];
          const along = (midpoint[0] - startNode[0]) * ex + (midpoint[1] - startNode[1]) * ey;
          const terminal = (along < 0 && nodeDegrees.get(edge.a) === 1)
            || (along > ex * ex + ey * ey && nodeDegrees.get(edge.b) === 1);
          for (const [start, end] of surfaceSegments(this, edge, a, b)) {
            const steps = Math.max(1, Math.ceil(Math.hypot(end[0] - start[0], end[1] - start[1]) / 2));
            for (let step = 1; step <= steps; step++) {
              const p = step === steps ? end : start.map((v, axis) => v + (end[axis] - v) * step / steps);
              const last = i === ring.length - 1 && step === steps
                && Math.hypot(p[0] - ring[0][0], p[1] - ring[0][1]) < 1e-7;
              const next = last ? first : sample(p);
              segments.push({ a: previous, b: next, normal, terminal });
              previous = next;
            }
          }
          if (i % 128 === 0) yield;
        }
        for (let i = 0; i < segments.length; i++) {
          const { a, b, normal } = segments[i];
          const interval = rectangleInterval(a.p, b.p, tileBounds);
          const sharedRight = a.p[0] === tileBounds[2] && b.p[0] === tileBounds[2] && tileBounds[2] !== right;
          const sharedBottom = a.p[1] === tileBounds[3] && b.p[1] === tileBounds[3] && tileBounds[3] !== bottom;
          if (!segments[i].terminal && interval.length && !sharedRight && !sharedBottom) {
            const [low, high] = interval[0];
            const at = fraction => sample(a.p.map((value, axis) => value + (b.p[axis] - value) * fraction));
            const first = low === 0 ? a : at(low), last = high === 1 ? b : at(high);
            for (const inset of insets)
              strip(vertex(first, inset - halfWidth, normal), vertex(first, inset + halfWidth, normal),
                vertex(last, inset + halfWidth, normal), vertex(last, inset - halfWidth, normal));
          }
          if (i % 256 === 0) yield;
        }
        for (let i = 0; i < segments.length; i++) {
          if (segments[i].terminal || segments[(i + 1) % segments.length].terminal) continue;
          const endpoint = segments[i].b;
          if (endpoint.p[0] < tileBounds[0] || endpoint.p[1] < tileBounds[1]
              || endpoint.p[0] > tileBounds[2] || endpoint.p[1] > tileBounds[3]
              || (endpoint.p[0] === tileBounds[2] && tileBounds[2] !== right)
              || (endpoint.p[1] === tileBounds[3] && tileBounds[3] !== bottom)) continue;
          const [nx, ny] = segments[i].normal, [ox, oy] = segments[(i + 1) % segments.length].normal;
          const angle = Math.atan2(nx * oy - ny * ox, nx * ox + ny * oy);
          const steps = Math.abs(angle) < 1e-7 ? 0 : Math.ceil(Math.abs(angle) / (Math.PI / 24));
          for (const inset of insets) for (let step = 0; step < steps; step++) {
            const normal = i => {
              if (i === 0) return [nx, ny];
              if (i === steps) return [ox, oy];
              const a = angle * i / steps;
              return [nx * Math.cos(a) - ny * Math.sin(a), nx * Math.sin(a) + ny * Math.cos(a)];
            };
            const first = normal(step), last = normal(step + 1);
            strip(vertex(endpoint, inset - halfWidth, first), vertex(endpoint, inset + halfWidth, first),
              vertex(endpoint, inset + halfWidth, last), vertex(endpoint, inset - halfWidth, last));
          }
          if (i % 256 === 0) yield;
        }
      }
      if (streamTiles && positions.length) {
        const tile = new Float32Array(positions);
        positions.length = 0;
        yield tile;
      } else yield;
    }
    return positions;
  }
  async loadRoadGeometry() {
    const cache = this.roadCache;
    try {
      for (let batch = 0; batch < cache.manifest.batches; batch++) {
        const response = await fetch(`/api/road-geometry/${cache.manifest.fingerprint}/${batch}`,
          { signal: cache.controller.signal });
        if (!response.ok) throw new Error(`Road geometry batch ${batch}: HTTP ${response.status}`);
        cache.records = decodeRoadGeometry(await response.arrayBuffer());
        await new Promise(resolve => { cache.release = resolve; });
        cache.release = null;
        if (cache.controller.signal.aborted) return;
      }
      cache.done = true;
    } catch (error) {
      if (!cache.controller.signal.aborted) cache.error = error;
    }
  }
  *cachedRoadSurfaceGeometry() {
    const cache = this.roadCache;
    const unsafe = new Set(this.data.clearance_closed_segments ?? []);
    this.roadFadeNeighbors = new Map();
    let count = 0;
    for (const edge of this.groundMap.unique) {
      if (unsafe.has(segmentKey(edge))) continue;
      for (const node of [edge.a, edge.b]) {
        if (!this.roadFadeNeighbors.has(node)) this.roadFadeNeighbors.set(node, []);
        this.roadFadeNeighbors.get(node).push(edge);
      }
      if (++count % 256 === 0) yield;
    }
    this.addPilotBridge();
    const restoreRanges = ranges => ranges.map(({ edge, start, end }) => {
      const owner = this.edges.get(edge);
      if (!owner || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start)
        throw new Error(`Invalid road geometry owner: ${edge}`);
      return { edge: owner, start, end };
    });
    while (!cache.done || cache.records) {
      if (cache.error) throw cache.error;
      if (!cache.records) { yield "waiting"; continue; }
      for (const record of cache.records) {
        if (record.type === "tile" && record.tile) {
          if (record.tile.roadRanges) {
            record.tile.roadRanges = Object.fromEntries(Object.entries(record.tile.roadRanges)
              .map(([kind, ranges]) => [kind, restoreRanges(ranges)]));
          }
          this.addRoadTile(record.tile);
        } else if (record.type === "joints" && record.positions instanceof Float32Array
            && record.colors instanceof Float32Array && Array.isArray(record.ranges)) {
          this.addRoadJoints(record.positions, record.colors, restoreRanges(record.ranges));
        } else throw new Error("Invalid road geometry record");
        yield;
      }
      cache.records = null;
      cache.release();
    }
    if (cache.error) throw cache.error;
  }
  *roadSurfaceGeometry() {
    const tiles = new Map(), nodeRadii = new Map(), elevatedNodes = new Set(), nodeSurfaces = new Map();
    const junctions = new Map();
    this.roadFadeNeighbors = new Map();
    const unsafe = new Set(this.data.clearance_closed_segments ?? []);
    const edges = this.groundMap.unique.filter(edge => !unsafe.has(segmentKey(edge)));
    const edgeOrder = new Map([...edges].sort((a, b) => roadPriority(a) - roadPriority(b))
      .map((edge, i) => [edge, i]));
    const snapped = point => point.map(value => Math.round(value * 1000) / 1000);
    const footprints = new Map();
    for (const edge of edges) {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const radius = roadWidth(this.data.driving, edge) / 2;
      const nx = -(b[1] - a[1]) / length * radius, ny = (b[0] - a[0]) / length * radius;
      const ring = [[a[0] - nx, a[1] - ny], [a[0] + nx, a[1] + ny],
        [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny]].map(snapped);
      ring.push(ring[0]);
      footprints.set(edge, { polygon: [ring], bounds: pointBounds(ring) });
      for (const node of [edge.a, edge.b]) {
        if (!this.roadFadeNeighbors.has(node)) this.roadFadeNeighbors.set(node, []);
        this.roadFadeNeighbors.get(node).push(edge);
        nodeRadii.set(node, Math.max(nodeRadii.get(node) ?? 0, radius));
        const owners = this.elevation.road_junctions?.[edge.id];
        if (!nodeSurfaces.has(node) || owners?.some(owner => owner.node === node)) nodeSurfaces.set(node, edge);
        if (isElevatedRoad(edge)) elevatedNodes.add(node);
      }
    }
    const roadIndex = new SpatialGrid(edges, edge => footprints.get(edge).bounds, 32);
    const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
    const touches = (a, b) => a[0] <= b[2] + .001 && b[0] <= a[2] + .001
      && a[1] <= b[3] + .001 && b[1] <= a[3] + .001;
    const sameSurface = (edge, other, point) => {
      const connected = edge.a === other.a || edge.a === other.b || edge.b === other.a || edge.b === other.b;
      if (!connected && (isElevatedRoad(edge) !== isElevatedRoad(other) || hasTunnelShell(edge) !== hasTunnelShell(other)
          || Number(edge.layer || 0) !== Number(other.layer || 0))) return false;
      const position = { x: point[0], y: point[1] };
      // Match the road network's vertical compatibility tolerance.
      return Math.abs(surfacePose(this, edge, position, 0).height
        - surfacePose(this, other, position, 0).height) <= .35;
    };
    const overlappingRoads = (edge, bounds) => roadIndex.query(bounds).filter(other => {
      const otherBounds = footprints.get(other).bounds;
      if (!overlap(bounds, otherBounds)) return false;
      const point = [(Math.max(bounds[0], otherBounds[0]) + Math.min(bounds[2], otherBounds[2])) / 2,
        (Math.max(bounds[1], otherBounds[1]) + Math.min(bounds[3], otherBounds[3])) / 2];
      return sameSurface(edge, other, point);
    });
    const nodes = [...nodeRadii].map(([node, radius], order) => ({
      node, radius, order, edge: nodeSurfaces.get(node), bounds: pointBounds([this.nodes[node]], radius),
    }));
    const nodeIndex = new SpatialGrid(nodes, item => item.bounds, 32);
    const nodeData = new Map(nodes.map(item => [item.node, item]));
    const disk = item => {
      const [x, y] = this.nodes[item.node], ring = [];
      for (let i = 0; i < 32; i++) {
        const angle = i * Math.PI / 16;
        ring.push(snapped([x + item.radius * Math.cos(angle), y + item.radius * Math.sin(angle)]));
      }
      ring.push(ring[0]);
      return [ring];
    };
    const caps = new Map(nodes.map(item => [item.node, disk(item)]));
    const area = ring => ring.reduce((sum, point, i) => {
      const next = ring[(i + 1) % ring.length];
      return sum + point[0] * next[1] - next[0] * point[1];
    }, 0);
    const clipHalfPlane = (ring, a, b, direction) => {
      const distance = p => direction * ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]));
      const result = [];
      let previous = ring.at(-1), previousDistance = distance(previous);
      for (const point of ring) {
        const currentDistance = distance(point);
        if ((previousDistance < 0 && currentDistance > 0) || (previousDistance > 0 && currentDistance < 0)) {
          const t = previousDistance / (previousDistance - currentDistance);
          result.push([previous[0] + (point[0] - previous[0]) * t,
            previous[1] + (point[1] - previous[1]) * t]);
        }
        if (currentDistance >= 0) result.push(point);
        previous = point;
        previousDistance = currentDistance;
      }
      return result;
    };
    const intersection = (first, second) => {
      let ring = first[0].slice(0, -1);
      const boundary = second[0].slice(0, -1), direction = Math.sign(area(boundary));
      for (let i = 0; i < boundary.length && ring.length >= 3; i++)
        ring = clipHalfPlane(ring, boundary[i], boundary[(i + 1) % boundary.length], direction);
      return ring.length >= 3 && Math.abs(area(ring)) > 1e-8 ? ring : [];
    };
    // Partition convex road pieces against convex footprints without overlapping output pieces.
    const subtract = (polygon, cuts) => {
      let result = [polygon[0].slice(0, -1)];
      for (const cut of cuts) {
        if (!result.length) break;
        const boundary = cut[0].slice(0, -1), direction = Math.sign(area(boundary));
        const bounds = pointBounds(boundary), next = [];
        for (const ring of result) {
          if (!overlap(pointBounds(ring), bounds)) { next.push(ring); continue; }
          let inside = ring;
          for (let i = 0; i < boundary.length && inside.length >= 3; i++) {
            const a = boundary[i], b = boundary[(i + 1) % boundary.length];
            const outside = clipHalfPlane(inside, a, b, -direction);
            if (outside.length >= 3 && Math.abs(area(outside)) > 1e-8) next.push(outside);
            inside = clipHalfPlane(inside, a, b, direction);
          }
        }
        result = next;
      }
      return result.map(ring => [[...ring, ring[0]]]);
    };
    const junctionPolygons = (item, roads) => {
      const cuts = roads.map(edge => footprints.get(edge).polygon);
      for (const previous of nodeIndex.query(item.bounds)) {
        if (previous.order >= item.order || !overlap(item.bounds, previous.bounds)) continue;
        const point = [(Math.max(item.bounds[0], previous.bounds[0]) + Math.min(item.bounds[2], previous.bounds[2])) / 2,
          (Math.max(item.bounds[1], previous.bounds[1]) + Math.min(item.bounds[3], previous.bounds[3])) / 2];
        if (sameSurface(item.edge, previous.edge, point)) cuts.push(caps.get(previous.node));
      }
      return subtract(caps.get(item.node), cuts);
    };
    const addPolygons = (buffer, polygons, edge, owners = []) => {
      const candidates = owners.map(other => {
        const ring = footprints.get(other).polygon[0];
        return { edge: other, ring, direction: Math.sign(area(ring.slice(0, -1))) };
      });
      for (const polygon of polygons) {
        const rings = polygon.map(ring => ring.slice(0, -1).map(([x, y]) => new THREE.Vector2(x, y)));
        const [outer, ...holes] = rings;
        const faces = THREE.ShapeUtils.triangulateShape(outer, holes);
        const vertices = [outer, ...holes].flat();
        for (const face of faces) for (const index of face) {
          const { x, y } = vertices[index];
          const owner = candidates.find(({ ring, direction }) => {
            for (let i = 0; i < ring.length - 1; i++) {
              const a = ring[i], b = ring[i + 1], dx = b[0] - a[0], dy = b[1] - a[1];
              if (direction * (dx * (y - a[1]) - dy * (x - a[0])) < -1e-7 * Math.hypot(dx, dy)) return false;
            }
            return true;
          })?.edge ?? edge;
          buffer.push(x, surfacePose(this, owner, { x, y }, 0).height + .08, y);
        }
      }
    };
    const physicalKey = edge => `${edge.width ?? edge.kind}:${[edge.a, edge.b].sort().join(":")}`;
    const boundaries = new Map(), decorated = new Set();
    if (!this.stream) {
      for (const line of this.groundMap.collisionLines.all()) {
        const key = physicalKey(line.edge);
        if (!boundaries.has(key)) boundaries.set(key, []);
        boundaries.get(key).push(line);
      }
    }
    for (const edge of edges) {
      if (!isSurfaceRoad(edge)) continue;
      for (const node of [edge.a, edge.b]) {
        if (!junctions.has(node)) junctions.set(node, []);
        junctions.get(node).push(edge);
      }
    }
    const triangle = (array, a, b, c) => array.push(...a, ...b, ...c);
    const quad = (array, a, b, c, d) => { triangle(array, a, b, c); triangle(array, a, c, d); };
    const roadKey = edge => {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      return `${Math.floor((a[0] + b[0]) / 400)}:${Math.floor((a[1] + b[1]) / 400)}`;
    };
    const groups = new Map();
    for (const edge of edges) {
      const key = roadKey(edge);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(edge);
    }
    const distance = key => {
      const [x, y] = key.split(":").map(Number);
      return Math.hypot((x + .5) * 200 - this.camera.x, (y + .5) * 200 - this.camera.y);
    };
    const roads = this.stream ? [...groups].sort((a, b) => distance(a[0]) - distance(b[0]))
      .flatMap(([, edges]) => edges) : edges;
    const remaining = new Map([...groups].map(([key, edges]) => [key, edges.length]));
    for (const edge of roads) {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const r = roadWidth(this.data.driving, edge) / 2;
      const nx = -(b[1] - a[1]) / length, ny = (b[0] - a[0]) / length;
      const point = (p, side) => {
        const x = p[0] + nx * r * side, y = p[1] + ny * r * side;
        return [x, surfacePose(this, edge, { x, y }, 0).height + .08, y];
      };
      const key = roadKey(edge);
      if (!tiles.has(key)) tiles.set(key, { deck: [], shell: [], elevatedDeck: [],
        colors: { deck: [], elevatedDeck: [] }, markings: [], yellow: [], box: [],
        roadRanges: { deck: [], shell: [], elevatedDeck: [], markings: [] },
        railing: [], signal: [], signalRed: [] });
      const tile = tiles.get(key);
      const starts = Object.fromEntries(Object.keys(tile.roadRanges).map(kind => [kind, tile[kind].length / 3]));
      const bridge = isElevatedRoad(edge), tunnel = hasTunnelShell(edge);
      const along = ([x, y]) => ((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / length;
      const shellBlockIntervals = tunnel ? roadIndex.query(footprints.get(edge).bounds)
        .filter(other => other !== edge && !hasTunnelShell(other))
        .flatMap(other => polygonClipping.intersection(footprints.get(edge).polygon, footprints.get(other).polygon)
          .map(polygon => {
            const heightDifferences = polygon.flatMap(ring => ring.slice(0, -1).map(([x, y]) =>
              surfacePose(this, other, { x, y }, 0).height - surfacePose(this, edge, { x, y }, 0).height));
            if (Math.min(...heightDifferences) > WORLD_SCALE.tunnelClearance || Math.max(...heightDifferences) < 0)
              return null;
            const distances = polygon.flatMap(ring => ring.slice(0, -1).map(along));
            return [Math.max(0, Math.min(...distances) - .05), Math.min(length, Math.max(...distances) + .05)];
          }))
        .filter(interval => interval && interval[1] > interval[0])
        .concat((this.elevation?.tunnel_open_ranges?.[edge.id] ?? [])
          .map(([first, last]) => [first * length, last * length])) : [];
      const deckKind = bridge ? "elevatedDeck" : "deck";
      const tint = roadTint(edge);
      const lower = p => [p[0], p[1] - WORLD_SCALE.bridgeDeckThickness, p[2]];
      const upper = p => [p[0], p[1] + WORLD_SCALE.tunnelClearance, p[2]];
      const deckStart = tile[deckKind].length;
      const earlier = overlappingRoads(edge, footprints.get(edge).bounds)
        .filter(other => edgeOrder.get(other) < edgeOrder.get(edge))
        .map(other => ({ edge: other,
          overlap: intersection(footprints.get(edge).polygon, footprints.get(other).polygon) }))
        .filter(item => item.overlap.length);
      const breaks = earlier.flatMap(item => {
        const distances = item.overlap.map(p =>
          ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / length);
        const first = Math.min(...distances), last = Math.max(...distances);
        return [first - 8, first, last, last + 8].filter(value => value > 0 && value < length);
      }).concat(shellBlockIntervals.flatMap(([first, last]) => [first, last]))
        .sort((first, last) => first - last);
      const lateralBreaks = earlier.flatMap(item => item.overlap.map(p =>
        ((p[0] - a[0]) * nx + (p[1] - a[1]) * ny) / r))
        .filter(value => value > -1 + 1e-6 && value < 1 - 1e-6);
      const sections = [];
      for (const [start, end] of surfaceSegments(this, edge)) {
        const distance = p => ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / length;
        const first = distance(start), last = distance(end);
        const points = [start, ...breaks.filter(value => value > first + 1e-6 && value < last - 1e-6)
          .map(value => [a[0] + (b[0] - a[0]) * value / length, a[1] + (b[1] - a[1]) * value / length]), end];
        for (let i = 1; i < points.length; i++) {
          if (Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]) > 1e-6)
            sections.push([points[i - 1], points[i]]);
        }
      }
      for (const [start, end] of sections) {
        const al = point(start, -1), ar = point(start, 1),
          bl = point(end, -1), br = point(end, 1);
        const strips = this.elevation.road_junctions?.[edge.id] ? Math.ceil(r * 2) : 1;
        const sides = [...Array.from({ length: strips + 1 }, (_, i) => -1 + 2 * i / strips),
          ...lateralBreaks].sort((first, last) => first - last)
          .filter((value, i, values) => !i || value - values[i - 1] > 1e-6);
        for (let i = 1; i < sides.length; i++) {
          const left = sides[i - 1], right = sides[i];
          const vertices = [point(start, left), point(start, right), point(end, right), point(end, left)];
          const ring = vertices.map(vertex => snapped([vertex[0], vertex[2]]));
          const bounds = pointBounds(ring);
          const owners = earlier.filter(item => touches(bounds, footprints.get(item.edge).bounds))
            .map(item => item.edge).sort((a, b) => edgeOrder.get(a) - edgeOrder.get(b));
          const cuts = owners.map(other => footprints.get(other).polygon);
          if (!cuts.length) quad(tile[deckKind], ...vertices);
          else {
            ring.push(ring[0]);
            addPolygons(tile[deckKind], subtract([ring], cuts), edge, owners);
          }
        }
        if (bridge && !(this.elevation.node_quality?.[edge.a] && this.elevation.node_quality?.[edge.b])) {
          quad(tile.shell, lower(al), lower(bl), lower(br), lower(ar));
          quad(tile.shell, al, bl, lower(bl), lower(al));
          quad(tile.shell, ar, br, lower(br), lower(ar));
        }
        const sectionMiddle = (along(start) + along(end)) / 2;
        const shellBlocked = shellBlockIntervals.some(([first, last]) =>
          sectionMiddle >= first && sectionMiddle <= last);
        if (tunnel && !shellBlocked) {
          quad(tile.shell, al, bl, upper(bl), upper(al));
          quad(tile.shell, ar, br, upper(br), upper(ar));
          quad(tile.shell, upper(al), upper(ar), upper(br), upper(bl));
        }
      }
      for (let i = deckStart; i < tile[deckKind].length; i += 3)
        tile.colors[deckKind].push(tint.r, tint.g, tint.b);
      for (const node of [edge.a, edge.b]) {
        if (!elevatedNodes.has(node) || nodeSurfaces.get(node) !== edge) continue;
        const start = tile.elevatedDeck.length;
        const item = nodeData.get(node);
        const owners = overlappingRoads(edge, item.bounds).sort((a, b) => edgeOrder.get(a) - edgeOrder.get(b));
        addPolygons(tile.elevatedDeck, junctionPolygons(item, owners), edge, owners);
        for (let i = start; i < tile.elevatedDeck.length; i += 3)
          tile.colors.elevatedDeck.push(tint.r, tint.g, tint.b);
      }
      const stripe = (start, end, buffer, offset = 0) => {
        const q = (p, side) => {
          const x = p[0] + nx * (offset + side * WORLD_SCALE.markingWidth / 2),
            y = p[1] + ny * (offset + side * WORLD_SCALE.markingWidth / 2);
          return [x, surfacePose(this, edge, { x, y }, 0).height + .12, y];
        };
        const at = distance => {
          const t = distance / length;
          return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        };
        const p = at(start), qPoint = at(end);
        for (const [a, b] of surfaceSegments(this, edge, p, qPoint)) {
          quad(buffer, q(a, -1), q(a, 1), q(b, 1), q(b, -1));
        }
      };
      const markingRanges = roadMarkingRanges(this.data, edge);
      if (r * 2 >= 5.5) {
        const lanes = Math.max(1, Math.min(6, Number.parseInt(edge.lanes, 10) || 1));
        const dividers = lanes > 1 ? lanes - 1 : 1;
        for (let lane = 0; lane < dividers; lane++) {
          const offset = lanes > 1 ? -r + r * 2 * (lane + 1) / lanes : 0;
          for (let distance = 0; distance < length; distance += WORLD_SCALE.dashLength + WORLD_SCALE.dashGap) {
            for (const [first, last] of markingRanges) {
              const start = Math.max(distance, first * length), end = Math.min(distance + WORLD_SCALE.dashLength, last * length);
              if (end > start) stripe(start, end, tile.markings, offset);
            }
          }
        }
      }
      if (length > 12 && markingRanges.some(([first, last]) =>
        first * length <= length / 2 - WORLD_SCALE.arrowLength * .6
        && last * length >= length / 2 + WORLD_SCALE.arrowLength * .6)) {
        const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const arrow = (direction, side) => {
          const x = (a[0] + b[0]) / 2 + nx * side, y = (a[1] + b[1]) / 2 + ny * side;
          const front = WORLD_SCALE.arrowLength * .6, back = WORLD_SCALE.arrowLength * .4,
            halfWidth = Math.min(WORLD_SCALE.arrowWidth / 2, r * .2);
          const points = [[x + Math.cos(angle) * direction * front, y + Math.sin(angle) * direction * front],
            [x - Math.cos(angle) * direction * back + nx * halfWidth, y - Math.sin(angle) * direction * back + ny * halfWidth],
            [x - Math.cos(angle) * direction * back - nx * halfWidth, y - Math.sin(angle) * direction * back - ny * halfWidth]];
          triangle(tile.markings, ...points.map(([px, py]) =>
            [px, surfacePose(this, edge, { x: px, y: py }, 0).height + .13, py]));
        };
        arrow(1, edge.oneway ? 0 : -r * .5);
        if (!edge.oneway) arrow(-1, r * .5);
      }
      if (isSurfaceRoad(edge) && r >= 1.2 && length > .5) {
        const roadside = (distance, across, height) => {
          const x = a[0] + (b[0] - a[0]) * distance / length + nx * across;
          const y = a[1] + (b[1] - a[1]) * distance / length + ny * across;
          return [x, surfacePose(this, edge, { x, y }, 0).height + height, y];
        };
        const boundaryKey = physicalKey(edge);
        if (!decorated.has(boundaryKey)) {
          decorated.add(boundaryKey);
          const lines = this.stream ? this.groundMap.collisionLines.forEdge(edge) : boundaries.get(boundaryKey) ?? [];
          for (const line of lines) {
            const lateral = p => (p[0] - a[0]) * nx + (p[1] - a[1]) * ny;
            const side = Math.sign(lateral(line.a));
            if (!side || Math.abs(lateral(line.a) - side * r) > .02
                || Math.abs(lateral(line.b) - side * r) > .02
                || Math.abs(lateral(line.a) - lateral(line.b)) > .0001) continue;
            const lineLength = Math.hypot(line.b[0] - line.a[0], line.b[1] - line.a[1]);
            const heights = line.heights ?? [line.a, line.b].map(([x, y]) =>
              surfacePose(this, line.edge, { x, y }, 0).height);
            const at = (t, offset, height) => {
              const x = line.a[0] + (line.b[0] - line.a[0]) * t + nx * side * offset;
              const y = line.a[1] + (line.b[1] - line.a[1]) * t + ny * side * offset;
              const z = heights[0] * (1 - t) + heights[1] * t;
              return [x, z + height, y];
            };
            let intervals = [[0, 1]];
            const bounds = [Math.min(line.a[0], line.b[0]) - 24, Math.min(line.a[1], line.b[1]) - 24,
              Math.max(line.a[0], line.b[0]) + 24, Math.max(line.a[1], line.b[1]) + 24];
            for (const other of this.groundMap.roadIndex.query(bounds)) {
              if (!isSurfaceRoad(other) || other.way === edge.way) continue;
              const oa = this.nodes[other.a], ob = this.nodes[other.b];
              const otherLength = Math.hypot(ob[0] - oa[0], ob[1] - oa[1]);
              if (Math.abs(nx * (ob[0] - oa[0]) + ny * (ob[1] - oa[1])) / otherLength < .01) continue;
              const joins = [other.a, other.b].some(node => {
                const p = this.nodes[node];
                const t = ((p[0] - line.a[0]) * (line.b[0] - line.a[0])
                  + (p[1] - line.a[1]) * (line.b[1] - line.a[1])) / (lineLength * lineLength);
                return t >= -.01 && t <= 1.01 && Math.abs(lateral(p)) < .05
                  && junctions.get(node)?.some(joined => joined.way === edge.way);
              });
              if (joins) intervals = subtractIntervals(intervals,
                capsuleIntervals(line.a, line.b, this.groundMap.collisionLines.roads, other, -.03));
            }
            for (const [first, last] of intervals) {
              for (let from = first * lineLength + 4; from + 3 <= last * lineLength - 4; from += 3) {
                const start = at(from / lineLength, .8, 0), end = at((from + 3) / lineLength, .8, 0);
                const middle = at((from + 1.5) / lineLength, .8, 0);
                const footing = [[start[0] + nx * .035, start[2] + ny * .035],
                  [end[0] + nx * .035, end[2] + ny * .035],
                  [end[0] - nx * .035, end[2] - ny * .035],
                  [start[0] - nx * .035, start[2] - ny * .035]];
                footing.push(footing[0]);
                const bounds = pointBounds(footing);
                const supports = other => sameSurface(edge, other, [middle[0], middle[2]])
                  && [start, middle, end].every(([x, height, y]) =>
                    Math.abs(surfacePose(this, other, { x, y }, 0).height - height) <= .35);
                const surfaces = [
                  ...roadIndex.query(bounds).filter(supports).map(other => footprints.get(other).polygon),
                  ...nodeIndex.query(bounds).filter(item => supports(item.edge)).map(item => caps.get(item.node)),
                ];
                // An offset collision boundary is not necessarily above a rendered road surface.
                if (!surfaces.length || polygonClipping.difference([footing], ...surfaces).length) continue;
                for (const height of [.5, 1]) quad(tile.railing,
                  at(from / lineLength, .8, height), at((from + 3) / lineLength, .8, height),
                  at((from + 3) / lineLength, .8, height + .07), at(from / lineLength, .8, height + .07));
              }
            }
          }
        }
        if (length >= 15) for (const [node, atStart] of [[edge.a, true], [edge.b, false]]) {
          const crossStreet = junctions.get(node)?.some(other => other.name !== edge.name
            && other.name !== "Local road" && other.way !== edge.way);
          if (!crossStreet) continue;
          const center = atStart ? 7 : length - 7;
          const bars = Math.max(1, Math.floor((2 * r - 1.4) / 1.6) + 1);
          for (let bar = 0; bar < bars; bar++) {
            const lateral = (bar - (bars - 1) / 2) * 1.6;
            const begin = lateral - .45, end = lateral + .45;
            quad(tile.markings, roadside(center - 1.5, begin, .14), roadside(center - 1.5, end, .14),
              roadside(center + 1.5, end, .14), roadside(center + 1.5, begin, .14));
          }
          for (const side of [-1, 1]) {
            const pole = roadside(center, side * (r + 1.5), 0);
            const nearby = this.groundMap.roadIndex.query([pole[0] - 16, pole[2] - 16, pole[0] + 16, pole[2] + 16]);
            if (nearby.some(other => other !== edge && project({ x: pole[0], y: pole[2] },
              this.nodes[other.a], this.nodes[other.b]).distance < roadWidth(this.data.driving, other) / 2 + 1)) continue;
            const poleQuad = (width, bottom, top, buffer, across = side * (r + 1.5)) => quad(buffer,
              roadside(center - width, across, bottom), roadside(center + width, across, bottom),
              roadside(center + width, across, top), roadside(center - width, across, top));
            poleQuad(.06, .04, 4, tile.signal);
            poleQuad(.28, 3.2, 4, tile.signal);
            poleQuad(.12, 3.65, 3.85, tile.signalRed, side * (r + 1.48));
          }
        }
        const box = VERIFIED_YELLOW_BOXES.find(item => edge.name === item.road
          && item.nodes.includes(edge.a) && item.nodes.includes(edge.b)
          && item.nodes.every(node => junctions.get(node)?.some(other => other.name === item.crossing)));
        if (box) {
          const extension = Math.max(...box.nodes.flatMap(node => junctions.get(node)
            .filter(other => other.name === box.crossing)
            .map(other => roadWidth(this.data.driving, other) / 2)));
          const start = -extension, span = length + 2 * extension, low = -r + .3, high = r - .3;
          for (const direction of [-1, 1]) for (let offset = low - span; offset < high + span; offset += 3) {
            const first = direction > 0 ? Math.max(0, low - offset) : Math.max(0, offset - high);
            const last = direction > 0 ? Math.min(span, high - offset) : Math.min(span, offset - low);
            if (last <= first) continue;
            const across = t => offset + direction * t;
            quad(tile.box, roadside(start + first, across(first) - .07, .14),
              roadside(start + first, across(first) + .07, .14),
              roadside(start + last, across(last) + .07, .14),
              roadside(start + last, across(last) - .07, .14));
          }
        }
      }
      for (const kind of Object.keys(tile.roadRanges)) {
        const end = tile[kind].length / 3;
        if (end > starts[kind]) tile.roadRanges[kind].push({ edge, start: starts[kind], end });
      }
      remaining.set(key, remaining.get(key) - 1);
      if (this.stream && remaining.get(key) === 0) {
        this.addRoadTile(tile);
        tiles.delete(key);
      }
      yield;
    }
    for (const tile of tiles.values()) {
      this.addRoadTile(tile);
      yield;
    }
    if (this.curbWorkerPending || this.curbWorkerDone) {
      while (this.curbWorkerPending) yield;
    } else {
      const curbs = yield* this.curbMarkings();
      const curbTiles = new Map();
      for (let i = 0; i < curbs.length; i += 18) {
        const key = `${Math.floor((curbs[i] + curbs[i + 6]) / 400)}:${Math.floor((curbs[i + 2] + curbs[i + 8]) / 400)}`;
        if (!curbTiles.has(key)) curbTiles.set(key, []);
        curbTiles.get(key).push(...curbs.slice(i, i + 18));
      }
      for (const yellow of curbTiles.values()) {
        this.addRoadTile({ yellow });
        yield;
      }
    }
    this.addPilotBridge();
    for (const node of elevatedNodes) nodeRadii.delete(node);
    const jointTiles = new Map();
    let nodeSteps = 0;
    for (const node of nodeRadii.keys()) {
      const [x, y] = this.nodes[node];
      const key = `${Math.floor(x / 200)}:${Math.floor(y / 200)}`;
      if (!jointTiles.has(key)) jointTiles.set(key, { positions: [], colors: [], ranges: [] });
      const edge = nodeSurfaces.get(node), { positions, colors, ranges } = jointTiles.get(key), tint = roadTint(edge);
      const start = positions.length / 3;
      const item = nodeData.get(node);
      const owners = overlappingRoads(edge, item.bounds).sort((a, b) => edgeOrder.get(a) - edgeOrder.get(b));
      addPolygons(positions, junctionPolygons(item, owners), edge, owners);
      for (let i = start; i < positions.length / 3; i++) colors.push(tint.r, tint.g, tint.b);
      if (positions.length / 3 > start) ranges.push({ edge, start, end: positions.length / 3 });
      if (++nodeSteps % 4 === 0) yield;
    }
    for (const { positions, colors, ranges } of jointTiles.values()) {
      if (!positions.length) continue;
      this.addRoadJoints(positions, colors, ranges);
      yield;
    }
  }
  addPilotBridge() {
    const pilot = this.elevation.pilot;
    if (!pilot.triangles?.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(
      pilot.triangles.flatMap(triangle => triangle.flatMap(([x, y, z]) =>
        [x, z + pilot.estimated_vertical_offset_m, y])), 3));
    geometry.computeVertexNormals(); geometry.computeBoundingSphere(); geometry.computeBoundingBox();
    const material = new THREE.MeshStandardMaterial({ color: "#8b9693", roughness: 1, side: THREE.DoubleSide });
    const faded = material.clone();
    faded.transparent = true; faded.opacity = .12; faded.depthWrite = false;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = "official-LandsD-pilot-bridge-estimated-datum-alignment";
    this.scene.add(mesh);
    this.resources.push(material, faded);
    this.structures.push({ mesh, material, faded,
      edge: this.groundMap.unique.find(edge => edge.id === pilot.bridge) });
  }
  addRoadJoints(positions, colors, ranges) {
    if (!this.jointMaterial) {
      this.jointMaterial = new THREE.MeshBasicMaterial({ vertexColors: true, map: this.asphaltTexture,
        side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
      this.jointFaded = this.jointMaterial.clone();
      this.jointFaded.transparent = true; this.jointFaded.opacity = .12; this.jointFaded.depthWrite = false;
      this.resources.push(this.jointMaterial, this.jointFaded);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    const uv = [];
    for (let i = 0; i < positions.length; i += 3) uv.push(positions[i] / 12, positions[i + 2] / 12);
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    geometry.computeVertexNormals(); geometry.computeBoundingSphere(); geometry.computeBoundingBox();
    const joints = new THREE.Mesh(geometry, this.jointMaterial);
    joints.name = "continuous-shared-node-road-joints";
    this.scene.add(joints);
    this.addRoadFadeStructure(joints, this.jointMaterial, this.jointFaded, ranges);
  }
  addRoadFadeStructure(mesh, material, faded, ranges, kind) {
    const geometry = mesh.geometry;
    if (kind === "shell") {
      const position = geometry.getAttribute("position"), vertex = new THREE.Vector3();
      for (const range of ranges) {
        if (!isGarageShell(range.edge)) continue;
        range.count = range.end - range.start;
        range.bounds = new THREE.Box3();
        for (let i = range.start; i < range.end; i++)
          range.bounds.expandByPoint(vertex.fromBufferAttribute(position, i));
      }
    }
    geometry.setAttribute("roadFade", new THREE.BufferAttribute(
      new Float32Array(geometry.getAttribute("position").count), 1).setUsage(THREE.DynamicDrawUsage));
    this.roadFadeUniforms ??= {
      roadFadeSegment: { value: new THREE.Vector4() },
      roadFadeSize: { value: this.sceneSize },
    };
    const configure = (target, transparent) => {
      target.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, this.roadFadeUniforms);
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", "#include <common>\nattribute float roadFade;\nvarying float vRoadFade;")
          .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRoadFade = roadFade;");
        shader.fragmentShader = shader.fragmentShader
          .replace("#include <common>", `#include <common>
            varying float vRoadFade;
            uniform vec4 roadFadeSegment;
            uniform vec2 roadFadeSize;`)
          .replace("#include <opaque_fragment>", transparent ? `
            if (vRoadFade < 0.5) discard;
            vec2 p = gl_FragCoord.xy / roadFadeSize * 2.0 - 1.0;
            vec2 a = roadFadeSegment.xy, b = roadFadeSegment.zw, ab = b - a;
            float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 0.000001), 0.0, 1.0);
            vec2 origin = clamp(a + t * ab, vec2(-0.999), vec2(0.999));
            vec2 delta = p - origin;
            vec2 remaining = max(vec2(0.001), vec2(1.0) - sign(delta) * origin);
            float gradient = clamp(max(abs(delta.x) / remaining.x, abs(delta.y) / remaining.y), 0.0, 1.0);
            diffuseColor.a *= vRoadFade > 1.5 ? 0.12 : mix(0.12, 1.0, gradient);
            #include <opaque_fragment>` : `
            if (vRoadFade > 0.5) discard;
            #include <opaque_fragment>`);
      };
      target.customProgramCacheKey = () => transparent ? "road-fade-transparent" : "road-fade-solid";
    };
    configure(material, false);
    faded.opacity = 1;
    configure(faded, true);
    this.configureWetRoad(material);
    this.configureWetRoad(faded);
    const overlay = new THREE.Mesh(geometry, faded);
    overlay.visible = false;
    this.scene.add(overlay);
    this.structures.push({ mesh, material, faded, overlay, ranges, kind });
  }
  configureWetRoad(material) {
    this.wetRoadUniform ??= { value: 0 };
    this.wetRoadEye ??= { value: new THREE.Vector3() };
    const compile = material.onBeforeCompile, cacheKey = material.customProgramCacheKey();
    material.onBeforeCompile = (shader, renderer) => {
      compile(shader, renderer);
      shader.uniforms.wetRoadEnabled = this.wetRoadUniform;
      shader.uniforms.wetRoadEye = this.wetRoadEye;
      shader.vertexShader = `varying vec3 vWetRoadPoint;\n${shader.vertexShader}`
        .replace("#include <begin_vertex>", `#include <begin_vertex>
          vWetRoadPoint = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
      shader.fragmentShader = `uniform float wetRoadEnabled;
        uniform vec3 wetRoadEye;
        varying vec3 vWetRoadPoint;\n${shader.fragmentShader}`
        .replace("#include <opaque_fragment>", `
          vec3 wetView = normalize(wetRoadEye - vWetRoadPoint);
          float wetFresnel = pow(1.0 - clamp(wetView.y, 0.0, 1.0), 3.0);
          float wetPatch = 0.5 + 0.5 * sin(vWetRoadPoint.x * 0.07 + sin(vWetRoadPoint.z * 0.11));
          outgoingLight *= mix(1.0, 0.82, wetRoadEnabled);
          outgoingLight += vec3(0.05, 0.075, 0.085) * wetFresnel * wetPatch * wetRoadEnabled;
          #include <opaque_fragment>`);
    };
    material.customProgramCacheKey = () => `${cacheKey}:wet-road-1`;
  }
  roadFadeCandidates(raycaster) {
    if (!raycaster) return new Set();
    if (this.roadStructureSource !== this.structures || this.roadStructureCount !== this.structures.length) {
      const bounds = new Map();
      this.roadFadeOwners = new Map();
      this.garageFadeOwners = new Map();
      for (const structure of this.structures) {
        const { mesh, ranges, kind } = structure;
        mesh.geometry.computeBoundingBox();
        mesh.updateWorldMatrix(true, false);
        const box = mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
        bounds.set(structure, [box.min.x, box.min.z, box.max.x, box.max.z]);
        for (const { edge } of ranges ?? []) {
          if (!this.roadFadeOwners.has(edge)) this.roadFadeOwners.set(edge, new Set());
          this.roadFadeOwners.get(edge).add(structure);
          if (kind === "shell" && isGarageShell(edge)) {
            const way = edge.way ?? edge.id;
            if (!this.garageFadeOwners.has(way)) this.garageFadeOwners.set(way, new Set());
            this.garageFadeOwners.get(way).add(structure);
          }
        }
      }
      this.roadStructureIndex = new SpatialGrid(this.structures, structure => bounds.get(structure));
      this.roadStructureSource = this.structures;
      this.roadStructureCount = this.structures.length;
    }
    const origin = raycaster.ray.origin;
    const end = origin.clone().addScaledVector(raycaster.ray.direction, raycaster.far);
    return new Set(this.roadStructureIndex.query([
      Math.min(origin.x, end.x - 96), Math.min(origin.z, end.z - 96),
      Math.max(origin.x, end.x + 96), Math.max(origin.z, end.z + 96),
    ]));
  }
  updateRoadFades(raycaster) {
    const sources = new Set(), garageWays = new Set();
    const candidates = this.roadFadeCandidates(raycaster), fadedStructures = new Set();
    let nearest = null;
    for (const structure of new Set([...candidates, ...(this.fadedRoadStructures ?? [])])) {
      const { mesh, material, faded, ranges, edge, kind } = structure;
      const nearby = raycaster && candidates.has(structure);
      const hits = nearby ? raycaster.intersectObject(mesh, false) : [];
      if (!ranges) {
        mesh.material = hits.length ? faded : material;
        if (hits.length) fadedStructures.add(structure);
        if (edge && hits.length) {
          sources.add(edge);
          if (!nearest || hits[0].distance < nearest.distance) nearest = { ...hits[0], edge };
        }
        continue;
      }
      if (nearby && kind === "shell" && this.buildingFadeFrustum && this.buildingFadePlanes) {
        this.garageFadeBox ??= new THREE.Box3();
        for (const range of ranges) {
          if (!range.bounds || garageWays.has(range.edge.way ?? range.edge.id)) continue;
          if (this.buildingFadeFrustum.intersectsBox(this.garageFadeBox.copy(range.bounds).applyMatrix4(mesh.matrixWorld))
              && this.buildingIntersectsFadeWindow(mesh, range))
            garageWays.add(range.edge.way ?? range.edge.id);
        }
      }
      for (const hit of hits) {
        const range = ranges.find(item => hit.face.a >= item.start && hit.face.a < item.end);
        if (!range) throw new Error(`Missing road owner for ${mesh.name} vertex ${hit.face.a}`);
        if (kind === "shell" && isGarageShell(range.edge)) {
          garageWays.add(range.edge.way ?? range.edge.id);
          continue;
        }
        sources.add(range.edge);
        if (!nearest || hit.distance < nearest.distance) nearest = { ...hit, edge: range.edge };
      }
    }
    const connected = new Set(sources);
    if (nearest) {
      this.lens.updateMatrixWorld();
      const camera = this.lens.clone();
      camera.far = this.scene.fog?.far ?? camera.far;
      camera.updateProjectionMatrix();
      const frustum = new THREE.Frustum().setFromProjectionMatrix(
        new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const visible = edge => {
        const a = this.nodes[edge.a], b = this.nodes[edge.b];
        const heights = this.elevation.node_heights, margin = roadWidth(this.data.driving, edge) / 2 + 8;
        return frustum.intersectsBox(new THREE.Box3(
          new THREE.Vector3(Math.min(a[0], b[0]) - margin, Math.min(heights[edge.a], heights[edge.b]) - margin, Math.min(a[1], b[1]) - margin),
          new THREE.Vector3(Math.max(a[0], b[0]) + margin, Math.max(heights[edge.a], heights[edge.b]) + margin, Math.max(a[1], b[1]) + margin)));
      };
      const queue = [...sources];
      for (let i = 0; i < queue.length; i++) for (const node of [queue[i].a, queue[i].b]) {
        for (const edge of this.roadFadeNeighbors.get(node) ?? []) {
          if (!connected.has(edge) && visible(edge)) { connected.add(edge); queue.push(edge); }
        }
      }
      const edge = nearest.edge, a = this.nodes[edge.a], b = this.nodes[edge.b];
      const point = (node, coordinates) => new THREE.Vector3(coordinates[0],
        this.elevation.node_heights[node] + .08, coordinates[1]).applyMatrix4(this.lens.matrixWorldInverse);
      let first = point(edge.a, a), last = point(edge.b, b);
      const near = -this.lens.near;
      if (first.z >= near && last.z >= near) {
        first = nearest.point.clone().project(this.lens);
        last = first;
      } else {
        if (first.z >= near) first.lerp(last, (near - first.z) / (last.z - first.z));
        if (last.z >= near) last.lerp(first, (near - last.z) / (first.z - last.z));
        first.applyMatrix4(this.lens.projectionMatrix);
        last.applyMatrix4(this.lens.projectionMatrix);
      }
      this.roadFadeUniforms.roadFadeSegment.value.set(first.x, first.y, last.x, last.y);
    }
    if (!nearest && !garageWays.size && !this.roadFadeActive) {
      this.fadedRoadStructures = fadedStructures;
      return;
    }
    this.roadFadeActive = Boolean(nearest) || garageWays.size > 0;
    const affected = new Set([...candidates, ...(this.fadedRoadStructures ?? [])]);
    for (const edge of connected) for (const structure of this.roadFadeOwners?.get(edge) ?? []) affected.add(structure);
    for (const way of garageWays) for (const structure of this.garageFadeOwners?.get(way) ?? []) affected.add(structure);
    for (const structure of affected) {
      const { mesh, overlay, ranges, kind } = structure;
      if (!ranges) continue;
      const attribute = mesh.geometry.getAttribute("roadFade");
      let changed = false, active = false;
      for (const { edge, start, end } of ranges) {
        const value = kind === "shell" && isGarageShell(edge)
          ? garageWays.has(edge.way ?? edge.id) ? 2 : 0
          : sources.has(edge) ? 2 : connected.has(edge) ? 1 : 0;
        active ||= value > 0;
        if (attribute.array[start] !== value) {
          attribute.array.fill(value, start, end);
          changed = true;
        }
      }
      if (changed) attribute.needsUpdate = true;
      overlay.visible = active;
      if (active) fadedStructures.add(structure);
    }
    this.fadedRoadStructures = fadedStructures;
  }
  buildTaxiBays() {
    const bays = this.data.taxi_bays ?? [];
    for (const bay of bays) {
      taxiBayEdge(this, bay);
      if (bay.polygon.length !== 4) throw new Error(`Taxi bay ${bay.id} has an invalid polygon`);
    }
    if (!bays.length) return;
    const surface = [], markings = [];
    const quad = (buffer, a, b, c, d) => buffer.push(...a, ...b, ...c, ...a, ...c, ...d);
    const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    for (const bay of bays) {
      const edge = this.edges.get(bay.edge), [innerRear, outerRear, outerFront, innerFront] = bay.polygon;
      const vertex = (p, height) => [p[0], surfacePose(this, edge, { x: p[0], y: p[1] }, bay.heading).height + height, p[1]];
      const steps = Math.max(1, Math.ceil(bay.length / 2));
      for (let i = 0; i < steps; i++) {
        const t = i / steps, u = (i + 1) / steps;
        quad(surface, vertex(lerp(innerRear, innerFront, t), .08), vertex(lerp(outerRear, outerFront, t), .08),
          vertex(lerp(outerRear, outerFront, u), .08), vertex(lerp(innerRear, innerFront, u), .08));
      }
      for (let i = 0; i < 3; i++) {
        const a = bay.polygon[i], b = bay.polygon[i + 1];
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (!length) continue;
        const nx = -(b[1] - a[1]) / length * .08, ny = (b[0] - a[0]) / length * .08;
        const side = (p, sign) => vertex([p[0] + nx * sign, p[1] + ny * sign], .13);
        const count = Math.max(1, Math.ceil(length / 2));
        for (let j = 0; j < count; j++) {
          const first = lerp(a, b, j / count), last = lerp(a, b, (j + 1) / count);
          quad(markings, side(first, -1), side(first, 1), side(last, 1), side(last, -1));
        }
      }
    }
    for (const [name, positions, color] of [["taxi-bay-asphalt", surface, "#344349"],
      ["taxi-bay-markings", markings, "#e4e9dd"]]) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
      mesh.name = name; this.scene.add(mesh);
    }
    const canvas = document.createElement("canvas");
    canvas.width = 256; canvas.height = 96;
    const context = canvas.getContext("2d");
    context.fillStyle = "#e4e9dd"; context.font = "bold 72px sans-serif";
    context.textAlign = "center"; context.textBaseline = "middle"; context.fillText("TAXI", 128, 48);
    const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace;
    this.resources.push(texture);
    const geometry = new THREE.PlaneGeometry(5, 1.8);
    geometry.rotateX(-Math.PI / 2);
    const labels = new THREE.InstancedMesh(geometry,
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, side: THREE.DoubleSide }), bays.length);
    const transform = new THREE.Object3D();
    bays.forEach((bay, i) => {
      const p = lerp(bay.polygon[1], bay.polygon[3], .5), edge = this.edges.get(bay.edge);
      const pose = surfacePose(this, edge, { x: p[0], y: p[1] }, bay.heading);
      transform.position.set(p[0], pose.height + .15, p[1]);
      transform.rotation.set(0, -bay.heading, pose.pitch, "YXZ");
      transform.updateMatrix(); labels.setMatrixAt(i, transform.matrix);
    });
    labels.name = "taxi-bay-labels"; labels.computeBoundingSphere(); this.scene.add(labels);
  }
  buildTransport(features = this.data.transport ?? []) {
    const group = new THREE.Group(), resources = new Set();
    const own = resource => { resources.add(resource); return resource; };
    group.userData.transportResources = resources;
    try {
      this.populateTransport(group, own, features);
    } catch (error) {
      for (const resource of resources) resource.dispose();
      throw error;
    }
    this.disposeTransport();
    this.transportGroup = group;
    this.transportSource = this.data.transport;
    this.transportFeatures = features;
    this.scene.add(group);
  }
  onStreamUpdate() {
    this.streamUpdatePending = true;
  }
  processStreamUpdates(deadline) {
    if (this.streamUpdatePending && !this.streamUpdateTask) {
      this.streamUpdatePending = false;
      const view = this;
      this.streamUpdateTask = (function* () {
        view.refreshRainFootprints();
        yield;
        view.updateBoundaries();
        yield;
        view.updateTransport();
      })();
    }
    let steps = 0;
    while (this.streamUpdateTask && performance.now() < deadline && steps++ < 4)
      if (this.streamUpdateTask.next().done) this.streamUpdateTask = null;
  }
  updateTransport() {
    try {
      const features = this.visualRegion
        ? (this.data.transport ?? []).filter(({ point: [x, y] }) =>
          Number.isFinite(this.visualRegion.priority([x - 24, y - 24, x + 24, y + 24])))
        : this.data.transport ?? [];
      if (!this.transportFeatures || features.length !== this.transportFeatures.length
          || features.some((feature, index) => feature !== this.transportFeatures[index])) this.buildTransport(features);
    } catch (error) {
      console.error("3D transport construction failed", error);
      this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail: error.message }));
    }
  }
  disposeTransport() {
    if (!this.transportGroup) return;
    this.scene.remove(this.transportGroup);
    for (const resource of this.transportGroup.userData.transportResources) resource.dispose();
    this.transportGroup = null;
  }
  populateTransport(group, own, features = this.data.transport ?? []) {
    if (!features.length) return;
    const paints = this.transportPaints ??= new Map();
    const cachedPaint = (key, create) => {
      if (!paints.has(key)) paints.set(key, create());
      return paints.get(key);
    };
    this.groundMap.spatialIndexes();
    const placement = (point, roadside) => {
      const [x, y] = point;
      let nearest = null, distance = Infinity;
      for (const edge of this.groundMap.roadIndex.query([x - 20, y - 20, x + 20, y + 20])) {
        if (!isSurfaceRoad(edge)) continue;
        const candidate = project({ x, y }, this.nodes[edge.a], this.nodes[edge.b]).distance;
        if (candidate < distance) { nearest = edge; distance = candidate; }
      }
      let angle = 0, location = { x, y };
      if (nearest) {
        const a = this.nodes[nearest.a], b = this.nodes[nearest.b];
        const closest = project({ x, y }, a, b);
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const side = (x - closest.x) * -dy + (y - closest.y) * dx < 0 ? -1 : 1;
        if (roadside) {
          const offset = roadWidth(this.data.driving, nearest) / 2 + .5;
          const length = Math.hypot(dx, dy);
          location = { x: closest.x - dy / length * side * offset,
            y: closest.y + dx / length * side * offset };
        }
        angle = Math.atan2(-dy * side, dx * side);
      }
      const height = nearest && (roadside || distance <= roadWidth(this.data.driving, nearest) / 2 + 5)
        ? surfacePose(this, nearest, location, 0).height : terrainHeight(this.elevation, location.x, location.y);
      return { point: [location.x, location.y], height, angle };
    };
    const bayById = new Map((this.data.taxi_bays ?? []).map(bay => [bay.id, bay]));
    const transform = new THREE.Object3D();
    for (const kind of Object.keys(TRANSPORT_STYLES)) {
      const items = features.filter(feature => feature.kind === kind)
        .map(feature => {
          const bay = kind === "taxi" && bayById.get(feature.id);
          if (!bay) return { ...feature, ...placement(feature.point, kind === "bus" || kind === "taxi") };
          const [x, y] = bay.sign_point, edge = taxiBayEdge(this, bay);
          return { ...feature, point: bay.sign_point,
            height: surfacePose(this, edge, { x, y }, bay.heading).height, angle: -bay.heading };
        });
      if (!items.length) continue;
      const material = color => cachedPaint(color, () => new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
      const printed = (key, paint, width = 256, height = 128) => cachedPaint(key, () => {
        const canvas = document.createElement("canvas");
        canvas.width = width; canvas.height = height;
        paint(canvas.getContext("2d"), width, height);
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        return new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide });
      });
      const text = (label, background, color = "#ffffff") => printed(
        JSON.stringify(["text", label, background, color]), (c, w, h) => {
        c.fillStyle = background; c.fillRect(0, 0, w, h);
        c.fillStyle = color; c.font = "bold 64px sans-serif";
        c.textAlign = "center"; c.textBaseline = "middle"; c.fillText(label, w / 2, h / 2);
      });
      const instances = (name, geometry, paint, offsets, selected = items, rotation = 0) => {
        own(geometry);
        const tiles = new Map();
        for (const item of selected) {
          const key = `${Math.floor(item.point[0] / 200)}:${Math.floor(item.point[1] / 200)}`;
          if (!tiles.has(key)) tiles.set(key, []);
          tiles.get(key).push(item);
        }
        for (const tile of tiles.values()) {
          const mesh = own(new THREE.InstancedMesh(geometry, paint, tile.length * offsets.length));
          mesh.name = `transport-${kind}-${name}`;
          mesh.matrixAutoUpdate = false;
          let index = 0;
          for (const { point: [x, y], height, angle } of tile) for (const [dx, dy, dz] of offsets) {
            transform.rotation.set(0, angle + rotation, 0);
            transform.position.set(x + dx * Math.cos(angle) + dz * Math.sin(angle), height + dy,
              y - dx * Math.sin(angle) + dz * Math.cos(angle));
            transform.updateMatrix(); mesh.setMatrixAt(index++, transform.matrix);
          }
          mesh.computeBoundingSphere(); group.add(mesh);
        }
      };
      const box = (name, size, paint, offsets, selected, rotation) => {
        const geometry = own(new THREE.BoxGeometry(...size));
        if (Array.isArray(paint)) {
          const batches = new Map();
          for (const group of geometry.groups) {
            const material = paint[group.materialIndex];
            if (!batches.has(material)) batches.set(material, { index: group.materialIndex, vertices: [] });
            const vertices = batches.get(material).vertices;
            for (let i = group.start; i < group.start + group.count; i++) vertices.push(geometry.index.getX(i));
          }
          geometry.clearGroups();
          const indices = [];
          for (const { index, vertices } of batches.values()) {
            geometry.addGroup(indices.length, vertices.length, index);
            indices.push(...vertices);
          }
          geometry.setIndex(indices);
        }
        instances(name, geometry, paint, offsets, selected, rotation);
      };
      if (kind === "bus") {
        const roundel = printed("bus-roundel", (c, w, h) => {
          c.fillStyle = "#c92d35"; c.fillRect(0, 0, w, h);
          c.fillStyle = "#fff4d8"; c.beginPath(); c.arc(w / 2, h / 2, w * .41, 0, Math.PI * 2); c.fill();
          c.fillStyle = "#c92d35"; c.font = "bold 34px sans-serif"; c.textAlign = "center";
          c.fillText("巴士站", w / 2, 75);
          c.fillRect(86, 100, 84, 99);
          c.fillStyle = "#fff4d8";
          for (const y of [111, 143]) for (const x of [96, 133]) c.fillRect(x, y, 27, 21);
          c.fillStyle = "#303738"; c.fillRect(91, 194, 19, 13); c.fillRect(146, 194, 19, 13);
          c.fillStyle = "#c92d35"; c.font = "bold 19px sans-serif"; c.fillText("BUS STOP", w / 2, 226);
        }, 256, 256);
        const timetable = printed("bus-timetable", (c, w, h) => {
          c.fillStyle = "#f4edd8"; c.fillRect(0, 0, w, h);
          c.fillStyle = "#c92d35"; c.fillRect(0, 0, w, 52);
          c.fillStyle = "#ffffff"; c.font = "bold 22px sans-serif"; c.textAlign = "center";
          c.fillText("BUS", w / 2, 35);
          c.fillStyle = "#566269";
          for (let y = 75; y < h - 15; y += 20) c.fillRect(15, y, w - 30, 4);
        }, 128, 256);
        box("poles", [.1, 2.65, .1], material("#c92d35"), [[0, 1.325, 0]]);
        instances("signs", new THREE.CircleGeometry(.4, 24), roundel, [[-.065, 2.65, 0]], items, -Math.PI / 2);
        box("timetables", [.32, .85, .09], timetable, [[-.08, 1.65, 0]], items, -Math.PI / 2);
        box("bases", [.3, .12, .3], material("#686f69"), [[0, .06, 0]]);
      } else if (kind === "mtr") {
        const steel = material("#9caeaa"), stone = material("#b6b9ad");
        box("poles", [.1, 2.5, .1], steel, [[-1.25, 1.25, .15], [1.25, 1.25, .15],
          [-1.25, 1.25, 4.15], [1.25, 1.25, 4.15]]);
        const stations = new Map();
        for (const item of items) {
          const key = item.station?.name ? (item.station.id ?? item.station.name) : null;
          if (!stations.has(key)) stations.set(key, []);
          stations.get(key).push(item);
        }
        const drawEmblem = (c, x, y, radius) => {
          c.fillStyle = "#cc3348"; c.beginPath(); c.arc(x, y, radius, 0, Math.PI * 2); c.fill();
          c.fillStyle = "#ffffff"; c.font = `bold ${radius * 1.5}px sans-serif`;
          c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("M", x, y);
        };
        const signEdge = material("#26333f"), emblemEdge = material("#f0eee3");
        for (const selected of stations.values()) {
          const name = selected[0].station?.name, zh = name ? selected[0].station.zh : null;
          const banner = printed(JSON.stringify(["mtr-banner", name, zh]), (c, w, h) => {
            c.fillStyle = "#26333f"; c.fillRect(0, 0, w, h);
            c.strokeStyle = "#a9b5b2"; c.lineWidth = 10; c.strokeRect(5, 5, w - 10, h - 10);
            drawEmblem(c, 105, h / 2, 67);
            c.fillStyle = "#ffffff"; c.textAlign = "center"; c.textBaseline = "middle";
            if (zh) {
              c.font = "bold 62px sans-serif";
              c.fillText(zh.endsWith("站") ? zh : `${zh}站`, w / 2, 59, w - 360);
            }
            c.font = "46px sans-serif";
            c.fillText(name ? (/station$/i.test(name) ? name : `${name} Station`) : "MTR",
              w / 2, zh ? 140 : h / 2, w - 360);
          }, 1024, 192);
          box("signs", [2.4, .45, .12], [signEdge, signEdge, signEdge, signEdge, banner, banner],
            [[0, 2.45, .1]], selected);
        }
        const emblem = printed("mtr-emblem", (c, w, h) => {
          c.fillStyle = "#f0eee3"; c.fillRect(0, 0, w, h);
          drawEmblem(c, w / 2, h / 2, 105);
        }, 256, 256);
        box("emblem-posts", [.08, 1.1, .08], steel, [[-1.42, 2.65, .1]]);
        box("emblems", [.65, .65, .14], [emblemEdge, emblemEdge, emblemEdge, emblemEdge, emblem, emblem],
          [[-1.42, 3.2, .1]], items, -Math.PI / 2);
        box("parapets", [.18, .8, 4.3], stone, [[-1.3, .4, 2.1], [1.3, .4, 2.1]]);
        const exits = new Map();
        for (const item of items) {
          if (!item.ref) continue;
          if (!exits.has(item.ref)) exits.set(item.ref, []);
          exits.get(item.ref).push(item);
        }
        for (const [ref, selected] of exits) {
          const label = text(ref, "#e6bf55", "#17232a");
          box("exit-letters", [.24, .5, .9], [label, label, stone, stone, stone, stone],
            [[-1.3, 1.5, .7]], selected);
        }
        box("glazing", [.05, 1.3, 4.05], cachedPaint("mtr-glazing", () => new THREE.MeshBasicMaterial({
          color: "#6d9d96", transparent: true, opacity: .35, depthWrite: false, side: THREE.DoubleSide,
        })), [[-1.3, 1.45, 2.15], [1.3, 1.45, 2.15]]);
        box("handrails", [.08, .08, 4.3], steel, [[-1.15, .95, 2.1], [1.15, .95, 2.1]]);
        // A dark street-level portal suggests the stairwell without cutting the terrain mesh.
        box("opening", [2.35, 2.1, .08], material("#101d23"), [[0, 1.05, 4.2]]);
        box("landing", [2.4, .06, 4.2], material("#303d40"), [[0, .04, 2.1]]);
        const steps = Array.from({ length: 5 }, (_, i) => [0, .07 + i * .025, 3.8 - i * .35]);
        box("stair-treads", [2.15, .035, .3], material("#7c8984"), steps);
        const roof = [];
        for (let i = 0; i < 16; i++) {
          const a = Math.PI * i / 16, b = Math.PI * (i + 1) / 16;
          const first = [Math.cos(a) * 1.5, 2.1 + Math.sin(a) * .8],
            last = [Math.cos(b) * 1.5, 2.1 + Math.sin(b) * .8];
          for (const [p, z] of [[first, -.15], [first, 4.5], [last, 4.5],
            [first, -.15], [last, 4.5], [last, -.15]]) roof.push(p[0], p[1], z);
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(roof, 3));
        instances("canopies", geometry, material("#4e736a"), [[0, 0, 0]]);
      } else {
        const sign = printed("taxi-sign", (c, w, h) => {
          c.fillStyle = "#237e6d"; c.fillRect(0, 0, w, h);
          c.strokeStyle = "#e8eee8"; c.lineWidth = 5; c.strokeRect(4, 4, w - 8, h - 8);
          c.fillStyle = "#ffffff"; c.textAlign = "center"; c.textBaseline = "middle";
          c.font = "bold 30px sans-serif"; c.fillText("TAXI STAND", w / 2, 39, w - 20);
          c.font = "bold 49px sans-serif"; c.fillText("的士站", w / 2, 91, w - 20);
        });
        box("poles", [.12, 2.2, .12], material("#a9b5b2"), [[0, 1.1, 0]]);
        box("signs", [1, .5, .08], sign, [[0, 2.2, 0]], items, -Math.PI / 2);
      }
    }
  }
  addRoadTile(tile) {
    if (Object.keys(tile).length === 1 && tile.yellow?.length) {
      const positions = tile.yellow instanceof Float32Array ? tile.yellow : new Float32Array(tile.yellow);
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.computeBoundingSphere(); geometry.computeBoundingBox();
      if (!this.curbMaterial) {
        this.curbMaterial = new THREE.MeshBasicMaterial({ color: "#d3ac56", side: THREE.DoubleSide });
        this.resources.push(this.curbMaterial);
      }
      const mesh = new THREE.Mesh(geometry, this.curbMaterial);
      mesh.name = "street-details";
      mesh.userData.streetRanges = { yellow: [0, positions.length / 3] };
      this.scene.add(mesh);
      return;
    }
    const detailColors = { yellow: "#d3ac56", railing: "#b1bfba",
      signal: "#253438", signalRed: "#d36a5e" };
    const details = [], colors = [], ranges = {};
    for (const [kind, positions] of Object.entries(tile)) {
      if (!positions.length) continue;
      if (kind in detailColors) {
        ranges[kind] = [details.length / 3, positions.length / 3];
        for (const value of positions) details.push(value);
        const color = new THREE.Color(detailColors[kind]);
        for (let i = 0; i < positions.length; i += 3) colors.push(color.r, color.g, color.b);
        continue;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      const roadColors = tile.colors?.[kind];
      if (roadColors?.length) geometry.setAttribute("color", new THREE.Float32BufferAttribute(roadColors, 3));
      geometry.computeVertexNormals(); geometry.computeBoundingSphere(); geometry.computeBoundingBox();
      if (kind === "deck" || kind === "elevatedDeck") {
        const uv = [];
        for (let i = 0; i < positions.length; i += 3) uv.push(positions[i] / 12, positions[i + 2] / 12);
        geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
      }
      const material = new THREE.MeshBasicMaterial({
        color: roadColors?.length ? "#ffffff" : { deck: "#46545a", shell: "#788483",
          elevatedDeck: "#46545a", markings: "#c2d0bf", box: "#d3ac56" }[kind],
        vertexColors: Boolean(roadColors?.length),
        map: kind === "deck" || kind === "elevatedDeck" ? this.asphaltTexture : null, side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = kind === "box" ? "yellow-box-markings" : kind === "deck" || kind === "elevatedDeck"
        ? "level-separated-solid-road-decks" : "bridge-and-tunnel-shells";
      this.scene.add(mesh);
      this.resources.push(material);
      if (["deck", "shell", "elevatedDeck", "markings"].includes(kind)) {
        const faded = material.clone();
        faded.transparent = true; faded.opacity = .12; faded.depthWrite = false;
        this.resources.push(faded);
        if (tile.roadRanges) this.addRoadFadeStructure(mesh, material, faded, tile.roadRanges[kind], kind);
        else this.structures.push({ mesh, material, faded });
      }
    }
    if (details.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(details, 3));
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
      geometry.computeBoundingSphere(); geometry.computeBoundingBox();
      const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = "street-details";
      mesh.userData.streetRanges = ranges;
      this.scene.add(mesh);
      this.resources.push(material);
    }
  }
  refreshGroundDetail(x, y, image = null) {
    const half = this.detailSize / 2;
    const bounds = [x - half, y - half, x + half, y + half];
    if (image) {
      this.detailMap.backdropBounds = bounds;
      this.detailMap.backdropScale = this.detailScale;
    } else {
      this.detailMap.buildBackdrop(bounds, this.detailScale);
      const canvas = this.detailMap.backdrop;
      image = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    }
    this.groundDetail.position.set(x, 0.02, y);
    // Typed pixels avoid the GPU canvas/bitmap synchronization that stalls ANGLE.
    this.groundDetail.material.map.image = image;
    this.groundDetail.material.map.needsUpdate = true;
    if (this.elevation) {
      if (!this.detailSpareTexture) {
        // Allocate both mip chains at startup, never while replacing a driving texture.
        const texture = this.groundDetail.material.map;
        this.renderer.initTexture(texture);
        this.detailSpareTexture = texture.clone();
        this.detailSpareTexture.source = new THREE.Source(image);
        this.detailSpareTexture.needsUpdate = true;
        this.renderer.initTexture(this.detailSpareTexture);
        this.detailSpareTexture.generateMipmaps = false;
        this.resources.push(this.detailSpareTexture);
      }
      this.terrainDetailBounds.set(bounds[0], bounds[1], this.detailSize, this.detailSize);
      this.terrainDetailEnabled.value = this.overview ? 0 : 1;
    }
  }
  uploadGroundDetail() {
    const upload = this.detailUpload;
    const gl = this.renderer.getContext(), texture = this.detailSpareTexture;
    const handle = this.renderer.properties.get(texture).__webglTexture;
    if (!handle) throw new Error("Terrain detail upload requires an initialized texture");
    // The vendored copy helper queries five unpack states synchronously. Our renderer-owned
    // upload instead leaves those states at their WebGL defaults, keeping Three's binding cache in sync.
    this.renderer.state.bindTexture(gl.TEXTURE_2D, handle, gl.TEXTURE0);
    try {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, texture.flipY);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, texture.premultiplyAlpha);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, texture.unpackAlignment);
      for (const parameter of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT,
        gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_IMAGES]) gl.pixelStorei(parameter, 0);
      let budget = 2 * 1024 * 1024;
      while (upload.level < upload.levels.length) {
        const image = upload.levels[upload.level], rowBytes = image.width * 4;
        const rows = Math.min(image.height - upload.row, Math.floor(budget / rowBytes));
        if (!rows) break;
        const start = upload.row * rowBytes;
        gl.texSubImage2D(gl.TEXTURE_2D, upload.level, 0, image.height - upload.row - rows,
          image.width, rows, gl.RGBA, gl.UNSIGNED_BYTE,
          image.data.subarray(start, start + rows * rowBytes));
        budget -= rows * rowBytes;
        upload.row += rows;
        if (upload.row < image.height) break;
        upload.row = 0;
        upload.level++;
      }
    } finally {
      this.renderer.state.unbindTexture();
    }
    if (upload.level < upload.levels.length) return;
    const previous = this.groundDetail.material.map;
    this.groundDetail.material.map = this.detailSpareTexture;
    this.terrainDetailTexture.value = this.detailSpareTexture;
    this.detailSpareTexture.image = upload.levels[0];
    this.detailSpareTexture = previous;
    this.detailSpareTexture.generateMipmaps = false;
    this.detailMap.backdropBounds = [upload.x - this.detailSize / 2, upload.y - this.detailSize / 2,
      upload.x + this.detailSize / 2, upload.y + this.detailSize / 2];
    this.detailMap.backdropScale = this.detailScale;
    this.groundDetail.position.set(upload.x, .02, upload.y);
    this.terrainDetailBounds.set(this.detailMap.backdropBounds[0], this.detailMap.backdropBounds[1],
      this.detailSize, this.detailSize);
    this.detailVisualRevision = upload.revision;
    this.installedDetail = { x: upload.x, y: upload.y, shapes: upload.shapes,
      checkedRevision: upload.checkedRevision };
    this.detailUpload = null;
  }
  buildBoundaries() {
    this.boundaryOutline = new THREE.Mesh(new THREE.BufferGeometry(), this.smoothLineMaterial("#f15e5e", 0.8));
    this.boundaryOutline.name = "nearby-collision-boundaries";
    this.boundaryOutline.renderOrder = 3;
    this.boundaryOutline.visible = false;
    this.boundaryScene.add(this.boundaryOutline);
    this.directionLines = new THREE.Mesh(new THREE.BufferGeometry(), this.smoothLineMaterial("#c2d0bf", 1));
    this.directionLines.name = "road-direction-arrows";
    this.directionLines.renderOrder = 6;
    this.boundaryScene.add(this.directionLines);
    if (this.stream) {
      this.boundaryWorker = new Worker(new URL("./boundary-worker.mjs?v=transport-paint-1", import.meta.url), { type: "module" });
      this.boundaryWorker.onmessage = ({ data }) => this.receiveBoundaryChunk(data);
      this.boundaryWorker.onerror = event => {
        console.error("3D boundary worker failed", event.message);
        this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail: event.message }));
      };
      const { nodes, edges, driving, bounds, taxi_bays, gas_bays, branch_levels } = this.data;
      const elevation = this.elevation && {
        node_heights: this.elevation.node_heights, road_profiles: this.elevation.road_profiles,
        road_junctions: this.elevation.road_junctions, tunnel_profiles: this.elevation.tunnel_profiles,
      };
      this.boundaryWorker.postMessage({ type: "init",
        map: { nodes, edges, driving, bounds, taxi_bays, gas_bays, branch_levels, elevation },
        size: this.stream.manifest.size });
    }
    this.updateBoundaries();
  }
  updateDirections(x, y) {
    const segments = [], half = this.detailSize / 2;
    for (const arrow of this.groundMap.directionArrows()) {
      if (Math.abs(arrow.x - x) > half - 4 || Math.abs(arrow.y - y) > half - 4) continue;
      const point = (a, b) => [arrow.x + Math.cos(arrow.angle) * a - Math.sin(arrow.angle) * b,
        arrow.y + Math.sin(arrow.angle) * a + Math.cos(arrow.angle) * b];
      const tip = WORLD_SCALE.arrowLength / 2, halfWidth = WORLD_SCALE.arrowWidth / 2;
      segments.push([point(-tip, 0), point(tip, 0)], [point(0, -halfWidth), point(tip, 0)],
        [point(tip, 0), point(0, halfWidth)]);
    }
    const geometry = this.roundLineGeometry(segments, WORLD_SCALE.markingWidth, 0.06);
    this.directionLines.geometry.dispose();
    this.directionLines.geometry = geometry;
  }
  smoothLineMaterial(color, opacity = 0.85) {
    const material = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
    });
    material.onBeforeCompile = shader => {
      shader.uniforms.sceneDepth = { value: this.sceneTarget.depthTexture };
      shader.uniforms.outputSize = { value: this.outputSize };
      shader.uniforms.sceneSize = { value: this.sceneSize };
      shader.vertexShader = `attribute vec3 boundaryCoord;\nvarying vec3 vBoundaryCoord;\n${shader.vertexShader}`
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBoundaryCoord = boundaryCoord;");
      shader.fragmentShader = `uniform sampler2D sceneDepth;\nuniform vec2 outputSize;\nuniform vec2 sceneSize;\nvarying vec3 vBoundaryCoord;\n${shader.fragmentShader}`
        .replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>
          float depthTolerance = max(0.000002, fwidth(gl_FragCoord.z) * max(outputSize.x / sceneSize.x, outputSize.y / sceneSize.y) * 1.5);
          if (gl_FragCoord.z > texture2D(sceneDepth, gl_FragCoord.xy / outputSize).r + depthTolerance) discard;`)
        .replace("#include <opaque_fragment>", `
          vec3 coverage = smoothstep(vec3(0.0), max(fwidth(vBoundaryCoord), vec3(0.00001)), vBoundaryCoord);
          diffuseColor.a *= min(coverage.x, min(coverage.y, coverage.z));
          #include <opaque_fragment>`);
    };
    return material;
  }
  updateBoundaries() {
    if (this.stream) {
      this.boundaryChunks ??= new Map();
      for (const [key, tile] of this.boundaryChunks) {
        if (this.wantedBoundaryChunk(key)) continue;
        this.boundaryOutline.remove(tile);
        tile.geometry.dispose();
        this.boundaryChunks.delete(key);
      }
      this.requestBoundaryChunk();
      return;
    }
    const lines = this.groundMap.collisionLines.all();
    if (lines === this.boundaryLines) return;
    this.boundaryLines = lines;
    const geometry = this.boundaryGeometry(lines);
    for (const tile of [...this.boundaryOutline.children]) {
      tile.geometry.dispose();
      this.boundaryOutline.remove(tile);
    }
    this.boundaryOutline.geometry.dispose();
    this.boundaryOutline.geometry = geometry;
    if (this.elevation) {
      const tiles = new Map();
      for (const [index, { a, b }] of lines.entries()) {
        const key = `${Math.floor((a[0] + b[0]) / 160)}:${Math.floor((a[1] + b[1]) / 160)}`;
        if (!tiles.has(key)) tiles.set(key, []);
        const indices = tiles.get(key);
        for (let vertex = index * 54; vertex < (index + 1) * 54; vertex++) indices.push(vertex);
      }
      const point = new THREE.Vector3();
      for (const indices of tiles.values()) {
        const tileGeometry = new THREE.BufferGeometry();
        for (const [name, attribute] of Object.entries(geometry.attributes)) tileGeometry.setAttribute(name, attribute);
        tileGeometry.setIndex(indices);
        const bounds = new THREE.Box3();
        for (const index of indices) bounds.expandByPoint(point.fromBufferAttribute(geometry.getAttribute("position"), index));
        tileGeometry.boundingBox = bounds;
        tileGeometry.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
        const tile = new THREE.Mesh(tileGeometry, this.boundaryOutline.material);
        tile.renderOrder = this.boundaryOutline.renderOrder;
        this.boundaryOutline.add(tile);
      }
      geometry.setDrawRange(0, 0);
    }
  }
  requestBoundaryChunk() {
    if (this.boundaryPending) return;
    const keys = this.stream.desired ?? this.stream.cache.keys();
    const key = [...keys].find(key => this.wantedBoundaryChunk(key) && !this.boundaryChunks.has(key));
    if (key === undefined) return;
    const request = this.boundaryRequest = (this.boundaryRequest ?? 0) + 1;
    this.boundaryPending = { key, request };
    this.boundaryWorker.postMessage({ type: "build", key, request });
  }
  receiveBoundaryChunk({ key, request, positions, coverage }) {
    if (this.boundaryPending?.request !== request || this.boundaryPending.key !== key) return;
    this.boundaryPending = null;
    if (this.wantedBoundaryChunk(key)) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute("boundaryCoord", new THREE.BufferAttribute(coverage, 3));
      const tile = new THREE.Mesh(geometry, this.boundaryOutline.material);
      tile.renderOrder = this.boundaryOutline.renderOrder;
      this.boundaryOutline.add(tile);
      this.boundaryChunks.set(key, tile);
    }
    this.requestBoundaryChunk();
  }
  wantedBoundaryChunk(key) {
    if (!this.stream.cache.has(key) || this.stream.desired && !this.stream.desired.has(key)) return false;
    if (!this.visualRegion) return true;
    const [x, y] = key.split(":").map(Number), size = this.stream.manifest.size;
    return Number.isFinite(this.visualRegion.priority([x * size, y * size, (x + 1) * size, (y + 1) * size]));
  }
  boundaryGeometry(lines) {
    const positions = [], coverage = [];
    for (const { a, b, edge, startCap = true, endCap = true } of lines) {
      const heights = new Map();
      const vertex = (point, coord) => {
        const x = Math.fround(point[0]), y = Math.fround(point[1]);
        const key = `${x},${y}`;
        let height = heights.get(key);
        if (height === undefined) {
          height = surfacePose(this, edge, { x, y }, 0).height;
          heights.set(key, height);
        }
        positions.push(x, height + .14, y);
        coverage.push(...coord);
      };
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const nx = -(b[1] - a[1]) / length * COLLISION_LINE_WIDTH / 2,
        ny = (b[0] - a[0]) / length * COLLISION_LINE_WIDTH / 2;
      const vertices = [[a[0] + nx, a[1] + ny], [a[0] - nx, a[1] - ny],
        [b[0] - nx, b[1] - ny], [b[0] + nx, b[1] + ny]];
      for (const [triangle, indices] of [[0, [0, 1, 2]], [1, [0, 2, 3]]]) {
        for (const index of indices) {
          vertex(vertices[index], [triangle === 0 ? Number(index === 0) : Number(index === 2), 1, 1]);
        }
      }
      const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      for (const [centre, start, cap] of [[b, angle - Math.PI / 2, endCap], [a, angle + Math.PI / 2, startCap]]) {
        if (!cap) continue;
        for (let i = 0; i < 8; i++) {
          const rim = step => [
            centre[0] + Math.cos(start + step * Math.PI / 8) * COLLISION_LINE_WIDTH / 2,
            centre[1] + Math.sin(start + step * Math.PI / 8) * COLLISION_LINE_WIDTH / 2,
          ];
          // Only the curved rim fades; fan spokes and the join stay solid.
          vertex(centre, [1, 1, 1]);
          vertex(rim(i), [0, 1, 1]);
          vertex(rim(i + 1), [0, 1, 1]);
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("boundaryCoord", new THREE.Float32BufferAttribute(coverage, 3));
    return geometry;
  }
  lineGeometry(outlines, solidJoins = []) {
    const hasHoles = outlines.some(polygon => polygon.length > 1);
    const contourSegments = hasHoles ? outlines.flatMap(polygon => polygon.flatMap(ring =>
      ring.slice(1).map((point, i) => [ring[i], point]))) : [];
    const pending = [...outlines], shapes = [];
    // Narrow, concave holes can confuse hole-bridging triangulation. Cut through
    // each hole first, leaving simple polygons with the exact same perimeter.
    while (pending.length) {
      const polygon = pending.pop();
      if (polygon.length === 1) {
        shapes.push(new THREE.Shape(polygon[0].map(([px, py]) => new THREE.Vector2(px, -py))));
        continue;
      }
      const xs = polygon[1].map(point => point[0]);
      const split = (Math.min(...xs) + Math.max(...xs)) / 2;
      const points = polygon[0];
      const left = Math.min(...points.map(point => point[0])) - 1;
      const right = Math.max(...points.map(point => point[0])) + 1;
      const top = Math.min(...points.map(point => point[1])) - 1;
      const bottom = Math.max(...points.map(point => point[1])) + 1;
      for (const [a, b] of [[left, split], [split, right]]) {
        pending.push(...polygonClipping.intersection(polygon,
          [[[a, top], [b, top], [b, bottom], [a, bottom], [a, top]]]));
      }
    }
    const indexed = new THREE.ShapeGeometry(shapes);
    const indices = indexed.index.array, edgeCounts = new Map();
    const positions = indexed.getAttribute("position");
    const vertices = new Map();
    const vertexIds = Array.from({ length: positions.count }, (_, i) => {
      const point = `${positions.getX(i)}:${positions.getY(i)}`;
      if (!vertices.has(point)) vertices.set(point, vertices.size);
      return vertices.get(point);
    });
    const key = (a, b) => {
      a = vertexIds[a]; b = vertexIds[b];
      return a < b ? `${a}:${b}` : `${b}:${a}`;
    };
    for (let i = 0; i < indices.length; i += 3) {
      for (let j = 0; j < 3; j++) {
        const edge = key(indices[i + j], indices[i + (j + 1) % 3]);
        edgeCounts.set(edge, (edgeCounts.get(edge) ?? 0) + 1);
      }
    }
    const coordinates = [];
    const isContourEdge = (a, b) => {
      if (edgeCounts.get(key(a, b)) !== 1) return false;
      if (solidJoins.some(([from, to]) =>
        project({ x: positions.getX(a), y: -positions.getY(a) }, from, to).distance < .0002
        && project({ x: positions.getX(b), y: -positions.getY(b) }, from, to).distance < .0002)) return false;
      if (!hasHoles) return true;
      const x = (positions.getX(a) + positions.getX(b)) / 2;
      const y = -(positions.getY(a) + positions.getY(b)) / 2;
      return contourSegments.some(([from, to]) => {
        const dx = to[0] - from[0], dy = to[1] - from[1], length = dx * dx + dy * dy;
        const t = length ? Math.max(0, Math.min(1, ((x - from[0]) * dx + (y - from[1]) * dy) / length)) : 0;
        return Math.hypot(x - from[0] - t * dx, y - from[1] - t * dy) < 0.0002;
      });
    };
    for (let i = 0; i < indices.length; i += 3) {
      const boundary = [0, 1, 2].map(j =>
        isContourEdge(indices[i + (j + 1) % 3], indices[i + (j + 2) % 3]));
      for (let vertex = 0; vertex < 3; vertex++) {
        for (let component = 0; component < 3; component++) {
          coordinates.push(!boundary[component] || vertex === component ? 1 : 0);
        }
      }
    }
    const geometry = indexed.toNonIndexed();
    indexed.dispose();
    geometry.setAttribute("boundaryCoord", new THREE.Float32BufferAttribute(coordinates, 3));
    geometry.rotateX(-Math.PI / 2);
    return geometry;
  }
  configureBuildingFade(material, faded) {
    this.buildingFadeUniforms ??= {
      buildingFadeWindow: { value: new THREE.Vector4(0, 0, 1, 1) },
      buildingFadeSize: { value: this.sceneSize },
      buildingFadeLimits: { value: new THREE.Vector2() },
    };
    this.buildingFadeMaterials ??= new Map();
    const masked = material.clone();
    const compile = material.onBeforeCompile;
    const cacheKey = material.customProgramCacheKey();
    for (const [target, transparent] of [[masked, false], [faded, true]]) {
      target.onBeforeCompile = (shader, renderer) => {
        compile.call(target, shader, renderer);
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", "#include <common>\nattribute float buildingFade;\nvarying float vBuildingFade;")
          .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBuildingFade = buildingFade;");
        shader.fragmentShader = shader.fragmentShader
          .replace("#include <common>", "#include <common>\nvarying float vBuildingFade;")
          .replace("#include <opaque_fragment>", `
            if (vBuildingFade ${transparent ? "<=" : ">"} 0.0) discard;
            ${transparent ? "diffuseColor.a *= mix(1.0, opacity, vBuildingFade) / opacity;" : ""}
            #include <opaque_fragment>`);
      };
      target.customProgramCacheKey = () => `${cacheKey}-whole-building-fade-smooth-${transparent ? "faded" : "solid"}`;
    }
    faded.forceSinglePass = true;
    this.buildingFadeMaterials.set(material, { masked, faded });
    this.resources.push(material, masked, faded);
  }
  addBuildingFadeOverlay(mesh) {
    const fade = this.buildingFadeMaterials?.get(mesh.material);
    if (!fade) return;
    const geometry = mesh.geometry, position = geometry.getAttribute("position");
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    geometry.setAttribute("buildingFade", new THREE.BufferAttribute(new Float32Array(position.count), 1)
      .setUsage(THREE.DynamicDrawUsage));
    mesh.userData.cityFadeRanges ??= [{ start: 0, count: position.count,
      bounds: geometry.boundingBox, feature: { faded: false } }];
    const overlay = new THREE.Mesh(mesh.geometry, fade.faded);
    overlay.name = "building-fade-overlay";
    overlay.matrixAutoUpdate = false;
    overlay.visible = false;
    mesh.add(overlay);
    mesh.userData.buildingFadeOverlay = overlay;
  }
  updateBuildingFadeWindow() {
    if (!this.buildingFadeUniforms || this.overview) return;
    this.lens.updateMatrixWorld();
    this.taxi.updateWorldMatrix(true, true);
    const bounds = new THREE.Box2(), point = new THREE.Vector3();
    let far = 0;
    // Project each part's local bounds, avoiding an inflated world-axis box when the taxi turns.
    this.taxi.traverseVisible(part => {
      if (!part.geometry) return;
      if (!part.geometry.boundingBox) part.geometry.computeBoundingBox();
      const box = part.geometry.boundingBox;
      for (let corner = 0; corner < 8; corner++) {
        point.set(corner & 1 ? box.max.x : box.min.x, corner & 2 ? box.max.y : box.min.y,
          corner & 4 ? box.max.z : box.min.z).applyMatrix4(part.matrixWorld);
        far = Math.max(far, -point.clone().applyMatrix4(this.lens.matrixWorldInverse).z);
        point.project(this.lens);
        bounds.expandByPoint(new THREE.Vector2(point.x, point.y));
      }
    });
    if (bounds.isEmpty() || bounds.max.x <= bounds.min.x || bounds.max.y <= bounds.min.y)
      throw new Error("Cannot size building fade region: taxi has no visible projected geometry");
    const window = this.buildingFadeUniforms.buildingFadeWindow.value;
    window.set((bounds.min.x + bounds.max.x) / 2, (bounds.min.y + bounds.max.y) / 2,
      bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y);
    this.buildingFadeUniforms.buildingFadeLimits.value.set(this.taxi.position.y + .05, far);
    const crop = new THREE.Matrix4().set(
      1 / window.z, 0, 0, -window.x / window.z,
      0, 1 / window.w, 0, -window.y / window.w,
      0, 0, 1, 0, 0, 0, 0, 1,
    );
    this.buildingFadeFrustum ??= new THREE.Frustum();
    this.buildingFadeFrustum.setFromProjectionMatrix(
      crop.multiply(this.lens.projectionMatrix).multiply(this.lens.matrixWorldInverse));
    const back = new THREE.Vector3().setFromMatrixColumn(this.lens.matrixWorld, 2).normalize();
    this.buildingFadePlanes = [...this.buildingFadeFrustum.planes,
      new THREE.Plane(new THREE.Vector3(0, 1, 0), -this.buildingFadeUniforms.buildingFadeLimits.value.x),
      new THREE.Plane(back, far - back.dot(this.lens.position))];
  }
  buildingIntersectsFadeWindow(mesh, range) {
    const position = mesh.geometry.getAttribute("position"), index = mesh.geometry.index;
    const window = this.buildingFadeUniforms.buildingFadeWindow.value;
    const start = index ? 0 : range.start, end = index ? index.count : range.start + range.count;
    for (let i = start; i < end; i += 3) {
      let polygon = [0, 1, 2].map(j => new THREE.Vector3()
        .fromBufferAttribute(position, index ? index.getX(i + j) : i + j).applyMatrix4(mesh.matrixWorld));
      const normal = polygon[1].clone().sub(polygon[0]).cross(polygon[2].clone().sub(polygon[0]));
      const front = normal.dot(this.lens.position.clone().sub(polygon[0]));
      if (mesh.material.side === THREE.FrontSide && front <= 0
          || mesh.material.side === THREE.BackSide && front >= 0) continue;
      for (const plane of this.buildingFadePlanes) {
        const clipped = [];
        for (let j = 0; j < polygon.length; j++) {
          const a = polygon[j], b = polygon[(j + 1) % polygon.length];
          const da = plane.distanceToPoint(a), db = plane.distanceToPoint(b);
          if (da >= 0) clipped.push(a);
          if ((da >= 0) !== (db >= 0)) clipped.push(a.clone().lerp(b, da / (da - db)));
        }
        polygon = clipped;
        if (!polygon.length) break;
      }
      if (!polygon.length) continue;
      const points = polygon.map(p => {
        p.project(this.lens);
        return new THREE.Vector2((p.x - window.x) / window.z, (p.y - window.y) / window.w);
      });
      let inside = false;
      for (let j = 0; j < points.length; j++) {
        const a = points[j], b = points[(j + 1) % points.length], ab = b.clone().sub(a);
        const t = THREE.MathUtils.clamp(-a.dot(ab) / Math.max(ab.lengthSq(), 1e-12), 0, 1);
        if (a.clone().addScaledVector(ab, t).lengthSq() <= 1) return true;
        if ((a.y > 0) !== (b.y > 0) && a.x + (b.x - a.x) * -a.y / (b.y - a.y) > 0)
          inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  }
  cameraTaxiRay(position) {
    if (this.overview) return null;
    const direction = position.clone().add(new THREE.Vector3(0, 1, 0)).sub(this.lens.position);
    return new THREE.Raycaster(this.lens.position, direction.clone().normalize(), 0, direction.length());
  }
  updateBuildingFades(position, raycaster = this.cameraTaxiRay(position), now = performance.now()) {
    this.updateBuildingFadeWindow();
    this.buildingFadeBox ??= new THREE.Box3();
    this.buildingFadeViewBox ??= new THREE.Box3();
    for (const building of this.buildings) {
      const sphere = building.geometry.boundingSphere;
      building.visible = this.overview || sphere.center.distanceTo(position) < 220 + sphere.radius;
      if (building.userData.cityCanopy && building.name !== "elevated-park") continue;
      const platform = building.userData.cityPlatform || building.userData.cityPodium;
      const material = building.userData.cityPlatform ? this.platformMaterial
        : building.name === "elevated-park" ? this.parkMaterial
        : building.userData.cityFacility ? this.facilityMaterial
        : building.userData.cityAdvertisement ? this.advertMaterial
          : building.userData.cityLandmark ? this.landmarkMaterial : this.cityMaterial;
      const fade = this.buildingFadeMaterials?.get(material);
      if (!building.userData.buildingFadeOverlay && fade) {
        building.material = material;
        this.addBuildingFadeOverlay(building);
      }
      let active = false, changed = false;
      if (fade) {
        building.updateWorldMatrix(true, false);
        const platformHits = platform && building.visible && raycaster
          ? raycaster.intersectObject(building, false) : [];
        const attribute = building.geometry.getAttribute("buildingFade");
        for (const range of building.userData.cityFadeRanges) {
          let selected = false;
          if (building.visible && !this.overview) {
            if (platform) selected = platformHits.some(hit =>
              hit.point.y > position.y + .05
              && hit.face.a >= range.start && hit.face.a < range.start + range.count);
            else if (building.userData.cityAdvertisement) selected = range.feature.faded;
            else {
              const box = this.buildingFadeBox.copy(range.bounds).applyMatrix4(building.matrixWorld);
              const limits = this.buildingFadeUniforms.buildingFadeLimits.value;
              selected = box.max.y > limits.x && this.buildingFadeFrustum.intersectsBox(box)
                && -this.buildingFadeViewBox.copy(box).applyMatrix4(this.lens.matrixWorldInverse).max.z < limits.y
                && this.buildingIntersectsFadeWindow(building, range);
            }
          }
          if (!building.userData.cityAdvertisement) {
            const feature = range.feature;
            if (selected) {
              feature.fadeAmount = 1;
              feature.fadeRestoreStart = undefined;
            } else {
              if (feature.faded) feature.fadeRestoreStart = now;
              feature.fadeAmount = this.overview || !building.visible || this.reducedMotion
                || feature.fadeRestoreStart === undefined ? 0
                : Math.fround(THREE.MathUtils.clamp(1 - (now - feature.fadeRestoreStart) / 200, 0, 1));
              if (feature.fadeAmount === 0) feature.fadeRestoreStart = undefined;
            }
            feature.faded = selected;
          }
          const fadeAmount = range.feature.fadeAmount ?? Number(selected);
          if (attribute.getX(range.start) !== fadeAmount) {
            attribute.array.fill(fadeAmount, range.start, range.start + range.count);
            changed = true;
          }
          active ||= fadeAmount > 0;
        }
        if (changed) attribute.needsUpdate = true;
      }
      building.material = active ? fade.masked : material;
      if (building.userData.buildingFadeOverlay) building.userData.buildingFadeOverlay.visible = active;
    }
  }
  buildCity() {
    this.rainRoofHeightAt = new WeakMap();
    this.rainSurfaceHeights = new WeakMap();
    this.rainBuildingMetadata = new Map((this.elevation?.buildings ?? []).map(building =>
      [building.index, building]));
    this.refreshRainFootprints();
    const facade = document.createElement("canvas");
    facade.width = 64; facade.height = 64;
    const paint = facade.getContext("2d");
    paint.fillStyle = "#596366"; paint.fillRect(0, 0, 64, 64);
    paint.fillStyle = "#87908a"; paint.fillRect(0, 0, 64, 3);
    for (let column = 0; column < 4; column++) {
      const x = 5 + column * 15, lit = (column * 7) % 4 !== 0;
      paint.fillStyle = "#293b40"; paint.fillRect(x, 12, 11, 33);
      paint.fillStyle = lit ? (column % 2 ? "#cfb77c" : "#7eabb2") : "#4d737d";
      paint.fillRect(x + 1, 13, 9, 30);
      paint.fillStyle = "#536064"; paint.fillRect(x + 1, 28, 9, 2);
    }
    paint.fillStyle = "#a9a18a"; paint.fillRect(0, 49, 64, 4);
    paint.fillStyle = "#37464a"; paint.fillRect(0, 59, 64, 5);
    // Reserve a neutral roof texel instead of multiplying roof colors by the dark facade base.
    paint.fillStyle = "#ffffff"; paint.fillRect(0, 0, 4, 4);
    const texture = new THREE.CanvasTexture(facade);
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.resources.push(texture);
    this.cityMaterial = new THREE.MeshBasicMaterial({ map: texture, vertexColors: true });
    this.fadedCityMaterial = this.cityMaterial.clone();
    this.fadedCityMaterial.transparent = true;
    this.fadedCityMaterial.opacity = 0.12;
    this.fadedCityMaterial.depthWrite = false;
    const glass = document.createElement("canvas");
    glass.width = glass.height = 64;
    const glassPaint = glass.getContext("2d");
    glassPaint.fillStyle = "#8eaab0"; glassPaint.fillRect(0, 0, 64, 64);
    glassPaint.fillStyle = "#6e919c"; glassPaint.fillRect(2, 2, 60, 60);
    glassPaint.fillStyle = "#b5ced0"; glassPaint.fillRect(0, 0, 64, 3); glassPaint.fillRect(0, 0, 3, 64);
    glassPaint.fillStyle = "#9bb6bc"; glassPaint.fillRect(6, 6, 24, 45);
    const glassTexture = new THREE.CanvasTexture(glass);
    glassTexture.wrapS = glassTexture.wrapT = THREE.RepeatWrapping;
    glassTexture.colorSpace = THREE.SRGBColorSpace;
    glassTexture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.resources.push(glassTexture);
    this.landmarkMaterial = new THREE.MeshBasicMaterial({ map: glassTexture, vertexColors: true });
    this.fadedLandmarkMaterial = this.landmarkMaterial.clone();
    this.fadedLandmarkMaterial.transparent = true;
    this.fadedLandmarkMaterial.opacity = .12;
    this.fadedLandmarkMaterial.depthWrite = false;
    const adverts = advertTexture(this.renderer.capabilities.maxTextureSize);
    adverts.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.resources.push(adverts);
    this.advertMaterial = new THREE.MeshBasicMaterial({ map: adverts, alphaTest: .3 });
    this.advertTime = { value: 0 };
    this.advertMaterial.onBeforeCompile = shader => {
      shader.uniforms.advertTime = this.advertTime;
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform float advertTime;")
        .replace("#include <map_fragment>", `#include <map_fragment>
          if (vMapUv.y > 1.0 / 7.0) {
            float phase = floor(vMapUv.x * 8.0) + floor((1.0 - vMapUv.y) * 7.0) * 8.0;
            diffuseColor.rgb *= 0.85 + 0.40 * sin(advertTime * 1.6 + phase);
          }`);
    };
    this.advertMaterial.customProgramCacheKey = () => "city-advert-animation-2";
    this.fadedAdvertMaterial = this.advertMaterial.clone();
    this.fadedAdvertMaterial.transparent = true;
    this.fadedAdvertMaterial.opacity = .12;
    this.fadedAdvertMaterial.alphaTest = this.advertMaterial.alphaTest * this.fadedAdvertMaterial.opacity;
    this.fadedAdvertMaterial.depthWrite = false;
    const facilityMap = facilityTexture();
    facilityMap.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.resources.push(facilityMap);
    this.facilityMaterial = new THREE.MeshBasicMaterial({ map: facilityMap, side: THREE.DoubleSide });
    this.fadedFacilityMaterial = this.facilityMaterial.clone();
    this.fadedFacilityMaterial.transparent = true;
    this.fadedFacilityMaterial.opacity = .12;
    this.fadedFacilityMaterial.depthWrite = false;
    // The full-resolution road overlay samples scene depth, including translucent roofs.
    this.roofMaterial = new THREE.MeshBasicMaterial({ color: "#9cc2c5", transparent: true,
      opacity: .48, side: THREE.DoubleSide, forceSinglePass: true });
    this.roofPostMaterial = new THREE.MeshBasicMaterial({ color: "#647679" });
    this.parkMaterial = new THREE.MeshStandardMaterial({ color: "#355f48", roughness: 1, side: THREE.DoubleSide });
    this.platformMaterial = new THREE.MeshBasicMaterial({ vertexColors: true });
    this.fadedPlatformMaterial = this.platformMaterial.clone();
    this.fadedPlatformMaterial.transparent = true;
    this.fadedPlatformMaterial.opacity = .12;
    this.fadedPlatformMaterial.depthWrite = false;
    this.fadedParkMaterial = new THREE.MeshStandardMaterial({ color: "#355f48", roughness: 1,
      side: THREE.DoubleSide, transparent: true, opacity: .18, depthWrite: false });
    this.buildingFadeMaterials = new Map();
    for (const [opaque, faded] of [[this.cityMaterial, this.fadedCityMaterial],
      [this.landmarkMaterial, this.fadedLandmarkMaterial], [this.advertMaterial, this.fadedAdvertMaterial],
      [this.facilityMaterial, this.fadedFacilityMaterial],
      [this.parkMaterial, this.fadedParkMaterial],
      [this.platformMaterial, this.fadedPlatformMaterial]]) this.configureBuildingFade(opaque, faded);
    this.resources.push(this.roofMaterial, this.roofPostMaterial, this.parkMaterial, this.fadedParkMaterial);
    this.buildingCount = 0;
    this.buildings = [];
    if (this.stream) {
      this.cityGroups = new Map();
      this.cityQueue = [];
      return;
    }
    const task = this.cityGeometry(this.data.backdrop);
    let next = task.next();
    while (!next.done) next = task.next();
    this.buildings = next.value;
    this.buildingCount = this.data.backdrop.filter(shape =>
      shape.kind === "building" && !shape.model_replaced && shape.points.length >= 3).length;
  }
  prepareTunnelTerrainOpenings(edges) {
    const surfaceNodes = new Set(), incident = new Map();
    for (const edge of edges) {
      if (isSurfaceRoad(edge)) {
        surfaceNodes.add(edge.a); surfaceNodes.add(edge.b);
      } else if (hasTunnelShell(edge)) {
        for (const node of [edge.a, edge.b]) {
          if (!incident.has(node)) incident.set(node, []);
          incident.get(node).push(edge);
        }
      }
    }
    const distance = new Map(), queue = [];
    for (const node of surfaceNodes) if (incident.has(node)) {
      distance.set(node, 0); queue.push(node);
    }
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i], start = distance.get(node);
      for (const edge of incident.get(node) ?? []) {
        const other = edge.a === node ? edge.b : edge.a;
        const length = Math.hypot(this.nodes[edge.b][0] - this.nodes[edge.a][0],
          this.nodes[edge.b][1] - this.nodes[edge.a][1]);
        const end = start + length;
        if (end < TUNNEL_APPROACH_LENGTH && end < (distance.get(other) ?? Infinity)) {
          distance.set(other, end); queue.push(other);
        }
      }
    }
    this.tunnelTerrainOpenings = new Map();
    for (const edge of edges) {
      if (!hasTunnelShell(edge) || isSurfaceRoad(edge)) continue;
      const length = Math.hypot(this.nodes[edge.b][0] - this.nodes[edge.a][0],
        this.nodes[edge.b][1] - this.nodes[edge.a][1]);
      if (!length) continue;
      const ranges = [];
      if (distance.has(edge.a))
        ranges.push([0, Math.min(1, (TUNNEL_APPROACH_LENGTH - distance.get(edge.a)) / length)]);
      if (distance.has(edge.b))
        ranges.push([Math.max(0, 1 - (TUNNEL_APPROACH_LENGTH - distance.get(edge.b)) / length), 1]);
      if (ranges.length) this.tunnelTerrainOpenings.set(edge.id, ranges);
    }
  }
  groundSurfaceHeight(x, y, edges) {
    let height = terrainHeight(this.elevation, x, y);
    for (const edge of edges) {
      const openings = this.elevation.tunnel_open_ranges?.[edge.id] ?? [];
      const portals = this.tunnelTerrainOpenings?.get(edge.id) ?? [];
      if (!isSurfaceRoad(edge) && !openings.length && !portals.length) continue;
      const a = this.nodes[edge.a], b = this.nodes[edge.b], projection = project({ x, y }, a, b);
      if (portals.length) {
        const spacing = this.elevation.terrain.spacing, margin = Math.SQRT2 * spacing;
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const along = Math.min(...portals.map(([first, last]) =>
          Math.max(first - projection.t, 0, projection.t - last) * length));
        const lateral = Math.max(0, projection.distance - roadWidth(this.data.driving, edge) / 2);
        const weight = (1 - THREE.MathUtils.smoothstep(along, margin, margin + spacing))
          * (1 - THREE.MathUtils.smoothstep(lateral, margin, margin + spacing));
        if (weight > 0) {
          // Leave room for terrain triangle interpolation and curved junction profiles.
          const road = Math.min(...[-margin, 0, margin].map(offset => {
            const t = THREE.MathUtils.clamp(projection.t + offset / length, 0, 1);
            return surfacePose(this, edge, { x: a[0] + (b[0] - a[0]) * t,
              y: a[1] + (b[1] - a[1]) * t }, 0).height;
          })) - 1.12;
          height = Math.min(height, height + (road - height) * weight);
        }
      }
      if (projection.distance >= roadWidth(this.data.driving, edge) / 2 + 12) continue;
      if (!isSurfaceRoad(edge)) {
        const margin = Math.SQRT2 * this.elevation.terrain.spacing;
        const fraction = margin / Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (!openings.some(([first, last]) => projection.t >= first - fraction && projection.t <= last + fraction)) continue;
      }
      height = Math.min(height, surfacePose(this, edge, { x, y }, 0).height - .12);
    }
    return height;
  }
  renderedGroundHeight(x, z) {
    const { geometry, position } = this.ground;
    const { width, height, widthSegments, heightSegments } = geometry.parameters;
    const u = THREE.MathUtils.clamp((x - position.x + width / 2) * widthSegments / width, 0, widthSegments);
    const v = THREE.MathUtils.clamp((z - position.z + height / 2) * heightSegments / height, 0, heightSegments);
    const col = Math.min(Math.floor(u), widthSegments - 1), row = Math.min(Math.floor(v), heightSegments - 1);
    const dx = u - col, dz = v - row, a = row * (widthSegments + 1) + col, b = a + widthSegments + 1;
    const vertices = geometry.getAttribute("position");
    const h00 = vertices.getY(a), h10 = vertices.getY(a + 1), h01 = vertices.getY(b), h11 = vertices.getY(b + 1);
    // Match the rendered cell's two triangles, not bilinear interpolation of the original elevation grid.
    return position.y + (dx + dz <= 1
      ? h00 + (h10 - h00) * dx + (h01 - h00) * dz
      : h11 + (h01 - h11) * (1 - dx) + (h10 - h11) * (1 - dz));
  }
  buildingGround([left, top, right, bottom]) {
    const { geometry, position } = this.ground;
    const { width, height, widthSegments, heightSegments } = geometry.parameters;
    const col = x => Math.max(0, Math.min(widthSegments, (x - position.x + width / 2) * widthSegments / width));
    const row = y => Math.max(0, Math.min(heightSegments, (y - position.z + height / 2) * heightSegments / height));
    const vertices = geometry.getAttribute("position");
    // Include every terrain cell under the footprint so even long walls cannot bridge over a dip.
    let low = Infinity;
    for (let j = Math.floor(row(top)); j <= Math.ceil(row(bottom)); j++)
      for (let i = Math.floor(col(left)); i <= Math.ceil(col(right)); i++)
        low = Math.min(low, vertices.getY(j * (widthSegments + 1) + i));
    return low + position.y;
  }
  buildingHeight(footprint, metadata) {
    let height = metadata?.height ?? WORLD_SCALE.fallbackBuildingHeight;
    if (metadata?.model || (metadata?.min_height ?? 0) !== 0
        || !(metadata?.temporary === true || metadata?.prefabricated === true
          || metadata?.quality === "estimated-default-18m")) return height;
    this.underFlyoverHeights ??= new WeakMap();
    if (this.underFlyoverHeights.has(footprint)) return this.underFlyoverHeights.get(footprint);
    const points = footprint.points, base = metadata?.base ?? 0;
    for (const edge of this.groundMap.roadIndex.query(pointBounds(points))) {
      if (!isElevatedRoad(edge) || isTunnelRoad(edge)
          || roadLayer(edge) <= (Number(metadata?.building_layer) || 0)) continue;
      const road = roadFootprint(this, edge);
      if (!road) continue;
      const sample = (x, y) => {
        // Leave 0.5 m for the estimated bridge underside, including the extrusion's 0.05 m offset.
        height = Math.min(height, surfacePose(this, edge, { x, y }, 0).height - base - .55);
      };
      for (const polygon of polygonClipping.intersection([points], [road])) {
        for (const ring of polygon) for (let i = 1; i < ring.length; i++)
          for (const segment of surfaceSegments(this, edge, ring[i - 1], ring[i]))
            for (const [x, y] of segment) sample(x, y);
        const [left, top, right, bottom] = pointBounds(polygon[0]);
        for (let x = Math.ceil(left); x <= right; x++) for (let y = Math.ceil(top); y <= bottom; y++)
          if (pointInFootprint([x, y], polygon[0]) && !polygon.slice(1).some(hole => pointInFootprint([x, y], hole)))
            sample(x, y);
      }
    }
    height = Math.max(0, height);
    this.underFlyoverHeights.set(footprint, height);
    return height;
  }
  *buildingRoadClearances(points) {
    if (!this.groundMap?.roadIndex) return [];
    const clearances = [], seen = new Set(), unsafe = new Set(this.data.clearance_closed_segments ?? []);
    let examined = 0;
    for (const edge of this.groundMap.roadIndex.query(pointBounds(points))) {
      if (++examined % 16 === 0) yield;
      if (unsafe.has(segmentKey(edge))) continue;
      const key = edge.way === undefined ? edge.id
        : `${edge.way}:${[edge.a, edge.b].sort().join(":")}:${roadWidth(this.data.driving, edge)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const footprint = roadFootprint(this, edge);
      if (!footprint || !polygonClipping.intersection([points], [footprint]).length) continue;
      const start = this.nodes[edge.a], end = this.nodes[edge.b];
      const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
      const ux = (end[0] - start[0]) / length, uy = (end[1] - start[1]) / length;
      const radius = roadWidth(this.data.driving, edge) / 2 + .05;
      const heightAt = (point, side) => surfacePose(this, edge,
        { x: point[0] - uy * radius * side, y: point[1] + ux * radius * side }, 0).height;
      const segments = this.elevation?.node_heights ? surfaceSegments(this, edge) : [[start, end]];
      for (const [first, last] of segments) {
        const variation = Math.max(...[-1, 0, 1].map(side =>
          Math.abs(heightAt(last, side) - heightAt(first, side))));
        const steps = Math.max(1, Math.ceil(variation / .5));
        for (let step = 0; step < steps; step++) {
          const at = t => [first[0] + (last[0] - first[0]) * t, first[1] + (last[1] - first[1]) * t];
          const a = at(step / steps), b = at((step + 1) / steps);
          const before = Math.hypot(a[0] - start[0], a[1] - start[1]) < 1e-6 ? radius : .01;
          const after = Math.hypot(b[0] - end[0], b[1] - end[1]) < 1e-6 ? radius : .01;
          const corner = (point, along, side) =>
            [point[0] + ux * along - uy * radius * side, point[1] + uy * along + ux * radius * side];
          const ring = [corner(a, -before, -1), corner(a, -before, 1),
            corner(b, after, 1), corner(b, after, -1)];
          ring.push(ring[0]);
          const overlap = polygonClipping.intersection([points], [ring]);
          if (!overlap.length) continue;
          let low = Infinity, high = -Infinity;
          const sample = ([x, y]) => {
            const height = surfacePose(this, edge, { x, y }, 0).height;
            low = Math.min(low, height); high = Math.max(high, height);
          };
          for (const polygon of overlap) for (const boundary of polygon)
            for (let i = 1; i < boundary.length; i++) {
              sample(boundary[i - 1]); sample(boundary[i]);
              sample([(boundary[i - 1][0] + boundary[i][0]) / 2,
                (boundary[i - 1][1] + boundary[i][1]) / 2]);
            }
          for (const point of [a, b, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]])
            if (pointInFootprint(point, points)) sample(point);
          const exactLow = low - WORLD_SCALE.bridgeDeckThickness - .03, exactHigh = high + 5.23;
          // Quantize only the rendered cut to avoid hundreds of almost-identical building slices.
          clearances.push({ ring, bounds: pointBounds(ring), exactLow, exactHigh,
            low: Math.floor(exactLow * 2) / 2, high: Math.ceil(exactHigh * 2) / 2 });
        }
      }
    }
    return clearances;
  }
  buildingLayerOverlaps(footprints, metadata) {
    const layered = footprints.flatMap((footprint, i) => {
      if (footprint.kind !== "building" || footprint.model_replaced || footprint.points.length < 3) return [];
      const building = metadata(footprint, i), layer = Number(building?.building_layer) || 0;
      if (building?.model || (building?.min_height ?? 0) !== 0) return [];
      const height = this.buildingHeight(footprint, building);
      if (height <= 0) return [];
      return [{ footprint, building, bounds: pointBounds(footprint.points), layer,
        order: footprint.id ?? building?.index ?? i,
        roof: (building?.base ?? 0) + height }];
    });
    const index = new SpatialGrid(layered, item => item.bounds, 60), overlaps = new Map();
    for (const { footprint, bounds: [left, top, right, bottom], layer, roof, order } of layered) {
      const blockers = index.query([left, top, right, bottom]).filter(other =>
        (other.roof > roof || other.roof === roof && (other.layer > layer
          || other.layer === layer && other.order > order))
        && left < other.bounds[2] && right > other.bounds[0] && top < other.bounds[3] && bottom > other.bounds[1]);
      if (blockers.length) overlaps.set(footprint, blockers);
    }
    return overlaps;
  }
  buildCanopy(footprint, cover, posts) {
    const points = footprint.points;
    const ring = points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1]
      ? points.slice(0, -1) : points;
    let longest = 0, ux = 1, uz = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x, z] = ring[i], [nx, nz] = ring[(i + 1) % ring.length];
      const length = Math.hypot(nx - x, nz - z);
      if (length > longest) { longest = length; ux = (nx - x) / length; uz = (nz - z) / length; }
    }
    const local = ring.map(([x, z]) => new THREE.Vector2(x * ux + z * uz, z * ux - x * uz));
    const bounds = new THREE.Box2().setFromPoints(local);
    const { x: span, y: width } = bounds.getSize(new THREE.Vector2());
    if (span < .1 || width < .1) return;
    const world = (u, v) => ({ x: u * ux - v * uz, y: u * uz + v * ux });
    const cuts = u => {
      const intersections = [];
      for (let i = 0; i < local.length; i++) {
        const a = local[i], b = local[(i + 1) % local.length];
        if ((a.x > u) !== (b.x > u))
          intersections.push(a.y + (b.y - a.y) * (u - a.x) / (b.x - a.x));
      }
      return intersections.sort((a, b) => a - b);
    };
    const contains = ([x, z]) => {
      const v = z * ux - x * uz;
      return cuts(x * ux + z * uz).filter(crossing => crossing > v).length % 2 !== 0;
    };
    const xs = ring.map(p => p[0]), zs = ring.map(p => p[1]);
    const roads = this.groundMap.roadIndex.query([
      Math.min(...xs) - 12, Math.min(...zs) - 12, Math.max(...xs) + 12, Math.max(...zs) + 12,
    ]).filter(edge => !hasTunnelShell(edge));
    let eave = Math.max(...ring.map(([x, z]) => terrainHeight(this.elevation, x, z))) + 2.8;
    for (const edge of roads) {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz);
      if (!length) continue;
      const radius = roadWidth(this.data.driving, edge) / 2 + COLLISION_LINE_WIDTH / 2;
      const raiseEave = (x, y) => {
        eave = Math.max(eave, surfacePose(this, edge, { x, y }, 0).height + 5.2);
      };
      // Include short overlaps at footprint corners and the rounded ends of the road.
      for (const [x, y] of ring) {
        if (project({ x, y }, a, b).distance <= radius) raiseEave(x, y);
      }
      const count = Math.ceil(length / 2);
      for (let i = 0; i <= count; i++) {
        const x = a[0] + dx * i / count, y = a[1] + dz * i / count;
        for (const side of [-1, -.5, 0, .5, 1]) {
          const px = x - dz / length * radius * side, py = y + dx / length * radius * side;
          if (contains([px, py])) raiseEave(px, py);
        }
      }
    }
    const heightAt = v => eave + Math.min(1.8, width * .14) * (1 - (2 * (v - bounds.min.y) / width - 1) ** 2);
    this.rainRoofHeightAt.set(footprint, ({ x, z }) => heightAt(z * ux - x * uz));
    const split = (a, b, c, depth) => {
      if (!depth) {
        for (const { x: u, y: v } of [a, b, c]) {
          const point = world(u, v);
          cover.push(point.x, heightAt(v), point.y);
        }
        return;
      }
      const ab = a.clone().lerp(b, .5), bc = b.clone().lerp(c, .5), ca = c.clone().lerp(a, .5);
      split(a, ab, ca, depth - 1); split(ab, b, bc, depth - 1);
      split(ca, bc, c, depth - 1); split(ab, bc, ca, depth - 1);
    };
    const triangles = THREE.ShapeUtils.triangulateShape(local, []);
    for (const [a, b, c] of triangles) split(local[a], local[b], local[c], 2);
    if (!triangles.length) return;
    const rows = Math.max(2, Math.min(20, Math.ceil(span / 12)));
    for (let row = 0; row < rows; row++) {
      const u = bounds.min.x + span * (row + .5) / rows, limits = cuts(u);
      if (limits.length < 2) continue;
      const first = limits[0], last = limits.at(-1);
      const inset = Math.min(.5, (last - first) * .14);
      for (const v of [first + inset, last - inset]) {
        const point = world(u, v);
        if (!contains([point.x, point.y]) || roads.some(edge =>
          project(point, this.nodes[edge.a], this.nodes[edge.b]).distance <= roadWidth(this.data.driving, edge) / 2 + .4)) continue;
        const base = terrainHeight(this.elevation, point.x, point.y);
        const height = heightAt(v) - base, size = Math.min(.45, Math.max(.12, width * .05));
        const geometry = new THREE.BoxGeometry(size, height, size);
        const positions = geometry.getAttribute("position");
        for (let i = 0; i < geometry.index.count; i++) {
          const j = geometry.index.getX(i);
          posts.push(point.x + positions.getX(j), base + height / 2 + positions.getY(j), point.y + positions.getZ(j));
        }
        geometry.dispose();
      }
    }
  }
  *cityGeometry(footprints, layerOverlaps) {
    this.rainSurfaceHeights ??= new WeakMap();
    this.gasBayIndex ??= new SpatialGrid(this.data.gas_bays ?? [], bay => pointBounds(bay.polygon), 64);
    const tiles = new Map();
    const cover = [], posts = [], parkPosts = [];
    const meshes = [];
    let completed = false;
    try {
    const buildingMetadata = new Map((this.elevation?.buildings || []).map(b => [b.index, b]));
    const metadataFor = (footprint, index) => footprint.building ?? buildingMetadata.get(footprint.id ?? index);
    const projectionLimit = (center, roads) => roads.reduce((limit, edge) => isSurfaceRoad(edge)
      ? Math.min(limit, project(center, this.nodes[edge.a], this.nodes[edge.b]).distance
        - roadWidth(this.data.driving, edge) / 2 - .68)
      : limit, 6.48);
    layerOverlaps ??= this.buildingLayerOverlaps(footprints, metadataFor);
    const parks = (this.data.backdrop ?? footprints).filter(shape => shape.kind === "park" && Number(shape.layer) > 0);
    const parkBottoms = new Map();
    const parkBottom = park => {
      if (!parkBottoms.has(park)) {
        const bottom = elevatedParkBottom(this, park);
        parkBottoms.set(park, bottom);
        this.rainSurfaceHeights.set(park, bottom + .8);
      }
      return parkBottoms.get(park);
    };
    const openingsFor = (points, metadata, base, minHeight, height) => {
      const openings = [];
      let top = minHeight;
      for (const bay of this.gasBayIndex.query(pointBounds(points))) {
        const overlap = polygonClipping.intersection([points], [bay.polygon]);
        if (!overlap.length) continue;
        const edge = this.edges.get(bay.edge);
        openings.push([bay.polygon]);
        for (const polygon of overlap) for (const ring of polygon) for (const [x, y] of ring)
          top = Math.max(top, surfacePose(this, edge, { x, y }, 0).height + 5.2 - base);
      }
      if (Number(metadata?.building_layer) > 0 && minHeight === 0) {
        for (const park of parks) {
          if (base + height > parkBottom(park) + .8) continue;
          if (!polygonClipping.intersection([points], [park.points]).length) continue;
          openings.push([park.points]);
          top = height;
        }
      }
      return { openings, top: Math.min(height, top) };
    };
    const shapeFor = polygon => {
      const shape = new THREE.Shape(polygon[0].map(([x, y]) => new THREE.Vector2(x, -y)));
      for (const ring of polygon.slice(1)) shape.holes.push(new THREE.Path(ring.map(([x, y]) => new THREE.Vector2(x, -y))));
      return shape;
    };
    for (const [index, footprint] of footprints.entries()) {
      if (footprint.model_replaced) continue;
      if (footprint.points.length < 3) continue;
      if (footprint.kind === "roof") {
        this.buildCanopy(footprint, cover, posts);
        yield;
        continue;
      }
      if (footprint.kind === "park" && Number(footprint.layer) > 0) {
        const points = footprint.points;
        const bottom = parkBottom(footprint);
        const roads = this.groundMap.roadIndex.query(pointBounds(points, 10));
        const openings = [];
        for (const edge of roads) {
          const level = Math.max(Number(edge.layer) || 0, isElevatedRoad(edge) ? 1 : 0);
          if (!isElevatedRoad(edge) || hasTunnelShell(edge) || level >= Number(footprint.layer)) continue;
          const road = roadFootprint(this, edge);
          if (!road) continue;
          const overlap = polygonClipping.intersection([points], [road]);
          if (overlap.some(polygon => polygon.some(ring => ring.some(([x, y]) =>
            surfacePose(this, edge, { x, y }, 0).height + 5.2 > bottom)))) openings.push([road]);
        }
        const polygons = openings.length ? polygonClipping.difference([points], ...openings) : [[points]];
        const shapes = polygons.map(polygon => {
          const shape = new THREE.Shape(polygon[0].map(([x, y]) => new THREE.Vector2(x, -y)));
          for (const ring of polygon.slice(1))
            shape.holes.push(new THREE.Path(ring.map(([x, y]) => new THREE.Vector2(x, -y))));
          return shape;
        });
        const geometry = new THREE.ExtrudeGeometry(shapes, { depth: .8, bevelEnabled: false });
        geometry.rotateX(-Math.PI / 2);
        geometry.translate(0, bottom, 0);
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        const mesh = new THREE.Mesh(geometry, this.parkMaterial);
        mesh.name = "elevated-park";
        mesh.matrixAutoUpdate = false;
        mesh.visible = false;
        mesh.userData.cityCanopy = true;
        this.scene.add(mesh);
        meshes.push(mesh);
        const center = points.reduce((sum, p) => [sum[0] + p[0] / points.length, sum[1] + p[1] / points.length], [0, 0]);
        for (let i = 0; i < points.length; i++) {
          const a = points[i], b = points[(i + 1) % points.length], length = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (!length) continue;
          const count = Math.max(1, Math.floor(length / 12));
          for (let j = 0; j < count; j++) {
            const t = (j + .5) / count, x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
            const dx = center[0] - x, dy = center[1] - y, distance = Math.hypot(dx, dy);
            if (!distance) continue;
            const point = [x + 3 * dx / distance, y + 3 * dy / distance], size = .8;
            if (![[-size, -size], [-size, size], [size, -size], [size, size]]
              .every(([ox, oy]) => pointInFootprint([point[0] + ox, point[1] + oy], points))) continue;
            if (roads.some(edge => !hasTunnelShell(edge) && project({ x: point[0], y: point[1] },
              this.nodes[edge.a], this.nodes[edge.b]).distance <= roadWidth(this.data.driving, edge) / 2 + size)) continue;
            const base = terrainHeight(this.elevation, ...point), height = bottom - base;
            if (height <= 0) continue;
            const pillar = new THREE.BoxGeometry(size, height, size), positions = pillar.getAttribute("position");
            for (let k = 0; k < pillar.index.count; k++) {
              const vertex = pillar.index.getX(k);
              parkPosts.push(point[0] + positions.getX(vertex), base + height / 2 + positions.getY(vertex),
                point[1] + positions.getZ(vertex));
            }
            pillar.dispose();
          }
        }
        yield;
        continue;
      }
      if (footprint.kind !== "building") continue;
      const points = footprint.points;
      const cx = points.reduce((sum, p) => sum + p[0], 0) / points.length;
      const cy = points.reduce((sum, p) => sum + p[1], 0) / points.length;
      const metadata = metadataFor(footprint, index);
      if (metadata?.visual_type !== undefined && !["building", "platform", "podium"].includes(metadata.visual_type))
        throw new Error("Invalid building visual type");
      const landmark = [65259283, 102411832].includes(metadata?.osm_way);
      const platform = metadata?.visual_type === "platform";
      // Older packages can remain in an active shift until the server restarts.
      const podium = metadata?.visual_type === "podium" || metadata?.visual_type === undefined
        && metadata?.model_id === "F_Tile_+4_2_0+R0_721";
      if ((platform || podium) && !metadata.model) throw new Error("Open platform requires prepared source geometry");
      const key = `${Math.floor(cx / 60)}:${Math.floor(cy / 60)}:${landmark}:${platform}:${podium}`;
      if (!tiles.has(key)) tiles.set(key, { landmark, platform, podium, features: [],
        triangles: new Set(), positions: [], normals: [], colors: [], uvs: [],
        adverts: [], advertUvs: [], facilities: [], facilityUvs: [] });
      const tile = tiles.get(key);
      tile.features.push({ start: tile.positions.length / 3, advertStart: tile.adverts.length / 3,
        facilityStart: tile.facilities.length / 3, faded: false });
      const seed = Math.abs(Math.round(cx * 13 + cy * 7));
      let height = metadata?.height ?? WORLD_SCALE.fallbackBuildingHeight;
      const minHeight = metadata?.min_height ?? 0;
      if (minHeight >= height) throw new Error(`Building ${metadata?.osm_way ?? footprint.id} has invalid height metadata`);
      height = this.buildingHeight(footprint, metadata);
      if (height <= minHeight) continue;
      const base = metadata?.base ?? 0;
      const tint = BUILDING_TINTS[metadata?.building_type] ?? BUILDING_TINTS[metadata?.building_use];
      const color = platform ? new THREE.Color("#8b978c") : landmark ? new THREE.Color("#81a4ac") : tint
        ? new THREE.Color(tint).offsetHSL(0, 0, (seed % 5 - 2) * .012)
        : new THREE.Color().setHSL(0.10 + seed % 8 / 100, 0.10, 0.54 + seed % 8 / 100);
      const appendGeometry = function* (geometry, offset, facadeBase, omitTopCap = false, omitBottomCap = false) {
        try {
        const position = geometry.getAttribute("position"), normal = geometry.getAttribute("normal");
        let top = -Infinity, bottom = Infinity;
        if (omitTopCap || omitBottomCap) for (let i = 0; i < position.count; i++) {
          top = Math.max(top, position.getY(i)); bottom = Math.min(bottom, position.getY(i));
        }
        for (let i = 0; i < position.count; i += 3) {
          if (i && i % 768 === 0) yield;
          if (omitTopCap && normal.getY(i) > 0.5 && normal.getY(i + 1) > 0.5 && normal.getY(i + 2) > 0.5
              && Math.abs(position.getY(i) - top) < 1e-5
              && Math.abs(position.getY(i + 1) - top) < 1e-5
              && Math.abs(position.getY(i + 2) - top) < 1e-5) continue;
          if (omitBottomCap && normal.getY(i) < -0.5 && normal.getY(i + 1) < -0.5 && normal.getY(i + 2) < -0.5
              && Math.abs(position.getY(i) - bottom) < 1e-5
              && Math.abs(position.getY(i + 1) - bottom) < 1e-5
              && Math.abs(position.getY(i + 2) - bottom) < 1e-5) continue;
          const vertices = [0, 1, 2].map(j => [position.getX(i + j), position.getY(i + j) + offset,
            position.getZ(i + j)].map(Math.fround).join(","));
          const start = vertices[0] <= vertices[1] && vertices[0] <= vertices[2] ? 0
            : vertices[1] <= vertices[2] ? 1 : 2;
          // Preserve winding: opposite-facing surfaces are not duplicate draw faces.
          const key = [vertices[start], vertices[(start + 1) % 3], vertices[(start + 2) % 3]].join("|");
          if (tile.triangles.has(key)) continue;
          tile.triangles.add(key);
          for (let j = 0; j < 3; j++) {
            const vertex = i + j;
            tile.positions.push(position.getX(vertex), position.getY(vertex) + offset, position.getZ(vertex));
            tile.normals.push(normal.getX(vertex), normal.getY(vertex), normal.getZ(vertex));
            const shade = normal.getY(vertex) > 0.5 ? (platform ? 1 : 0.7)
              : 0.7 + 0.3 * Math.max(0, -normal.getX(vertex) * 0.5 - normal.getZ(vertex) * 0.8);
            tile.colors.push(color.r * shade, color.g * shade, color.b * shade);
            tile.uvs.push(normal.getY(vertex) > 0.5 ? 0.03
              : (Math.abs(normal.getX(vertex)) > 0.5 ? position.getZ(vertex) : position.getX(vertex))
                / WORLD_SCALE.facadeBayWidth,
            normal.getY(vertex) > 0.5 ? 0.97 : (position.getY(vertex) - facadeBase) / WORLD_SCALE.floorHeight);
          }
        }
        } finally {
          geometry.dispose();
        }
      };
      const gasOpening = this.gasBayIndex.query(pointBounds(points))
        .some(bay => polygonClipping.intersection([points], [bay.polygon]).length);
      const clearances = yield* this.buildingRoadClearances(points);
      const roadOpening = clearances.some(cut => cut.exactHigh > base + minHeight && cut.exactLow < base + height);
      if (metadata?.model && !gasOpening) {
        const indexed = new THREE.BufferGeometry();
        indexed.setAttribute("position", new THREE.Float32BufferAttribute(metadata.model.positions, 3));
        indexed.setIndex(metadata.model.indices);
        let geometry = indexed.toNonIndexed();
        indexed.dispose();
        geometry.computeVertexNormals();
        if (clearances.length) {
          let clipped;
          try { clipped = yield* clipBuildingModel(geometry, clearances); }
          finally { geometry.dispose(); }
          geometry = clipped;
        }
        yield* appendGeometry(geometry, 0, base);
        yield;
        continue;
      }
      const { openings, top: openingTop } = openingsFor(points, metadata, base, minHeight, height);
      // Layer tags alone do not raise these buildings: both volumes extend down to the same terrain.
      const blockers = (layerOverlaps.get(footprint) ?? []).flatMap(({ footprint: other, building }) => {
        const shared = polygonClipping.intersection([points], [other.points]);
        if (!shared.length) return [];
        const { openings, top } = openingsFor(other.points, building, building?.base ?? 0, 0,
          building?.height ?? WORLD_SCALE.fallbackBuildingHeight);
        return top > 0 ? polygonClipping.difference([other.points], ...openings) : [[other.points]];
      });
      const shell = blockers.length ? polygonClipping.difference([points], ...blockers) : [[points]];
      if (!shell.length) continue;
      const hasWall = ([ax, ay], [bx, by]) => !blockers.length || shell.some(([ring]) => ring.some((a, i) => {
        const b = ring[(i + 1) % ring.length];
        return (a[0] !== b[0] || a[1] !== b[1]) && project({ x: ax, y: ay }, a, b).distance < .001
          && project({ x: bx, y: by }, a, b).distance < .001;
      }));
      const parts = [];
      if (openings.length && openingTop > minHeight) {
        for (const polygon of polygonClipping.difference(shell, ...openings))
          parts.push({ polygon, bottom: minHeight, depth: openingTop - minHeight,
            omitTopCap: height > openingTop });
      }
      if (height > openingTop) {
        for (const polygon of shell)
          parts.push({ polygon, bottom: openingTop, depth: height - openingTop });
      }
      const floor = this.ground && minHeight === 0 ? this.buildingGround(pointBounds(points)) : null;
      for (const part of parts) {
        const foundation = floor !== null && part.bottom === 0 ? Math.min(0, floor - base - .1) : 0;
        const bottom = base + part.bottom + .05 + foundation, top = base + part.bottom + part.depth + .05;
        const cuts = clearances.filter(cut => cut.exactHigh > bottom && cut.exactLow < top
          && polygonClipping.intersection([part.polygon], [cut.ring]).length);
        if (!cuts.length) {
          const geometry = new THREE.ExtrudeGeometry(shapeFor(part.polygon), {
            depth: top - bottom, bevelEnabled: false, steps: 1,
          });
          geometry.rotateX(-Math.PI / 2);
          yield* appendGeometry(geometry, bottom, minHeight - part.bottom - foundation, part.omitTopCap);
          yield;
          continue;
        }
        const snap = polygons => polygons.map(polygon => polygon.map(ring =>
          ring.map(point => point.map(value => Math.round(value * 10000) / 10000))));
        const section = snap([part.polygon]);
        const snappedCuts = cuts.map(cut => ({ ...cut, ring: snap([[cut.ring]])[0][0] }));
        const levels = [bottom, top, ...snappedCuts.flatMap(cut => [cut.low, cut.high])
          .filter(level => level > bottom && level < top)].sort((a, b) => a - b)
          .filter((level, i, values) => !i || level - values[i - 1] > 1e-7);
        const slices = [];
        for (let i = 0; i + 1 < levels.length; i++) {
          const middle = (levels[i] + levels[i + 1]) / 2;
          const active = snappedCuts.filter(cut => cut.low < middle && cut.high > middle);
          slices.push(active.length
            ? snap(polygonClipping.difference(section, ...active.map(cut => [cut.ring])))
            : section);
          yield;
        }
        const cap = function* (polygons, level, up) {
          if (!polygons.length) return;
          const indexed = new THREE.ShapeGeometry(polygons.map(shapeFor));
          indexed.rotateX(-Math.PI / 2);
          if (!up) {
            const indices = indexed.getIndex();
            for (let i = 0; i < indices.count; i += 3) {
              const first = indices.getX(i);
              indices.setX(i, indices.getX(i + 2)); indices.setX(i + 2, first);
            }
            indexed.computeVertexNormals();
          }
          const geometry = indexed.toNonIndexed();
          indexed.dispose();
          yield* appendGeometry(geometry, level, 0);
        };
        for (let i = 0; i < slices.length; i++) {
          for (const polygon of slices[i]) {
            const geometry = new THREE.ExtrudeGeometry(shapeFor(polygon), {
              depth: levels[i + 1] - levels[i], bevelEnabled: false, steps: 1,
            });
            geometry.rotateX(-Math.PI / 2);
            yield* appendGeometry(geometry, levels[i], minHeight - part.bottom - foundation, true, true);
          }
          const lower = i ? polygonClipping.difference(slices[i], slices[i - 1]) : slices[i];
          const upper = i + 1 < slices.length ? polygonClipping.difference(slices[i], slices[i + 1])
            : part.omitTopCap ? [] : slices[i];
          yield* cap(lower, levels[i], false);
          yield* cap(upper, levels[i + 1], true);
          yield;
        }
        yield;
      }
      if (!platform && !podium && !roadOpening && minHeight === 0 && openingTop < .25 && height >= 3) {
        for (const facility of footprint.facilities ?? []) {
          const [[ax, ay], [bx, by]] = facility.wall;
          if (!hasWall(...facility.wall)) continue;
          const x = (ax + bx) / 2, y = (ay + by) / 2;
          const nearby = this.groundMap.roadIndex.query([x - 20, y - 20, x + 20, y + 20]);
          const ground = this.elevation ? this.groundSurfaceHeight(x, y, nearby) : base;
          const bottom = Math.min(base, ground) + .1;
          const facadeHeight = Math.min(3.8, base + height - bottom - .2);
          if (facadeHeight > 1) {
            appendFacilityFacade(tile.facilities, tile.facilityUvs, facility, points, bottom, facadeHeight);
          }
        }
      }
      const hasFacilityFacades = tile.facilities.length / 3 > tile.features.at(-1).facilityStart;
      if (!roadOpening && !hasFacilityFacades && (seed % 3 === 0 || metadata?.osm_way === 102411832)
          && height - openingTop >= 7) {
        let best = null;
        for (let i = 0; i < points.length; i++) {
          const a = points[i], b = points[(i + 1) % points.length];
          const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
          if (length < 4 || !hasWall(a, b)) continue;
          const center = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
          for (const edge of this.groundMap.roadIndex.query([center.x - 25, center.y - 25, center.x + 25, center.y + 25])) {
            if (!isSurfaceRoad(edge)) continue;
            const nearest = project(center, this.nodes[edge.a], this.nodes[edge.b]);
            if (nearest.distance > 25 || (best && nearest.distance >= best.distance)) continue;
            best = { center, dx: dx / length, dy: dy / length, length, nearest, distance: nearest.distance, edge };
          }
        }
        if (best) {
          const style = advertStyle(seed, metadata?.osm_way === 102411832);
          const direction = Math.sign(-best.dy * (best.nearest.x - best.center.x)
            + best.dx * (best.nearest.y - best.center.y))
            || Math.sign(-best.dy * (best.center.x - cx) + best.dx * (best.center.y - cy)) || 1;
          let projected = false;
          if (!landmark && advertProjects(seed)) {
            const nx = -best.dy * direction, ny = best.dx * direction;
            const nearby = this.groundMap.roadIndex.query([best.center.x - 20, best.center.y - 20,
              best.center.x + 20, best.center.y + 20]);
            const bottom = base + openingTop + 5.1;
            const limit = projectionLimit(best.center, nearby);
            const size = advertSize(style, seed, Math.max(0, limit - .08), base + height - .3 - bottom);
            if (size.width >= .5 && size.height >= .4) {
              const top = bottom + size.height;
              const corner = (distance, y) => [best.center.x + nx * distance, y, best.center.y + ny * distance];
              const corners = [corner(.08, bottom), corner(.08 + size.width, bottom),
                corner(.08 + size.width, top), corner(.08, top)];
              appendAdvertSign(tile.adverts, tile.advertUvs, corners,
                [best.dx * direction * .18, 0, best.dy * direction * .18], style, seed, false, true);
              projected = true;
            }
          }
          if (!projected) {
            const bottom = base + openingTop + 3.2;
            const size = advertSize(style, seed, Math.min(metadata?.osm_way === 102411832 ? 16 : 8, best.length - .5),
              base + height - .3 - bottom);
            const top = bottom + size.height;
            const offsetX = -best.dy * direction * .08;
            const offsetY = best.dx * direction * .08;
            const corner = (side, y) => [best.center.x + offsetX + best.dx * size.width * side,
              y, best.center.y + offsetY + best.dy * size.width * side];
            const corners = [corner(-.5, bottom), corner(.5, bottom), corner(.5, top), corner(-.5, top)];
            appendAdvertSign(tile.adverts, tile.advertUvs, corners,
              [-offsetX * 2.25, 0, -offsetY * 2.25], style, seed, direction < 0);
          }
        }
      }
      yield;
    }
    for (const tile of tiles.values()) {
      if (!tile.positions.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(tile.positions, 3));
      geometry.setAttribute("normal", new THREE.Float32BufferAttribute(tile.normals, 3));
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(tile.colors, 3));
      geometry.setAttribute("uv", new THREE.Float32BufferAttribute(tile.uvs, 2));
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      const ranges = (geometry, kind) => tile.features.flatMap((feature, i) => {
        const key = kind === "advert" ? "advertStart" : kind === "facility" ? "facilityStart" : "start";
        const start = feature[key];
        const next = tile.features[i + 1];
        const end = next ? next[key] : geometry.getAttribute("position").count;
        if (end === start) return [];
        const bounds = new THREE.Box3(), point = new THREE.Vector3();
        for (let j = start; j < end; j++) bounds.expandByPoint(point.fromBufferAttribute(geometry.getAttribute("position"), j));
        return [{ start, count: end - start, bounds, feature }];
      });
      const mesh = new THREE.Mesh(geometry, tile.platform ? this.platformMaterial
        : tile.landmark ? this.landmarkMaterial : this.cityMaterial);
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      mesh.name = tile.platform ? "open-platform" : "building-block";
      mesh.userData.cityLandmark = tile.landmark;
      mesh.userData.cityPlatform = tile.platform;
      mesh.userData.cityPodium = tile.podium;
      mesh.userData.cityFadeRanges = ranges(geometry, "building");
      this.scene.add(mesh);
      meshes.push(mesh);
      if (tile.adverts.length) {
        const advertGeometry = new THREE.BufferGeometry();
        advertGeometry.setAttribute("position", new THREE.Float32BufferAttribute(tile.adverts, 3));
        advertGeometry.setAttribute("uv", new THREE.Float32BufferAttribute(tile.advertUvs, 2));
        advertGeometry.computeBoundingBox();
        advertGeometry.computeBoundingSphere();
        const advert = new THREE.Mesh(advertGeometry, this.advertMaterial);
        advert.matrixAutoUpdate = false;
        advert.visible = false;
        advert.name = "city-advertisements";
        advert.userData.cityAdvertisement = true;
        advert.userData.cityFadeRanges = ranges(advertGeometry, "advert");
        this.scene.add(advert);
        meshes.push(advert);
      }
      if (tile.facilities.length) {
        const facilityGeometry = new THREE.BufferGeometry();
        facilityGeometry.setAttribute("position", new THREE.Float32BufferAttribute(tile.facilities, 3));
        facilityGeometry.setAttribute("uv", new THREE.Float32BufferAttribute(tile.facilityUvs, 2));
        facilityGeometry.computeBoundingBox();
        facilityGeometry.computeBoundingSphere();
        const facility = new THREE.Mesh(facilityGeometry, this.facilityMaterial);
        facility.matrixAutoUpdate = false;
        facility.visible = false;
        facility.name = "city-facilities";
        facility.userData.cityFacility = true;
        facility.userData.cityAdvertisement = true;
        facility.userData.cityFadeRanges = ranges(facilityGeometry, "facility");
        this.scene.add(facility);
        meshes.push(facility);
      }
      yield;
    }
    for (const [positions, material, name] of [[posts, this.roofPostMaterial, "canopy-pillars"],
      [parkPosts, this.roofPostMaterial, "park-pillars"],
      [cover, this.roofMaterial, "canopy-cover"]]) {
      if (!positions.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      mesh.name = name;
      mesh.userData.cityCanopy = true;
      this.scene.add(mesh);
      meshes.push(mesh);
      yield;
    }
    for (const mesh of meshes) mesh.visible = true;
    completed = true;
    return meshes;
    } finally {
      if (!completed) for (const mesh of meshes) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
      }
    }
  }
  receiveCityOverlaps(data, now = performance.now()) {
    this.cityOverlapPending = false;
    if (this.cityOverlapRequestedAt !== undefined)
      this.cityPrepareSeconds = Math.max(0, (now - this.cityOverlapRequestedAt) / 1000);
    if (data.revision !== this.cityViewRevision()) return;
    const shapes = new Map(this.cityBackdrop().map(shape => [shape.id, shape]));
    const overlaps = new Map();
    for (const [id, blockers] of data.overlaps) {
      const shape = shapes.get(id);
      if (!shape || blockers.some(id => !shapes.has(id))) {
        const detail = "3D city worker returned invalid overlap dependencies";
        console.error(detail);
        this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail }));
        return;
      }
      overlaps.set(shape, blockers.map(id => {
        const footprint = shapes.get(id);
        return { footprint, building: footprint.building };
      }));
    }
    this.cityLayerOverlaps = overlaps;
    this.cityOverlapRevision = data.revision;
  }
  cityViewRevision() {
    if (!this.visualRegion) return this.stream.revision;
    this.cityBackdrop();
    return `local:${this.cityBackdropRevision}`;
  }
  cityBackdrop() {
    if (!this.visualRegion) return this.data.backdrop;
    if (this.cityBackdropSource !== this.data.backdrop || this.cityBackdropKey !== this.visualRegion.key) {
      this.groundMap.spatialIndexes();
      const shapes = this.groundMap.shapeIndex.query(this.visualRegion.bounds)
        .filter(shape => Number.isFinite(this.visualRegion.priority(pointBounds(shape.points))))
        .sort((a, b) => a.id - b.id);
      if (!this.cityBackdropShapes || shapes.length !== this.cityBackdropShapes.length
          || shapes.some((shape, index) => shape !== this.cityBackdropShapes[index])) {
        this.cityBackdropShapes = shapes;
        this.cityBackdropRevision = (this.cityBackdropRevision ?? 0) + 1;
      }
      this.cityBackdropSource = this.data.backdrop;
      this.cityBackdropKey = this.visualRegion.key;
    }
    return this.cityBackdropShapes;
  }
  updateVisualInterest(car, now = performance.now()) {
    if (!this.stream || this.overview) return;
    if (this.visualInterestAt !== undefined && now - this.visualInterestAt < 250) return;
    this.visualInterestAt = now;
    this.lens.updateMatrixWorld();
    // Prefetch beyond the fog boundary, not the global road camera's 5 km far plane.
    const camera = this.lens.clone(), matrix = new THREE.Matrix4();
    camera.far = this.scene.fog.far;
    camera.updateProjectionMatrix();
    const visible = new THREE.Frustum().setFromProjectionMatrix(
      matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const pipeline = (this.cityPrepareSeconds ?? .4) + (this.cityBuildSeconds ?? .4) + .45;
    const lead = Math.min(96, Math.max(48, Math.abs(car.speed ?? 0) * pipeline + 16));
    camera.far += lead;
    camera.fov += 10;
    camera.updateProjectionMatrix();
    const preload = new THREE.Frustum().setFromProjectionMatrix(
      matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const extent = new THREE.Box3(), point = new THREE.Vector3();
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1])
      extent.expandByPoint(point.set(x, y, z).unproject(camera));
    const direction = this.lens.getWorldDirection(new THREE.Vector3());
    const focus = this.lens.position.clone().addScaledVector(direction,
      Math.min(this.scene.fog.far / 2, 48 + Math.abs(car.speed ?? 0) * 1.5));
    const box = new THREE.Box3();
    this.visualRegion = {
      key: [Math.round(this.lens.position.x / 32), Math.round(this.lens.position.y / 16),
        Math.round(this.lens.position.z / 32), ...direction.toArray().map(value => Math.round(value * 20)),
        this.lens.fov, this.lens.aspect, this.scene.fog.far, Math.round(lead / 8)].join(":"),
      bounds: [Math.min(extent.min.x, car.x - 96), Math.min(extent.min.z, car.y - 96),
        Math.max(extent.max.x, car.x + 96), Math.max(extent.max.z, car.y + 96)],
      priority: ([left, top, right, bottom]) => {
        box.min.set(left, extent.min.y, top);
        box.max.set(right, extent.max.y, bottom);
        const distance = Math.hypot((left + right) / 2 - focus.x, (top + bottom) / 2 - focus.z);
        if (visible.intersectsBox(box)) return distance;
        if (preload.intersectsBox(box)) return 1000 + distance;
        if (left <= car.x + 96 && right >= car.x - 96
            && top <= car.y + 96 && bottom >= car.y - 96) return 2000 + distance;
        return Infinity;
      },
    };
    this.stream.interest("player", this.visualRegion, now);
    this.streamUpdatePending = true;
  }
  *prepareStreamedCity(backdrop, cameraX, cameraY, layerOverlaps) {
    const groups = new Map(), parks = [];
    let steps = 0;
    for (const shape of backdrop) {
      if (shape.kind === "park" && Number(shape.layer) > 0) parks.push(shape);
      if ((shape.kind === "building" || shape.kind === "roof"
          || shape.kind === "park" && Number(shape.layer) > 0) && shape.points.length >= 3) {
        const cx = shape.points.reduce((sum, p) => sum + p[0], 0) / shape.points.length;
        const cy = shape.points.reduce((sum, p) => sum + p[1], 0) / shape.points.length;
        const radius = this.visualRegion ? 0 : Math.max(...shape.points.map(([x, y]) => Math.hypot(x - cx, y - cy)));
        if (this.visualRegion ? Number.isFinite(this.visualRegion.priority(pointBounds(shape.points)))
          : Math.hypot(cx - cameraX, cy - cameraY) <= 512 + radius) {
          const key = `${Math.floor(cx / 60)}:${Math.floor(cy / 60)}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(shape);
        }
      }
      if (++steps % 32 === 0) yield;
    }
    const signatures = new Map();
    steps = 0;
    for (const [key, shapes] of groups) {
      const blockers = [...new Set(shapes.flatMap(shape => layerOverlaps.get(shape) ?? [])
        .map(({ footprint }) => footprint))];
      const dependencies = [...shapes, ...blockers];
      const relevant = parks.filter(park => dependencies.some(shape => {
        if (shape.kind !== "building" || !(Number(shape.building?.building_layer) > 0)) return false;
        const a = pointBounds(shape.points), b = pointBounds(park.points);
        return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
      }));
      signatures.set(key, `${shapes.map(shape => shape.id).join(",")}|${relevant.map(park => park.id).join(",")}|${blockers.map(shape => shape.id).join(",")}`);
      if (++steps % 8 === 0) yield;
    }
    steps = 0;
    for (const [key, group] of this.cityGroups) {
      if (!signatures.has(key)) {
        for (const mesh of group.meshes) { this.scene.remove(mesh); mesh.geometry.dispose(); }
        this.cityGroups.delete(key);
      }
      if (++steps % 16 === 0) {
        this.buildings = [...this.cityGroups.values()].flatMap(group => group.meshes);
        yield;
      }
    }
    this.buildings = [...this.cityGroups.values()].flatMap(group => group.meshes);
    if (this.cityTask && signatures.get(this.cityTask.key) !== this.cityTask.signature) {
      this.cityTask.generator.return();
      this.cityTask = null;
    }
    for (const [key, shapes] of groups) {
      if (this.cityGroups.get(key)?.signature !== signatures.get(key) && this.cityTask?.key !== key)
        this.cityQueue.push({ key, shapes, signature: signatures.get(key), layerOverlaps });
    }
    this.cityQueue.sort((a, b) => {
      const distance = group => {
        if (this.visualRegion) return Math.min(...group.shapes.map(shape =>
          this.visualRegion.priority(pointBounds(shape.points))));
        const [x, y] = group.key.split(":").map(Number);
        return Math.hypot((x + .5) * 60 - cameraX, (y + .5) * 60 - cameraY);
      };
      return distance(a) - distance(b);
    });
  }
  cityTaskCurrent(backdrop) {
    const task = this.cityTask;
    if (!task || task.backdrop === backdrop) return true;
    const dependencies = [...task.shapes, ...task.shapes.flatMap(shape =>
      (task.layerOverlaps?.get(shape) ?? []).map(({ footprint }) => footprint))];
    const current = new Set(backdrop);
    if (dependencies.some(shape => !current.has(shape))) return false;
    if (!task.backdrop) return true;
    const previous = new Set(task.backdrop);
    const bounds = pointBounds(dependencies.flatMap(shape => shape.points), 1);
    for (const [source, other] of [[previous, current], [current, previous]])
      for (const shape of source) {
        if (other.has(shape)) continue;
        const box = pointBounds(shape.points);
        if (bounds[0] <= box[2] && bounds[2] >= box[0] && bounds[1] <= box[3] && bounds[3] >= box[1])
          return false;
      }
    task.backdrop = backdrop;
    return true;
  }
  updateStreamedCity(now = performance.now(), deadline = performance.now() + 3) {
    if (!this.stream || performance.now() >= deadline) return;
    const backdrop = this.cityBackdrop();
    const overlapRevision = this.cityViewRevision();
    const waiting = this.cityWorker && this.cityOverlapRevision !== overlapRevision;
    if (waiting) {
      if (!this.cityOverlapPending) {
        this.cityOverlapPending = true;
        this.cityOverlapRequestedAt = now;
        this.cityWorker.postMessage({ type: "city-overlaps", revision: overlapRevision,
          backdrop: backdrop.filter(shape => shape.kind === "building" && !shape.model_replaced
            && !shape.building?.model && (shape.building?.min_height ?? 0) === 0)
            .map(({ facilities, ...shape }) => shape) });
      }
      if (!this.cityTaskCurrent(backdrop)) {
        this.cityTask.generator.return();
        this.cityTask = null;
      }
    }
    const revision = `${overlapRevision}:${this.visualRegion?.key
      ?? `${Math.floor(this.camera.x / 128)}:${Math.floor(this.camera.y / 128)}`}`;
    if (!waiting && this.cityRevision !== revision) {
      this.cityRevision = revision;
      if (this.cityOverlapRevision !== overlapRevision) {
        this.cityLayerOverlaps = this.buildingLayerOverlaps(backdrop, shape => shape.building);
        this.cityOverlapRevision = overlapRevision;
      }
      this.cityPrepare?.return();
      this.cityQueue = [];
      this.cityPrepare = this.prepareStreamedCity(backdrop,
        this.camera.x, this.camera.y, this.cityLayerOverlaps);
    }
    let steps = 0;
    while (performance.now() < deadline && steps++ < 8) {
      if (!waiting && this.cityPrepare) {
        if (this.cityPrepare.next().done) this.cityPrepare = null;
        continue;
      }
      if (!this.cityTask) {
        if (waiting) break;
        const group = this.cityQueue.shift();
        if (!group) break;
        this.cityTask = { ...group, backdrop, startedAt: now,
          generator: this.cityGeometry(group.shapes, group.layerOverlaps) };
      }
      const next = this.cityTask.generator.next();
      if (next.done) {
        const group = this.cityTask;
        const elapsed = Math.max(0, (now - group.startedAt) / 1000);
        if (elapsed > 0) this.cityBuildSeconds = this.cityBuildSeconds === undefined ? elapsed
          : this.cityBuildSeconds * .8 + elapsed * .2;
        for (const mesh of this.cityGroups.get(group.key)?.meshes ?? []) {
          this.scene.remove(mesh);
          mesh.geometry.dispose();
        }
        this.cityGroups.set(group.key, { signature: group.signature,
          meshes: next.value, count: group.shapes.filter(shape =>
            shape.kind === "building" && !shape.model_replaced).length });
        this.buildings = [...this.cityGroups.values()].flatMap(group => group.meshes);
        this.cityTask = null;
      }
    }
    this.buildingCount = [...this.cityGroups.values()].reduce((sum, group) => sum + group.count, 0);
  }
  buildTaxi() {
    this.taxi = new THREE.Group();
    this.taxi.name = "taxi";
    const length = this.data.driving.taxi_length ?? 4.7, width = this.data.driving.taxi_width ?? 1.7;
    const box = (x, y, z, position, color) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(x, y, z),
        new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.15 }));
      mesh.position.set(...position);
      this.taxi.add(mesh);
      return mesh;
    };
    const body = box(length, .65, width, [0, .625, 0], "#bb343a");
    body.name = "taxi-body";
    box(length * 0.52, .55, width * .86, [-length * .06, 1.175, 0], "#c8d6ca");
    box(length * 0.53, .36, width * .88, [-length * .06, 1.18, 0], "#193b4a");
    box(length * .5, .08, width * .87, [-length * .06, WORLD_SCALE.taxiHeight - .04, 0], "#dbe6dd");
    const sign = box(.4, WORLD_SCALE.taxiSignHeight, .25,
      [0, WORLD_SCALE.taxiHeight + WORLD_SCALE.taxiSignHeight / 2, 0], "#fff3c0");
    sign.name = "taxi-sign";
    for (const side of [-1, 1]) {
      for (const axle of [-0.32, 0.32]) {
        const wheel = new THREE.Mesh(new THREE.CylinderGeometry(WORLD_SCALE.wheelRadius, WORLD_SCALE.wheelRadius, WORLD_SCALE.wheelWidth, 12),
          new THREE.MeshStandardMaterial({ color: "#10191b", roughness: 1 }));
        wheel.rotation.x = Math.PI / 2;
        wheel.position.set(length * axle, WORLD_SCALE.wheelRadius, side * (width / 2 - WORLD_SCALE.wheelWidth / 2));
        wheel.name = "taxi-wheel";
        this.taxi.add(wheel);
      }
      const light = box(0.06, 0.12, width * 0.2, [length / 2 - 0.03, 0.72, side * width * 0.3], "#fff1bd");
      light.material.emissive.set("#ffe0a0"); light.material.emissiveIntensity = 1.5;
      const tail = box(0.06, 0.12, width * 0.2, [-length / 2 + 0.03, 0.72, side * width * 0.3], "#e93736");
      tail.material.emissive.set("#e93736");
    }
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(length * 1.15, width * 1.2),
      new THREE.MeshBasicMaterial({ color: "#050c10", transparent: true, opacity: 0.55, depthWrite: false }));
    shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.08;
    this.taxi.add(shadow);
    this.scene.add(this.taxi);
    this.queueTaxiPool = [];
  }
  updateQueueTaxis(state, car, dt) {
    this.queueTaxiPool ??= [];
    const taxis = [...(state?.taxi_queue_taxis ?? [])]
      .sort((a, b) => Math.hypot(a.point[0] - car.x, a.point[1] - car.y)
        - Math.hypot(b.point[0] - car.x, b.point[1] - car.y)).slice(0, 96);
    const active = new Set(taxis.map(taxi => taxi.id));
    for (const item of this.queueTaxiPool) if (!active.has(item.id)) { item.id = null; item.mesh.visible = false; }
    for (const taxi of taxis) {
      const edge = this.edges.get(taxi.edge), point = { x: taxi.point[0], y: taxi.point[1] };
      if (!edge) throw new Error(`Queue taxi ${taxi.id} has unknown edge ${taxi.edge}`);
      const pose = surfacePose(this, edge, point, taxi.heading);
      let item = this.queueTaxiPool.find(entry => entry.id === taxi.id);
      if (!item) {
        item = this.queueTaxiPool.find(entry => entry.id === null);
        if (!item) {
          const mesh = this.taxi.clone();
          const door = mesh.getObjectByName("taxi-door");
          if (door) mesh.remove(door);
          mesh.name = "queue-taxi"; this.scene.add(mesh);
          item = { mesh, id: null }; this.queueTaxiPool.push(item);
        }
        item.id = taxi.id; item.heading = taxi.heading;
        item.mesh.position.set(point.x, pose.height + (this.elevation ? .08 : 0), point.y);
      }
      const blend = 1 - Math.exp(-5 * dt);
      item.mesh.visible = true;
      item.mesh.position.lerp(new THREE.Vector3(point.x, pose.height + (this.elevation ? .08 : 0), point.y), blend);
      const delta = Math.atan2(Math.sin(taxi.heading - item.heading), Math.cos(taxi.heading - item.heading));
      item.heading += delta * blend;
      item.mesh.rotation.set(0, -item.heading, pose.pitch, "YXZ");
    }
  }
  buildMarkers() {
    const gasBays = this.data?.gas_bays ?? [];
    if (gasBays.length) {
      const positions = [];
      const pavementMaterial = new THREE.MeshStandardMaterial({ color: "#596564", roughness: 1 });
      const canopyMaterial = new THREE.MeshStandardMaterial({ color: "#e5e9e3", roughness: .8 });
      const pumpMaterial = new THREE.MeshStandardMaterial({ color: "#d88735", roughness: .7 });
      const canopyGeometry = new THREE.BoxGeometry(8, .3, 11);
      const pillarGeometry = new THREE.BoxGeometry(.3, 4, .3);
      const pumpGeometry = new THREE.BoxGeometry(1, 1.5, .7);
      this.resources.push(pavementMaterial, canopyMaterial, pumpMaterial, canopyGeometry, pillarGeometry, pumpGeometry);
      for (const bay of gasBays) {
        const edge = this.edges.get(bay.edge), [a, b, c, d] = bay.polygon;
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
        const at = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        const vertex = point => [point[0],
          surfacePose(this, edge, { x: point[0], y: point[1] }, bay.heading).height + .04, point[1]];
        for (let i = 0; i < steps; i++) {
          const t = i / steps, u = (i + 1) / steps;
          const left = vertex(at(a, b, t)), nextLeft = vertex(at(a, b, u));
          const right = vertex(at(d, c, t)), nextRight = vertex(at(d, c, u));
          positions.push(...left, ...nextLeft, ...right, ...nextLeft, ...nextRight, ...right);
        }
        const group = new THREE.Group();
        const [x, y] = bay.point;
        group.position.set(x, surfacePose(this, edge, { x, y }, bay.heading).height, y);
        group.rotation.y = -bay.heading;
        const canopy = new THREE.Mesh(canopyGeometry, canopyMaterial);
        canopy.position.y = 4;
        group.add(canopy);
        for (const side of [-1, 1]) {
          const pillar = new THREE.Mesh(pillarGeometry, canopyMaterial);
          pillar.position.set(0, 2, side * 5);
          const pump = new THREE.Mesh(pumpGeometry, pumpMaterial);
          pump.position.set(0, .75, side * 4.3);
          group.add(pillar, pump);
        }
        group.name = `forecourt-${bay.id}`;
        this.scene.add(group);
      }
      const pavement = new THREE.BufferGeometry();
      pavement.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      pavement.computeVertexNormals();
      this.resources.push(pavement);
      this.scene.add(new THREE.Mesh(pavement, pavementMaterial));
    }
    const depot = this.stops.find(stop => stop.id === "depot");
    const templates = depot ? [depot, depot] : this.stops.slice(0, 1);
    this.markers = templates.map((stop, index) => {
      const color = stop.id === "depot" ? "#85bada" : "#92d7b6";
      const marker = new THREE.Group();
      const ring = new THREE.Mesh(new THREE.TorusGeometry(3, 0.3, 8, 32),
        new THREE.MeshBasicMaterial({ color }));
      ring.rotation.x = Math.PI / 2; ring.position.y = 0.4; ring.renderOrder = 20;
      const beacon = new THREE.Mesh(new THREE.ConeGeometry(1.2, 2.2, 6),
        new THREE.MeshBasicMaterial({ color }));
      beacon.rotation.z = Math.PI; beacon.position.y = 5; beacon.renderOrder = 20;
      marker.add(ring, beacon);
      const edge = this.edges.get(stop.edge);
      const pose = edge ? surfacePose(this, edge, { x: stop.point[0], y: stop.point[1] }, 0) : { height: 0 };
      marker.position.set(stop.point[0], pose.height + (this.elevation ? .1 : 0), stop.point[1]);
      if (edge && this.elevation) {
        const a = this.nodes[edge.a], b = this.nodes[edge.b];
        const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const grade = surfacePose(this, edge, { x: stop.point[0], y: stop.point[1] }, angle).grade;
        ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1),
          new THREE.Vector3(-grade * Math.cos(angle), 1, -grade * Math.sin(angle)).normalize());
      }
      marker.name = `stop-${stop.id}`;
      this.scene.add(marker);
      return { stop, marker, ring, beacon, dynamic: !depot || index === 1, positionKey: null };
    });
    const fuelStations = this.stops.filter(stop => stop.kind === "fuel" || stop.id.startsWith("fuel-"));
    if (fuelStations.length) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 256;
      const c = canvas.getContext("2d");
      c.scale(4, 4);
      c.fillStyle = "#d88735"; c.beginPath(); c.arc(32, 32, 29, 0, Math.PI * 2); c.fill();
      c.strokeStyle = "#13252b"; c.lineWidth = 4; c.stroke();
      c.strokeStyle = "#ffffff"; c.lineWidth = 5; c.lineCap = "round"; c.lineJoin = "round";
      c.beginPath(); c.rect(20, 17, 18, 31);
      c.moveTo(24, 23); c.lineTo(34, 23);
      c.moveTo(38, 22); c.lineTo(44, 27); c.lineTo(44, 40); c.lineTo(40, 40);
      c.moveTo(16, 49); c.lineTo(43, 49); c.stroke();
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const material = new THREE.SpriteMaterial({ map: texture, transparent: true });
      this.resources.push(texture, material);
      for (const stop of fuelStations) {
        const [x, y] = stop.point;
        const edge = this.edges.get(stop.edge);
        const height = edge ? surfacePose(this, edge, { x, y }, 0).height : terrainHeight(this.elevation, x, y);
        const marker = new THREE.Sprite(material);
        marker.name = stop.id;
        marker.position.set(x, height + 5, y);
        marker.scale.set(8, 8, 1);
        this.scene.add(marker);
      }
    }
    this.label = document.createElement("div");
    this.label.className = "world-label";
    this.label.hidden = true;
    this.label.setAttribute("role", "status");
    this.canvas.parentElement.append(this.label);
    this.roadLabel = document.createElement("div");
    this.roadLabel.className = "road-label";
    this.canvas.parentElement.append(this.roadLabel);
  }
  buildCitizens() {
    this.people = [];
    this.bubbleScene = new THREE.Scene();
    this.bubbleScene.fog = this.scene.fog;
    this.hailBubbles = Object.fromEntries(Object.entries({ en, zh }).map(([lang, messages]) => {
      const canvas = document.createElement("canvas");
      canvas.width = HAIL_BUBBLE.canvasWidth * 2; canvas.height = HAIL_BUBBLE.canvasHeight * 2;
      const context = canvas.getContext("2d");
      context.scale(2, 2);
      drawHailBubble(context, messages.hailTaxi);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const material = new THREE.SpriteMaterial({ map: texture, depthWrite: false, depthTest: false });
      this.resources.push(texture, material);
      return [lang, material];
    }));
    this.personBody = new THREE.CylinderGeometry(0.3, 0.25, 0.8, 6);
    this.personHead = new THREE.SphereGeometry(0.25, 6, 6);
    this.personLimb = new THREE.CylinderGeometry(0.08, 0.08, 0.7, 5);
    this.personMaterial = new THREE.MeshStandardMaterial({ color: "#b1c8da" });
    this.hailMaterial = new THREE.MeshStandardMaterial({ color: "#ffac6e", emissive: "#653010" });
    this.skinMaterial = new THREE.MeshStandardMaterial({ color: "#edc59d" });
    this.resources.push(this.personBody, this.personHead, this.personLimb,
      this.personMaterial, this.hailMaterial, this.skinMaterial);
    this.propBox = new THREE.BoxGeometry(1, 1, 1);
    this.propBall = new THREE.SphereGeometry(1, 6, 6);
    this.propWheel = new THREE.TorusGeometry(1, .1, 4, 10);
    this.propMaterials = Object.fromEntries(Object.entries({
      luggage: "#bb8556", handbag: "#c48bb3", backpack: "#729b80",
      frame: "#91a4aa", tire: "#253039", dog: "#a9794f", cat: "#cfb4a1", bird: "#f5c65a",
    }).map(([key, color]) => [key, new THREE.MeshStandardMaterial({ color })]));
    this.resources.push(this.propBox, this.propBall, this.propWheel, ...Object.values(this.propMaterials));
    this.door = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.8, 0.08),
      new THREE.MeshStandardMaterial({ color: "#f7cc65" }));
    this.door.name = "taxi-door";
    this.door.position.set(-0.4, 0.9, (this.data.driving.taxi_width ?? 2.6) / 2 + 0.45);
    this.door.rotation.y = Math.PI / 3;
    this.door.visible = false;
    this.taxi.add(this.door);
  }
  citizenAccessories(traits) {
    const group = new THREE.Group(), wheels = [], animalLegs = [];
    const box = (parent, material, position, scale, geometry = this.propBox) => {
      const mesh = new THREE.Mesh(geometry, this.propMaterials[material]);
      mesh.position.set(...position); mesh.scale.set(...scale); parent.add(mesh);
      return mesh;
    };
    const wheel = (x, y, z, radius) => {
      const rolling = new THREE.Group();
      rolling.position.set(x, y, z);
      box(rolling, "tire", [0, 0, 0], [radius, radius, radius], this.propWheel);
      box(rolling, "frame", [0, 0, 0], [radius * 1.8, .025, .025]);
      group.add(rolling); wheels.push(rolling);
    };
    if (traits.wheelchair) {
      box(group, "backpack", [0, .6, 0], [.65, .12, .7]);
      box(group, "backpack", [-.3, .95, 0], [.1, .65, .7]);
      for (const z of [-.48, .48]) {
        wheel(-.15, .43, z, .4); wheel(.6, .14, z, .12);
        box(group, "frame", [.1, .85, z], [.7, .04, .04]);
        box(group, "frame", [-.3, .65, z], [.04, 1, .04]);
      }
      box(group, "frame", [.6, .22, 0], [.3, .05, .65]);
    }
    for (let i = 0; i < (traits.luggage ?? 0); i++) {
      const z = i === 0 ? -.75 : .75;
      box(group, "luggage", [-.2, .45, z], [.38, .75, .35]);
      box(group, "frame", [-.2, .95, z], [.04, .3, .04]);
      box(group, "frame", [-.2, 1.1, z], [.24, .04, .04]);
      wheel(-.2, .1, z - .18, .075);
      wheel(-.2, .1, z + .18, .075);
    }
    if (traits.bag === "backpack") {
      box(group, "backpack", [-.3, traits.wheelchair ? .9 : 1, 0], [.3, .55, .45]);
      for (const z of [-.2, .2]) box(group, "frame", [0, 1.1, z], [.5, .04, .04]);
    } else if (traits.bag === "handbag") {
      const x = traits.luggage === 2 ? .25 : .1;
      box(group, "handbag", [x, .65, .65], [.3, .3, .18]);
      box(group, "frame", [x, .88, .65], [.2, .18, .025], this.propWheel);
    }
    if (traits.animal === "bird") {
      const cage = new THREE.Group();
      cage.position.set(traits.luggage === 2 ? .25 : .1, .6, traits.bag === "handbag" ? 1.1 : .8);
      group.add(cage);
      for (const y of [0, .5]) box(cage, "frame", [0, y, 0], [.42, .03, .42]);
      for (const offset of [-.2, 0, .2]) for (const side of [-.2, .2]) {
        box(cage, "frame", [offset, .25, side], [.015, .5, .015]);
        box(cage, "frame", [side, .25, offset], [.015, .5, .015]);
      }
      box(cage, "frame", [0, .1, 0], [.4, .025, .025]);
      box(cage, "bird", [0, .22, 0], [.1, .13, .08], this.propBall);
      box(cage, "bird", [.06, .34, 0], [.07, .07, .07], this.propBall);
      box(cage, "luggage", [.14, .34, 0], [.08, .025, .025]);
      box(cage, "frame", [0, .58, 0], [.12, .08, .02], this.propWheel);
    } else if (traits.animal) {
      const animal = new THREE.Group(), cat = traits.animal === "cat";
      animal.position.set(-.1, 0, 1.15); group.add(animal);
      if (cat) animal.scale.setScalar(.75);
      box(animal, traits.animal, [0, .35, 0], [.65, .28, .26]);
      box(animal, traits.animal, [.35, .55, 0], [.18, .18, .16], this.propBall);
      box(animal, traits.animal, [.5, .5, 0], [cat ? .08 : .2, .1, .14]);
      for (const z of [-.12, .12]) {
        const ear = box(animal, traits.animal, [.3, cat ? .75 : .55, z], [.08, .22, .07]);
        ear.rotation.z = cat ? -.2 : .3;
        for (const x of [-.23, .23]) {
          animalLegs.push(box(animal, traits.animal, [x, .15, z], [.065, .3, .065]));
        }
      }
      const tail = box(animal, traits.animal, [-.4, cat ? .5 : .4, 0], [.06, cat ? .4 : .25, .06]);
      tail.rotation.z = cat ? -.3 : -.9;
      const leash = box(group, "frame", [0, .7, .75], [.015, .015, .8]);
      leash.rotation.x = .7;
    }
    return { group, wheels, animalLegs };
  }
  updatePedestrianCrossings(state) {
    const crossings = state.pedestrian_crossings ?? [];
    if (!crossings.length && !this.crossingPool) return;
    let pool = this.crossingPool;
    if (!pool || pool.capacity < crossings.length) {
      if (pool) for (const mesh of [pool.marks, pool.posts, pool.lights]) {
        this.scene.remove(mesh);
        this.resources = this.resources.filter(resource =>
          resource !== mesh && resource !== mesh.geometry && resource !== mesh.material);
        mesh.dispose(); mesh.geometry.dispose(); mesh.material.dispose();
      }
      const capacity = 2 ** Math.ceil(Math.log2(Math.max(8, crossings.length)));
      const marks = new THREE.InstancedMesh(new THREE.BoxGeometry(2.2, .025, .45),
        new THREE.MeshBasicMaterial({ color: "#e5dfce" }), capacity * 36);
      const posts = new THREE.InstancedMesh(new THREE.CylinderGeometry(.045, .045, 2, 5),
        new THREE.MeshBasicMaterial({ color: "#777b78" }), capacity * 2);
      const lights = new THREE.InstancedMesh(new THREE.SphereGeometry(.19, 6, 4),
        new THREE.MeshBasicMaterial({ color: "#ffffff" }), capacity * 2);
      for (const mesh of [marks, posts, lights]) {
        mesh.frustumCulled = false;
        this.scene.add(mesh);
        this.resources.push(mesh, mesh.geometry, mesh.material);
      }
      pool = this.crossingPool = { capacity, marks, posts, lights, key: null, second: -1 };
    }
    const key = `${Boolean(this.elevation)}:${crossings.map(crossing => crossing.id).join(",")}`;
    if (pool.key !== key) {
      const pose = new THREE.Object3D();
      let mark = 0, light = 0;
      for (const crossing of crossings) {
        const [a, b] = crossing.points, length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const heading = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const heightAt = (x, y) => this.elevation
          ? surfacePose(this, this.edges.get(crossing.edge), { x, y }, 0).height : 0;
        for (let distance = 2; distance < length - 2; distance += 1.25) {
          const x = a[0] + (b[0] - a[0]) * distance / length;
          const y = a[1] + (b[1] - a[1]) * distance / length;
          pose.position.set(x, heightAt(x, y) + .05, y);
          pose.rotation.set(0, Math.PI / 2 - heading, 0); pose.updateMatrix();
          pool.marks.setMatrixAt(mark++, pose.matrix);
        }
        if (crossing.signalized) for (const [x, y] of crossing.points) {
          pose.rotation.set(0, 0, 0);
          pose.position.set(x, heightAt(x, y) + 1, y); pose.updateMatrix();
          pool.posts.setMatrixAt(light, pose.matrix);
          pose.position.y += .8; pose.updateMatrix();
          pool.lights.setMatrixAt(light++, pose.matrix);
        }
      }
      pool.marks.count = mark;
      pool.posts.count = pool.lights.count = light;
      for (const mesh of [pool.marks, pool.posts, pool.lights]) mesh.instanceMatrix.needsUpdate = true;
      pool.key = key; pool.second = -1;
    }
    if (pool.second !== Math.floor(state.elapsed)) {
      const color = new THREE.Color();
      let index = 0;
      for (const crossing of crossings) if (crossing.signalized) {
        color.set(pedestrianSignal(crossing, state.elapsed) ? "#5fd19b" : "#e9655f");
        pool.lights.setColorAt(index++, color); pool.lights.setColorAt(index++, color);
      }
      if (pool.lights.instanceColor) pool.lights.instanceColor.needsUpdate = true;
      pool.second = Math.floor(state.elapsed);
    }
  }
  updateCitizens(state, car, lang = "en") {
    this.updatePedestrianCrossings(state);
    const people = peopleOnMap(state, car);
    if (this.lens) {
      this.citizenFrustum ??= new THREE.Frustum();
      this.citizenProjection ??= new THREE.Matrix4();
      this.citizenBounds ??= new THREE.Sphere(new THREE.Vector3(), 8);
      this.lens.updateMatrixWorld();
      this.citizenFrustum.setFromProjectionMatrix(
        this.citizenProjection.multiplyMatrices(this.lens.projectionMatrix, this.lens.matrixWorldInverse));
    }
    const visible = [];
    for (const [index, person] of people.entries()) {
      let height = 0;
      if (this.elevation) {
        const edgeId = person.boarding ? person.edge ?? car.edge
          : person.id === "customer" ? this.stops.find(stop => stop.id === state.pickup).edge
          : person.edge;
        height = surfacePose(this, this.edges.get(edgeId),
          { x: person.point[0], y: person.point[1] }, 0).height + .1;
      }
      if (this.lens) {
        this.citizenBounds.center.set(person.point[0], height + 2.3, person.point[1]);
        this.citizenBounds.radius = Math.max(8, 8 * (person.scale ?? 1));
        if (!this.overview && this.scene.fog
            && this.citizenBounds.center.distanceTo(this.lens.position)
              > this.scene.fog.far + this.citizenBounds.radius) continue;
        if (!this.citizenFrustum.intersectsSphere(this.citizenBounds)) continue;
      }
      visible.push({ person, index, height });
    }
    this.door.visible = Boolean(state.boarding);
    if (state.boarding) {
      const side = doorSide(state, car);
      this.door.position.z = side * ((this.data.driving.taxi_width ?? 2.6) / 2 + 0.45);
      this.door.rotation.y = side * Math.PI / 3;
    }
    while (this.people.length < visible.length) {
      const group = new THREE.Group();
      const body = new THREE.Mesh(this.personBody, this.personMaterial);
      body.position.y = 1;
      const head = new THREE.Mesh(this.personHead, this.skinMaterial);
      head.position.y = 1.65;
      const arm = new THREE.Mesh(this.personLimb, this.personMaterial);
      const otherArm = new THREE.Mesh(this.personLimb, this.personMaterial);
      otherArm.position.set(0, 1, -0.45); otherArm.rotation.x = -0.3;
      group.add(body, head, arm, otherArm);
      const bubble = new THREE.Sprite(this.hailBubbles[lang]);
      bubble.center.set((HAIL_BUBBLE.x + HAIL_BUBBLE.width / 2) / HAIL_BUBBLE.canvasWidth,
        1 - (HAIL_BUBBLE.y + HAIL_BUBBLE.height + HAIL_BUBBLE.tailHeight) / HAIL_BUBBLE.canvasHeight);
      bubble.scale.set(6, 3, 1); //width, height, depth
      this.bubbleScene.add(bubble);
      const legs = [-0.16, 0.16].map(z => {
        const leg = new THREE.Mesh(this.personLimb, this.personMaterial);
        leg.position.set(0, 0.35, z); group.add(leg); return leg;
      });
      this.scene.add(group);
      this.people.push({ group, body, head, arm, otherArm, legs, bubble });
    }
    if (this.lens) {
      const byId = new Map(this.people.filter(item => item.id != null).map(item => [item.id, item]));
      const reserved = new Set();
      const assigned = visible.map(({ person }) => {
        const item = byId.get(person.id);
        if (!item || reserved.has(item)) return null;
        reserved.add(item);
        return item;
      });
      const spare = this.people.filter(item => !reserved.has(item));
      this.people = assigned.map(item => item ?? spare.pop()).concat(spare);
    }
    while (this.people.length > Math.max(32, visible.length * 2)) {
      const item = this.people.pop();
      this.scene.remove(item.group);
      this.bubbleScene.remove(item.bubble);
    }
    this.people.forEach((item, slot) => {
      const entry = visible[slot], person = entry?.person;
      item.group.visible = Boolean(person);
      item.bubble.visible = Boolean(person?.hailing && person.id !== "customer" && !person.boarding && !this.overview);
      if (!person) return;
      item.bubble.material = this.hailBubbles[lang];
      const { height, index } = entry;
      item.group.position.set(person.point[0], height, person.point[1]);
      item.bubble.position.set(person.point[0], height + 2.3, person.point[1]);
      if (item.id !== person.id) {
        item.id = person.id;
        item.heading = person.heading ?? 0;
        item.lastElapsed = state.elapsed;
      }
      const delta = Math.max(0, Math.min(.1, state.elapsed - item.lastElapsed));
      item.lastElapsed = state.elapsed;
      const heading = person.heading ?? item.heading;
      item.heading += Math.atan2(Math.sin(heading - item.heading), Math.cos(heading - item.heading))
        * (1 - Math.exp(-10 * delta));
      item.group.rotation.y = -item.heading;
      const lean = citizenHitLean(person, state.elapsed);
      item.group.rotation.z = lean;
      item.group.position.y -= lean * .35;
      item.group.scale.setScalar(person.scale ?? 1);
      const traits = person.traits ?? {};
      const appearance = `${traits.luggage ?? 0}:${traits.bag ?? ""}:${traits.animal ?? ""}:${Boolean(traits.wheelchair)}`;
      if (item.appearance !== appearance) {
        if (item.accessories) item.group.remove(item.accessories.group);
        item.accessories = this.citizenAccessories(traits);
        item.group.add(item.accessories.group);
        item.appearance = appearance;
      }
      item.body.position.y = traits.wheelchair ? .9 : 1;
      item.head.position.y = traits.wheelchair ? 1.5 : 1.65;
      item.body.material = person.hailing ? this.hailMaterial : this.personMaterial;
      item.arm.position.set(0, person.hailing ? 1.7 : 1, 0.5);
      const walking = person.walking ?? !person.hailing;
      const swing = walking ? Math.sin(state.elapsed * (person.walkSpeed ?? 1.1)
        * (traits.wheelchair ? 4 : 7) + index) * (traits.wheelchair ? .25 : .45) : 0;
      item.arm.rotation.x = person.hailing ? -.7 + Math.sin(state.elapsed * 5 + index) * .25 : 0;
      item.arm.rotation.z = person.hailing ? 0 : -swing;
      item.otherArm.rotation.z = swing;
      item.legs.forEach((leg, side) => {
        leg.position.set(traits.wheelchair ? .35 : 0, traits.wheelchair ? .5 : .35, side ? .16 : -.16);
        leg.rotation.z = traits.wheelchair ? Math.PI / 2 : side ? swing : -swing;
      });
      item.accessories.wheels.forEach(wheel => {
        if (walking) wheel.rotation.z -= delta * (person.walkSpeed ?? 1.1) / .4;
      });
      item.accessories.animalLegs.forEach((leg, side) => {
        leg.rotation.z = side % 2 ? swing : -swing;
      });
    });
  }
  visibleCitizens(state, car) {
    if (this.overview || state.boarding || ["onboard", "boarding"].includes(state.phase)) return [];
    this.lens.updateMatrixWorld();
    const point = new THREE.Vector3();
    const result = [];
    for (const person of peopleOnMap(state, car)) {
      if (!person.motion || person.stand || person.hailing || person.motion.seeking_curb
          || Math.hypot(person.point[0] - car.x, person.point[1] - car.y)
            > (state.citizen_hailing_distance ?? 80)) continue;
      const height = surfacePose(this, this.edges.get(person.edge),
        { x: person.point[0], y: person.point[1] }, 0).height;
      point.set(person.point[0], height + 1, person.point[1]).project(this.lens);
      if (Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1 && point.z >= -1 && point.z <= 1)
        result.push(person.id);
    }
    return result;
  }
  ribbon(edges, color, width, height, start = null) {
    const geometry = this.ribbonGeometry(edges, width, height, start);
    const mesh = new THREE.Mesh(geometry, this.smoothLineMaterial(color));
    mesh.renderOrder = Math.round(height * 100);
    this.overlays.add(mesh);
    return mesh;
  }
  ribbonGeometry(edges, width, height, start = null) {
    if (this.elevation) {
      this.ribbonEdgeCache ??= new Map();
      const chunks = [];
      const edgeStarts = [];
      let vertices = 0;
      for (const [index, edge] of edges.entries()) {
        edgeStarts.push(vertices);
        if (!edge) continue;
        const a = index === 0 && start ? [start.x, start.y] : this.nodes[edge.a], b = this.nodes[edge.b];
        const joins = (previous, next) => previous && next && previous.b === next.a
          && previous.way === next.way
          && ["layer", "bridge", "tunnel", "width"].every(tag => previous[tag] === next[tag])
          && straightJoin([this.nodes[previous.a], this.nodes[previous.b]], this.nodes[next.b]);
        const startCap = !joins(edges[index - 1], edge), endCap = !joins(edge, edges[index + 1]);
        const key = JSON.stringify([edge.id, width, height, startCap, endCap]);
        const partial = index === 0 && start;
        let cached = partial ? null : this.ribbonEdgeCache.get(key);
        if (!cached) {
          cached = [];
          const segments = surfaceSegments(this, edge, a, b);
          for (const [i, segment] of segments.entries()) {
            const geometry = this.roundLineGeometry([segment], width, height, {
              startCap: i === 0 ? startCap : !straightJoin(segments[i - 1], segment[1]),
              endCap: i === segments.length - 1 ? endCap : !straightJoin(segment, segments[i + 1][1]),
            });
            const positions = geometry.getAttribute("position");
            for (let i = 0; i < positions.count; i++) {
              const x = positions.getX(i), y = positions.getZ(i);
              positions.setY(i, surfacePose(this, edge, { x, y }, 0).height + height + .08);
            }
            cached.push(Object.fromEntries(["position", "normal", "uv", "boundaryCoord"]
              .map(name => [name, geometry.getAttribute(name).array])));
            geometry.dispose();
          }
          if (!partial) {
            if (this.ribbonEdgeCache.size >= 512) this.ribbonEdgeCache.delete(this.ribbonEdgeCache.keys().next().value);
            this.ribbonEdgeCache.set(key, cached);
          }
        }
        for (const chunk of cached) {
          chunks.push(chunk);
          vertices += chunk.position.length / 3;
        }
      }
      const result = new THREE.BufferGeometry();
      for (const name of ["position", "normal", "uv", "boundaryCoord"]) {
        const size = name === "uv" ? 2 : 3;
        const values = new Float32Array(vertices * size);
        let offset = 0;
        for (const chunk of chunks) {
          values.set(chunk[name], offset);
          offset += chunk[name].length;
        }
        result.setAttribute(name, new THREE.BufferAttribute(values, size));
      }
      result.userData.edgeStarts = edgeStarts;
      return result;
    }
    const segments = [];
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      if (!edge) continue;
      const a = i === 0 && start ? [start.x, start.y] : this.data.nodes[edge.a], b = this.data.nodes[edge.b];
      segments.push([a, b]);
    }
    return this.roundLineGeometry(segments, width, height);
  }
  roundLineGeometry(segments, width, height, { startCap = true, endCap = true } = {}) {
    const polygons = [], solidJoins = [];
    const merged = mergeStraightSegments(segments.map(([a, b]) => ({ a, b })));
    for (const { a, b } of merged) {
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!length) continue;
      const angle = Math.atan2(b[1] - a[1], b[0] - a[0]), points = [];
      for (const [centre, theta, capped] of [[b, angle - Math.PI / 2, endCap], [a, angle + Math.PI / 2, startCap]]) {
        const steps = capped ? 16 : 1;
        for (let j = 0; j <= steps; j++) {
          points.push([centre[0] + width / 2 * Math.cos(theta + j * Math.PI / steps),
            centre[1] + width / 2 * Math.sin(theta + j * Math.PI / steps)]);
        }
      }
      if (!endCap) solidJoins.push([points[0], points[1]]);
      if (!startCap) solidJoins.push([points[points.length - 2], points[points.length - 1]]);
      points.push(points[0]);
      polygons.push([points]);
    }
    const geometry = this.lineGeometry(polygons.length > 1 ? polygonClipping.union(...polygons) : polygons, solidJoins);
    geometry.translate(0, height, 0);
    return geometry;
  }
  trafficGeometry(edges, height) {
    const positions = [], coordinates = [], coverage = [];
    for (const edge of edges) {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      if (!length) continue;
      const width = roadWidth(this.data.driving, edge);
      const nx = -dy / length, ny = dx / length;
      const vertex = (point, side) => {
        const x = point[0] + nx * side, y = point[1] + ny * side;
        positions.push(x, surfacePose(this, edge, { x, y }, 0).height + height + .08, y);
        coordinates.push(((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / length, side);
        coverage.push(1, 1, 1);
      };
      for (const [first, last] of roadMarkingRanges(this.data, edge)) {
        const from = [a[0] + dx * first, a[1] + dy * first], to = [a[0] + dx * last, a[1] + dy * last];
        for (const [start, end] of surfaceSegments(this, edge, from, to)) {
          vertex(start, -width / 2); vertex(end, -width / 2); vertex(end, width / 2);
          vertex(start, -width / 2); vertex(end, width / 2); vertex(start, width / 2);
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("trafficCoord", new THREE.Float32BufferAttribute(coordinates, 2));
    geometry.setAttribute("boundaryCoord", new THREE.Float32BufferAttribute(coverage, 3));
    return geometry;
  }
  trafficMaterial(color) {
    const material = this.smoothLineMaterial(color);
    const compile = material.onBeforeCompile;
    material.onBeforeCompile = shader => {
      compile(shader);
      shader.vertexShader = `attribute vec2 trafficCoord;\nvarying vec2 vTrafficCoord;\n${shader.vertexShader}`
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvTrafficCoord = trafficCoord;");
      shader.fragmentShader = `varying vec2 vTrafficCoord;\n${shader.fragmentShader}`
        .replace("#include <opaque_fragment>", `
          float chevron = abs(mod(vTrafficCoord.x + abs(vTrafficCoord.y) * 0.8 + 4.0, 8.0) - 4.0);
          float hatch = abs(mod(vTrafficCoord.x + vTrafficCoord.y * 1.1 + 1.0, 2.0) - 1.0);
          float mark = 1.0 - smoothstep(0.13, 0.13 + max(fwidth(chevron), 0.001), chevron);
          float stripe = 1.0 - smoothstep(0.07, 0.07 + max(fwidth(hatch), 0.001), hatch);
          diffuseColor.a *= max(mark, 0.08 + stripe * 0.14);
          #include <opaque_fragment>`);
    };
    return material;
  }
  closureGeometry(edges, boundaryEnds = []) {
    const positions = [], colors = [], coverage = [];
    const yellow = new THREE.Color("#edc653"), black = new THREE.Color("#1a1d1b");
    const red = new THREE.Color("#d93932"), white = new THREE.Color("#f6f1dc");
    const gates = [...closureBarriers(this.data, edges).map(gate => ({ ...gate, boundary: false })),
      ...boundaryEnds.map(gate => ({ ...gate, boundary: true }))];
    for (const { edge, fraction, boundary } of gates) {
      const a = this.nodes[edge.a], b = this.nodes[edge.b];
      const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      if (!length) continue;
      const width = roadWidth(this.data.driving, edge), count = Math.ceil(width / .6);
      const centerX = a[0] + dx * fraction, centerY = a[1] + dy * fraction;
      const vertex = (side, height, color) => {
        const x = centerX - dy / length * side, y = centerY + dx / length * side;
        positions.push(x, surfacePose(this, edge, { x, y }, 0).height + height, y);
        colors.push(color.r, color.g, color.b);
        coverage.push(1, 1, 1);
      };
      for (let i = 0; i < count; i++) {
        const left = -width / 2 + width * i / count, right = -width / 2 + width * (i + 1) / count;
        const color = boundary ? (i % 2 ? white : red) : (i % 2 ? black : yellow);
        for (const [bottom, top] of [[.45, 1.15], [2.4, 3.1]]) {
          vertex(left, bottom, color); vertex(right, bottom, color); vertex(right, top, color);
          vertex(left, bottom, color); vertex(right, top, color); vertex(left, top, color);
        }
      }
      for (const side of [-1, 1]) {
        const left = side * width / 2 - .08, right = side * width / 2 + .08;
        vertex(left, 0, black); vertex(right, 0, black); vertex(right, 3.1, black);
        vertex(left, 0, black); vertex(right, 3.1, black); vertex(left, 3.1, black);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.setAttribute("boundaryCoord", new THREE.Float32BufferAttribute(coverage, 3));
    return geometry;
  }
  updateOverlays(state, approach, previewExit) {
    this.overlayLayers ??= new Map();
    const suffixOffset = (original, ids) => {
      const offset = original.length - ids.length;
      return ids.length && offset >= 0 && ids.every((id, index) => id === original[offset + index])
        ? offset : -1;
    };
    const replaceLayer = (name, ids, color, height, geometry = null) => {
      const previous = this.overlayLayers.get(name);
      if (previous) {
        previous.mesh.geometry.dispose();
        previous.mesh.material.dispose();
        previous.mesh.parent.remove(previous.mesh);
        this.overlayLayers.delete(name);
      }
      if (!geometry) return;
      const gate = name === "closed" || name === "map-boundary";
      const material = gate ? new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide })
        : name === "traffic" ? this.trafficMaterial(color) : this.smoothLineMaterial(color);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.renderOrder = Math.round(height * 100);
      (gate ? this.scene : this.overlays).add(mesh);
      this.overlayLayers.set(name, { key: JSON.stringify([ids, color]), ids: [...ids], color, mesh });
    };
    if (!this.boundaryGatesReady) {
      const ends = (this.data.boundary_ends ?? []).map(({ edge: id, node }) => {
        const edge = this.edges.get(id);
        return { edge, fraction: edge.a === node ? 0 : 1 };
      });
      if (ends.length) replaceLayer("map-boundary", ends.map(({ edge, fraction }) => `${edge.id}:${fraction}`),
        "#ffffff", 0, this.closureGeometry([], ends));
      this.boundaryGatesReady = true;
    }
    if (this.readyRoute) {
      const ready = this.readyRoute, pending = this.pendingRoute;
      this.readyRoute = null;
      if (pending && ready.request === pending.request) {
        // A newer state can arrive between the worker reply and this frame.
        const offset = suffixOffset(pending.ids, state.route ?? []);
        if (offset >= 0 && pending.color === (state.phase === "pickup" ? "#24ca72" : "#f3c047")) {
          const geometry = new THREE.BufferGeometry();
          for (const [name, attribute] of Object.entries(ready.attributes))
            geometry.setAttribute(name, new THREE.BufferAttribute(attribute.array, attribute.itemSize));
          geometry.userData.edgeStarts = ready.edgeStarts;
          const start = ready.edgeStarts[offset];
          geometry.setDrawRange(start, geometry.getAttribute("position").count - start);
          replaceLayer("route", pending.ids, pending.color, pending.height, geometry);
        }
        this.pendingRoute = null;
      }
    }
    const selectedPaths = approach?.exits.filter(({ edge }) =>
      edge.id === previewExit || edge.id === state.selected_exit) ?? [];
    const key = JSON.stringify([state.closed, state.traffic, state.route, state.phase,
      selectedPaths.map(({ path }) => path.edges.map(edge => edge.id))]);
    if (key === this.overlayKey) return;
    this.overlayKey = key;
    const updateLayer = (name, ids, color, width, height) => {
      const key = JSON.stringify([ids, color]);
      const previous = this.overlayLayers.get(name);
      if (name === "route" && this.pendingRoute
          && (this.pendingRoute.color !== color || suffixOffset(this.pendingRoute.ids, ids) < 0)) {
        this.pendingRoute = null;
        this.readyRoute = null;
      }
      if (previous?.key === key) {
        if (name === "route") previous.mesh.geometry.setDrawRange(0, Infinity);
        return;
      }
      if (name === "route" && this.pendingRoute) return;
      if (name === "route" && this.elevation && previous?.color === color && ids.length) {
        const offset = suffixOffset(previous.ids, ids);
        if (offset >= 0) {
          const start = previous.mesh.geometry.userData.edgeStarts[offset];
          previous.mesh.geometry.setDrawRange(start, previous.mesh.geometry.getAttribute("position").count - start);
          return;
        }
      }
      if (name === "route" && this.elevation && this.detailWorker && ids.length) {
        if (this.pendingRoute?.key === key) return;
        if (previous) replaceLayer(name, [], color, height);
        const request = this.routeRequest = (this.routeRequest ?? 0) + 1;
        this.pendingRoute = { request, key, ids: [...ids], color, height };
        this.detailWorker.postMessage({ type: "route", request, ids, width, height });
        return;
      }
      const edges = ids.map(id => this.edges.get(id));
      replaceLayer(name, ids, color, height, ids.length
        ? name === "traffic" ? this.trafficGeometry(edges, height)
          : name === "closed" ? this.closureGeometry(edges) : this.ribbonGeometry(edges, width, height)
        : null);
    };
    const closed = new Set(state.closed);
    const candidates = this.groundMap.activeRoadOverlays(state);
    const closedEdges = candidates.filter(edge => closureToken(edge, closed) !== null);
    updateLayer("closed", closedEdges.map(edge => edge.id), "#ffffff", 0, 0.12);
    const traffic = candidates.filter(edge => closureToken(edge, closed) === null && state.traffic[edge.way]);
    updateLayer("traffic", traffic.map(edge => edge.id), "#ff975e", 0, 0.14);
    updateLayer("selected", selectedPaths.flatMap(({ path }) => path.edges.map(edge => edge.id)), "#55e9ff", 2, 0.3);
    updateLayer("route", state.route ?? [],
      state.phase === "pickup" ? "#24ca72" : "#f3c047", 0.8, state.phase === "pickup" ? 0.25 : 0.22);
  }
  updateCameraHeading(heading, dt) {
    const smoothness = this.cameraSmoothness ?? 0.6;
    const rotationSpeed = this.cameraRotationSpeed ?? 0.9;
    if (!this.cameraReady || this.reducedMotion || smoothness === 0) {
      this.cameraHeading = heading;
      return;
    }
    const difference = Math.atan2(Math.sin(heading - this.cameraHeading), Math.cos(heading - this.cameraHeading));
    const change = difference * (1 - Math.exp(-(3.5 - smoothness * 2.5) * dt));
    const limit = rotationSpeed * dt;
    this.cameraHeading += Math.max(-limit, Math.min(limit, change));
  }
  clearSkids() {
    this.skids.length = 0;
    this.skidStart = null;
    this.skidMesh.geometry.setDrawRange(0, 0);
  }
  recordSkid(before, car, skidding) {
    if (!skidding || before.edge !== car.edge) {
      this.skidStart = null;
      return;
    }
    const saved = this.skidStart;
    const start = saved?.edge === before.edge && Math.hypot(saved.x - before.x, saved.y - before.y) < .35
      ? saved : before;
    if (Math.hypot(car.x - start.x, car.y - start.y) < .35) {
      this.skidStart = start;
      return;
    }
    const vertices = [];
    const edge = this.edges.get(car.edge);
    const halfTrack = (this.data.driving.taxi_width - WORLD_SCALE.wheelWidth) / 2;
    for (const side of [-1, 1]) {
      const corners = [start, car].flatMap(pose => [-.09, .09].map(offset => {
        const lateral = side * halfTrack + offset;
        const rear = this.data.driving.taxi_length * .32;
        const x = pose.x - Math.cos(pose.heading) * rear - Math.sin(pose.heading) * lateral;
        const y = pose.y - Math.sin(pose.heading) * rear + Math.cos(pose.heading) * lateral;
        return [x, surfacePose(this, edge, { x, y }, pose.heading).height + .12, y];
      }));
      for (const index of [0, 1, 2, 1, 3, 2]) vertices.push(...corners[index]);
    }
    this.skids.push({ vertices, expires: performance.now() / 1000 + SKID_LIFETIME + SKID_FADE_TIME });
    this.skidStart = { ...car };
  }
  updateSkids(now) {
    while (this.skids[0]?.expires <= now) this.skids.shift();
    const geometry = this.skidMesh.geometry;
    if (this.skids.length * 12 > geometry.attributes.position.count) {
      const capacity = Math.max(this.skids.length * 12, geometry.attributes.position.count * 2);
      geometry.dispose();
      geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage));
      geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage));
    }
    const { position, color } = geometry.attributes;
    for (const [index, skid] of this.skids.entries()) {
      position.array.set(skid.vertices, index * 36);
      const alpha = .62 * Math.min(1, (skid.expires - now) / SKID_FADE_TIME);
      for (let vertex = index * 12; vertex < (index + 1) * 12; vertex++) color.setXYZW(vertex, .025, .02, .018, alpha);
    }
    geometry.setDrawRange(0, this.skids.length * 12);
    if (this.skids.length) position.needsUpdate = color.needsUpdate = true;
  }
  buildRain() {
    this.rainTiles = new Map();
    this.rainDrops = [];
    this.rainDrawDrops = [];
    this.rainFrustum = new THREE.Frustum();
    this.rainProjection = new THREE.Matrix4();
    this.rainDropSphere = new THREE.Sphere();
    this.rainMinHeight = 0;
    this.rainMaxHeight = 0;
    for (const heights of [
      this.elevation?.terrain?.values ?? [], Object.values(this.elevation?.node_heights ?? {}),
    ]) {
      for (const height of heights) {
        this.rainMinHeight = Math.min(this.rainMinHeight, height);
        this.rainMaxHeight = Math.max(this.rainMaxHeight, height);
      }
    }
    this.rainLowDetail = matchMedia("(pointer: coarse)").matches;
    this.wetRoadUniform = { value: 1 };
    this.wetRoadEye = { value: this.lens.position };
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(
      new Float32Array(RAIN_MAX_DROPS * 6), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("color", new THREE.BufferAttribute(
      new Float32Array(RAIN_MAX_DROPS * 8), 4).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    this.rainMesh = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
      transparent: true, vertexColors: true, depthWrite: false,
    }));
    this.rainMesh.name = "3d-rain";
    this.rainMesh.frustumCulled = false;
    this.scene.add(this.rainMesh);
    this.ripples = Array.from({ length: RAIN_RIPPLE_COUNT }, () => ({ active: false }));
    this.rippleElapsed = RAIN_RIPPLE_INTERVAL;
    this.nextRipple = 0;
    const rippleVertexCount = RAIN_RIPPLE_COUNT * RAIN_RIPPLE_SEGMENTS * 2;
    const rippleGeometry = new THREE.BufferGeometry();
    rippleGeometry.setAttribute("position", new THREE.BufferAttribute(
      new Float32Array(rippleVertexCount * 3), 3).setUsage(THREE.DynamicDrawUsage));
    rippleGeometry.setAttribute("color", new THREE.BufferAttribute(
      new Float32Array(rippleVertexCount * 4), 4).setUsage(THREE.DynamicDrawUsage));
    rippleGeometry.setDrawRange(0, 0);
    this.rippleMesh = new THREE.LineSegments(rippleGeometry, new THREE.LineBasicMaterial({
      color: "#fff", transparent: true, vertexColors: true, depthTest: true, depthWrite: false,
    }));
    this.rippleMesh.name = "ground-rain-ripples";
    this.rippleMesh.frustumCulled = false;
    this.scene.add(this.rippleMesh);
  }
  updateRainTiles() {
    const cx = Math.floor(this.lens.position.x / RAIN_TILE_SIZE);
    const cz = Math.floor(this.lens.position.z / RAIN_TILE_SIZE);
    const density = this.rainLowDetail || this.quality < .8 ? .5 : 1;
    const key = `${cx}:${cz}:${density}`;
    if (key === this.rainTileKey) return;
    const tiles = new Map(), drops = [];
    const [left, top, right, bottom] = this.data.bounds;
    const radius = Math.ceil(RAIN_RADIUS / RAIN_TILE_SIZE) + 1;
    for (let x = cx - radius; x <= cx + radius; x++) {
      for (let z = cz - radius; z <= cz + radius; z++) {
        const distance = Math.hypot(x - cx, z - cz) * RAIN_TILE_SIZE;
        if (distance > RAIN_RADIUS + RAIN_TILE_SIZE) continue;
        const bounds = [Math.max(left, x * RAIN_TILE_SIZE), Math.max(top, z * RAIN_TILE_SIZE),
          Math.min(right, (x + 1) * RAIN_TILE_SIZE), Math.min(bottom, (z + 1) * RAIN_TILE_SIZE)];
        if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) continue;
        const tileKey = `${x}:${z}`;
        const tile = this.rainTiles.get(tileKey) ?? {
          bounds, seed: (Math.imul(x, 73856093) ^ Math.imul(z, 19349663)) >>> 0, drops: [],
        };
        const near = distance <= RAIN_DETAIL_RADIUS + RAIN_TILE_SIZE;
        const count = (near ? RAIN_NEAR_DROPS : RAIN_FAR_DROPS) * density;
        tile.count = count;
        while (tile.drops.length < count) tile.drops.push({
          tile, active: false, prewarm: true, length: 1.2 + rainRandom(tile) * 1.4,
        });
        for (const [index, drop] of tile.drops.entries()) {
          if (index >= count) { drop.active = false; drop.prewarm = true; continue; }
          drop.extra = index >= RAIN_FAR_DROPS * density;
          drops.push(drop);
        }
        tiles.set(tileKey, tile);
      }
    }
    if (drops.length > RAIN_MAX_DROPS) throw new Error("Rain tile particle budget exceeded");
    this.rainTiles = tiles;
    this.rainDrops = drops;
    this.rainTileKey = key;
  }
  rainTileVisible(tile) {
    if (!tile.volume) {
      const [left, top, right, bottom] = tile.bounds;
      let surfaceCeiling = this.rainMinHeight;
      for (const footprint of this.rippleBlockedFootprintIndex.query([left - 16, top - 16, right + 16, bottom + 16])) {
        for (const [x, z] of footprint.points)
          surfaceCeiling = Math.max(surfaceCeiling, this.rainFootprintHeight(footprint, x, z));
      }
      tile.surfaceCeiling = surfaceCeiling;
      tile.volume = new THREE.Box3(
        new THREE.Vector3(left - 16, this.rainMinHeight - 8, top - 16),
        new THREE.Vector3(right + 16, Math.max(this.rainMaxHeight, surfaceCeiling) + 75, bottom + 16),
      );
    }
    return this.rainFrustum.intersectsBox(tile.volume);
  }
  refreshRainFootprints() {
    const footprints = (this.data.backdrop ?? []).filter(shape =>
      shape.points.length >= 3 && (shape.kind === "building" || shape.kind === "roof"
        || (shape.kind === "park" && Number(shape.layer) > 0)));
    let changed;
    if (this.rippleBlockedFootprintIndex) changed = this.rippleBlockedFootprintIndex.update(footprints);
    else {
      this.rippleBlockedFootprintIndex = new SpatialGrid(footprints, shape => pointBounds(shape.points), RAIN_TILE_SIZE);
      changed = footprints;
    }
    if (!changed.length) return;
    const index = new SpatialGrid(changed, shape => pointBounds(shape.points), RAIN_TILE_SIZE);
    this.rainDirtyTiles ??= new Set();
    this.rainDirtyRipples ??= new Set();
    const affected = bounds => index.query(bounds).some(shape => {
      const other = pointBounds(shape.points);
      return bounds[0] <= other[2] && bounds[2] >= other[0]
        && bounds[1] <= other[3] && bounds[3] >= other[1];
    });
    for (const tile of this.rainTiles.values()) {
      const [left, top, right, bottom] = tile.bounds;
      if (!affected([left - 16, top - 16, right + 16, bottom + 16])) continue;
      tile.volume = null;
      tile.surfaceRevision = (tile.surfaceRevision ?? 0) + 1;
      this.rainDirtyTiles.add(tile);
    }
    for (const ripple of this.ripples) {
      const radius = ripple.radius + RAIN_RIPPLE_EXPANSION;
      if (ripple.active && affected([ripple.x - radius, ripple.z - radius, ripple.x + radius, ripple.z + radius]))
        this.rainDirtyRipples.add(ripple);
    }
    if (this.rainDirtyTiles.size || this.rainDirtyRipples.size) {
      this.rainFootprintTask?.return();
      this.rainFootprintTask = this.rainFootprintUpdates();
    }
  }
  refreshRainDrop(drop) {
    drop.surface = this.rainSurfaceAt(drop.x, drop.z);
    drop.surfaceRevision = drop.tile.surfaceRevision ?? 0;
    drop.surfaceElapsed = Math.abs((drop.x * 31 + drop.z * 17) % 1) * .1;
    if (drop.y <= drop.surface.height) drop.active = false;
  }
  *rainFootprintUpdates() {
    for (const tile of this.rainDirtyTiles) {
      if ([...this.rainTiles.values()].includes(tile)) {
        for (let index = 0; index < tile.count; index++) {
          const drop = tile.drops[index];
          if (drop.active && drop.surfaceRevision !== tile.surfaceRevision) this.refreshRainDrop(drop);
          yield;
        }
      }
      this.rainDirtyTiles.delete(tile);
      yield;
    }
    for (const ripple of this.rainDirtyRipples) {
      this.refreshRainRipple(ripple);
      this.rainDirtyRipples.delete(ripple);
      yield;
    }
  }
  refreshRainRipple(ripple) {
    if (ripple.active && (this.rainSurfaceAt(ripple.x, ripple.z).height > ripple.height
      || this.rippleCovered(ripple.x, ripple.z, ripple.height, ripple.radius + RAIN_RIPPLE_EXPANSION)))
      ripple.active = false;
  }
  updateRainFootprints(deadline) {
    let steps = 0;
    while (this.rainFootprintTask && performance.now() < deadline && steps++ < 256)
      if (this.rainFootprintTask.next().done) this.rainFootprintTask = null;
  }
  rainFootprintHeight(footprint, x, z) {
    if (footprint.kind === "building") {
      const metadata = footprint.building ?? this.rainBuildingMetadata.get(footprint.id);
      const height = this.buildingHeight(footprint, metadata);
      return height > (metadata?.min_height ?? 0) ? (metadata?.base ?? 0) + height + .05
        : terrainHeight(this.elevation, x, z);
    }
    if (footprint.kind === "roof") {
      const heightAt = this.rainRoofHeightAt.get(footprint);
      let height = heightAt?.({ x, z }) ?? this.rainSurfaceHeights.get(footprint);
      if (height === undefined) {
        height = canopyRainCeiling(this, footprint.points);
        this.rainSurfaceHeights.set(footprint, height);
      }
      return height;
    }
    let height = this.rainSurfaceHeights.get(footprint);
    if (height === undefined) {
      height = elevatedParkBottom(this, footprint) + .8;
      this.rainSurfaceHeights.set(footprint, height);
    }
    return height;
  }
  rainGroundSurfaceAt(x, z) {
    if (!this.groundMap.roadIndex) this.groundMap.spatialIndexes();
    let surface = { kind: "ground", height: this.renderedGroundHeight(x, z), road: null, footprint: null };
    for (const edge of this.groundMap.roadIndex.query([x - 2, z - 2, x + 2, z + 2])) {
      if (hasTunnelShell(edge)) continue;
      const closest = project({ x, y: z }, this.nodes[edge.a], this.nodes[edge.b]);
      if (closest.distance > roadWidth(this.data.driving, edge) / 2) continue;
      const height = surfacePose(this, edge, { x, y: z }, 0).height;
      if (height > surface.height) surface = { kind: "road", height, road: edge, footprint: null };
    }
    return surface;
  }
  rainSurfaceAt(x, z) {
    return this.rainCoverAt(x, z, this.rainGroundSurfaceAt(x, z));
  }
  rainCoverAt(x, z, surface) {
    for (const footprint of this.rippleBlockedFootprintIndex.query([x, z, x, z])) {
      if (!pointInFootprint([x, z], footprint.points)) continue;
      const height = this.rainFootprintHeight(footprint, x, z);
      if (height > surface.height) surface = { kind: footprint.kind, height, road: null, footprint };
    }
    return surface;
  }
  rippleCovered(x, z, height, radius) {
    return this.rippleBlockedFootprintIndex.query([
      x - radius, z - radius, x + radius, z + radius,
    ]).some(footprint => rippleIntersectsFootprint([x, z], radius, footprint.points)
      && this.rainFootprintHeight(footprint, x, z) > height);
  }
  spawnRainDrop(drop, prewarm = false) {
    const tile = drop.tile, [left, top, right, bottom] = tile.bounds;
    const x = left + rainRandom(tile) * (right - left);
    const z = top + rainRandom(tile) * (bottom - top);
    const surface = this.rainSurfaceAt(x, z);
    const ceiling = surface.height + 50 + rainRandom(tile) * 25;
    Object.assign(drop, {
      active: true, x, z,
      // Newly revealed weather is already falling, not starting above the camera.
      y: prewarm ? surface.height + .1 + rainRandom(tile) * (ceiling - surface.height - .1) : ceiling,
      vx: .4 + (rainRandom(tile) - .5) * .8, vy: -RAIN_TERMINAL_SPEED, vz: .1 + (rainRandom(tile) - .5) * .8,
      surface, surfaceRevision: tile.surfaceRevision ?? 0,
      surfaceElapsed: Math.abs((x * 31 + z * 17) % 1) * .1, prewarm: false,
    });
  }
  updateRain(dt, enabled) {
    if (!this.rainMesh) return;
    this.rainMesh.visible = enabled;
    if (!this.rainMesh.visible) return;
    this.updateRainTiles();
    this.lens.updateMatrixWorld();
    this.rainFrustum.setFromProjectionMatrix(
      this.rainProjection.multiplyMatrices(this.lens.projectionMatrix, this.lens.matrixWorldInverse));
    const step = this.reducedMotion ? 0 : Math.min(dt, .1);
    this.rippleElapsed += step;
    const { position: positions, color } = this.rainMesh.geometry.attributes;
    this.rainDrawDrops.length = 0;
    for (const tile of this.rainTiles.values()) {
      const visible = this.rainTileVisible(tile);
      const revealed = visible && tile.visible === false;
      tile.visible = visible;
      if (!visible) continue;
      for (let i = 0; i < tile.count; i++) {
        const drop = tile.drops[i];
        if (revealed) {
          drop.active = false;
          drop.prewarm = true;
        }
        if (!drop.active) this.spawnRainDrop(drop, drop.prewarm);
        const distance = Math.hypot(drop.x - this.lens.position.x, drop.z - this.lens.position.z);
        const detail = distance < RAIN_DETAIL_RADIUS;
        drop.vy = Math.max(drop.vy - RAIN_GRAVITY * step, -RAIN_TERMINAL_SPEED);
        // Distant drops fall vertically against cached cover; nearby drops also drift in the wind.
        drop.x += detail ? drop.vx * step : 0;
        drop.y += drop.vy * step;
        drop.z += detail ? drop.vz * step : 0;
        drop.surfaceElapsed += step;
        if (drop.surfaceRevision !== (tile.surfaceRevision ?? 0)
            && drop.y <= Math.max(tile.surfaceCeiling, drop.surface.height) + RAIN_TERMINAL_SPEED * step)
          this.refreshRainDrop(drop);
        else if (detail) {
          const footprint = drop.surface.footprint;
          if (drop.surfaceElapsed >= .1 || (footprint && !pointInFootprint([drop.x, drop.z], footprint.points))) {
            drop.surface = this.rainSurfaceAt(drop.x, drop.z);
            drop.surfaceRevision = tile.surfaceRevision ?? 0;
            drop.surfaceElapsed = 0;
          } else {
            if (footprint) drop.surface.height = this.rainFootprintHeight(footprint, drop.x, drop.z);
            drop.surface = this.rainCoverAt(drop.x, drop.z, drop.surface);
          }
        }
        if (drop.y <= drop.surface.height) {
          drop.y = drop.surface.height;
          if (detail && this.rippleElapsed >= RAIN_RIPPLE_INTERVAL && this.spawnRipple(drop, drop.surface))
            this.rippleElapsed = 0;
          drop.active = false;
        }
        const fade = 1 - THREE.MathUtils.smoothstep(distance, RAIN_RADIUS * .8, RAIN_RADIUS);
        const detailFade = drop.extra ? 1 - THREE.MathUtils.smoothstep(distance,
          RAIN_DETAIL_RADIUS * .8, RAIN_DETAIL_RADIUS * 1.2) : 1;
        const alpha = drop.active ? (detail ? .46 : .3) * fade * detailFade : 0;
        if (!alpha) continue;
        this.rainDropSphere.center.set(drop.x, drop.y, drop.z);
        this.rainDropSphere.radius = drop.length;
        if (!this.rainFrustum.intersectsSphere(this.rainDropSphere)) continue;
        const offset = this.rainDrawDrops.length * 2;
        this.rainDrawDrops.push(drop);
        color.setXYZW(offset, .68, .84, .92, alpha);
        color.setXYZW(offset + 1, .68, .84, .92, alpha);
        const scale = drop.length / Math.hypot(drop.vx, drop.vy, drop.vz);
        positions.setXYZ(offset, drop.x, drop.y, drop.z);
        positions.setXYZ(offset + 1, drop.x - drop.vx * scale,
          drop.y - drop.vy * scale, drop.z - drop.vz * scale);
      }
    }
    const vertices = this.rainDrawDrops.length * 2;
    this.rainMesh.geometry.setDrawRange(0, vertices);
    for (const attribute of [positions, color]) {
      attribute.clearUpdateRanges();
      if (vertices) {
        attribute.addUpdateRange(0, vertices * attribute.itemSize);
        attribute.needsUpdate = true;
      }
    }
  }
  spawnRipple(drop, surface) {
    if (surface.footprint?.kind === "building" || surface.footprint?.kind === "roof") return false;
    const radius = .6 + Math.random() * .65;
    const clearance = radius + RAIN_RIPPLE_EXPANSION;
    if (!surface.footprint && this.rippleCovered(drop.x, drop.z, surface.height, clearance)) return false;
    const ripple = this.ripples[this.nextRipple++ % RAIN_RIPPLE_COUNT];
    Object.assign(ripple, {
      active: true, x: drop.x, z: drop.z, height: surface.height,
      road: surface.road, surface, age: 0, radius,
    });
    return true;
  }
  updateRipples(dt, enabled) {
    if (!this.rippleMesh) return;
    this.rippleMesh.visible = enabled && !this.reducedMotion;
    if (!this.rippleMesh.visible) return;
    const step = Math.min(dt, .1);
    const { position, color } = this.rippleMesh.geometry.attributes;
    let vertices = 0;
    for (const ripple of this.ripples) {
      if (ripple.active) {
        ripple.age += step;
        if (ripple.age >= RAIN_RIPPLE_LIFETIME) ripple.active = false;
      }
      if (!ripple.active) continue;
      const progress = ripple.active ? ripple.age / RAIN_RIPPLE_LIFETIME : 0;
      const radius = ripple.active ? ripple.radius + progress * RAIN_RIPPLE_EXPANSION : 0;
      this.rainDropSphere.center.set(ripple.x, ripple.height, ripple.z);
      this.rainDropSphere.radius = radius + 1;
      if (!this.rainFrustum.intersectsSphere(this.rainDropSphere)) continue;
      if (this.rainDirtyRipples?.delete(ripple)) {
        this.refreshRainRipple(ripple);
        if (!ripple.active) continue;
      }
      const alpha = ripple.active ? .34 * (1 - progress) : 0;
      const centerX = ripple.active ? ripple.x : 0;
      const centerZ = ripple.active ? ripple.z : 0;
      const firstVertex = vertices;
      vertices += RAIN_RIPPLE_SEGMENTS * 2;
      const footprint = ripple.surface?.footprint;
      const ring = RAIN_RIPPLE_DIRECTIONS.map(([dx, dz]) => {
        const x = centerX + dx * radius, z = centerZ + dz * radius;
        const height = footprint?.kind === "roof"
          ? this.rainRoofHeightAt.get(footprint)?.({ x, z }) ?? ripple.height
          : footprint ? ripple.height : this.rainGroundSurfaceAt(x, z).height;
        return { x, z, height };
      });
      for (let segment = 0; segment < RAIN_RIPPLE_SEGMENTS; segment++) {
        const points = [ring[segment], ring[(segment + 1) % RAIN_RIPPLE_SEGMENTS]];
        const midpoint = { x: (points[0].x + points[1].x) / 2, z: (points[0].z + points[1].z) / 2 };
        const segmentVisible = !footprint || [...points, midpoint].every(point =>
          pointInFootprint([point.x, point.z], footprint.points));
        for (const [endpoint, point] of points.entries()) {
          const height = segmentVisible ? point.height : 0;
          const vertex = firstVertex + segment * 2 + endpoint;
          position.setXYZ(vertex, ripple.active ? point.x : 0,
            ripple.active && segmentVisible ? height + .08 : 0,
            ripple.active ? point.z : 0);
          color.setXYZW(vertex, .68, .84, .92, segmentVisible ? alpha : 0);
        }
      }
    }
    this.rippleMesh.geometry.setDrawRange(0, vertices);
    for (const attribute of [position, color]) {
      attribute.clearUpdateRanges();
      if (vertices) {
        attribute.addUpdateRange(0, vertices * attribute.itemSize);
        attribute.needsUpdate = true;
      }
    }
  }
  render(car, state, lang, approach, previewExit = null, preparing = false) {
    // Use the animation-frame time the taxi was stepped with; performance.now() jitters with prior work.
    const now = document.timeline?.currentTime ?? performance.now();
    if (this.advertTime) this.advertTime.value = this.reducedMotion ? 0 : now / 1000;
    const dt = this.lastRender ? Math.min((now - this.lastRender) / 1000, 0.1) : 1;
    this.updateCameraHeading(car.heading, dt);
    const edge = this.edges.get(car.edge);
    const insideInterior = cameraInsideBuilding(this, car) || isGarageShell(edge);
    if (!this.cameraDrag && !insideInterior) {
      const remaining = this.reducedMotion ? 0 : Math.exp(-5 * dt);
      this.orbitYaw *= remaining;
      this.orbitPitch = CHASE_PITCH + (this.orbitPitch - CHASE_PITCH) * remaining;
    }
    this.updateSkids(performance.now() / 1000);
    this.camera.x = car.x; this.camera.y = car.y;
    let workDeadline;
    if (this.roadBuildTask) {
      const deadline = workDeadline = performance.now() + (preparing ? 12 : 3);
      let steps = 0;
      try {
        while (performance.now() < deadline && steps++ < (preparing ? 1024 : 48)) {
          const result = this.roadBuildTask.next();
          if (result.done) { this.roadBuildTask = null; break; }
          if (result.value === "waiting") break;
        }
      } catch (error) {
        console.error("3D road construction failed", error);
        this.canvas.dispatchEvent(new CustomEvent("renderererror", { detail: error.message }));
        return;
      }
    }
    if (preparing && this.roadBuildTask) {
      if (this.preparationDraw !== undefined && performance.now() - this.preparationDraw < 2000) return;
      this.preparationDraw = performance.now();
    } else {
      this.preparationDraw = undefined;
    }
    this.ground.material.map = this.overview ? this.overviewTexture : this.chaseTexture;
    this.ground.visible = this.overview || !this.elevation;
    for (const tile of this.terrainTiles) tile.visible = !this.overview;
    this.updateGroundDetail(car);
    this.boundaryOutline.visible = false;
    this.directionLines.visible = !this.overview && !this.elevation;
    const pose = surfacePose(this, this.edges.get(car.edge), car, car.heading);
    const position = new THREE.Vector3(car.x, pose.height + (this.elevation ? .08 : 0), car.y);
    for (const tile of this.boundaryOutline.children) {
      tile.visible = false;
    }
    this.taxi.position.copy(position);
    this.taxi.rotation.set(0, -car.heading, pose.pitch, "YXZ");
    this.updateQueueTaxis(state, car, dt);
    const distance = Math.min(150 * 5 / 7, DEFAULT_CHASE_DISTANCE * 1.65 / this.zoom) * this.chaseDistanceScale;
    const target = position.clone();
    target.y = pose.height + 1;
    const inTunnel = this.elevation && hasTunnelShell(edge);
    const heading = this.cameraHeading + this.orbitYaw;
    const radius = distance * Math.hypot(.9, .6);
    const rise = radius * Math.sin(this.orbitPitch);
    const horizontal = radius * Math.cos(this.orbitPitch);
    const eye = new THREE.Vector3(position.x - Math.cos(heading) * horizontal,
      position.y + rise, position.z - Math.sin(heading) * horizontal);
    if (this.elevation) {
      const fadeTerrain = Boolean(inTunnel && !this.overview);
      if (this.ground.material.transparent !== fadeTerrain) {
        this.ground.material.transparent = fadeTerrain;
        this.ground.material.needsUpdate = true;
      }
      this.ground.material.depthWrite = !fadeTerrain;
      if (this.terrainFade) this.terrainFade.enabled.value = Number(fadeTerrain);
    }
    if (this.overview) {
      const [left, top, right, bottom] = this.data.bounds;
      const span = Math.max(bottom - top, (right - left) / this.lens.aspect);
      target.set((left + right) / 2, 0, (top + bottom) / 2);
      eye.copy(target).add(new THREE.Vector3(0, span * 1.4, span * 0.15));
      this.scene.fog.far = 6000; this.scene.fog.near = 4000;
    } else {
      this.scene.fog.near = inTunnel ? 80 : 65;
      this.scene.fog.far = inTunnel ? 220 : 210;
    }
    this.scene.fog.color?.set(this.overview || inTunnel ? "#101a21" : "#1b2a30");
    if (this.scene.background && this.scene.fog.color) {
      this.scene.background.copy(this.scene.fog.color);
    }
    if (this.wetRoadUniform) {
      this.wetRoadUniform.value = !this.overview && !inTunnel ? 1 : 0;
    }
    if (this.lastRender && !this.overview && !preparing && !document.hidden) {
      this.updateAdaptiveQuality(dt);
    } else {
      this.frameTimes = [];
      this.qualityRecoveryTime = 0;
    }
    this.lastRender = now;
    const positionEase = 1 - Math.exp(-(8 - this.cameraSmoothness * 5) * dt);
    const targetEase = 1 - Math.exp(-(6.5 - this.cameraSmoothness * 4.17) * dt);
    this.lookAt ??= target.clone();
    const smoothCamera = this.cameraReady && !this.reducedMotion && this.cameraSmoothness > 0;
    this.chaseCameraSmoothed = smoothCamera && !this.overview;
    this.lens.position.lerp(eye, smoothCamera ? positionEase : 1);
    this.lookAt.lerp(target, this.overview && smoothCamera ? targetEase : 1);
    if (!this.overview && !insideInterior) {
      const eye = this.lens.position;
      eye.y = Math.max(eye.y, this.lookAt.y + Math.hypot(eye.x - this.lookAt.x, eye.z - this.lookAt.z) * MIN_CHASE_GRADE);
    }
    if (this.introCameraWaiting || this.introCameraStart != null) {
      const progress = this.introCameraWaiting ? 0 : Math.max(0, Math.min(1, (now - this.introCameraStart) / 3000));
      const ease = progress * progress * (3 - 2 * progress);
      const forwardX = Math.cos(car.heading), forwardZ = Math.sin(car.heading);
      const firstPerson = new THREE.Vector3(position.x + forwardX * 2.5, position.y + 1.5, position.z + forwardZ * 2.5);
      const firstTarget = new THREE.Vector3(position.x + forwardX * 20, position.y + 1.5, position.z + forwardZ * 20);
      this.lens.position.lerpVectors(firstPerson, eye, ease);
      this.lookAt.lerpVectors(firstTarget, target, ease);
      if (progress === 1) this.introCameraStart = null;
    }
    this.lens.lookAt(this.lookAt);
    if (this.terrainFade) {
      this.terrainFade.camera.value.set(this.lens.position.x, this.lens.position.z);
      this.terrainFade.segment.value.set(car.x, car.y,
        car.x + Math.cos(car.heading) * 60, car.y + Math.sin(car.heading) * 60);
    }
    const viewOffset = innerHeight * 0.04;
    this.lens.setViewOffset(innerWidth, innerHeight, 0, viewOffset, innerWidth, innerHeight);
    if (!this.overview && !this.introCameraWaiting && this.introCameraStart == null && Number.isFinite(this.dashboardTop)) {
      this.lens.updateMatrixWorld();
      this.taxiBounds ??= new THREE.Box3();
      this.taxiProjection ??= new THREE.Vector3();
      const bounds = this.taxiBounds.setFromObject(this.taxi);
      let bottom = -Infinity;
      if (!bounds.isEmpty()) {
        for (let corner = 0; corner < 8; corner++) {
          const point = this.taxiProjection.set(
            corner & 1 ? bounds.max.x : bounds.min.x,
            corner & 2 ? bounds.max.y : bounds.min.y,
            corner & 4 ? bounds.max.z : bounds.min.z,
          ).project(this.lens);
          bottom = Math.max(bottom, (1 - point.y) * innerHeight / 2);
        }
        const adjustment = Math.max(0, bottom + 8 - this.dashboardTop);
        if (adjustment) this.lens.setViewOffset(innerWidth, innerHeight, 0, viewOffset + adjustment, innerWidth, innerHeight);
      }
    }
    this.updateVisualInterest(car, now);
    const deadline = workDeadline ?? performance.now() + 3;
    this.processStreamUpdates(deadline);
    this.updateRainFootprints(Math.min(deadline, performance.now() + .75));
    this.updateStreamedCity(now, deadline);
    this.updateRain(dt, !this.overview && !inTunnel);
    this.updateRipples(dt, !this.overview && !inTunnel);
    this.cameraReady = true;
    this.camera.x = car.x; this.camera.y = car.y;
    // Road fading keeps finite triangle intersections; buildings use whole-feature selection.
    const raycaster = this.cameraTaxiRay(position);
    this.updateBuildingFades(position, raycaster, now);
    this.updateRoadFades(raycaster);
    if (state) {
      this.updateCitizens(state, car, lang);
      this.updateOverlays(state, approach, previewExit);
      let activeLabel = null;
      for (const item of this.markers) {
        const { marker, ring, beacon } = item;
        const targetId = state.phase === "pickup" ? state.pickup
          : state.phase === "onboard" ? state.destination : null;
        const stop = item.dynamic ? this.stops.find(candidate => candidate.id === targetId) : item.stop;
        const active = item.dynamic && Boolean(stop);
        marker.visible = active || !item.dynamic;
        if (!stop) continue;
        item.stop = stop;
        const point = active ? ((state.phase === "pickup" ? state.pickup_point : state.destination_point) || stop.point) : stop.point;
        const positionKey = `${stop.id}:${point[0]}:${point[1]}`;
        if (item.positionKey !== positionKey) {
          marker.name = `stop-${stop.id}`;
          const edge = this.edges.get(stop.edge);
          const pose = edge ? surfacePose(this, edge, { x: point[0], y: point[1] }, 0) : { height: 0 };
          marker.position.set(point[0], pose.height + (this.elevation ? .1 : 0), point[1]);
          if (edge && this.elevation) {
            const a = this.nodes[edge.a], b = this.nodes[edge.b];
            const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
            const grade = surfacePose(this, edge, { x: point[0], y: point[1] }, angle).grade;
            ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1),
              new THREE.Vector3(-grade * Math.cos(angle), 1, -grade * Math.sin(angle)).normalize());
          }
          item.positionKey = positionKey;
        }
        beacon.visible = marker.position.distanceTo(position) > 12;
        const color = !item.dynamic ? "#85bada" : state.phase === "pickup" ? "#92d7b6" : "#f5c65a";
        ring.material.color.set(color); beacon.material.color.set(color);
        if (active || (!activeLabel && !item.dynamic)) activeLabel = item;
      }
      this.label.hidden = true;
      if (activeLabel && !this.overview) {
        const point = activeLabel.marker.position.clone().add(new THREE.Vector3(0, 7, 0)).project(this.lens);
        if (point.z > -1 && point.z < 1 && Math.abs(point.x) < 0.9 && Math.abs(point.y) < 0.9) {
          this.label.textContent = (activeLabel.dynamic && state.phase === "onboard"
            && state[lang === "zh" ? "destination_zh" : "destination_name"])
            || (lang === "zh" ? activeLabel.stop.zh : activeLabel.stop.name);
          this.label.style.left = `${(point.x + 1) * innerWidth / 2}px`;
          this.label.style.top = `${(1 - point.y) * innerHeight / 2}px`;
          this.label.hidden = false;
        }
      }
    }
    const segment = edge && this.nodes[edge.a] && this.nodes[edge.b]
      ? [this.nodes[edge.a], this.nodes[edge.b]] : [[car.x, car.y], [car.x, car.y]];
    const labels = this.mapLabelIndex?.query(pointBounds(segment)) ?? this.data.mapLabels;
    this.roadLabel.textContent = roadAreaLabel(edge, segment, labels, lang);
    this.roadLabel.hidden = this.overview || !this.roadLabel.textContent;
    this.drawScene();
  }
  drawScene() {
    // Keep boundary edges at screen resolution even when the city pass scales down.
    this.renderer.setRenderTarget(this.sceneTarget);
    this.renderer.render(this.scene, this.lens);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.outputScene, this.outputCamera);
    this.renderer.autoClear = false;
    this.renderer.render(this.boundaryScene, this.lens);
    this.renderer.render(this.bubbleScene, this.lens);
    this.renderer.autoClear = true;
  }
  dispose() {
    this.roadCache?.controller.abort();
    this.roadCache?.release?.();
    this.cameraEvents.abort();
    this.unsubscribeStream?.();
    this.detailWorker?.terminate();
    this.cityWorker?.terminate();
    this.boundaryWorker?.terminate();
    this.cityPrepare?.return();
    this.cityTask?.generator.return();
    window.removeEventListener("resize", this.onResize);
    this.label?.remove();
    this.roadLabel?.remove();
    this.disposeTransport();
    const geometries = new Set(), materials = new Set();
    this.scene.traverse(object => {
      if (object.geometry) geometries.add(object.geometry);
      if (object.material) for (const material of [].concat(object.material)) materials.add(material);
    });
    this.boundaryScene.traverse(object => {
      if (object.geometry) geometries.add(object.geometry);
      if (object.material) for (const material of [].concat(object.material)) materials.add(material);
    });
    this.bubbleScene?.clear();
    geometries.forEach(geometry => geometry.dispose());
    if (this.cityMaterial) materials.add(this.cityMaterial);
    if (this.fadedCityMaterial) materials.add(this.fadedCityMaterial);
    if (this.landmarkMaterial) materials.add(this.landmarkMaterial);
    if (this.fadedLandmarkMaterial) materials.add(this.fadedLandmarkMaterial);
    if (this.advertMaterial) materials.add(this.advertMaterial);
    if (this.fadedAdvertMaterial) materials.add(this.fadedAdvertMaterial);
    for (const material of this.transportPaints?.values() ?? []) {
      material.map?.dispose();
      materials.add(material);
    }
    this.transportPaints?.clear();
    materials.forEach(material => material.dispose());
    this.resources.forEach(resource => resource.dispose());
    this.renderer.dispose();
  }
}
