import { CollisionLines } from "./collision-lines.mjs?v=gas-forecourts-1";
import { Map3DView } from "./map3d.mjs?v=tunnel-local-fade-1";

let lines, view, size;

self.onmessage = ({ data }) => {
  if (data.type === "init") {
    lines = new CollisionLines(data.map);
    view = Object.assign(Object.create(Map3DView.prototype), {
      data: data.map, nodes: data.map.nodes, elevation: data.map.elevation,
    });
    size = data.size;
    return;
  }
  const [x, y] = data.key.split(":").map(Number);
  const bounds = [x * size, y * size, (x + 1) * size, (y + 1) * size];
  const geometry = view.boundaryGeometry(lines.inBounds(bounds));
  const positions = geometry.getAttribute("position").array;
  const coverage = geometry.getAttribute("boundaryCoord").array;
  geometry.dispose();
  self.postMessage({ key: data.key, request: data.request, positions, coverage },
    [positions.buffer, coverage.buffer]);
};
