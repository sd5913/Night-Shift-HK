"""Shared, offline-prepared sidewalk corridors and mapped ground-level crossings."""

from collections import defaultdict
import hashlib
import json
import logging
import math
from pathlib import Path

from pedestrians import Sidewalks, path_pose
from roads import DRIVING, project
from spatial import spatial_keys


ROOT = Path(__file__).resolve().parent
NETWORK_FILE = ROOT / "data" / "pedestrian-network.json"
CROSSINGS_FILE = ROOT / "data" / "pedestrian-crossings.json"
SCHEMA = 3
logger = logging.getLogger(__name__)


def geometry_key(roads, crossings):
    source = {
        "schema": SCHEMA, "bounds": roads.bounds,
        "edges": [(e.id, e.a, e.b, e.way, e.length, e.width, e.kind, e.layer, e.bridge, e.tunnel)
                  for e in roads.edges.values()],
        "nodes": roads.nodes, "widths": DRIVING["widths"],
        "buildings": [shape["points"] for shape in roads.document["backdrop"]
                      if shape["kind"] == "building"],
        "bays": [bay["polygon"] for bay in roads.document.get("taxi_bays", [])],
        "crossings": crossings,
    }
    return hashlib.sha256(json.dumps(source, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def pedestrian_green(crossing, elapsed, duration=0):
    if not crossing["signalized"]:
        return True
    phase = (elapsed + crossing["offset"]) % crossing["cycle"]
    return phase + duration + 1 <= crossing["green_seconds"]


def _crossing_candidates(roads, edges, records):
    candidates = defaultdict(list)
    if not edges:
        return candidates
    cells = defaultdict(list)
    for index, edge in enumerate(edges):
        for cell in spatial_keys((roads.nodes[edge.a], roads.nodes[edge.b])):
            cells[cell].append(index)
    # Any eligible nearest edge must lie within the largest crossing radius.
    margin = max(roads.radius(edge) + 2 for edge in edges)
    for record in records:
        point = record["point"]
        if not (roads.bounds[0] <= point[0] <= roads.bounds[2]
                and roads.bounds[1] <= point[1] <= roads.bounds[3]):
            continue
        indices = sorted({index for cell in spatial_keys((point,), margin) for index in cells.get(cell, ())})
        if not indices:
            continue
        distance, edge = min(((project(point, roads.nodes[edges[index].a], roads.nodes[edges[index].b])[1],
                               edges[index]) for index in indices), key=lambda match: match[0])
        if distance <= roads.radius(edge) + 2:
            candidates[edge.id].append(record)
    return candidates


class WalkingNetwork:
    def __init__(self, nodes, links, crossings, paths=None):
        self.nodes, self.links, self.crossings = nodes, links, crossings
        self.paths = paths or {}
        self.adjacent = defaultdict(list)
        self.by_edge = defaultdict(list)
        for index, link in enumerate(links):
            self.adjacent[link["a"]].append(index)
            self.adjacent[link["b"]].append(index)
            if link["kind"] == "sidewalk":
                self.by_edge[(link["edge"], link["side"])].append(index)

    @classmethod
    def load(cls, roads):
        crossings = json.loads(CROSSINGS_FILE.read_text(encoding="utf-8"))["crossings"]
        if NETWORK_FILE.exists():
            saved = json.loads(NETWORK_FILE.read_text(encoding="utf-8"))
            if saved["key"] == geometry_key(roads, crossings):
                paths = {
                    key: [(side, tuple(tuple(p) for p in points)) for side, points in value]
                    for key, value in saved["paths"].items()
                }
                return cls(saved["nodes"], saved["links"], saved["crossings"], paths)
        logger.warning("Pedestrian geometry cache is missing or stale; rebuilding in memory. "
                       "Run python tools/prepare_pedestrians.py before startup to avoid this delay.")
        return None

    @classmethod
    def build(cls, roads, sidewalks, crossing_records):
        nodes, links, crossings = [], [], []
        node_ids, junctions = {}, defaultdict(list)
        edges = sidewalks.walking_edges
        crossing_candidates = _crossing_candidates(roads, edges, crossing_records)
        incident_edges = defaultdict(list)
        for index, edge in enumerate(edges):
            incident_edges[edge.a].append(index)
            incident_edges[edge.b].append(index)

        def node(point):
            key = tuple(round(v, 4) for v in point)
            if key not in node_ids:
                node_ids[key] = len(nodes)
                nodes.append(tuple(point))
            return node_ids[key]

        def add(a, b, points, edge, side=0, kind="sidewalk", crossing=None, widths=(0, 0)):
            if a == b:
                return
            links.append({"a": a, "b": b, "points": points, "edge": edge, "side": side,
                          "kind": kind, "crossing": crossing, "widths": widths,
                          "length": sum(math.dist(p, q) for p, q in zip(points, points[1:]))})

        crossing_ends = defaultdict(dict)
        for edge in edges:
            for side, path in sidewalks.paths(edge):
                a, b = path
                length = math.dist(a, b)
                ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
                cuts = {0.0, length}
                cuts.update(length * i / math.ceil(length / 12)
                            for i in range(1, math.ceil(length / 12)))
                for record in crossing_candidates[edge.id]:
                    point, distance, fraction = project(record["point"], a, b)
                    if distance <= roads.radius(edge) + 4:
                        cuts.add(fraction * length)
                        crossing_ends[record["id"]][side] = (node(point), edge, record)
                ordered = sorted(cuts)
                for start, end in zip(ordered, ordered[1:]):
                    first, last = path_pose(path, start), path_pose(path, end)
                    widths = []
                    for direction in (-1, 1):
                        width = 0.0
                        for offset in (.5, 1, 1.5):
                            p = (first[0] - uy * offset * direction, first[1] + ux * offset * direction)
                            q = (last[0] - uy * offset * direction, last[1] + ux * offset * direction)
                            if not (sidewalks.safe(first, p) and sidewalks.safe(p, q)
                                    and sidewalks.safe(q, last)):
                                break
                            width = offset
                        widths.append(width)
                    add(node(first), node(last), (first, last), edge.id, side, widths=widths)
                for endpoint in path:
                    for road_node in (edge.a, edge.b):
                        if math.dist(endpoint, roads.nodes[road_node]) <= 35:
                            junctions[road_node].append((node(endpoint), edge.id, (ux, uy)))

        joined = set()
        for ends in junctions.values():
            for index, (first, edge_id, u) in enumerate(ends):
                for last, other_edge, v in ends[index + 1:]:
                    key = tuple(sorted((first, last)))
                    if first == last or edge_id == other_edge or key in joined:
                        continue
                    p, q = nodes[first], nodes[last]
                    if math.dist(p, q) > 40:
                        continue
                    points = (p, q)
                    if not sidewalks.safe(p, q):
                        determinant = u[0] * v[1] - u[1] * v[0]
                        if abs(determinant) < .05:
                            continue
                        t = ((q[0] - p[0]) * v[1] - (q[1] - p[1]) * v[0]) / determinant
                        corner = (p[0] + t * u[0], p[1] + t * u[1])
                        if max(math.dist(p, corner), math.dist(q, corner)) > 35:
                            continue
                        points = (p, corner, q)
                        if not all(sidewalks.safe(a, b) for a, b in zip(points, points[1:])):
                            continue
                    add(first, last, points, edge_id, kind="corner")
                    joined.add(key)

        for ends in crossing_ends.values():
            if -1 not in ends or 1 not in ends:
                continue
            first, edge, record = ends[-1]
            last = ends[1][0]
            if first == last or math.dist(nodes[first], nodes[last]) > 35:
                continue
            if project(record["point"], nodes[first], nodes[last])[1] > 2:
                continue
            road = (roads.nodes[edge.a], roads.nodes[edge.b])
            ux, uy = road[1][0] - road[0][0], road[1][1] - road[0][1]
            allowed = []
            for index in sorted(set(incident_edges[edge.a] + incident_edges[edge.b])):
                other = edges[index]
                a, b = roads.nodes[other.a], roads.nodes[other.b]
                vx, vy = b[0] - a[0], b[1] - a[1]
                if abs(ux * vx + uy * vy) >= .95 * math.hypot(ux, uy) * math.hypot(vx, vy):
                    allowed.append((a, b))
            if not sidewalks.safe(nodes[first], nodes[last], allowed_roads=allowed):
                continue
            crossing_id = len(crossings)
            green = max(18, math.ceil(math.dist(nodes[first], nodes[last]) / .85) + 3)
            crossings.append({**record, "edge": edge.id, "points": (nodes[first], nodes[last]),
                              "offset": int(record["id"]) % (green + 42),
                              "green_seconds": green, "cycle": green + 42})
            add(first, last, (nodes[first], nodes[last]), edge.id, kind="crossing", crossing=crossing_id)
            links[-1]["allowed_roads"] = allowed
        return cls(nodes, links, crossings, sidewalks.cache)

    def save(self, roads, records):
        saved = {"key": geometry_key(roads, records), "nodes": self.nodes, "links": self.links,
                 "crossings": self.crossings, "paths": self.paths}
        NETWORK_FILE.write_text(json.dumps(saved, separators=(",", ":")), encoding="utf-8")

    def locate(self, edge, side, point):
        candidates = self.by_edge.get((edge, side), [])
        if not candidates:
            return None
        return min(candidates, key=lambda index: project(point, *self.links[index]["points"])[1])

    def route(self, index, origin, lane, sidewalks, start=None):
        link = self.links[index]
        points = [tuple(p) for p in link["points"]]
        if origin == link["b"]:
            points.reverse()
        if link["kind"] == "sidewalk":
            a, b = points
            length = math.dist(a, b)
            ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
            # Widths are stored in the link's original direction.
            offset = lane * link["widths"][0 if lane < 0 else 1]
            if origin == link["b"]:
                offset = -offset
            middle = path_pose(points, min(2, length / 2))
            points = [(a[0] - uy * offset, a[1] + ux * offset),
                      (middle[0] - uy * offset, middle[1] + ux * offset),
                      (b[0] - uy * offset, b[1] + ux * offset)]
        if start is not None:
            if link["kind"] == "crossing":
                if not sidewalks.safe(start, points[0]):
                    return None
                return tuple([start, *points] if start != points[0] else points)
            candidate = [start, *points[1:]]
            if link["kind"] != "crossing" and not all(
                    sidewalks.safe(a, b) for a, b in zip(candidate, candidate[1:])):
                candidate = [start, tuple(self.nodes[origin]), *points]
                if not all(sidewalks.safe(a, b) for a, b in zip(candidate, candidate[1:])):
                    return None
            points = candidate
        return tuple(p for i, p in enumerate(points) if not i or p != points[i - 1])
