"""Estimated roadside taxi bays and per-session single-file queues."""

from dataclasses import dataclass, field
import logging
import math
from typing import TYPE_CHECKING

from spatial import spatial_keys

if TYPE_CHECKING:
    from roads import RoadMap

BAY_WIDTH = 3.0
BAY_LENGTH = 30.0
QUEUE_SPACING = 5.0
QUEUE_SPEED = 1.5
DEPARTURE_SECONDS = 10.0
logger = logging.getLogger(__name__)


def point_in_bay(point: tuple[float, float], bay: dict) -> bool:
    polygon = bay["polygon"]
    signs = []
    for a, b in zip(polygon, polygon[1:] + polygon[:1]):
        signs.append((b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]))
    return all(value >= -1e-6 for value in signs) or all(value <= 1e-6 for value in signs)


def build_taxi_bays(roads: "RoadMap", features: list[dict]) -> list[dict]:
    from roads import closure_token, project
    from pedestrians import inside, intersects, segment_distance

    surface = [edge for edge in roads.edges.values() if not edge.wrongway
               and (edge.layer, edge.bridge, edge.tunnel) == ("0", "no", "no")
               and edge.kind not in {"motorway", "trunk", "motorway_link", "trunk_link"}]
    road_cells, way_nodes = {}, {}
    for index, edge in enumerate(surface):
        for cell in spatial_keys((roads.nodes[edge.a], roads.nodes[edge.b]), roads.radius(edge) + .35):
            road_cells.setdefault(cell, []).append(index)
        if closure_token(edge, roads.permanent_closures) is None:
            for node in (edge.a, edge.b):
                way_nodes.setdefault((edge.way, node), []).append(edge)

    def nearby_roads(point, margin=0):
        indexes = {index for cell in spatial_keys([point], margin) for index in road_cells.get(cell, ())}
        return (surface[index] for index in sorted(indexes))

    bays = []
    buildings = [shape["points"] for shape in roads.document.get("backdrop", []) if shape["kind"] == "building"]
    building_cells = {}
    for index, building in enumerate(buildings):
        for cell in spatial_keys(building, .4):
            building_cells.setdefault(cell, []).append(index)

    def nearby_buildings(points):
        indexes = {index for cell in spatial_keys(points) for index in building_cells.get(cell, ())}
        return (buildings[index] for index in sorted(indexes))

    def overlaps(first: list, second: list) -> bool:
        return (any(inside(point, second) for point in first)
                or any(inside(point, first) for point in second)
                or any(intersects(a, b, c, d) for a, b in zip(first, first[1:] + first[:1])
                       for c, d in zip(second, second[1:] + second[:1])))

    for feature in features:
        if feature.get("kind") != "taxi":
            continue
        point = tuple(feature["point"])
        candidates = [(project(point, roads.nodes[e.a], roads.nodes[e.b])[1], e.id, e)
                      for e in nearby_roads(point, 30) if closure_token(e, roads.permanent_closures) is None]
        if not candidates or min(candidates)[0] > 30:
            candidates = [(project(point, roads.nodes[e.a], roads.nodes[e.b])[1], e.id, e)
                          for e in surface if closure_token(e, roads.permanent_closures) is None]
        if not candidates:
            if surface:
                logger.warning("Taxi stand %s remains a marker: no available surface road", feature["id"])
                continue
            raise ValueError(f"No surface road for taxi stand {feature['id']}")
        distance, _, edge = min(candidates)
        if distance > 30:
            logger.warning("Taxi stand %s remains a marker: nearest surface road is %.1f m away",
                           feature["id"], distance)
            continue
        if edge.length < 13:
            connected, pending = {edge.id}, [edge]
            while pending:
                current = pending.pop()
                for node in (current.a, current.b):
                    for other in way_nodes[(current.way, node)]:
                        if other.id not in connected:
                            connected.add(other.id)
                            pending.append(other)
            usable = [candidate for candidate in candidates
                      if candidate[2].id in connected and candidate[2].length >= 13 and candidate[0] <= 30]
            if not usable:
                logger.warning("Taxi stand %s remains a marker: connected segment is too short", feature["id"])
                continue
            _, _, edge = min(usable)
        a, b = roads.nodes[edge.a], roads.nodes[edge.b]
        length = math.dist(a, b)
        bay_length = min(BAY_LENGTH, length - 4)
        if bay_length < 9:
            raise ValueError(f"Taxi stand {feature['id']} has no room for an entry, taxi and exit")
        ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        closest, _, fraction = project(point, a, b)
        side = -1 if (point[0] - closest[0]) * -uy + (point[1] - closest[1]) * ux < 0 else 1
        # A two-way stand follows the direction that keeps its pavement on the left.
        if not edge.oneway and side < 0:
            reverse = next(e for e in roads.edges.values() if e.a == edge.b and e.b == edge.a and e.way == edge.way)
            edge, a, b, ux, uy, fraction, side = reverse, b, a, -ux, -uy, 1 - fraction, 1
        start = max(2, min(length - 2 - bay_length, fraction * length - bay_length + 4))
        taper = min(3, bay_length / 4)
        radius = roads.radius(edge)

        def at(along: float, offset: float) -> list[float]:
            return [a[0] + ux * along - uy * side * offset, a[1] + uy * along + ux * side * offset]

        front = start + bay_length - taper - 1.5
        rear = start + taper + 1.5
        capacity = min(4, 1 + math.floor((front - rear) / QUEUE_SPACING))
        slots = [at(front - index * QUEUE_SPACING, radius + BAY_WIDTH / 2) for index in range(capacity)]
        polygon = [at(start, radius - .1), at(start + taper, radius + BAY_WIDTH),
                   at(start + bay_length - taper, radius + BAY_WIDTH),
                   at(start + bay_length, radius - .1)]
        bay = {
            "id": feature["id"], "edge": edge.id,
            "edges": [e.id for e in roads.edges.values()
                      if e.way == edge.way and {e.a, e.b} == {edge.a, edge.b}],
            "name": feature.get("name") or f"{edge.name} taxi stand",
            "zh": feature.get("zh") or f"{edge.zh}的士站",
            "length": bay_length, "width": BAY_WIDTH, "capacity": capacity,
            "heading": math.atan2(uy, ux), "point": slots[0], "slots": slots,
            "polygon": polygon, "sign_point": at(front, radius + BAY_WIDTH + .5),
            "exit": at(start + bay_length + 2, max(0, radius - 1)),
        }
        blocked = False
        for building in nearby_buildings(polygon):
            if (max(p[0] for p in building) < min(p[0] for p in polygon)
                    or min(p[0] for p in building) > max(p[0] for p in polygon)
                    or max(p[1] for p in building) < min(p[1] for p in polygon)
                    or min(p[1] for p in building) > max(p[1] for p in polygon)):
                continue
            if overlaps(polygon, building):
                blocked = True
                break
        waiting = tuple(bay["sign_point"])
        if not blocked:
            blocked = any(inside(waiting, building) or any(
                segment_distance(waiting, waiting, tuple(a), tuple(b)) < .4
                for a, b in zip(building, building[1:] + building[:1])
            ) for building in nearby_buildings([waiting]))
        if not blocked:
            blocked = any(project(waiting, roads.nodes[other.a], roads.nodes[other.b])[1]
                          < roads.radius(other) + .35 for other in nearby_roads(waiting))
        if blocked:
            logger.warning("Taxi stand %s remains a marker: no clear space for the bay and pavement waiting point",
                           feature["id"])
            continue
        if any(overlaps(polygon, other["polygon"]) for other in bays):
            logger.warning("Taxi stand %s remains a marker: bay overlaps an existing taxi bay", feature["id"])
            continue
        bays.append(bay)
    return bays


def taxi_overlap(point: tuple[float, float], heading: float, other: dict,
                 length: float, width: float) -> bool:
    delta = (other["point"][0] - point[0], other["point"][1] - point[1])
    axes = [(math.cos(angle), math.sin(angle)) for angle in (heading, other["heading"])]
    for ux, uy in axes + [(-y, x) for x, y in axes]:
        support = sum(abs(ux * x + uy * y) * length / 2
                      + abs(-ux * y + uy * x) * width / 2 for x, y in axes)
        if abs(delta[0] * ux + delta[1] * uy) >= support + .15:
            return False
    return True


@dataclass
class TaxiQueue:
    taxis: list[dict] = field(default_factory=list)
    player: bool = False
    next_departure: float = DEPARTURE_SECONDS
    departing: dict | None = None
    boarding: dict | None = None

    @classmethod
    def create(cls, bay: dict) -> "TaxiQueue":
        return cls([{"id": f"{bay['id']}:{index}", "distance": index * QUEUE_SPACING}
                    for index in range(max(0, bay["capacity"] - 1))])

    def poses(self, bay: dict) -> list[dict]:
        ux, uy = math.cos(bay["heading"]), math.sin(bay["heading"])
        front = bay["point"]
        poses = [{"id": taxi["id"], "bay": bay["id"], "edge": bay["edge"],
                  "point": [front[0] - ux * taxi["distance"], front[1] - uy * taxi["distance"]],
                  "heading": bay["heading"]} for taxi in self.taxis]
        if self.departing:
            poses.append({"id": self.departing["id"], "bay": bay["id"], "edge": bay["edge"],
                          "point": self.departing["point"], "heading": self.departing["heading"]})
        return poses

    def advance(self, bay: dict, dt: float, elapsed: float,
                player_point: tuple[float, float] | None, player_heading: float,
                taxi_length: float, taxi_width: float, passenger_ready: bool = True) -> None:
        if self.departing:
            taxi = self.departing
            remaining = math.dist(taxi["point"], bay["exit"])
            if remaining <= QUEUE_SPEED * dt:
                self.departing = None
            elif remaining:
                direction = [(bay["exit"][axis] - taxi["point"][axis]) / remaining for axis in range(2)]
                candidate = {**taxi, "point": [taxi["point"][axis] + direction[axis] * QUEUE_SPEED * dt
                                              for axis in range(2)],
                             "heading": math.atan2(direction[1], direction[0])}
                if player_point is None or not taxi_overlap(player_point, player_heading, candidate, taxi_length, taxi_width):
                    self.departing = candidate
        if (passenger_ready and self.taxis and not self.departing
                and elapsed >= self.next_departure and self.taxis[0]["distance"] <= .01):
            taxi = self.taxis.pop(0)
            self.departing = {"id": taxi["id"], "point": list(bay["point"]), "heading": bay["heading"]}
            self.next_departure = elapsed + DEPARTURE_SECONDS
        ux, uy = math.cos(bay["heading"]), math.sin(bay["heading"])
        for index, taxi in enumerate(self.taxis):
            target = self.taxis[index - 1]["distance"] + QUEUE_SPACING if index else 0
            distance = max(target, taxi["distance"] - QUEUE_SPEED * dt)
            if self.departing and index == 0:
                distance = max(QUEUE_SPACING, distance)
            candidate = {"point": [bay["point"][0] - ux * distance, bay["point"][1] - uy * distance],
                         "heading": bay["heading"]}
            if player_point is None or not taxi_overlap(player_point, player_heading, candidate, taxi_length, taxi_width):
                taxi["distance"] = distance
