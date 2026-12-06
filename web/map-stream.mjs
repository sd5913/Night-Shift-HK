export const VISUAL_CHUNK_CACHE_LIMIT = 64;
export const VISUAL_STREAM_RADIUS = 384;

function validModel(model) {
  if (model === undefined) return true;
  if (model === null || typeof model !== "object") return false;
  const { positions, indices } = model;
  return Array.isArray(positions) && positions.length >= 9 && positions.length <= 180000
    && positions.length % 3 === 0 && positions.every(v => Number.isFinite(v) && Math.abs(v) <= 20000)
    && Array.isArray(indices) && indices.length > 0 && indices.length <= 60000 && indices.length % 3 === 0
    && indices.every(i => Number.isInteger(i) && i >= 0 && i < positions.length / 3);
}

function validFacilities(facilities) {
  return facilities === undefined || Array.isArray(facilities) && facilities.every(facility =>
    typeof facility.id === "string" && typeof facility.kind === "string"
    && Array.isArray(facility.wall) && facility.wall.length === 2
    && facility.wall.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))
    && Math.hypot(facility.wall[0][0] - facility.wall[1][0], facility.wall[0][1] - facility.wall[1][1]) >= .5);
}

export class VisualStream {
  constructor(data, { fetcher = (...args) => fetch(...args), onError = error => console.error(error), onRecovery = () => {} } = {}) {
    this.data = data;
    this.manifest = data.visualChunks;
    this.keys = new Set(this.manifest.keys);
    this.fetcher = fetcher;
    this.onError = onError;
    this.onRecovery = onRecovery;
    this.cache = new Map();
    this.shapeChunks = new Map();
    this.transportChunks = new Map();
    this.overlappingShapes = new Set();
    this.pending = new Map();
    this.failures = new Map();
    this.interests = new Map();
    this.listeners = new Set();
    this.revision = 0;
    this.disposed = false;
  }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  interest(name, region, now = performance.now()) {
    this.interests.set(name, { ...(Array.isArray(region) ? { bounds: region } : region), at: now });
    if (this.lastUpdate !== undefined && now - this.lastUpdate < 250) return;
    this.lastUpdate = now;
    const desired = new Map(), size = this.manifest.size;
    for (const [name, interest] of this.interests) {
      if (now - interest.at > 1000) { this.interests.delete(name); continue; }
      const [left, top, right, bottom] = interest.bounds;
      const cx = (left + right) / 2, cy = (top + bottom) / 2;
      for (let x = Math.floor(left / size); x <= Math.floor(right / size); x++)
        for (let y = Math.floor(top / size); y <= Math.floor(bottom / size); y++) {
          const key = `${x}:${y}`;
          if (!this.keys.has(key)) continue;
          const distance = Math.hypot((x + .5) * size - cx, (y + .5) * size - cy);
          const score = interest.priority
            ? interest.priority([x * size, y * size, (x + 1) * size, (y + 1) * size]) : distance;
          if (!Number.isFinite(score)) continue;
          const priority = score + (name === "player" ? 0 : 10000);
          desired.set(key, Math.min(desired.get(key) ?? Infinity, priority));
        }
    }
    this.desired = new Set([...desired].sort((a, b) => a[1] - b[1])
      .slice(0, VISUAL_CHUNK_CACHE_LIMIT).map(([key]) => key));
    for (const key of this.failures.keys()) {
      if (!this.desired.has(key)) this.failures.delete(key);
    }
    for (const [key, controller] of this.pending) {
      if (!this.desired.has(key)) controller.abort();
    }
    for (const key of this.desired) {
      if (this.cache.has(key)) {
        const chunk = this.cache.get(key);
        this.cache.delete(key); this.cache.set(key, chunk);
      }
    }
    this.pump(now);
  }
  pump(now = performance.now()) {
    if (this.disposed || !this.desired) return;
    for (const key of this.desired) {
      if (this.pending.size >= 2) break;
      if (this.cache.has(key) || this.pending.has(key) || (this.failures.get(key) ?? 0) > now) continue;
      this.load(key);
    }
  }
  async load(key) {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 10000);
    this.pending.set(key, controller);
    const [x, y] = key.split(":");
    try {
      const response = await this.fetcher(`/api/map/chunks/${this.manifest.version}/${x}/${y}`,
        { signal: controller.signal });
      if (!response.ok) throw new Error(`Visual chunk ${key}: HTTP ${response.status}${response.status === 409 ? "; refresh to load the updated map" : ""}`);
      const chunk = await response.json();
      if (chunk.version !== this.manifest.version || chunk.key !== key || !Array.isArray(chunk.backdrop))
        throw new Error(`Invalid visual chunk ${key}. Refresh to reload the map.`);
      if (!chunk.backdrop.every(shape => Number.isInteger(shape.id)
          && ["building", "park", "roof"].includes(shape.kind) && Array.isArray(shape.points) && shape.points.length >= 3
          && shape.points.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))
          && validModel(shape.building?.model) && validFacilities(shape.facilities)))
        throw new Error(`Invalid visual shapes in chunk ${key}.`);
      if (this.data.transport && (!Array.isArray(chunk.transport)
          || !chunk.transport.every(item => typeof item.id === "string" && item.id.length > 0
            && ["bus", "taxi", "mtr"].includes(item.kind)
            && Array.isArray(item.point) && item.point.length === 2 && item.point.every(Number.isFinite))))
        throw new Error(`Invalid transport features in chunk ${key}.`);
      const transportIds = new Set();
      for (const item of chunk.transport ?? []) {
        const existing = this.transportChunks.get(item.id);
        if (transportIds.has(item.id)
            || (existing && JSON.stringify(existing.item) !== JSON.stringify(item)))
          throw new Error(`Conflicting transport feature ${item.id} in chunk ${key}.`);
        transportIds.add(item.id);
      }
      if (controller.signal.aborted || this.disposed || !this.desired.has(key)) return;
      this.cache.set(key, chunk);
      this.failures.delete(key);
      let transportChanged = false;
      for (const item of chunk.transport ?? []) {
        let entry = this.transportChunks.get(item.id);
        if (!entry) {
          entry = { item, keys: new Set() };
          this.transportChunks.set(item.id, entry);
          transportChanged = true;
        }
        entry.keys.add(key);
      }
      const changed = new Set();
      for (const shape of chunk.backdrop) {
        if (!this.shapeChunks.has(shape.id)) this.shapeChunks.set(shape.id, new Map());
        const chunks = this.shapeChunks.get(shape.id);
        chunks.set(key, shape);
        if (chunks.size > 1) this.overlappingShapes.add(shape.id);
        changed.add(shape.id);
      }
      while (this.cache.size > VISUAL_CHUNK_CACHE_LIMIT) {
        const oldest = [...this.cache.keys()].find(key => !this.desired.has(key));
        if (!oldest) break;
        const evicted = this.cache.get(oldest);
        this.cache.delete(oldest);
        for (const item of evicted.transport ?? []) {
          const entry = this.transportChunks.get(item.id);
          entry.keys.delete(oldest);
          if (!entry.keys.size) {
            this.transportChunks.delete(item.id);
            transportChanged = true;
          }
        }
        for (const shape of evicted.backdrop) {
          const chunks = this.shapeChunks.get(shape.id);
          if (!chunks) continue;
          chunks.delete(oldest);
          if (chunks.size <= 1) this.overlappingShapes.delete(shape.id);
          if (!chunks.size) this.shapeChunks.delete(shape.id);
          changed.add(shape.id);
        }
      }
      for (const id of this.overlappingShapes) changed.add(id);
      const order = new Map([...this.cache.keys()].map((key, index) => [key, index]));
      const updates = [];
      for (const id of changed) {
        const chunks = this.shapeChunks.get(id);
        if (!chunks) continue;
        let latest = -1, winner;
        for (const [chunkKey, shape] of chunks) {
          if (order.get(chunkKey) > latest) {
            latest = order.get(chunkKey);
            winner = shape;
          }
        }
        updates.push(winner);
      }
      updates.sort((a, b) => a.id - b.id);
      const unchanged = this.publishedBackdrop
        ? this.data.backdrop.filter(shape => !changed.has(shape.id)) : [];
      const shapes = [];
      let a = 0, b = 0;
      while (a < unchanged.length && b < updates.length)
        shapes.push(unchanged[a].id < updates[b].id ? unchanged[a++] : updates[b++]);
      this.data.backdrop = shapes.concat(unchanged.slice(a), updates.slice(b));
      if (transportChanged) this.data.transport = [...this.transportChunks.values()]
        .map(entry => entry.item).sort((a, b) => a.id.localeCompare(b.id));
      this.publishedBackdrop = true;
      this.revision++;
      for (const listener of this.listeners) listener();
      if (!this.failures.size) this.onRecovery();
    } catch (error) {
      if ((!controller.signal.aborted || timedOut) && !this.disposed && this.desired.has(key)) {
        this.failures.set(key, performance.now() + 5000);
        this.onError(timedOut ? new Error(`Visual chunk ${key} timed out.`) : error);
      }
    } finally {
      clearTimeout(timeout);
      this.pending.delete(key);
      this.pump();
    }
  }
  dispose() {
    this.disposed = true;
    for (const controller of this.pending.values()) controller.abort();
    this.listeners.clear();
    this.cache.clear();
    this.shapeChunks.clear();
    this.transportChunks.clear();
    this.overlappingShapes.clear();
  }
}

const streams = new WeakMap();

export function visualStream(data, options) {
  if (!data.visualChunks) return null;
  if (!streams.has(data)) streams.set(data, new VisualStream(data, options));
  return streams.get(data);
}
