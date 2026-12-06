export class SpatialGrid {
  constructor(items, bounds, size = 256) {
    this.cells = new Map();
    this.size = size;
    this.items = new Set(items);
    this.boundsFor = bounds;
    for (const item of this.items) {
      const [left, top, right, bottom] = bounds(item);
      for (let x = Math.floor(left / size); x <= Math.floor(right / size); x++)
        for (let y = Math.floor(top / size); y <= Math.floor(bottom / size); y++) {
          const key = `${x}:${y}`;
          if (!this.cells.has(key)) this.cells.set(key, []);
          this.cells.get(key).push(item);
        }
    }
  }
  update(items) {
    const next = new Set(items), changed = [], touched = new Set();
    for (const [source, target, adding] of [[this.items, next, false], [next, this.items, true]]) {
      for (const item of source) {
        if (target.has(item)) continue;
        changed.push(item);
        const [left, top, right, bottom] = this.boundsFor(item);
        for (let x = Math.floor(left / this.size); x <= Math.floor(right / this.size); x++)
          for (let y = Math.floor(top / this.size); y <= Math.floor(bottom / this.size); y++) {
            const key = `${x}:${y}`;
            if (adding) {
              if (!this.cells.has(key)) this.cells.set(key, []);
              this.cells.get(key).push(item);
            } else {
              const cell = this.cells.get(key), index = cell?.indexOf(item) ?? -1;
              if (index >= 0) cell.splice(index, 1);
              if (!cell?.length) this.cells.delete(key);
            }
            touched.add(key);
          }
      }
    }
    const previous = this.items.values();
    let before = previous.next(), reordered = false;
    for (const item of next) {
      if (!this.items.has(item)) continue;
      while (!before.done && !next.has(before.value)) before = previous.next();
      if (before.value !== item) { reordered = true; break; }
      before = previous.next();
    }
    if (changed.length || reordered) {
      const order = new Map([...next].map((item, index) => [item, index]));
      for (const key of reordered ? this.cells.keys() : touched)
        this.cells.get(key)?.sort((a, b) => order.get(a) - order.get(b));
    }
    this.items = next;
    return changed;
  }
  query([left, top, right, bottom]) {
    const minX = Math.floor(left / this.size), maxX = Math.floor(right / this.size);
    const minY = Math.floor(top / this.size), maxY = Math.floor(bottom / this.size);
    if (minX === maxX && minY === maxY) {
      return this.cells.get(`${minX}:${minY}`)?.slice() ?? [];
    }
    const items = new Set();
    for (let x = minX; x <= maxX; x++)
      for (let y = minY; y <= maxY; y++)
        for (const item of this.cells.get(`${x}:${y}`) ?? []) items.add(item);
    return [...items];
  }
}

export function pointBounds(points, margin = 0) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x); bottom = Math.max(bottom, y);
  }
  return [left - margin, top - margin, right + margin, bottom + margin];
}
