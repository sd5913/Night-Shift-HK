"""Metric road geometry, turn restrictions, and routing for the district."""

from dataclasses import asdict, dataclass, replace
import hashlib
import heapq
import itertools
import json
import math
import warnings
from pathlib import Path
from typing import TypedDict
from elevation import surface_pose, slope_speed_limit
from tunnel_clearance import resolve_tunnel_clearance
from taxi_bays import build_taxi_bays, point_in_bay
from spatial import road_segment_key


Point = tuple[float, float]
STRAIGHT_ANGLE = math.pi / 180
STRAIGHT_DEVIATION = .01


def straight_join(points: list[Point], nxt: Point) -> bool:
    a, b = points[0], points[-1]
    angle = math.atan2(b[1] - points[-2][1], b[0] - points[-2][0])
    turn = math.atan2(nxt[1] - b[1], nxt[0] - b[0]) - angle
    if abs(math.atan2(math.sin(turn), math.cos(turn))) > STRAIGHT_ANGLE:
        return False
    dx, dy = nxt[0] - a[0], nxt[1] - a[1]
    length = math.hypot(dx, dy)
    return length > 0 and all(
        abs(dx * (p[1] - a[1]) - dy * (p[0] - a[0])) / length <= STRAIGHT_DEVIATION
        for p in points[1:]
    )


class DrivingConfig(TypedDict):
    taxi_radius: float
    taxi_length: float
    taxi_width: float
    widths: dict[str, float]
    max_speed: float
    acceleration: float
    upgraded_acceleration: float


DRIVING: DrivingConfig = {
    "taxi_radius": 2.5,
    "taxi_length": 2.61,
    "taxi_width": 1.35,
    "max_speed": 160 / 3.6,
    "acceleration": 7,
    "upgraded_acceleration": 9.1,
    "widths": {"motorway": 16, "trunk": 16, "motorway_link": 10, "trunk_link": 10,
               "primary": 16, "secondary": 14, "tertiary": 12, "unclassified": 10,
               "residential": 10, "living_street": 8, "service": 8,
               "primary_link": 10, "secondary_link": 10, "tertiary_link": 10},
}


@dataclass(frozen=True, slots=True)
class Edge:
    id: str
    a: str
    b: str
    way: int
    length: float
    name: str
    zh: str
    kind: str
    oneway: bool
    layer: str
    bridge: str
    tunnel: str
    wrongway: bool = False
    width: float | None = None
    width_source: str | None = None
    lanes: str | None = None
    surface: str = ""
    restricted: bool = False
    covered: str = "no"


Closure = int | str


def segment_key(edge: Edge) -> str:
    return road_segment_key(edge.way, edge.a, edge.b)


def closure_token(edge: Edge, closed: set[Closure]) -> Closure | None:
    if edge.way in closed:
        return edge.way
    key = segment_key(edge)
    return key if key in closed else None


def sorted_closures(closed: set[Closure]) -> list[Closure]:
    return sorted(closed, key=lambda value: (isinstance(value, str), value))


@dataclass(frozen=True, slots=True)
class Match:
    edge: Edge
    point: Point
    distance: float
    fraction: float
    wrong_way: bool


def project(point: Point, a: Point, b: Point) -> tuple[Point, float, float]:
    dx, dy = b[0] - a[0], b[1] - a[1]
    t = max(0.0, min(1.0, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx * dx + dy * dy)))
    nearest = (a[0] + t * dx, a[1] + t * dy)
    return nearest, math.dist(point, nearest), t


class RoadMap:
    def __init__(self, path: Path):
        self.document = json.loads(path.read_text(encoding="utf-8"))
        self.version: str = self.document["version"]
        places_path = path.with_name("places.json")
        self.places = []
        self.map_labels = []
        self.taxi_stands = []
        self.no_stopping_ways: set[int] = set()
        self.no_stopping_points: list[Point] = []
        if places_path.exists():
            places = json.loads(places_path.read_text(encoding="utf-8"))
            if places["map_version"] != self.version:
                raise ValueError("Place package is stale; rebuild tools/prepare_places.py")
            if not {"places", "taxi_stands", "no_stopping_ways", "no_stopping_points"} <= places.keys():
                raise ValueError("Place package lacks stop metadata; rebuild tools/prepare_places.py")
            self.places = places["places"]
            self.map_labels = places.get("map_labels", [])
            if any(
                not isinstance(place.get("popularity"), (int, float))
                or not math.isfinite(place["popularity"])
                or place["popularity"] <= 0
                or "parking_entrances" not in place
                for place in self.places
            ):
                raise ValueError("Place package has invalid stop metadata; rebuild tools/prepare_places.py")
            self.taxi_stands = places["taxi_stands"]
            self.no_stopping_ways = set(places["no_stopping_ways"])
            self.no_stopping_points = [tuple(point) for point in places["no_stopping_points"]]
        elif path.name == "district.json":
            raise ValueError("Missing place package; run tools/prepare_places.py")
        width_path = path.with_name("road-widths.json")
        width_version = ""
        self.width_conflict_ways: set[int] = set()
        self.width_conflict_segments: set[str] = set()
        if width_path.exists():
            width_bytes = width_path.read_bytes()
            widths = json.loads(width_bytes)
            width_version = "-road-scale-1-" + hashlib.sha256(width_bytes).hexdigest()[:12]
            if widths["map_version"] != self.version:
                raise ValueError("Road-width package is stale; rebuild tools/prepare_road_widths.py")
            for edge in self.document["edges"]:
                key = ":".join(map(str, (edge["way"], *sorted((edge["a"], edge["b"])))))
                value = widths["values"][key]
                width = value["width"]
                if not isinstance(width, (int, float)) or not math.isfinite(width) or width <= 0:
                    raise ValueError(f"Invalid road width for {edge['id']}")
                edge["width"] = width
                edge["width_source"] = value["source"] + ("-spacing-constrained" if value["spacing_constrained"] else "")
            self.document["road_width_audit"] = widths["audit"]
            if widths["conflicts"]:
                edges_by_id = {edge["id"]: edge for edge in self.document["edges"]}
                self.width_conflict_ways = {
                    edges_by_id[edge_id]["way"]
                    for conflict in widths["conflicts"] for edge_id in conflict["edges"]
                }
                self.width_conflict_segments = {
                    road_segment_key(edges_by_id[edge_id]["way"], edges_by_id[edge_id]["a"], edges_by_id[edge_id]["b"])
                    for conflict in widths["conflicts"] for edge_id in conflict["edges"]
                }
                warnings.warn(f"{len(widths['conflicts'])} unresolved road-width pairs; see {width_path}", stacklevel=2)
        elif path.name == "district.json":
            raise ValueError("Missing road-width package; run tools/prepare_road_widths.py")
        safety_path = path.with_name("safety-closures.json")
        safety_segments: dict[str, str] = {}
        safety_version = ""
        if safety_path.exists():
            safety_bytes = safety_path.read_bytes()
            package = json.loads(safety_bytes)
            if not isinstance(package, dict):
                raise ValueError("Invalid safety closure package")
            if package.get("map_version") != self.version:
                raise ValueError("The safety closure package is stale for this map")
            segments = package.get("segments")
            if not isinstance(segments, list):
                raise ValueError("Invalid safety closure package")
            edges_by_id = {edge["id"]: edge for edge in self.document["edges"]}
            for item in segments:
                if (not isinstance(item, dict) or not isinstance(item.get("edge"), str)
                        or item["edge"] not in edges_by_id or not isinstance(item.get("reason"), str)
                        or not item["reason"].strip()):
                    raise ValueError("Invalid safety closure segment or reason")
                edge = edges_by_id[item["edge"]]
                key = road_segment_key(edge["way"], edge["a"], edge["b"])
                if key in safety_segments:
                    raise ValueError(f"Duplicate safety closure segment: {key}")
                safety_segments[key] = item["reason"]
            safety_version = "-safety-" + hashlib.sha256(safety_bytes).hexdigest()[:12]
        boundaries_path = path.with_name("map-boundaries.json")
        if boundaries_path.exists():
            boundaries = json.loads(boundaries_path.read_text(encoding="utf-8"))
            if boundaries.get("map_version") != self.version or not isinstance(boundaries.get("ends"), list):
                raise ValueError("Map boundary package is stale or invalid; run tools/prepare_map.py --boundaries-only")
            source_edges = {edge["id"]: edge for edge in self.document["edges"]}
            if any(not isinstance(end, dict) or end.get("edge") not in source_edges
                   or end.get("node") not in (source_edges[end["edge"]]["a"], source_edges[end["edge"]]["b"])
                   for end in boundaries["ends"]):
                raise ValueError("Map boundary package references invalid roads")
            self.document["boundary_ends"] = boundaries["ends"]
        elif path.name == "district.json":
            raise ValueError("Missing map boundary package; run tools/prepare_map.py --boundaries-only")
        elevation_path = path.with_name("elevation.json")
        self.elevation = json.loads(elevation_path.read_text()) if elevation_path.exists() else None
        if self.elevation and self.elevation["map_version"] != self.version:
            raise ValueError("Elevation package is stale; rebuild tools/prepare_elevation.py")
        self.document["elevation"] = self.elevation
        if self.elevation:
            self.document["license_scope"] = "ODbL covers OSM-derived components; Government elevation/model terms also apply"
        self.bounds: list[float] = self.document["bounds"]
        self.nodes: dict[str, Point] = {k: tuple(v) for k, v in self.document["nodes"].items()}
        self.edges = {e["id"]: Edge(**e) for e in self.document["edges"]}
        existing = {(e.way, e.a, e.b) for e in self.edges.values()}
        for edge in list(self.edges.values()):
            if (edge.way, edge.b, edge.a) not in existing:
                reverse = replace(edge, id=f"~{edge.id}", a=edge.b, b=edge.a, wrongway=True)
                self.edges[reverse.id] = reverse
        self.document["edges"] = [asdict(e) for e in self.edges.values()]
        self.max_radius = max(self.radius(edge) for edge in self.edges.values())
        if self.elevation:
            heights, profiles, junctions, pieces, openings, adjustments, unsafe_segments = resolve_tunnel_clearance(
                self.nodes, self.elevation["node_heights"], list(self.edges.values()), DRIVING["widths"],
                set(self.elevation.get("node_quality", {})))
            if adjustments:
                warnings.warn(f"Estimated portal grades adjusted at {len(adjustments)} nodes; "
                              "see elevation portal_height_adjustments", stacklevel=2)
            if unsafe_segments:
                warnings.warn(f"{len(unsafe_segments)} tunnel segments closed because clearance or grade cannot be fitted; "
                              "see elevation clearance_closed_segments", stacklevel=2)
            self.elevation["node_heights"] = heights
            self.elevation["road_profiles"] = profiles
            self.elevation["road_junctions"] = junctions
            self.elevation["tunnel_profiles"] = pieces
            self.elevation["tunnel_open_ranges"] = openings
            self.elevation["portal_height_adjustments"] = adjustments
            self.elevation["clearance_closed_segments"] = unsafe_segments
        else:
            unsafe_segments = {}
        self.permanent_closures: set[Closure] = self.width_conflict_segments | set(unsafe_segments) | set(safety_segments)
        self.document["clearance_closed_segments"] = sorted(unsafe_segments)
        self.document["safety_closures"] = safety_segments
        self.document["driving"] = DRIVING
        self.version += "-manual-3" + ("-tunnel-clearance-3" if self.elevation else "") + width_version + safety_version + "-segment-closures-1"
        self.document["version"] = self.version
        self.outgoing: dict[str, list[Edge]] = {}
        self.neighbors: dict[str, set[str]] = {}
        self.restrictions = self.document["restrictions"]
        self.history_size = max((len(r.get("via_ways", [])) + 1 for r in self.restrictions), default=1)
        self.node_rules: dict[str, list[dict]] = {}
        self.way_rules: dict[int, list[dict]] = {}
        for rule in self.restrictions:
            if rule["via"]:
                self.node_rules.setdefault(rule["via"], []).append(rule)
            else:
                for way in (rule["from"], *rule["via_ways"]):
                    self.way_rules.setdefault(way, []).append(rule)
        self.route_history_prefixes = set()
        for rule in self.restrictions:
            if not rule["via"]:
                prefix = (rule["from"], *rule["via_ways"])
                self.route_history_prefixes.update(prefix[:i] for i in range(1, len(prefix) + 1))
        for edge in self.edges.values():
            self.outgoing.setdefault(edge.a, []).append(edge)
            self.neighbors.setdefault(edge.a, set()).add(edge.b)
            self.neighbors.setdefault(edge.b, set()).add(edge.a)
        self.branch_levels = {edge.id: self.branch_level(edge) for edge in self.edges.values()}
        self.document["branch_levels"] = {key: list(level) for key, level in self.branch_levels.items()}
        self.document["stacked_junctions"] = sorted({
            edge.b for edge in self.edges.values() if self.stacked_choice(edge, set())
        })
        transport_path = path.with_name("transport.json")
        features = []
        if transport_path.exists():
            transport = json.loads(transport_path.read_text(encoding="utf-8"))
            if transport["origin"] != self.document["origin"]:
                raise ValueError("Transport data uses a different map origin; rebuild tools/prepare_transport.py")
            features = transport["features"]
            self.document["transport"] = features
        stand_features = {feature["id"]: feature for feature in features if feature["kind"] == "taxi"}
        stand_features.update({stand["id"]: {**stand, "kind": "taxi"} for stand in self.taxi_stands})
        self.taxi_bays = build_taxi_bays(self, list(stand_features.values()))
        self.document["taxi_bays"] = self.taxi_bays
        self.bays_by_edge: dict[str, list[dict]] = {}
        self.gas_bays_by_edge: dict[str, list[dict]] = {}
        for bay in self.taxi_bays:
            for edge_id in bay["edges"]:
                self.bays_by_edge.setdefault(edge_id, []).append(bay)
        if self.taxi_bays:
            bay_version = hashlib.sha256(json.dumps(self.taxi_bays, sort_keys=True).encode()).hexdigest()[:12]
            self.version += f"-taxi-bays-1-{bay_version}"
            self.document["version"] = self.version

    def bay_at(self, point: Point, edge: Edge) -> dict | None:
        return next((bay for bay in self.bays_by_edge.get(edge.id, []) if point_in_bay(point, bay)), None)

    def surface(self, edge: Edge, point: Point, heading: float) -> dict:
        pose = surface_pose(self.nodes, self.elevation["node_heights"] if self.elevation else None,
                            edge, point, heading, self.elevation.get("road_profiles") if self.elevation else None,
                            self.elevation.get("road_junctions") if self.elevation else None,
                            self.elevation.get("tunnel_profiles") if self.elevation else None)
        bays = [bay for bay in self.gas_bays_by_edge.get(edge.id, [])
                if point_in_bay(point, bay) and bay["distance"] > bay["radius"]]
        if not self.elevation or not bays:
            return pose
        bay = min(bays, key=lambda item: project(point, item["start"], item["point"])[1])
        dx, dy = math.cos(bay["heading"]), math.sin(bay["heading"])
        along = (point[0] - bay["start"][0]) * dx + (point[1] - bay["start"][1]) * dy
        span = bay["distance"] - bay["radius"]
        t = max(0.0, min(1.0, (along - bay["radius"]) / span))
        grade = (1 - t) * pose["grade"]
        if 0 < t < 1:
            grade += (bay["height"] - pose["height"]) / span * math.cos(heading - bay["heading"])
        return {"height": (1 - t) * pose["height"] + t * bay["height"],
                "grade": grade, "pitch": math.atan(grade)}

    def speed_limit(
        self, edge: Edge, point: Point, heading: float,
        maximum_speed: float = DRIVING["max_speed"],
    ) -> float:
        return slope_speed_limit(maximum_speed, self.surface(edge, point, heading)["grade"])

    def radius(self, edge: Edge) -> float:
        return (edge.width if edge.width is not None else DRIVING["widths"].get(edge.kind, 10)) / 2

    def body_fits(
        self, point: Point, heading: float, previous: Edge, padding: float = 0, allowance: float = 0,
    ) -> bool:
        half_length, half_width = DRIVING["taxi_length"] / 2 + padding, DRIVING["taxi_width"] / 2 + padding
        cosine, sine = math.cos(heading), math.sin(heading)
        edges = self.corridor_edges(point, previous)
        colliders = self.collider_segments(edges)
        bays = {bay["id"]: bay for edge in edges
                for bay in (*self.bays_by_edge.get(edge.id, []), *self.gas_bays_by_edge.get(edge.id, []))}
        left, top, right, bottom = self.bounds

        def world(x: float, y: float) -> Point:
            return (point[0] + x * cosine - y * sine, point[1] + x * sine + y * cosine)

        def inside(p: Point, collider: tuple[Point, Point, float]) -> bool:
            a, b, radius = collider
            return project(p, a, b)[1] <= radius + allowance + 1e-6

        def covered(x0: float, y0: float, x1: float, y1: float, depth: int) -> bool:
            corners = [world(x0, y0), world(x1, y0), world(x1, y1), world(x0, y1)]
            if any(not (left - allowance <= p[0] <= right + allowance
                        and top - allowance <= p[1] <= bottom + allowance) for p in corners):
                return False
            # Convex road capsules cover the whole cell when they cover its corners.
            if any(all(inside(p, collider) for p in corners) for collider in colliders):
                return True
            if any(all(point_in_bay(p, bay) for p in corners) for bay in bays.values()):
                return True
            if depth == 0 or any(not (any(inside(p, collider) for collider in colliders)
                                     or any(point_in_bay(p, bay) for bay in bays.values())) for p in corners):
                return False
            x, y = (x0 + x1) / 2, (y0 + y1) / 2
            return (covered(x0, y0, x, y, depth - 1) and covered(x, y0, x1, y, depth - 1)
                    and covered(x0, y, x, y1, depth - 1) and covered(x, y, x1, y1, depth - 1))

        return covered(-half_length, -half_width, half_length, half_width, 6)

    def collider_segments(self, edges: list[Edge]) -> list[tuple[Point, Point, float]]:
        cache = getattr(self, "_collider_cache", None)
        if cache is None:
            cache = self._collider_cache = {}
        key = tuple(sorted(edge.id for edge in edges))
        if key in cache:
            return cache[key]
        unique = {}
        for edge in edges:
            physical = (edge.way, *sorted((edge.a, edge.b)), self.radius(edge),
                        edge.layer, edge.bridge, edge.tunnel)
            unique.setdefault(physical, edge)
        remaining = dict.fromkeys(unique.values())
        result = []
        while remaining:
            edge = next(iter(remaining))
            del remaining[edge]
            points = [self.nodes[edge.a], self.nodes[edge.b]]
            first, last = edge.a, edge.b
            radius = self.radius(edge)
            for reverse in (False, True):
                if reverse:
                    points.reverse()
                    first, last = last, first
                while True:
                    following = [candidate for candidate in remaining
                                 if last in (candidate.a, candidate.b) and candidate.way == edge.way
                                 and self.radius(candidate) == radius
                                 and (candidate.layer, candidate.bridge, candidate.tunnel)
                                 == (edge.layer, edge.bridge, edge.tunnel)]
                    if len(following) != 1:
                        break
                    candidate = following[0]
                    node = candidate.b if candidate.a == last else candidate.a
                    if not straight_join(points, self.nodes[node]):
                        break
                    points.append(self.nodes[node])
                    last = node
                    del remaining[candidate]
            result.append((points[0], points[-1], radius))
        if len(cache) >= 512:
            del cache[next(iter(cache))]
        cache[key] = result
        return result

    def penetration(self, point: Point, heading: float, previous: Edge) -> float:
        if self.body_fits(point, heading, previous):
            return 0
        low, high = 0.0, math.hypot(DRIVING["taxi_length"], DRIVING["taxi_width"])
        for _ in range(32):
            middle = (low + high) / 2
            if self.body_fits(point, heading, previous, allowance=middle):
                high = middle
            else:
                low = middle
        return high

    def rotation_fits(self, point: Point, start: float, end: float, previous: Edge) -> bool:
        angle = math.atan2(math.sin(end - start), math.cos(end - start))
        steps = max(1, math.ceil(abs(angle) / 0.02))
        if angle == 0:
            return self.body_fits(point, start, previous)
        # Bound the entire angular sweep between samples by padded rectangles.
        padding = math.hypot(DRIVING["taxi_length"], DRIVING["taxi_width"]) * abs(angle) / (4 * steps)
        return all(self.body_fits(point, start + angle * (i - 0.5) / steps, previous, padding)
                   for i in range(1, steps + 1))

    def corridor_edges(
        self, point: Point, previous: Edge,
        selected_exit: str | None = None, selected_junction: str | None = None,
    ) -> list[Edge]:
        """Join nearby shared nodes or overlapping same-level connected surfaces."""
        found = {previous.id: previous}
        stack = [previous]
        reach = math.hypot(DRIVING["taxi_length"], DRIVING["taxi_width"]) / 2
        # Traverse short connectors outside the body neighbourhood to reach
        # overlapping main-road surfaces, but never unrelated road crossings.
        junction_reach = reach + self.max_radius
        while stack:
            edge = stack.pop()
            on_surface = project(point, self.nodes[edge.a], self.nodes[edge.b])[1] <= self.radius(edge) + junction_reach
            for node in (edge.a, edge.b):
                near_node = math.dist(point, self.nodes[node]) <= self.radius(edge) + reach
                for nxt in self.outgoing.get(node, []):
                    if nxt.id in found:
                        continue
                    if node == selected_junction and nxt.id != selected_exit:
                        continue
                    if not near_node and not (
                        on_surface
                        and (edge.layer, edge.bridge, edge.tunnel) == (nxt.layer, nxt.bridge, nxt.tunnel)
                        and project(point, self.nodes[nxt.a], self.nodes[nxt.b])[1] <= self.radius(nxt) + junction_reach
                    ):
                        continue
                    found[nxt.id] = nxt
                    stack.append(nxt)
        found = {key: edge for key, edge in found.items() if key == previous.id
                 or project(point, self.nodes[edge.a], self.nodes[edge.b])[1] <= self.radius(edge) + reach}
        # Opposite directions share one physical segment even far from its endpoints.
        for edge in self.outgoing.get(previous.b, []):
            if edge.a == selected_junction and edge.id != selected_exit:
                continue
            if edge.b == previous.a and edge.way == previous.way:
                found[edge.id] = edge
        return list(found.values())

    def corridor_match(
        self, point: Point, heading: float, previous: Edge,
        selected_exit: str | None = None, selected_junction: str | None = None,
        *, check_body: bool = True, allowance: float = 0, closed: set[Closure] | None = None,
    ) -> Match | None:
        if check_body and not self.body_fits(point, heading, previous, allowance=allowance):
            return None
        matches = []
        gas_edges = {edge_id for bay in self.gas_bays_by_edge.get(previous.id, [])
                     if point_in_bay(point, bay) for edge_id in bay["edges"]}
        for edge in self.corridor_edges(point, previous, selected_exit, selected_junction):
            if closed and closure_token(edge, closed) is not None:
                continue
            if selected_junction is not None and edge.a == selected_junction and edge.id != selected_exit:
                continue
            nearest, distance, fraction = project(point, self.nodes[edge.a], self.nodes[edge.b])
            if (self.elevation and edge.id != previous.id
                    and abs(self.surface(edge, point, heading)["height"]
                            - self.surface(previous, point, heading)["height"]) > .35):
                continue
            if (distance <= self.radius(edge) + 1e-6 or self.bay_at(point, edge)
                    or any(point_in_bay(point, bay) for bay in self.gas_bays_by_edge.get(edge.id, []))):
                score = distance + (1 - math.cos(heading - self.angle(edge))) * 0.15
                match = Match(edge, nearest, distance, fraction, edge.wrongway)
                if (edge.id == previous.id and edge.b == selected_junction and fraction < 1
                        and math.cos(heading - self.angle(edge)) > 0.35):
                    return match
                matches.append((edge.id not in gas_edges if gas_edges else False, score, edge.id, match))
        return min(matches, key=lambda m: (m[0], m[1], m[2]))[3] if matches else None

    def branches(self, incoming: Edge, closed: set[Closure]) -> list[Edge]:
        return [e for e in self.outgoing.get(incoming.b, [])
                if e.b != incoming.a and closure_token(e, closed) is None]

    def branch_level(self, edge: Edge) -> tuple[str, str, str]:
        distance, seen = 0.0, {edge.a}
        signature = (edge.layer, edge.bridge, edge.tunnel)
        while distance < 100:
            distance += edge.length
            if (edge.layer, edge.bridge, edge.tunnel) != ("0", "no", "no"):
                return (edge.layer, edge.bridge, edge.tunnel)
            seen.add(edge.a)
            choices = [e for e in self.outgoing.get(edge.b, []) if e.b not in seen]
            if len(choices) != 1:
                break
            edge = choices[0]
        return signature

    def stacked_choice(self, incoming: Edge, closed: set[Closure]) -> bool:
        options = self.branches(incoming, closed)
        return len(options) >= 2 and len({self.branch_levels[e.id] for e in options}) > 1

    def junction_choice(self, incoming: Edge, closed: set[Closure]) -> bool:
        return len(self.branches(incoming, closed)) > 2 or self.stacked_choice(incoming, closed)

    def angle(self, edge: Edge) -> float:
        a, b = self.nodes[edge.a], self.nodes[edge.b]
        return math.atan2(b[1] - a[1], b[0] - a[0])

    def history(self, previous: tuple[int, ...], way: int) -> tuple[int, ...]:
        if previous and previous[-1] == way:
            return previous
        return (*previous, way)[-self.history_size:]

    def route_history(self, history: tuple[int, ...]) -> tuple[int, ...]:
        # Older ways cannot affect future via-way restrictions unless they form a prefix.
        for index in range(len(history)):
            suffix = history[index:]
            if suffix in self.route_history_prefixes:
                return suffix
        return ()

    def legal(self, incoming: Edge, outgoing: Edge, history: tuple[int, ...]) -> bool:
        if incoming.b != outgoing.a or outgoing.wrongway:
            return False
        reverse = incoming.a == outgoing.b
        if reverse and len(self.neighbors.get(incoming.b, ())) > 1:
            return False
        for rule in self.node_rules.get(incoming.b, []):
            if incoming.way != rule["from"] or (rule.get("from_edge") and incoming.id != rule["from_edge"]):
                continue
            matches = outgoing.way == rule["to"]
            if rule.get("to_edge"):
                matches = matches and outgoing.id == rule["to_edge"]
            if rule["from"] == rule["to"] and rule["rule"] == "no_u_turn":
                matches = matches and reverse
            if rule["rule"].startswith("no_") and matches:
                return False
            if rule["rule"].startswith("only_") and not matches:
                return False
        for rule in self.way_rules.get(incoming.way, []):
            prefix = (rule["from"], *rule["via_ways"])
            if outgoing.way == incoming.way:
                continue
            if rule["rule"].startswith("no_"):
                if tuple(history[-len(prefix):]) == prefix and outgoing.way == rule["to"]:
                    return False
            else:
                for size in range(1, len(prefix) + 1):
                    if tuple(history[-size:]) != prefix[:size]:
                        continue
                    expected = prefix[size] if size < len(prefix) else rule["to"]
                    if size == 1 and not any(e.way == expected for e in self.outgoing.get(incoming.b, [])):
                        continue
                    if outgoing.way != expected:
                        return False
        return True

    def exits(self, incoming: Edge, history: tuple[int, ...], closed: set[Closure]) -> list[Edge]:
        return [
            e for e in self.outgoing.get(incoming.b, [])
            if closure_token(e, closed) is None and self.legal(incoming, e, history)
        ]

    def route(self, start: Edge, target: Edge, history: tuple[int, ...], closed: set[Closure], traffic: dict[int, float]) -> list[str] | None:
        if closure_token(target, closed) is not None:
            return None
        if start.wrongway:
            # A wrong-way taxi has no legal exits ahead, so plan from turning around.
            start = self.edges[start.id[1:]]
        initial = (start.id, self.route_history(self.history(history, start.way)))
        goal = self.nodes[target.b]
        # A* guide: edge lengths are never shorter than 0.99 × straight-line distance.
        scale = 0.99 / max([1.0, *traffic.values()])

        def estimate(edge: Edge) -> float:
            return math.dist(self.nodes[edge.b], goal) * scale

        counter = itertools.count()
        queue = [(estimate(start), next(counter), initial)]
        costs = {initial: 0.0}
        parents: dict[tuple, tuple] = {}
        closed_states: set[tuple] = set()
        found = None
        while queue:
            _, _, state = heapq.heappop(queue)
            edge = self.edges[state[0]]
            cost = costs[state]
            if state in closed_states:
                continue
            closed_states.add(state)
            if edge.id == target.id:
                found = state
                break
            for nxt in self.exits(edge, state[1], closed):
                next_history = self.route_history(self.history(state[1], nxt.way))
                next_state = (nxt.id, next_history)
                heading = math.atan2(self.nodes[nxt.b][1] - self.nodes[nxt.a][1],
                                     self.nodes[nxt.b][0] - self.nodes[nxt.a][0])
                candidate = cost + nxt.length / traffic.get(nxt.way, 1.0) * DRIVING["max_speed"] / self.speed_limit(
                    nxt, self.nodes[nxt.a], heading)
                if candidate < costs.get(next_state, math.inf):
                    costs[next_state] = candidate
                    parents[next_state] = state
                    heapq.heappush(queue, (candidate + estimate(nxt), next(counter), next_state))
        if found is None:
            return None
        path = [found[0]]
        while found != initial:
            found = parents[found]
            path.append(found[0])
        return path[::-1]
