"""Session rules. Browser movement is an arcade simulation, not anti-cheat."""

from dataclasses import dataclass, field, replace
from collections.abc import Iterator
import hashlib
import json
import logging
import math
import random
import time
from pathlib import Path
from uuid import uuid4

from roads import Closure, DRIVING, Edge, Point, RoadMap, closure_token, project, segment_key, sorted_closures
from elevation import terrain_height
from pedestrians import CITIZEN_CELL_SIZE, Sidewalks, advance_walk, inside, path_distance, path_pose, segment_distance
from spatial import spatial_keys
from passenger_profiles import PassengerTraits, generate_passenger
from taxi_bays import TaxiQueue, DEPARTURE_SECONDS, QUEUE_SPACING, point_in_bay, taxi_overlap
from stand_queues import BOARDING_SECONDS, GROUP_MEMBER_DELAY, StandPassenger, StandQueue, stand_layout
from walking_network import CROSSINGS_FILE, WalkingNetwork, pedestrian_green

CITIZEN_RADIUS = 220
CITIZEN_SPAWN_INTERVAL = 0.5
# Keep the preload edge beyond the 2D fade and normal 3D fog while driving.
CITIZEN_PRELOAD_RADIUS = 400
CITIZEN_HAIL_PROBABILITY = 0.04
CITIZEN_TWO_LUGGAGE_HAIL_PROBABILITY = 0.20
CITIZEN_HAIL_COOLDOWN = 300
CITIZEN_HAIL_DISTANCE = 80
CITIZEN_HAIL_DURATION = (45, 120)
METER_BASE_DISTANCE = 500
METER_INCREMENT_DISTANCE = 200
METER_WAIT_SECONDS = 60
STOP_ENDPOINT_CLEARANCE = 5
FLYOVER_CLEARANCE = 30
PLACE_STOP_RADIUS = 100
GAS_STATION_STOP_RADIUS = 200
TAXI_STAND_STOP_RADIUS = 30
MAPPED_STOP_CLEARANCE = 10

logger = logging.getLogger(__name__)
FUEL_STATIONS_FILE = Path(__file__).resolve().parent / "data" / "facility-source.osm.json"
MAP_SOURCE_FILE = Path(__file__).resolve().parent / "data" / "source.osm.json"
DISTRICT_BOUNDARIES_FILE = Path(__file__).resolve().parent / "data" / "district-boundaries.geojson"

ROAD_POPULARITY = {
    "primary": 1.6,
    "secondary": 1.4,
    "tertiary": 1.2,
    "residential": 1.0,
    "unclassified": 1.0,
    "living_street": 0.9,
}

UPGRADE_COSTS = {
    "engine": (160, 240, 320),
    "brakes": (140, 210, 280),
    "efficiency": (100, 160, 240),
    "tips": (120, 180, 260),
    "durability": (120, 180, 260),
}


def upgrade_level(upgrades: list[str], kind: str) -> int:
    return next(
        (level for level in range(3, 0, -1) if f"{kind}-{level}" in upgrades),
        0,
    )


def urban_meter(units: float) -> float:
    increments = max(0, math.floor(units + 1e-9))
    return (290 + min(increments, 35) * 21 + max(0, increments - 35) * 14) / 10


class RuleError(ValueError):
    pass


class MovementBoundaryError(RuleError):
    def __init__(self, point: Point, heading: float, edge: str, trail_index: int):
        super().__init__("The taxi footprint must remain on a connected road.")
        self.sample = {
            "x": point[0],
            "y": point[1],
            "heading": heading,
            "edge": edge,
            "trail_index": trail_index,
        }


class NoReachableTrip(RuleError):
    pass


@dataclass(frozen=True)
class Stop:
    id: str
    name: str
    zh: str
    edge: str
    point: Point
    popularity: float = 1.0
    anchor: Point | None = None
    radius: float | None = None
    group: str | None = None
    fixed: bool = False


@dataclass
class Order:
    id: str
    pickup: str
    destination: str
    passenger: dict[str, str]
    fare: float
    expires: float
    source: str = "phone"
    deadline: float | None = None
    pickup_point: Point | None = None
    destination_point: Point | None = None
    customer_point: Point | None = None
    traits: PassengerTraits = field(default_factory=PassengerTraits)
    route: list[str] | None = None
    route_key: tuple | None = None
    members: list[StandPassenger] = field(default_factory=list)
    destination_name: str = ""
    destination_zh: str = ""

    @property
    def charges(self) -> dict:
        charges = self.traits.charges(self.source)
        if self.members:
            member_charges = [member.traits.charges("street") for member in self.members]
            for kind in ("luggage", "animal"):
                charges[kind] = sum(member[kind] for member in member_charges)
        return charges

    @property
    def extra_fare(self) -> int:
        return sum(self.charges.values())


@dataclass
class Citizen:
    id: str
    stop: str
    fraction: float
    direction: int
    passenger: dict[str, str]
    expires: float
    hailing: bool
    approached: bool = False
    path: tuple[Point, ...] = ()
    distance: float = 0
    speed: float = 1.1
    side: int = 1
    next_hail: float = 0
    seeking_curb: bool = False
    hail_until: float | None = None
    resume_walk: tuple[tuple[Point, ...], float, int] | None = None
    returning_to_walk: bool = False
    path_length: float = 0
    traits: PassengerTraits = field(default_factory=PassengerTraits)
    cell: tuple[int, int] | None = None
    walk_link: int | None = None
    walk_origin: int | None = None
    walk_next: int | None = None
    walk_home: Point | None = None
    walk_lane: float = 0
    walk_turns: int = 0
    waiting: bool = False
    hit: dict | None = None
    retreating: bool = False


@dataclass
class Session:
    id: str
    point: Point
    heading: float
    edge: str
    history: tuple[int, ...]
    speed: float = 0
    pedestrian_collision: bool = False
    paused: bool = True
    elapsed: float = 0
    fuel: float = 100
    money: float = 120
    trips: int = 0
    upgrades: list[str] = field(default_factory=list)
    tip: float = 0
    phase: str = "available"
    pickup: str = ""
    destination: str = ""
    destination_name: str = ""
    destination_zh: str = ""
    pickup_point: Point | None = None
    destination_point: Point | None = None
    passenger: dict[str, str] = field(init=False)
    fare: float = 0
    extra_fare: int = 0
    traits: PassengerTraits = field(default_factory=PassengerTraits)
    meter_distance: float = 0
    meter_units: float = 0
    seq: int = 0
    last_seen: float = field(default_factory=time.monotonic)
    last_response: dict | None = None
    last_request: tuple | None = None
    closed: set[Closure] = field(default_factory=set)
    traffic: dict[int, float] = field(default_factory=dict)
    incident: int = 0
    selected_exit: str | None = None
    selected_junction: str | None = None
    warning: str = ""
    route: list[str] | None = None
    route_key: tuple | None = None
    route_point: Point | None = None
    dialogue: str = "welcome"
    offers: list[Order] = field(default_factory=list)
    queue: list[Order] = field(default_factory=list)
    order: Order | None = None
    citizens: list[Citizen] = field(default_factory=list)
    citizen_cells: dict[tuple[int, int], list[Citizen | None]] = field(default_factory=dict)
    active_citizen_cells: set[tuple[int, int]] = field(default_factory=set)
    citizen_cell_updated: dict[tuple[int, int], float] = field(default_factory=dict)
    rng: random.Random = field(default_factory=random.Random)
    # Stand arrivals must not perturb street-hail or order randomness.
    stand_rng: random.Random = field(default_factory=random.Random)
    next_offer: float = 0
    next_citizen: float = 0
    boarding: dict | None = None
    cancelled_orders: int = 0
    last_boundary_log: float = -math.inf
    boundary_logs_suppressed: int = 0
    taxi_queues: dict[str, TaxiQueue] = field(default_factory=dict)
    stand_queues: dict[str, StandQueue] = field(default_factory=dict)
    taxi_queue: str | None = None

    def __post_init__(self) -> None:
        self.passenger = generate_passenger(self.rng)


class Game:
    def __init__(self, roads: RoadMap):
        self.roads = roads
        prepared = WalkingNetwork.load(roads)
        self.sidewalks = Sidewalks(roads, prepared.paths if prepared else None)
        self.walking = prepared or WalkingNetwork.build(
            roads, self.sidewalks, json.loads(CROSSINGS_FILE.read_text(encoding="utf-8"))["crossings"])
        self.sessions: dict[str, Session] = {}
        self.flyover_edges = [
            edge
            for edge in roads.edges.values()
            if edge.tunnel == "no"
            and (
                edge.bridge != "no"
                or (edge.layer != "0" and not edge.layer.startswith("-"))
            )
        ]
        self.flyover_grid: dict[tuple[int, int], list[Edge]] = {}
        for edge in self.flyover_edges:
            a, b = roads.nodes[edge.a], roads.nodes[edge.b]
            for x in range(
                math.floor((min(a[0], b[0]) - FLYOVER_CLEARANCE) / 100),
                math.floor((max(a[0], b[0]) + FLYOVER_CLEARANCE) / 100) + 1,
            ):
                for y in range(
                    math.floor((min(a[1], b[1]) - FLYOVER_CLEARANCE) / 100),
                    math.floor((max(a[1], b[1]) + FLYOVER_CLEARANCE) / 100) + 1,
                ):
                    self.flyover_grid.setdefault((x, y), []).append(edge)
        self.no_stopping_cells: dict[tuple[int, int], list[Point]] = {}
        for point in roads.no_stopping_points:
            for cell in spatial_keys((point,), MAPPED_STOP_CLEARANCE):
                self.no_stopping_cells.setdefault(cell, []).append(point)
        self.street_edges = [
            edge
            for edge in roads.edges.values()
            if not edge.wrongway
            and not edge.restricted
            and closure_token(edge, roads.permanent_closures) is None
            and edge.way not in roads.no_stopping_ways
            and edge.length >= 30
            and edge.layer == "0"
            and edge.bridge == "no"
            and edge.tunnel == "no"
            and edge.kind
            not in {
                "service",
                "motorway",
                "trunk",
                "motorway_link",
                "trunk_link",
                "primary_link",
                "secondary_link",
                "tertiary_link",
            }
        ]
        self.street_edge_cells: dict[tuple[int, int], list[int]] = {}
        for index, edge in enumerate(self.street_edges):
            points = (roads.nodes[edge.a], roads.nodes[edge.b])
            for cell in spatial_keys(points):
                self.street_edge_cells.setdefault(cell, []).append(index)
        self.named_road_edges = [
            edge for edge in roads.edges.values()
            if not edge.wrongway and edge.name and edge.name != "Local road"
            and edge.layer == "0" and edge.bridge == "no" and edge.tunnel == "no"
        ]
        self.named_road_cells: dict[tuple[int, int], list[int]] = {}
        for index, edge in enumerate(self.named_road_edges):
            for cell in spatial_keys((roads.nodes[edge.a], roads.nodes[edge.b])):
                self.named_road_cells.setdefault(cell, []).append(index)
        boundaries = json.loads(DISTRICT_BOUNDARIES_FILE.read_text(encoding="utf-8"))
        self.district_boundaries = []
        for feature in boundaries["features"]:
            for polygon in feature["geometry"]["coordinates"]:
                outer = polygon[0]
                bounds = (min(p[0] for p in outer), min(p[1] for p in outer),
                          max(p[0] for p in outer), max(p[1] for p in outer))
                self.district_boundaries.append((bounds, polygon, feature["properties"]))
        anchors = [
            ("market", "Near Yau Ma Tei market", "油麻地街市附近", 22.3102, 114.1702),
            ("temple", "Near Temple Street", "廟街附近", 22.3075, 114.1703),
            ("cinema", "Near Yau Ma Tei Theatre", "油麻地戲院附近", 22.3130, 114.1707),
            ("mongkok", "Near Mong Kok station", "旺角站附近", 22.3191, 114.1693),
            ("ladies", "Near Tung Choi Street", "通菜街附近", 22.3180, 114.1711),
            ("waterloo", "Near Waterloo Road", "窩打老道附近", 22.3135, 114.1730),
            ("depot", "Taxi rest stop", "的士休息站", 22.3105, 114.1694),
        ]
        self.stops: dict[str, Stop] = {}
        lat, lon = roads.document["origin"]
        for key, name, zh, stop_lat, stop_lon in anchors:
            x = (stop_lon - lon) * 111_320 * math.cos(math.radians(lat))
            y = (lat - stop_lat) * 111_320
            nearest = self.nearest_road_stop((x, y), PLACE_STOP_RADIUS)
            if nearest is None:
                edge = min(
                    self.street_edges,
                    key=lambda e: project((x, y), roads.nodes[e.a], roads.nodes[e.b])[
                        1
                    ],
                )
                point = self.midpoint(edge)
            else:
                edge, point, _ = nearest
            self.stops[key] = Stop(
                key,
                name,
                zh,
                edge.id,
                point,
                self.road_popularity(edge),
                anchor=(x, y),
                radius=PLACE_STOP_RADIUS,
                group=key,
            )
        self.depot = self.stops["depot"]
        origin_lat, origin_lon = roads.document["origin"]
        self.gas_stations = []
        self.gas_station_areas = {}
        roads.gas_bays_by_edge.clear()
        gas_bays = []
        facility_source = json.loads(FUEL_STATIONS_FILE.read_text(encoding="utf-8"))
        fuel_nodes = {node for element in facility_source["elements"]
                      if element["type"] == "way" and element.get("tags", {}).get("amenity") == "fuel"
                      for node in element["nodes"]}
        map_source = json.loads(MAP_SOURCE_FILE.read_text(encoding="utf-8"))
        fuel_node_locations = {element["id"]: element for element in map_source["elements"]
                               if element["type"] == "node" and element["id"] in fuel_nodes}
        del map_source
        for element in facility_source["elements"]:
            tags = element.get("tags", {})
            if tags.get("amenity") != "fuel":
                continue
            location = (
                (element["lat"], element["lon"])
                if element["type"] == "node"
                else (element.get("center", {}).get("lat"), element.get("center", {}).get("lon"))
            )
            if location[0] is None or location[1] is None:
                continue
            lat, lon = location
            anchor = (
                (lon - origin_lon) * 111_320 * math.cos(math.radians(origin_lat)),
                (origin_lat - lat) * 111_320,
            )
            nearest = self.nearest_road_stop(anchor, GAS_STATION_STOP_RADIUS)
            if nearest is None:
                continue
            edge, road_point, _ = nearest
            dx, dy = anchor[0] - road_point[0], anchor[1] - road_point[1]
            length = math.hypot(dx, dy)
            if length < 1e-6:
                angle = roads.angle(edge) + math.pi / 2
                dx, dy = math.cos(angle), math.sin(angle)
            else:
                dx, dy = dx / length, dy / length
            start = (road_point[0] - dx * 2, road_point[1] - dy * 2)
            end = (anchor[0] + dx * 5, anchor[1] + dy * 5)
            polygon = [[start[0] - dy * 6, start[1] + dx * 6],
                       [end[0] - dy * 6, end[1] + dx * 6],
                       [end[0] + dy * 6, end[1] - dx * 6],
                       [start[0] + dy * 6, start[1] - dx * 6]]
            station_id = f"fuel-{element['id']}"
            forecourt_start = (anchor[0] - dx * 5, anchor[1] - dy * 5)
            areas = [[[forecourt_start[0] - dy * 6, forecourt_start[1] + dx * 6],
                      [end[0] - dy * 6, end[1] + dx * 6],
                      [end[0] + dy * 6, end[1] - dx * 6],
                      [forecourt_start[0] + dy * 6, forecourt_start[1] - dx * 6]]]
            if element["type"] == "way":
                node_ids = element["nodes"]
                if len(node_ids) >= 4 and node_ids[0] == node_ids[-1] and all(
                    node in fuel_node_locations for node in node_ids
                ):
                    areas.append([
                        [(fuel_node_locations[node]["lon"] - origin_lon) * 111_320 * math.cos(math.radians(origin_lat)),
                         (origin_lat - fuel_node_locations[node]["lat"]) * 111_320]
                        for node in node_ids[:-1]
                    ])
                else:
                    logger.warning("Gas station %s has no complete mapped footprint; using estimated forecourt", station_id)
            self.gas_station_areas[station_id] = areas
            edge_ids = [candidate.id for candidate in roads.outgoing.get(edge.a, [])
                        + roads.outgoing.get(edge.b, [])
                        if candidate.way == edge.way and {candidate.a, candidate.b} == {edge.a, edge.b}]
            bay = {"id": station_id, "edge": edge.id, "edges": edge_ids,
                   "polygon": polygon, "point": anchor, "start": road_point,
                   "heading": math.atan2(dy, dx), "radius": roads.radius(edge),
                   "distance": length, "height": terrain_height(roads.elevation, anchor)}
            gas_bays.append(bay)
            for edge_id in edge_ids:
                roads.gas_bays_by_edge.setdefault(edge_id, []).append(bay)
            stop = Stop(
                station_id,
                tags.get("name:en") or tags.get("brand:en") or tags.get("name")
                or tags.get("brand") or "Gas station",
                tags.get("name:zh") or tags.get("brand:zh") or "加油站",
                edge.id,
                anchor,
                anchor=anchor,
                group=station_id,
                fixed=True,
            )
            self.gas_stations.append(stop)
            self.stops[station_id] = stop
        roads.document["gas_bays"] = gas_bays
        gas_version = hashlib.sha256(json.dumps(gas_bays, sort_keys=True).encode()).hexdigest()[:12]
        suffix = f"-gas-forecourts-1-{gas_version}"
        if not roads.version.endswith(suffix):
            roads.version += suffix
        roads.document["version"] = roads.version
        for edge in self.street_edges:
            key = f"street-{edge.id}"
            self.stops[key] = Stop(
                key,
                edge.name,
                edge.zh,
                edge.id,
                self.midpoint(edge),
                self.road_popularity(edge),
                group=key,
            )
        self.street_stops = [
            s for s in self.stops.values()
            if s.id != "depot" and not s.id.startswith("fuel-")
        ]
        place_stops: list[Stop] = []
        place_destinations: list[Stop] = []
        for place in roads.places:
            location = tuple(place["point"])
            nearest = self.nearest_road_stop(location, PLACE_STOP_RADIUS)
            if nearest is None:
                continue
            edge, point, _ = nearest
            if any(
                s.name == f"Near {place['name']}" and math.dist(s.point, point) < 40
                for s in place_stops
            ):
                continue
            stop = Stop(
                place["id"],
                f"Near {place['name']}",
                f"{place['zh']}附近",
                edge.id,
                point,
                float(place["popularity"]),
                anchor=location,
                radius=PLACE_STOP_RADIUS,
                group=place["id"],
            )
            self.stops[stop.id] = stop
            place_stops.append(stop)
            entrances = place["parking_entrances"]
            parking_stop = None
            for index, entrance in enumerate(entrances):
                parking_location = tuple(entrance)
                nearest = self.nearest_road_stop(
                    parking_location, TAXI_STAND_STOP_RADIUS
                )
                if nearest is None:
                    continue
                parking_edge, parking_point, _ = nearest
                parking_stop = Stop(
                    f"{place['id']}:parking:{index}",
                    stop.name,
                    stop.zh,
                    parking_edge.id,
                    parking_point,
                    stop.popularity,
                    anchor=parking_location,
                    radius=TAXI_STAND_STOP_RADIUS,
                    group=place["id"],
                    fixed=True,
                )
                self.stops[parking_stop.id] = parking_stop
                break
            place_destinations.append(parking_stop or stop)
        if roads.places and not place_stops:
            logger.warning(
                "No named places are close enough to an eligible surface street"
            )
        taxi_stops = []
        self.taxi_bays = {bay["id"]: bay for bay in roads.taxi_bays}
        self.stand_layouts = {key: stand_layout(roads, self.sidewalks, bay)
                              for key, bay in self.taxi_bays.items()}
        stands = {stand["id"]: stand for stand in roads.taxi_stands}
        stands.update(self.taxi_bays)
        for taxi_stand in stands.values():
            location = tuple(taxi_stand["point"])
            if taxi_stand["id"] in self.taxi_bays:
                edge, point = roads.edges[taxi_stand["edge"]], location
            else:
                nearest = self.nearest_road_stop(location, TAXI_STAND_STOP_RADIUS)
                if nearest is None:
                    continue
                edge, point, _ = nearest
            stop = Stop(
                taxi_stand["id"],
                taxi_stand["name"],
                taxi_stand["zh"],
                edge.id,
                point,
                5.0,
                anchor=location,
                radius=TAXI_STAND_STOP_RADIUS,
                group=taxi_stand["id"],
                fixed=True,
            )
            self.stops[stop.id] = stop
            taxi_stops.append(stop)
        self.pickup_stops = [*self.street_stops, *place_stops, *taxi_stops]
        self.destination_stops = [*self.street_stops, *place_destinations]
        incident_exclusions = random.Random(29).sample(
            self.street_edges, min(96, len(self.street_edges))
        )
        self.incident_ways = sorted(
            {
                e.way
                for e in roads.edges.values()
                if e.kind == "residential"
                and e.name != "Local road"
                and e.way != roads.edges[self.depot.edge].way
                and all(stop_edge.way != e.way for stop_edge in incident_exclusions)
            }
        )

    def road_popularity(self, edge: Edge) -> float:
        return ROAD_POPULARITY.get(edge.kind, 1.0)

    def destination_description(self, stop: Stop, point: Point) -> tuple[str, str]:
        edge = self.roads.edges[stop.edge]
        road = edge
        nearby = road.name == "Local road"
        if nearby and self.named_road_edges:
            for radius in (100, 200, 400, 800, 1600):
                candidates = {
                    index for cell in spatial_keys((point,), radius)
                    for index in self.named_road_cells.get(cell, ())
                }
                nearest = min(
                    ((project(point, self.roads.nodes[candidate.a], self.roads.nodes[candidate.b])[1], index)
                     for index in candidates for candidate in (self.named_road_edges[index],)),
                    default=None,
                )
                if nearest and nearest[0] <= radius:
                    road = self.named_road_edges[nearest[1]]
                    break
            else:
                road = min(self.named_road_edges, key=lambda candidate:
                           project(point, self.roads.nodes[candidate.a], self.roads.nodes[candidate.b])[1])

        road_en = f"Near {road.name}" if nearby and road is not edge else road.name
        road_zh = f"{road.zh}附近" if nearby and road is not edge else road.zh
        names = [[], []]
        if not stop.id.startswith("street-"):
            names[0].append(stop.name)
            names[1].append(stop.zh)
        names[0].append(road_en)
        names[1].append(road_zh)
        lat, lon = self.roads.document["origin"]
        location = (lon + point[0] / (111_320 * math.cos(math.radians(lat))),
                    lat - point[1] / 111_320)
        for (left, top, right, bottom), polygon, properties in self.district_boundaries:
            if (left <= location[0] <= right and top <= location[1] <= bottom
                    and inside(location, polygon[0]) and not any(inside(location, ring) for ring in polygon[1:])):
                names[0].append(properties["NAME_EN"])
                names[1].append(properties["NAME_TC"])
                break
        return " · ".join(names[0]), " · ".join(names[1])

    def nearest_road_stop(
        self, location: Point, radius: float
    ) -> tuple[Edge, Point, float] | None:
        nearest = None
        candidates = {
            index
            for cell in spatial_keys((location,), radius)
            for index in self.street_edge_cells.get(cell, ())
        }
        for index in sorted(candidates):
            edge = self.street_edges[index]
            a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
            _, distance, fraction = project(location, a, b)
            margin = STOP_ENDPOINT_CLEARANCE / math.dist(a, b)
            fraction = max(margin, min(1 - margin, fraction))
            point = (a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction)
            distance = math.dist(location, point)
            if distance > radius or (nearest is not None and distance >= nearest[2]):
                continue
            if not self.flyover_clear(point):
                continue
            nearest = edge, point, distance
        return nearest

    def flyover_clear(self, point: Point) -> bool:
        cell = (math.floor(point[0] / 100), math.floor(point[1] / 100))
        return all(
            project(point, self.roads.nodes[edge.a], self.roads.nodes[edge.b])[1]
            >= FLYOVER_CLEARANCE
            for edge in self.flyover_grid.get(cell, [])
        ) and all(
            math.dist(point, restricted) >= MAPPED_STOP_CLEARANCE
            for restricted in self.no_stopping_cells.get(next(spatial_keys((point,))), ())
        )

    def randomized_stop_point(self, session: Session, stop: Stop) -> Point | None:
        if stop.fixed:
            return stop.point
        edge = self.roads.edges[stop.edge]
        a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
        length = math.dist(a, b)
        margin = STOP_ENDPOINT_CLEARANCE / length
        low, high = margin, 1 - margin
        if stop.anchor is not None:
            _, distance, fraction = project(stop.anchor, a, b)
            radius = stop.radius or 0
            if distance > radius:
                return None
            reach = math.sqrt(max(0, radius * radius - distance * distance)) / length
            low, high = max(low, fraction - reach), min(high, fraction + reach)
        if low > high:
            return None
        for _ in range(12):
            fraction = session.rng.uniform(low, high)
            point = (a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction)
            if self.flyover_clear(point):
                return point
        if self.flyover_clear(stop.point) and (
            stop.anchor is None
            or math.dist(stop.point, stop.anchor) <= (stop.radius or 0)
        ):
            return stop.point
        return None

    @staticmethod
    def weighted_stops(session: Session, stops: list[Stop]) -> Iterator[Stop]:
        remaining = list(stops)
        while remaining:
            index = session.rng.choices(
                range(len(remaining)),
                weights=[stop.popularity for stop in remaining],
                k=1,
            )[0]
            yield remaining.pop(index)

    def midpoint(self, edge: Edge) -> Point:
        a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
        return ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)

    def create(self) -> dict:
        now = time.monotonic()
        self.sessions = {
            key: value
            for key, value in self.sessions.items()
            if now - value.last_seen < 3600
        }
        if len(self.sessions) >= 200:
            raise RuleError("The prototype is busy. Please try again later.")
        edge = self.roads.edges[self.depot.edge]
        session = Session(
            uuid4().hex, self.depot.point, self.roads.angle(edge), edge.id, (edge.way,),
            closed=set(self.roads.permanent_closures),
        )
        session.taxi_queues = {key: TaxiQueue.create(bay) for key, bay in self.taxi_bays.items()}
        session.stand_queues = {key: StandQueue.create(layout, session.stand_rng)
                               for key, layout in self.stand_layouts.items()}
        rng = random.Random(17)
        ways = sorted(
            {
                e.way
                for e in self.roads.edges.values()
                if e.kind in {"primary", "secondary", "tertiary"}
            }
        )
        for way in rng.sample(ways, min(14, len(ways))):
            session.traffic[way] = 77 / (DRIVING["max_speed"] * 3.6)
        self.offer(session)
        session.next_offer = session.rng.uniform(120, 180)
        self.sync_citizens(session)
        session.next_citizen = CITIZEN_SPAWN_INTERVAL
        self.sessions[session.id] = session
        return self.snapshot(session)

    def offer(self, session: Session) -> None:
        order = self.make_order(session)
        session.offers.append(order)
        if session.phase == "available":
            self.display_order(session, session.offers[0], "available", "offer")

    def make_order(self, session: Session, pickup: Stop | None = None) -> Order:
        start_edge = self.roads.edges[session.edge]
        candidates = (
            [pickup] if pickup else self.weighted_stops(session, self.pickup_stops)
        )
        for origin in candidates:
            edge = self.roads.edges[origin.edge]
            origin_point = (
                origin.point
                if pickup or origin.group is None
                else self.randomized_stop_point(session, origin)
            )
            if origin_point is None:
                continue
            bay = self.taxi_bays.get(origin.id)
            customer_point = (None if pickup else tuple(bay["sign_point"]) if bay
                              else self.phone_customer_point(edge, origin_point))
            if not pickup and customer_point is None:
                continue
            start_route = self.roads.route(
                start_edge, edge, session.history, session.closed, session.traffic
            )
            if not start_route:
                continue
            if not pickup and len(start_route) == 1:
                taxi_fraction = project(
                    session.point, self.roads.nodes[edge.a], self.roads.nodes[edge.b]
                )[2]
                origin_fraction = project(
                    origin_point, self.roads.nodes[edge.a], self.roads.nodes[edge.b]
                )[2]
                if origin_fraction < taxi_fraction:
                    continue
            for destination in self.weighted_stops(session, self.destination_stops):
                if destination.id == origin.id or (
                    destination.group is not None and destination.group == origin.group
                ):
                    continue
                destination_point = (
                    self.randomized_stop_point(session, destination)
                    if destination.group is not None
                    else destination.point
                )
                if (
                    destination_point is None
                    or math.dist(destination_point, origin_point) < 60
                ):
                    continue
                route = self.roads.route(
                    edge,
                    self.roads.edges[destination.edge],
                    (edge.way,),
                    session.closed,
                    session.traffic,
                )
                if not route:
                    continue
                last = self.roads.edges[route[-1]]
                start = project(
                    origin_point, self.roads.nodes[edge.a], self.roads.nodes[edge.b]
                )[2]
                end = project(
                    destination_point,
                    self.roads.nodes[last.a],
                    self.roads.nodes[last.b],
                )[2]
                if len(route) == 1 and end < start:
                    continue
                start_length = math.dist(
                    self.roads.nodes[edge.a], self.roads.nodes[edge.b]
                )
                end_length = math.dist(
                    self.roads.nodes[last.a], self.roads.nodes[last.b]
                )
                if len(route) == 1:
                    distance = abs(end - start) * start_length
                else:
                    distance = (
                        (1 - start) * start_length
                        + end * end_length
                        + sum(
                            math.dist(
                                self.roads.nodes[self.roads.edges[key].a],
                                self.roads.nodes[self.roads.edges[key].b],
                            )
                            for key in route[1:-1]
                        )
                    )
                traits = PassengerTraits.generate(session.rng)
                destination_name, destination_zh = self.destination_description(destination, destination_point)
                return Order(
                    uuid4().hex,
                    origin.id,
                    destination.id,
                    generate_passenger(session.rng),
                    urban_meter(
                        max(0, distance - METER_BASE_DISTANCE)
                        / METER_INCREMENT_DISTANCE
                    )
                    + sum(traits.charges("phone").values()),
                    session.elapsed + session.rng.uniform(30, 180),
                    pickup_point=origin_point,
                    destination_point=destination_point,
                    customer_point=customer_point,
                    traits=traits,
                    destination_name=destination_name,
                    destination_zh=destination_zh,
                )
        raise NoReachableTrip(
            "No reachable passenger trip. Clear the closure or return to the depot."
        )

    def phone_customer_point(self, edge: Edge, pickup: Point) -> Point | None:
        a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
        for side, path in self.sidewalks.paths(edge):
            if side != 1:
                continue
            point = project(pickup, *path)[0]
            centre = project(point, a, b)[0]
            if math.dist(centre, pickup) < 1e-6 and self.flyover_clear(point):
                return point
        return None

    def display_order(
        self, session: Session, order: Order, phase: str, dialogue: str
    ) -> None:
        session.pickup, session.destination = order.pickup, order.destination
        session.destination_name, session.destination_zh = order.destination_name, order.destination_zh
        session.pickup_point, session.destination_point = (
            order.pickup_point,
            order.destination_point,
        )
        session.passenger, session.fare = order.passenger, order.fare
        session.traits, session.extra_fare = order.traits, order.extra_fare
        session.tip = 0
        session.phase, session.dialogue = phase, dialogue
        if phase == "pickup":
            session.route, session.route_key = order.route, order.route_key

    def activate_next(self, session: Session) -> None:
        session.order = session.queue.pop(0) if session.queue else None
        if session.order:
            self.display_order(session, session.order, "pickup", "accepted")
        else:
            session.phase, session.dialogue = "available", "offer"
            session.route_key = None
            if session.offers:
                self.display_order(session, session.offers[0], "available", "offer")

    def spawn_citizen(self, session: Session, candidates: list | None = None) -> Citizen | None:
        if candidates is None:
            candidates = self.sidewalks.nearby(session.point, CITIZEN_RADIUS)
        if not candidates:
            return None
        edge, side, path, low, high = session.rng.choices(
            candidates, weights=[high - low for _, _, _, low, high in candidates], k=1
        )[0]
        key = f"pedestrian-{edge.id}"
        if key not in self.stops:
            self.stops[key] = Stop(
                key, edge.name, edge.zh, edge.id, self.midpoint(edge)
            )
        citizen = Citizen(
            uuid4().hex,
            key,
            0.5,
            session.rng.choice([-1, 1]),
            generate_passenger(session.rng),
            session.elapsed + session.rng.uniform(80, 150),
            False,
            path=path,
            distance=session.rng.uniform(low, high),
            speed=session.rng.uniform(0.85, 1.35),
            side=side,
            traits=PassengerTraits.generate(session.rng),
            path_length=sum(math.dist(a, b) for a, b in zip(path, path[1:])),
        )
        session.citizens.append(citizen)
        location = path_pose(citizen.path, citizen.distance)
        link_index = self.walking.locate(edge.id, side, location)
        if link_index is not None:
            link = self.walking.links[link_index]
            citizen.walk_home = location
            citizen.walk_lane = random.Random(citizen.id).uniform(-1, 1)
            origin = link["a"] if citizen.direction > 0 else link["b"]
            points = self.walking.route(link_index, origin, citizen.walk_lane, self.sidewalks)
            self.set_walking_link(citizen, link_index, origin, points)
            citizen.distance = path_distance(points, location)
        return citizen

    def set_walking_link(self, citizen: Citizen, index: int, origin: int, points: tuple) -> None:
        link = self.walking.links[index]
        citizen.walk_link, citizen.walk_origin, citizen.walk_next = index, origin, None
        citizen.path, citizen.distance, citizen.direction = points, 0, 1
        citizen.path_length = sum(math.dist(a, b) for a, b in zip(points, points[1:]))
        citizen.waiting = citizen.retreating = False
        edge = self.roads.edges[link["edge"]]
        citizen.stop = f"pedestrian-{edge.id}"
        citizen.side = link["side"] or citizen.side
        if citizen.stop not in self.stops:
            self.stops[citizen.stop] = Stop(citizen.stop, edge.name, edge.zh, edge.id, self.midpoint(edge))

    def crossing_clear(self, session: Session, crossing: dict, speed: float) -> bool:
        duration = math.dist(*crossing["points"]) / speed
        if not pedestrian_green(crossing, session.elapsed, duration):
            return False
        vehicles = [
            {"point": session.point, "heading": session.heading, "edge": session.edge, "speed": abs(session.speed)},
            *({**pose, "speed": 1.5} for pose in self.taxi_queue_poses(session)),
        ]
        road = self.roads.edges[crossing["edge"]]
        crossing_height = self.roads.surface(road, tuple(crossing["point"]), 0)["height"]
        for vehicle in vehicles:
            point = tuple(vehicle["point"])
            if math.dist(point, crossing["point"]) > 120:
                continue
            edge = self.roads.edges[vehicle["edge"]]
            if abs(self.roads.surface(edge, point, vehicle["heading"])["height"] - crossing_height) > .35:
                continue
            if project(point, *crossing["points"])[1] < DRIVING["taxi_length"] / 2 + 1:
                return False
            if crossing["signalized"]:
                continue
            horizon = duration + 2
            end = (point[0] + math.cos(vehicle["heading"]) * vehicle["speed"] * horizon,
                   point[1] + math.sin(vehicle["heading"]) * vehicle["speed"] * horizon)
            if segment_distance(point, end, *crossing["points"]) < DRIVING["taxi_width"] / 2 + .5:
                return False
        return True

    def advance_walking(self, session: Session, citizen: Citizen, dt: float, catch_up: bool) -> None:
        if dt <= 0 or session.paused:
            return
        if citizen.hit:
            if session.elapsed < citizen.hit["until"]:
                citizen.waiting = True
                return
            if not citizen.retreating:
                dt = min(dt, session.elapsed - citizen.hit["until"])
            citizen.waiting = False
            citizen.retreating, citizen.direction = True, -1
        if catch_up:
            # shortcut: keep offscreen motion local; traverse fully only if remote routes affect gameplay.
            citizen.waiting, citizen.walk_next = False, None
            if citizen.hit or self.walking.links[citizen.walk_link]["kind"] == "crossing":
                citizen.distance = max(0, min(citizen.path_length,
                                             citizen.distance + citizen.direction * citizen.speed * dt))
            else:
                citizen.distance, citizen.direction = advance_walk(
                    citizen.distance, citizen.direction, citizen.speed * dt, citizen.path_length)
            return
        for _ in range(64):
            remaining = citizen.path_length - citizen.distance if citizen.direction > 0 else citizen.distance
            travel = min(remaining, citizen.speed * dt)
            citizen.distance += travel * citizen.direction
            dt -= travel / citizen.speed
            if remaining > travel + 1e-8:
                return
            link = self.walking.links[citizen.walk_link]
            node = (link["b"] if citizen.walk_origin == link["a"] else link["a"]) \
                if citizen.direction > 0 else citizen.walk_origin
            point = self.citizen_point(citizen)
            rng = random.Random(f"{citizen.id}:{citizen.walk_turns}")
            # Keep roaming inside the 400 m preload / 320 m fade buffer.
            options = [index for index in self.walking.adjacent[node]
                       if all(math.dist(point, citizen.walk_home) <= 70
                              for point in self.walking.links[index]["points"])]
            rng.shuffle(options)
            options.sort(key=lambda index: index == citizen.walk_link)
            if citizen.walk_next in options:
                options.remove(citizen.walk_next)
                options.insert(0, citizen.walk_next)
            selected = False
            for index in options:
                candidate = self.walking.links[index]
                lane = max(-1, min(1, citizen.walk_lane + rng.uniform(-.2, .2)))
                points = self.walking.route(index, node, lane, self.sidewalks, point)
                if points is None:
                    continue
                if candidate["kind"] == "crossing" and not self.crossing_clear(
                        session, self.walking.crossings[candidate["crossing"]], citizen.speed):
                    citizen.walk_next, citizen.waiting = index, True
                    return
                self.set_walking_link(citizen, index, node, points)
                citizen.walk_turns += 1
                citizen.walk_lane, citizen.hit = lane, None
                selected = True
                break
            if not selected:
                citizen.waiting = True
                return
            if dt <= 1e-8:
                return
        raise RuntimeError("Pedestrian walking network contains excessively short connected paths")

    def hit_crossing_citizens(self, session: Session, trail: list[Point], before: dict) -> None:
        total = sum(math.dist(a, b) for a, b in zip(trail, trail[1:]))
        if abs(session.speed) <= .5 or total <= .01:
            return
        candidates = dict(before)
        for citizen in session.citizens:
            if citizen.walk_link is not None and self.walking.links[citizen.walk_link]["kind"] == "crossing":
                candidates.setdefault(citizen.id, (citizen, self.citizen_point(citizen),
                                                   (citizen.walk_link, citizen.walk_origin, citizen.path)))
        half_length = max(0, (DRIVING["taxi_length"] - DRIVING["taxi_width"]) / 2)
        radius = DRIVING["taxi_width"] / 2 + .35
        for citizen, previous, navigation in candidates.values():
            if citizen.hit or citizen.walk_link is None:
                continue
            link = self.walking.links[navigation[0]]
            point = self.citizen_point(citizen)
            height = self.roads.surface(self.roads.edges[link["edge"]], point, 0)["height"]
            car_edge = self.roads.edges[session.edge]
            closest = project(point, self.roads.nodes[car_edge.a], self.roads.nodes[car_edge.b])[0]
            car_height = self.roads.surface(car_edge, closest, session.heading)["height"]
            if abs(height - car_height) > .35:
                continue
            cursor = 0.0
            for a, b in zip(trail, trail[1:]):
                length = math.dist(a, b)
                ux, uy = ((b[0] - a[0]) / length, (b[1] - a[1]) / length) if length else (
                    math.cos(session.heading), math.sin(session.heading))
                first = tuple(previous[i] + (point[i] - previous[i]) * cursor / total - a[i]
                              for i in (0, 1))
                cursor += length
                last = tuple(previous[i] + (point[i] - previous[i]) * cursor / total - b[i]
                             for i in (0, 1))
                if segment_distance(first, last, (-ux * half_length, -uy * half_length),
                                    (ux * half_length, uy * half_length)) < radius:
                    along = project((0, 0), first, last)[2] if first != last else 0
                    fraction = (cursor - length + along * length) / total
                    impact = tuple(previous[i] + (point[i] - previous[i]) * fraction for i in (0, 1))
                    self.set_walking_link(citizen, *navigation)
                    citizen.distance = path_distance(citizen.path, impact)
                    citizen.hailing = citizen.seeking_curb = citizen.returning_to_walk = False
                    citizen.resume_walk = citizen.hail_until = None
                    citizen.hit = {"at": session.elapsed, "until": session.elapsed + 3}
                    citizen.waiting = True
                    session.pedestrian_collision = True
                    break
        if session.pedestrian_collision:
            session.speed *= .6

    def curb_point(self, stop: Stop, fraction: float | None = None) -> Point:
        edge = self.roads.edges[stop.edge]
        a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
        if fraction is None:
            fraction = project(stop.point, a, b)[2]
        angle = self.roads.angle(edge)
        offset = DRIVING["widths"].get(edge.kind, 10) / 2 + 0.8
        return (
            a[0] + (b[0] - a[0]) * fraction - math.sin(angle) * offset,
            a[1] + (b[1] - a[1]) * fraction + math.cos(angle) * offset,
        )

    def citizen_point(self, citizen: Citizen) -> Point:
        if citizen.path:
            return path_pose(citizen.path, citizen.distance)
        return self.curb_point(self.stops[citizen.stop], citizen.fraction)

    def sync_citizens(self, session: Session) -> None:
        x, y = session.point
        radius = CITIZEN_PRELOAD_RADIUS
        size = CITIZEN_CELL_SIZE
        cells = set()
        for cx in range(math.floor((x - radius) / size), math.floor((x + radius) / size) + 1):
            for cy in range(math.floor((y - radius) / size), math.floor((y + radius) / size) + 1):
                dx = max(cx * size - x, 0, x - (cx + 1) * size)
                dy = max(cy * size - y, 0, y - (cy + 1) * size)
                cell = (cx, cy)
                if dx * dx + dy * dy <= radius * radius and cell in self.sidewalks.citizen_cells:
                    cells.add(cell)
        leaving = session.active_citizen_cells - cells
        for cell in leaving:
            session.citizen_cell_updated[cell] = session.elapsed
        if leaving:
            session.citizens = [c for c in session.citizens if c.cell not in leaving]
        for cell in sorted(cells - session.active_citizen_cells):
            candidates = [self.sidewalks.citizen_cells[cell]]
            popular = self.sidewalks.popular_citizen_cells.get(cell)
            if popular:
                candidates.append(popular)
            count = 9 if popular else 4 + sum(cell) % 2
            candidates = [candidates[index % len(candidates)] for index in range(count)]
            residents = session.citizen_cells.setdefault(cell, [None] * len(candidates))
            for index, paths in enumerate(candidates):
                citizen = residents[index]
                if citizen is None:
                    citizen = self.spawn_citizen(session, paths)
                    if citizen is None:
                        raise RuntimeError(f"No sidewalk path for citizen cell {cell}")
                    citizen.cell = cell
                    citizen.distance, citizen.direction = advance_walk(
                        citizen.distance, citizen.direction, citizen.speed * session.elapsed, citizen.path_length
                    )
                    residents[index] = citizen
                else:
                    elapsed = session.elapsed - session.citizen_cell_updated[cell]
                    self.advance_citizen(session, citizen, elapsed, catch_up=True)
                    session.citizens.append(citizen)
        session.active_citizen_cells = cells

    def advance_citizen(self, session: Session, citizen: Citizen, dt: float, catch_up: bool = False) -> None:
        now = session.elapsed
        start = now - dt
        if citizen.seeking_curb and citizen.path:
            length = citizen.path_length or sum(math.dist(a, b) for a, b in zip(citizen.path, citizen.path[1:]))
            travel_time = max(0, length - citizen.distance) / citizen.speed
            if travel_time > dt:
                citizen.distance += dt * citizen.speed
                return
            citizen.distance = length
            citizen.hailing, citizen.seeking_curb = True, False
            start += travel_time
            citizen.hail_until = (start if catch_up else now) + session.rng.uniform(*CITIZEN_HAIL_DURATION)
            if not catch_up:
                return
        if citizen.hailing:
            if citizen.hail_until is None:
                citizen.hail_until = now + session.rng.uniform(*CITIZEN_HAIL_DURATION)
            if now < citizen.hail_until:
                return
            start = max(start, citizen.hail_until)
            citizen.hailing = False
            citizen.next_hail = citizen.hail_until + CITIZEN_HAIL_COOLDOWN
            citizen.hail_until = None
            citizen.returning_to_walk = citizen.resume_walk is not None
            citizen.direction = -1
            if not catch_up:
                return
        dt = max(0, now - start)
        if citizen.path:
            length = citizen.path_length or sum(math.dist(a, b) for a, b in zip(citizen.path, citizen.path[1:]))
            if citizen.returning_to_walk:
                travel_time = citizen.distance / citizen.speed
                if travel_time > dt:
                    citizen.distance -= dt * citizen.speed
                    return
                dt -= travel_time
                if citizen.resume_walk is not None:
                    citizen.path, citizen.distance, citizen.direction = citizen.resume_walk
                    citizen.resume_walk = None
                    citizen.returning_to_walk = False
                    length = citizen.path_length = sum(
                        math.dist(a, b) for a, b in zip(citizen.path, citizen.path[1:])
                    )
                    if not catch_up:
                        return
            if citizen.walk_link is not None:
                self.advance_walking(session, citizen, dt, catch_up)
            else:
                citizen.distance, citizen.direction = advance_walk(
                    citizen.distance, citizen.direction, dt * citizen.speed, length
                )
        else:
            edge = self.roads.edges[self.stops[citizen.stop].edge]
            citizen.fraction += citizen.direction * dt * citizen.speed / edge.length
            if not 0.15 <= citizen.fraction <= 0.85:
                citizen.fraction = max(0.15, min(0.85, citizen.fraction))
                citizen.direction *= -1

    def advance_city(
        self, session: Session, dt: float, visible_citizens: list[str] | None = None
    ) -> None:
        self.advance_taxi_queues(session, dt)
        session.offers = [o for o in session.offers if o.expires > session.elapsed]
        expired = [
            o
            for o in session.queue
            if o.deadline is not None and o.deadline <= session.elapsed
        ]
        session.cancelled_orders += len(expired)
        session.queue = [o for o in session.queue if o not in expired]
        if (
            session.order
            and session.phase == "pickup"
            and session.order.deadline is not None
            and session.order.deadline <= session.elapsed
        ):
            session.cancelled_orders += 1
            self.activate_next(session)
        if session.elapsed >= session.next_offer:
            try:
                self.offer(session)
            except NoReachableTrip:
                logger.warning(
                    "Scheduled passenger offer deferred: no reachable trip from edge %s",
                    session.edge,
                )
            session.next_offer = session.elapsed + session.rng.uniform(45, 180)
        for citizen in session.citizens:
            self.advance_citizen(session, citizen, dt)
        if session.elapsed >= session.next_citizen:
            self.sync_citizens(session)
            session.next_citizen = session.elapsed + CITIZEN_SPAWN_INTERVAL
        pending_phone = (
            session.order is not None
            and session.order.source == "phone"
            and session.phase == "pickup"
        ) or any(o.source == "phone" for o in session.queue)
        if (
            not session.paused
            and not session.boarding
            and not pending_phone
            and session.phase not in {"onboard", "boarding"}
        ):
            visible = set(visible_citizens or ())
            for citizen in session.citizens:
                point = self.citizen_point(citizen)
                if (
                    citizen.id not in visible
                    or citizen.hailing
                    or citizen.seeking_curb
                    or citizen.returning_to_walk
                    or citizen.waiting
                    or citizen.hit
                    or (citizen.walk_link is not None
                        and self.walking.links[citizen.walk_link]["kind"] == "crossing")
                    or session.elapsed < citizen.next_hail
                    or math.dist(session.point, point) > CITIZEN_HAIL_DISTANCE
                ):
                    continue
                citizen.next_hail = session.elapsed + CITIZEN_HAIL_COOLDOWN
                hail_probability = (CITIZEN_TWO_LUGGAGE_HAIL_PROBABILITY
                                    if citizen.traits.luggage == 2 else CITIZEN_HAIL_PROBABILITY)
                if session.rng.random() >= hail_probability:
                    continue
                edge = self.roads.edges[self.stops[citizen.stop].edge]
                centre = project(
                    point, self.roads.nodes[edge.a], self.roads.nodes[edge.b]
                )[0]
                if not self.street_pickup_allowed(edge, centre):
                    continue
                angle = self.roads.angle(edge)
                offset = (edge.width or DRIVING["widths"].get(edge.kind, 10)) / 2 + 0.8
                curb = (
                    centre[0] - math.sin(angle) * offset * citizen.side,
                    centre[1] + math.cos(angle) * offset * citizen.side,
                )
                if not self.sidewalks.safe(point, curb):
                    continue
                citizen.resume_walk = (
                    citizen.path,
                    citizen.distance,
                    citizen.direction,
                )
                citizen.path = (point, curb)
                citizen.distance, citizen.direction, citizen.seeking_curb = 0, 1, True
                citizen.path_length = math.dist(point, curb)
        if session.boarding and session.elapsed >= session.boarding["ends"]:
            alighting = session.boarding.get("alighting")
            session.boarding = None
            if not alighting:
                session.phase, session.dialogue = "onboard", "pickup"
                session.route_key = None
                session.meter_distance = session.meter_units = 0
                session.extra_fare = session.order.extra_fare
                session.fare = urban_meter(0) + session.extra_fare
        if session.phase == "available" and session.offers:
            self.display_order(session, session.offers[0], "available", "offer")

    def street_pickup_allowed(self, edge: Edge, point: Point) -> bool:
        a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
        return (
            edge.way not in self.roads.no_stopping_ways
            and edge.layer == "0"
            and edge.bridge == "no"
            and edge.tunnel == "no"
            and edge.kind
            not in {
                "service",
                "motorway",
                "trunk",
                "motorway_link",
                "trunk_link",
                "primary_link",
                "secondary_link",
                "tertiary_link",
            }
            and math.dist(point, a) >= STOP_ENDPOINT_CLEARANCE
            and math.dist(point, b) >= STOP_ENDPOINT_CLEARANCE
            and self.flyover_clear(point)
        )

    def taxi_queue_target(self, session: Session, bay: dict) -> Point:
        queue = session.taxi_queues[bay["id"]]
        distance = (queue.taxis[-1]["distance"] + QUEUE_SPACING if queue.taxis
                    else QUEUE_SPACING if queue.departing else 0)
        return (bay["point"][0] - math.cos(bay["heading"]) * distance,
                bay["point"][1] - math.sin(bay["heading"]) * distance)

    def taxi_queue_front(self, session: Session, bay: dict) -> bool:
        queue = session.taxi_queues[bay["id"]]
        return (session.taxi_queue == bay["id"] and not queue.taxis and not queue.departing
                and abs(session.speed) <= .6 and point_in_bay(session.point, bay)
                and math.cos(session.heading - bay["heading"]) >= .85)

    def advance_taxi_queues(self, session: Session, dt: float) -> None:
        if session.paused:
            return
        if not hasattr(self, "taxi_bays"):
            return
        for bay in self.taxi_bays.values():
            session.taxi_queues.setdefault(bay["id"], TaxiQueue.create(bay))
        if session.taxi_queue:
            bay = self.taxi_bays[session.taxi_queue]
            if not point_in_bay(session.point, bay) or session.phase in {"onboard", "complete"}:
                session.taxi_queues[bay["id"]].player = False
                session.taxi_queue = None
        if session.taxi_queue is None and session.phase in {"available", "pickup"} and abs(session.speed) <= .6:
            for bay in self.taxi_bays.values():
                if (session.edge in bay["edges"] and point_in_bay(session.point, bay)
                        and math.cos(session.heading - bay["heading"]) >= .85
                        and math.dist(session.point, self.taxi_queue_target(session, bay)) <= 1.2):
                    session.taxi_queue = bay["id"]
                    session.taxi_queues[bay["id"]].player = True
                    break
        for bay in self.taxi_bays.values():
            queue = session.taxi_queues[bay["id"]]
            passengers = session.stand_queues[bay["id"]]
            steps = max(1, math.ceil(dt / .2))
            same_level = abs(self.roads.surface(self.roads.edges[session.edge], session.point, session.heading)["height"]
                             - self.roads.surface(self.roads.edges[bay["edge"]], session.point, session.heading)["height"]) <= .35
            player_point = session.point if same_level else None
            for step in range(1, steps + 1):
                now = session.elapsed if step == steps else session.elapsed - dt + dt * step / steps
                passengers.advance(dt / steps, now, session.stand_rng)
                departure_ready = bool(queue.boarding and now >= queue.boarding["ends"])
                if departure_ready:
                    queue.boarding = None
                elif (not queue.boarding and queue.taxis and not queue.departing
                      and queue.taxis[0]["distance"] <= .01 and now >= queue.next_departure
                      and passengers.ready):
                    group = passengers.take(now, session.stand_rng)
                    queue.boarding = {
                        **passengers.boarding(group, now),
                        "vehicle": {"x": bay["point"][0], "y": bay["point"][1],
                                    "heading": bay["heading"], "edge": bay["edge"]},
                    }
                queue.advance(bay, dt / steps, now, player_point, session.heading,
                              DRIVING["taxi_length"], DRIVING["taxi_width"], departure_ready)
            if not queue.player and not queue.taxis and not queue.departing:
                replacement = TaxiQueue.create(bay)
                if all(not taxi_overlap(session.point, session.heading, pose,
                                        DRIVING["taxi_length"], DRIVING["taxi_width"])
                       for pose in replacement.poses(bay)):
                    replacement.next_departure = session.elapsed + DEPARTURE_SECONDS
                    session.taxi_queues[bay["id"]] = replacement

    def taxi_queue_poses(self, session: Session) -> list[dict]:
        return [pose for key, queue in session.taxi_queues.items()
                for pose in queue.poses(self.taxi_bays[key])]

    def taxi_queue_clear(self, point: Point, heading: float, edge: Edge, taxis: list[dict]) -> bool:
        height = self.roads.surface(edge, point, heading)["height"]
        for taxi in taxis:
            if math.dist(point, taxi["point"]) > DRIVING["taxi_length"] + DRIVING["taxi_width"] + .3:
                continue
            if abs(height - self.roads.surface(self.roads.edges[taxi["edge"]], point, heading)["height"]) > .35:
                continue
            if taxi_overlap(point, heading, taxi, DRIVING["taxi_length"], DRIVING["taxi_width"]):
                return False
        return True

    def board_taxi_stand(self, session: Session) -> None:
        if session.paused or session.boarding or session.phase != "available" or session.taxi_queue is None:
            raise RuleError("Join the rear of a taxi stand queue before collecting its passenger.")
        bay = self.taxi_bays[session.taxi_queue]
        if not self.taxi_queue_front(session, bay):
            raise RuleError("Wait your turn and stop at the front of the taxi queue.")
        passengers = session.stand_queues[bay["id"]]
        if not passengers.ready:
            raise RuleError("Wait for a passenger group to reach the front of the stand.")
        stop = self.stops[bay["id"]]
        order = self.make_order(session, stop)
        estimate = order.fare - order.extra_fare
        group = passengers.take(session.elapsed, session.stand_rng)
        order.source = "street"
        order.members = group.members
        order.passenger, order.traits = group.members[0].passenger, group.members[0].traits
        order.customer_point = passengers.layout.path[0]
        order.fare = estimate + order.extra_fare
        session.order = order
        self.display_order(session, order, "boarding", "boarding")
        session.boarding = passengers.boarding(group, session.elapsed)

    def citizen_ready(self, session: Session, citizen: Citizen) -> bool:
        stop = self.stops[citizen.stop]
        point = self.citizen_point(citizen)
        edge = self.roads.edges[stop.edge]
        centre = project(point, self.roads.nodes[edge.a], self.roads.nodes[edge.b])[0]
        return (
            citizen.hailing
            and not self.roads.bay_at(session.point, self.roads.edges[session.edge])
            and self.street_pickup_allowed(edge, centre)
            and self.stop_valid(
                session, Stop(stop.id, stop.name, stop.zh, stop.edge, point)
            )
        )

    def open_door(self, session: Session, citizen_id: str) -> None:
        if (
            session.paused
            or session.boarding
            or session.phase in {"onboard", "boarding"}
        ):
            raise RuleError(
                "Resume and finish the current passenger trip before opening the door."
            )
        citizen = next((c for c in session.citizens if c.id == citizen_id), None)
        if citizen is None or not self.citizen_ready(session, citizen):
            raise RuleError(
                "Stop beside a hailing citizen on the same road before opening the door."
            )
        citizen_stop = self.stops[citizen.stop]
        edge = self.roads.edges[citizen_stop.edge]
        point = project(
            self.citizen_point(citizen),
            self.roads.nodes[edge.a],
            self.roads.nodes[edge.b],
        )[0]
        order = self.make_order(session, replace(citizen_stop, point=point))
        estimate = order.fare - order.extra_fare
        order.source, order.passenger = "street", citizen.passenger
        order.traits = citizen.traits
        order.fare = estimate + order.extra_fare
        if session.order and session.phase == "pickup":
            session.queue.insert(0, session.order)
        session.order = order
        self.display_order(session, order, "boarding", "boarding")
        session.boarding = {
            "point": self.citizen_point(citizen),
            "starts": session.elapsed,
            "ends": session.elapsed + 1.8,
            "traits": citizen.traits.data(),
        }
        session.citizens.remove(citizen)
        if citizen.cell is not None:
            residents = session.citizen_cells[citizen.cell]
            residents[residents.index(citizen)] = None

    def stop_valid(self, session: Session, stop: Stop) -> bool:
        current = self.roads.edges[session.edge]
        if stop.id.startswith("fuel-"):
            return (abs(session.speed) <= 0.6
                    and current.layer == "0" and current.bridge == "no"
                    and current.tunnel in {"no", "building_passage"}
                    and self.in_gas_station_area(session.point, stop))
        bay = self.roads.bay_at(session.point, current)
        pickup_bay = (
            self.taxi_bays.get(stop.id)
            if session.phase == "pickup" and session.order and session.order.source == "phone"
            else None
        )
        if pickup_bay:
            if not self.taxi_queue_clear(session.point, session.heading, current, self.taxi_queue_poses(session)):
                return False
        elif session.phase == "pickup":
            if stop.id in self.taxi_bays:
                return self.taxi_queue_front(session, self.taxi_bays[stop.id])
            if bay and not self.taxi_queue_front(session, bay):
                return False
        target = self.roads.edges[stop.edge]
        distance = math.dist(session.point, stop.point)
        if pickup_bay:
            polygon = pickup_bay["polygon"]
            distance = 0 if point_in_bay(session.point, pickup_bay) else min(
                project(session.point, a, b)[1]
                for a, b in zip(polygon, polygon[1:] + polygon[:1])
            )
        return (
            abs(session.speed) <= 0.6
            and distance <= 13
            and current.way == target.way
            and (current.layer, current.bridge, current.tunnel)
            == (target.layer, target.bridge, target.tunnel)
        )

    def nearest_gas_station(self, point: Point) -> Stop | None:
        return min(
            self.gas_stations,
            key=lambda stop: math.dist(point, stop.anchor or stop.point),
            default=None,
        )

    def nearby_gas_stations(self, session: Session) -> list[Stop]:
        return [
            stop for stop in self.gas_stations
            if math.dist(session.point, stop.point) <= 13 or self.in_gas_station_area(session.point, stop)
        ]

    def in_gas_station_area(self, point: Point, stop: Stop) -> bool:
        return any(inside(point, area) or any(
            project(point, a, b)[1] <= 1e-6 for a, b in zip(area, area[1:] + area[:1]) if a != b
        ) for area in self.gas_station_areas[stop.id])

    @staticmethod
    def has_passenger(session: Session) -> bool:
        return session.phase in {"boarding", "onboard"} or bool(session.boarding)

    def garage_valid(self, session: Session) -> bool:
        return self.stop_valid(session, self.depot) or (
            not self.has_passenger(session)
            and any(self.stop_valid(session, stop) for stop in self.nearby_gas_stations(session))
        )

    def target(self, session: Session) -> Stop | None:
        if session.phase == "pickup":
            stop = self.stops[session.pickup]
            return (
                replace(stop, point=session.pickup_point)
                if session.pickup_point is not None
                else stop
            )
        if session.phase == "onboard":
            stop = self.stops[session.destination]
            return (
                replace(stop, point=session.destination_point)
                if session.destination_point is not None
                else stop
            )
        return None

    def update_position(self, session: Session, payload: dict) -> bool:
        point = (float(payload["x"]), float(payload["y"]))
        speed, heading = float(payload["speed"]), float(payload["heading"])
        elapsed = float(payload["dt"])
        old = session.point
        distance = math.dist(old, point)
        if not all(math.isfinite(v) for v in (*point, speed, heading, elapsed)):
            raise RuleError("Movement must contain finite numbers.")
        left, top, right, bottom = self.roads.bounds
        if not (left <= point[0] <= right and top <= point[1] <= bottom):
            raise RuleError("Outside the playable district. Use Return to road.")
        maximum_speed = (
            DRIVING["max_speed"] + upgrade_level(session.upgrades, "engine") * (5 / 3.6)
        )
        if not -4 <= speed <= maximum_speed or not 0 <= elapsed <= 4:
            raise RuleError("Invalid speed or movement interval.")
        if session.paused and (distance > 0.5 or elapsed > 0.01):
            raise RuleError("Resume the game before driving.")
        if session.boarding and (distance > 0.01 or abs(speed) > 0.01):
            raise RuleError("Wait for the passenger to finish boarding before driving.")
        if distance > elapsed * maximum_speed + 6:
            raise RuleError("Movement jumped too far. Pause and return to the road.")
        previous = self.roads.edges[session.edge]
        surface_speed_budget = self.roads.speed_limit(
            previous, old, session.heading, maximum_speed
        )
        escaping_closure = closure_token(previous, session.closed)
        history = session.history
        warning = session.warning
        cursor = old
        total_distance = 0.0
        trail = [
            *payload.get("trail", []),
            {"x": point[0], "y": point[1], "heading": heading},
        ]
        queue_taxis = self.taxi_queue_poses(session)
        queue_clear_cache = {}
        corridor_cache = {}
        taxi_collision = False
        session.pedestrian_collision = False
        accepted_trail = [old]
        confirmed_heading = session.heading
        for trail_index, sample in enumerate(trail):
            destination = (float(sample["x"]), float(sample["y"]))
            sample_heading = float(sample["heading"])
            if not all(math.isfinite(v) for v in (*destination, sample_heading)):
                raise RuleError("Movement must contain finite numbers.")
            segment = math.dist(cursor, destination)
            total_distance += segment
            if total_distance > elapsed * maximum_speed + 6:
                raise RuleError(
                    "Movement jumped too far. Pause and return to the road."
                )
            steps = max(1, math.ceil(segment / 0.4))
            origin = cursor
            sample_cursor = cursor
            for i in range(1, steps + 1):
                sample_point = (
                    origin[0] + (destination[0] - origin[0]) * i / steps,
                    origin[1] + (destination[1] - origin[1]) * i / steps,
                )
                queue_key = (
                    round(sample_point[0], 2), round(sample_point[1], 2),
                    round(sample_heading, 3),
                )
                queue_clear = queue_clear_cache.get(queue_key)
                if queue_clear is None:
                    queue_clear = self.taxi_queue_clear(
                        sample_point, sample_heading, previous, queue_taxis
                    )
                    queue_clear_cache[queue_key] = queue_clear
                if (segment > 1e-8 or abs(sample_heading - session.heading) > 1e-8) and not queue_clear:
                    total_distance -= math.dist(sample_cursor, destination)
                    point, heading, speed = sample_cursor, confirmed_heading, 0
                    taxi_collision = True
                    break
                corridor_key = (
                    round(sample_point[0], 2), round(sample_point[1], 2),
                    round(sample_heading, 3), previous.id,
                    session.selected_exit, session.selected_junction,
                )
                match = corridor_cache.get(corridor_key)
                if match is None:
                    match = self.roads.corridor_match(
                        sample_point,
                        sample_heading,
                        previous,
                        session.selected_exit,
                        session.selected_junction,
                        check_body=segment > 1e-8,
                        allowance=(
                            self.roads.penetration(sample_cursor, sample_heading, previous)
                            if segment > 1e-8
                            else 0
                        ),
                        closed=session.closed - {escaping_closure},
                    )
                    corridor_cache[corridor_key] = match
                if match is None:
                    physical = self.roads.corridor_match(
                        sample_point,
                        sample_heading,
                        previous,
                        session.selected_exit,
                        session.selected_junction,
                        check_body=False,
                    )
                    if physical and closure_token(physical.edge, session.closed) is not None:
                        raise RuleError(
                            "Road closed. Reverse or steer onto another road."
                        )
                    raise MovementBoundaryError(
                        sample_point, sample_heading, previous.id, trail_index
                    )
                surface_speed_budget = max(
                    surface_speed_budget,
                    self.roads.speed_limit(
                        match.edge, sample_point, sample_heading, maximum_speed
                    ),
                )
                if escaping_closure not in (match.edge.way, segment_key(match.edge)):
                    escaping_closure = None
                if match.edge.id != previous.id:
                    if previous.b == match.edge.a and previous.a != match.edge.b:
                        warning = (
                            ""
                            if self.roads.legal(previous, match.edge, history)
                            else "restricted"
                        )
                    history = self.roads.history(history, match.edge.way)
                    previous = match.edge
                sample_cursor = sample_point
                confirmed_heading = sample_heading
            if taxi_collision:
                accepted_trail.append(point)
                break
            cursor = destination
            accepted_trail.append(cursor)
        if session.paused and total_distance > 0.01:
            raise RuleError("Resume the game before driving.")
        if session.fuel <= 0 and (
            abs(speed) > abs(session.speed) + 1e-6
            or speed * session.speed < 0
            or total_distance > abs(session.speed) * elapsed + 0.01
        ):
            raise RuleError("Out of fuel. Let the taxi stop before calling recovery.")
        if total_distance > elapsed * surface_speed_budget + 6:
            raise RuleError("Movement exceeds the road's slope speed limit.")
        if speed > self.roads.speed_limit(previous, point, heading, maximum_speed) + 1e-6:
            raise RuleError("Speed exceeds this road's slope limit.")
        session.edge, session.history, session.warning = previous.id, history, warning
        if session.selected_junction:
            node = self.roads.nodes[session.selected_junction]
            if previous.id == session.selected_exit or math.dist(point, node) > 61.5:
                session.selected_exit = session.selected_junction = None
        session.point, session.speed, session.heading = point, speed, heading
        session.elapsed += elapsed
        if session.phase == "onboard":
            before = max(0, session.meter_distance - METER_BASE_DISTANCE)
            session.meter_distance += total_distance
            distance_units = (
                max(0, session.meter_distance - METER_BASE_DISTANCE) - before
            ) / METER_INCREMENT_DISTANCE
            waiting_units = (
                elapsed / METER_WAIT_SECONDS
                if elapsed > 0
                and total_distance / elapsed
                < METER_INCREMENT_DISTANCE / METER_WAIT_SECONDS
                else 0
            )
            session.meter_units += max(distance_units, waiting_units)
            session.fare = urban_meter(session.meter_units) + session.extra_fare
        efficiency = (1, 0.85, 0.75, 0.65)[upgrade_level(session.upgrades, "efficiency")]
        session.fuel = max(0, session.fuel - total_distance * 0.006 * efficiency)
        if session.fuel <= 0 and session.phase == "onboard" and abs(session.speed) <= 0.01:
            session.money = round(session.money - 100, 1)
            offset = self.roads.radius(previous) + 0.8
            session.boarding = {
                "point": (
                    point[0] + math.sin(heading) * offset,
                    point[1] - math.cos(heading) * offset,
                ),
                "starts": session.elapsed,
                "ends": session.elapsed + 1.8,
                "alighting": True,
                "traits": session.traits.data(),
            }
            self.activate_next(session)
        if session.elapsed // 100 > session.incident and self.incident_ways:
            session.incident = int(session.elapsed // 100)
            occupied = self.roads.edges[session.edge].way
            choices = [w for w in self.incident_ways if w != occupied]
            if choices:
                session.closed = self.roads.permanent_closures | {choices[(session.incident - 1) % len(choices)]}
                session.route_key = None
                session.dialogue = "traffic"
        crossing_positions = {
            citizen.id: (citizen, self.citizen_point(citizen),
                         (citizen.walk_link, citizen.walk_origin, citizen.path))
            for citizen in session.citizens
            if citizen.walk_link is not None
            and self.walking.links[citizen.walk_link]["kind"] == "crossing"
        }
        self.advance_city(session, elapsed, payload.get("visible_citizens"))
        self.hit_crossing_citizens(session, accepted_trail, crossing_positions)
        return taxi_collision

    def command(self, session_id: str, seq: int, action: str, payload: dict) -> dict:
        session = self.sessions.get(session_id)
        if session is None:
            raise RuleError("Session expired or server restarted. Start a new shift.")
        if time.monotonic() - session.last_seen > 3600:
            del self.sessions[session_id]
            raise RuleError("Session expired or server restarted. Start a new shift.")
        if seq == session.seq and session.last_response is not None:
            if session.last_request != (action, payload):
                raise RuleError(
                    "A sequence number cannot be reused for a different command."
                )
            return session.last_response
        if seq != session.seq + 1:
            raise RuleError("Commands are out of sequence. Restart the shift.")
        session.last_seen = time.monotonic()
        command_error = None
        taxi_collision = False
        if action == "move":
            taxi_collision = self.update_position(session, payload)
        elif action == "pause":
            session.paused = bool(payload["paused"])
            if session.fuel > 0 and not payload.get("preserve_speed", False):
                session.speed = 0
        elif action == "accept":
            if session.phase in {"pickup", "boarding"} or session.queue:
                raise RuleError("Only one pending phone order is allowed.")
            order_id = payload.get("order")
            order = next(
                (
                    o
                    for o in session.offers
                    if (order_id is None or o.id == order_id)
                    and o.expires > session.elapsed
                ),
                None,
            )
            if order is None:
                raise RuleError("This order is no longer available.")
            pickup_edge = self.stops[order.pickup].edge
            reachable = self.plan(session, pickup_edge, order)
            if not reachable:
                command_error = "pickup_unreachable"
            else:
                order.deadline = session.elapsed + session.rng.uniform(120, 300)
                session.offers.remove(order)
                if session.phase == "onboard":
                    session.queue.append(order)
                else:
                    session.order = order
                    self.display_order(session, order, "pickup", "accepted")
        elif action == "door":
            if session.fuel <= 0:
                raise RuleError("Out of fuel. Call recovery before picking up a passenger.")
            try:
                self.open_door(session, payload["citizen"])
            except NoReachableTrip:
                command_error = "trip_unreachable"
        elif action == "service":
            if session.fuel <= 0:
                raise RuleError("Out of fuel. Let the taxi stop first.")
            if session.boarding and session.boarding.get("alighting"):
                raise RuleError("Wait for the passenger to finish getting out.")
            target = self.target(session)
            if target is None and session.phase == "available" and (
                session.taxi_queue or self.roads.bay_at(session.point, self.roads.edges[session.edge])
            ):
                try:
                    self.board_taxi_stand(session)
                except NoReachableTrip:
                    command_error = "trip_unreachable"
            elif target is None or not self.stop_valid(session, target):
                if target and session.phase == "pickup" and target.id in self.taxi_bays:
                    raise RuleError("Stop safely within 13 metres of the taxi stand for pickup.")
                raise RuleError(
                    "Stop at the marked roadside point before picking up or dropping off."
                )
            elif session.phase == "pickup":
                session.phase = session.dialogue = "boarding"
                session.boarding = {
                    "point": session.order.customer_point,
                    "starts": session.elapsed,
                    "ends": session.elapsed + 1.8,
                    "traits": session.traits.data(),
                }
            elif session.phase == "onboard":
                station = self.nearest_gas_station(session.point)
                return_route = self.roads.route(
                    self.roads.edges[session.edge], self.roads.edges[station.edge],
                    session.history, session.closed, session.traffic,
                ) if station else None
                if not return_route:
                    session.warning = "returnUnreachable"
                elif session.warning == "returnUnreachable":
                    session.warning = ""
                session.speed = 0
                session.tip = round(
                    session.fare * upgrade_level(session.upgrades, "tips") * 0.03,
                    1,
                )
                session.money = round(session.money + session.fare + session.tip, 1)
                session.trips += 1
                session.phase = "complete"
                session.dialogue = "arrival"
                offset = self.roads.radius(self.roads.edges[session.edge]) + 0.8
                session.boarding = {
                    "point": (
                        session.point[0] + math.sin(session.heading) * offset,
                        session.point[1] - math.cos(session.heading) * offset,
                    ),
                    "starts": session.elapsed,
                    "ends": session.elapsed + BOARDING_SECONDS
                    + GROUP_MEMBER_DELAY * max(0, len(session.order.members) - 1),
                    "alighting": True,
                    "traits": session.traits.data(),
                }
                if session.order.members:
                    session.boarding["members"] = [member.data() for member in session.order.members]
            session.route_key = None
        elif action == "next":
            if session.fuel <= 0 and session.phase == "onboard":
                raise RuleError("Out of fuel. Let the taxi stop first.")
            if session.phase not in {"complete", "pickup", "onboard"}:
                raise RuleError("Finish or cancel the current order first.")
            self.activate_next(session)
        elif action == "recover":
            if session.boarding:
                raise RuleError(
                    "Wait for the passenger to finish boarding before calling recovery."
                )
            if (session.fuel <= 0 and abs(session.speed) > 0.01) or (
                not session.paused and abs(session.speed) > 0.6
            ):
                raise RuleError("Stop before calling recovery.")
            if session.fuel <= 0 and session.phase == "onboard":
                raise RuleError("Out of fuel. Let the passenger leave first.")
            station = self.nearest_gas_station(session.point)
            if station is None:
                raise RuleError("No gas station is available for recovery.")
            edge = self.roads.edges[station.edge]
            session.point = station.point
            if session.taxi_queue:
                session.taxi_queues[session.taxi_queue].player = False
                session.taxi_queue = None
            self.sync_citizens(session)
            session.edge, session.heading = edge.id, self.roads.angle(edge)
            session.history = (edge.way,)
            session.speed, session.paused = 0, True
            session.money = min(session.money, max(0, session.money - 20))
            session.selected_exit = session.selected_junction = None
            session.warning = ""
            session.route_key = None
            session.dialogue = "recovery"
        elif action == "refuel":
            if not self.garage_valid(session):
                if self.has_passenger(session) and any(
                    self.stop_valid(session, stop) for stop in self.nearby_gas_stations(session)
                ):
                    raise RuleError("Cannot refuel while a passenger is in the taxi.")
                raise RuleError("Stop at a gas station or the taxi rest stop to refuel.")
            cost = math.ceil((100 - session.fuel) * 0.5)
            if session.money < cost:
                raise RuleError("Not enough earnings to fill the tank.")
            session.money -= cost
            session.fuel = 100
            session.dialogue = "refuel"
        elif action == "upgrade":
            kind = payload["kind"]
            if kind not in UPGRADE_COSTS:
                raise RuleError("Unknown upgrade.")
            if not self.garage_valid(session):
                if self.has_passenger(session) and any(
                    self.stop_valid(session, stop) for stop in self.nearby_gas_stations(session)
                ):
                    raise RuleError("Cannot install upgrades while a passenger is in the taxi.")
                raise RuleError("Stop at a gas station or the taxi rest stop to install upgrades.")
            level = upgrade_level(session.upgrades, kind)
            if level >= 3:
                raise RuleError("Upgrade already at maximum tier.")
            price = UPGRADE_COSTS[kind][level]
            if session.money < price:
                raise RuleError("Not enough earnings for this upgrade tier.")
            session.money -= price
            session.upgrades.append(f"{kind}-{level + 1}")
            session.dialogue = "upgrade"
        elif action == "select_road":
            self.select_road(session, payload["incoming"], payload["exit"])
        else:
            raise RuleError("Unknown game action.")
        session.seq = seq
        session.last_request = (action, payload.copy())
        result = self.snapshot(session)
        if command_error:
            result["command_error"] = command_error
        if taxi_collision:
            result["taxi_collision"] = True
        session.last_response = result
        return result

    def select_road(self, session: Session, incoming_id: str, exit_id: str) -> None:
        incoming = self.roads.edges.get(incoming_id)
        if incoming is None or incoming.id != session.edge:
            raise RuleError("The intersection no longer matches your road.")
        match = self.roads.corridor_match(
            session.point, session.heading, incoming, check_body=False
        )
        _, _, fraction = project(
            session.point, self.roads.nodes[incoming.a], self.roads.nodes[incoming.b]
        )
        if (
            not session.paused
            or not match
            or (1 - fraction) * incoming.length > min(60, incoming.length * 0.8) + 1.5
            or math.cos(session.heading - self.roads.angle(incoming)) <= 0.35
            or not self.roads.junction_choice(incoming, session.closed)
        ):
            raise RuleError("Stop on the approach before choosing a turn.")
        options = self.roads.branches(incoming, session.closed)
        if len(options) < 2:
            raise RuleError("There is no junction choice on this approach.")
        chosen = next((e for e in options if e.id == exit_id), None)
        if chosen is None:
            raise RuleError("That exit is disconnected or closed.")
        session.selected_exit, session.selected_junction = chosen.id, incoming.b
        session.paused = False
        session.dialogue = "selected"

    def plan(
        self, session: Session, target_edge: str, order: Order | None = None
    ) -> list[str] | None:
        cache = order if order is not None else session
        edge = self.roads.edges[session.edge]
        key = (edge.id, target_edge, tuple(sorted_closures(session.closed)),
               tuple(sorted(session.traffic.items())), session.history)
        if cache.route_key == key:
            return cache.route
        previous, route = cache.route_key, cache.route
        if previous and previous[1:3] == key[1:3] and route and edge.id in route:
            # Still following the plan: keep the remaining legs instead of re-searching.
            route = route[route.index(edge.id) :]
        else:
            route = self.roads.route(
                edge,
                self.roads.edges[target_edge],
                session.history,
                session.closed,
                session.traffic,
            )
        cache.route, cache.route_key = route, key
        return route

    def snapshot(self, session: Session) -> dict:
        edge = self.roads.edges[session.edge]
        wrongway = edge.oneway and (edge.wrongway != (session.speed < -0.05))
        warning = ("wrongway" if wrongway and session.warning != "returnUnreachable"
                   else session.warning)
        target = self.target(session)
        no_route = False
        if target:
            self.plan(session, target.edge)
            no_route = session.route is None
        else:
            session.route = None
        options = []
        if len(self.roads.neighbors.get(edge.b, ())) >= 3:
            for nxt in self.roads.branches(edge, session.closed):
                delta = math.atan2(
                    math.sin(self.roads.angle(nxt) - self.roads.angle(edge)),
                    math.cos(self.roads.angle(nxt) - self.roads.angle(edge)),
                )
                options.append(
                    {
                        "edge": nxt.id,
                        "name": nxt.name,
                        "zh": nxt.zh,
                        "angle": delta,
                        "restricted": not self.roads.legal(edge, nxt, session.history),
                    }
                )

        def order_data(order: Order) -> dict:
            return {
                "id": order.id,
                "pickup": order.pickup,
                "destination": order.destination,
                "destination_name": order.destination_name,
                "destination_zh": order.destination_zh,
                "pickup_point": order.pickup_point,
                "destination_point": order.destination_point,
                "passenger": order.passenger.copy(),
                "fare": order.fare,
                "extra_fare": order.extra_fare,
                "traits": order.traits.data(),
                "fare_breakdown": order.charges,
                "passengers": [member.data() for member in order.members],
                "source": order.source,
                "pickup_route": self.plan(session, self.stops[order.pickup].edge, order),
                "distance": round(
                    math.dist(
                        session.point,
                        order.pickup_point or self.stops[order.pickup].point,
                    )
                ),
            }

        accepted = (
            [session.order] if session.order and session.phase == "pickup" else []
        ) + session.queue
        bay = self.taxi_bays.get(session.taxi_queue)
        queue = session.taxi_queues[bay["id"]] if bay else None
        queue_front = bool(bay and self.taxi_queue_front(session, bay))
        nearby_stations = self.nearby_gas_stations(session)
        return {
            "id": session.id,
            "version": self.roads.version,
            "seq": session.seq,
            "x": session.point[0],
            "y": session.point[1],
            "heading": session.heading,
            "speed": session.speed,
            "edge": session.edge,
            "paused": session.paused,
            "elapsed": session.elapsed,
            "fuel": session.fuel,
            "money": session.money,
            "trips": session.trips,
            "upgrades": session.upgrades[:],
            "tip": session.tip,
            "phase": session.phase,
            "fare": session.fare,
            "extra_fare": session.extra_fare,
            "traits": session.traits.data(),
            "fare_breakdown": (
                session.order.charges if session.order else {}
            ),
            "passengers": [member.data() for member in session.order.members] if session.order else [],
            "meter": (
                urban_meter(session.meter_units)
                if session.phase in {"onboard", "complete"}
                else None
            ),
            "pickup": session.pickup,
            "destination": (
                ""
                if session.phase == "boarding"
                and session.order
                and session.order.source == "street"
                else session.destination
            ),
            "pickup_point": session.pickup_point,
            "destination_point": (
                None
                if session.phase == "boarding"
                and session.order
                and session.order.source == "street"
                else session.destination_point
            ),
            "destination_name": (
                "" if session.phase == "boarding" and session.order and session.order.source == "street"
                else session.destination_name
            ),
            "destination_zh": (
                "" if session.phase == "boarding" and session.order and session.order.source == "street"
                else session.destination_zh
            ),
            "customer": (
                session.order.customer_point
                if session.phase == "pickup" and session.order
                else None
            ),
            "passenger": session.passenger.copy(),
            "dialogue": session.dialogue,
            "route": session.route,
            "no_route": no_route,
            "warning": warning,
            "options": options,
            "junction": edge.b if options else None,
            "stacked_choice": self.roads.stacked_choice(edge, session.closed),
            "junction_choice": self.roads.junction_choice(edge, session.closed),
            "closed": sorted_closures(session.closed),
            "traffic": session.traffic,
            "selected_exit": session.selected_exit,
            "selected_junction": session.selected_junction,
            "service_ready": bool(target and self.stop_valid(session, target))
            or (session.phase == "available" and queue_front and session.stand_queues[bay["id"]].ready),
            "garage_ready": self.garage_valid(session),
            "depot_ready": self.stop_valid(session, self.depot),
            "gas_station_area": bool(nearby_stations),
            "gas_station_ready": any(self.stop_valid(session, stop) for stop in nearby_stations),
            "offers": [order_data(o) for o in session.offers],
            "accepted_orders": [order_data(o) for o in accepted],
            "can_accept": session.phase not in {"pickup", "boarding"}
            and not session.queue,
            "active_order": session.order.id if session.order else None,
            "order_source": session.order.source if session.order else None,
            "boarding": session.boarding.copy() if session.boarding else None,
            "cancelled_orders": session.cancelled_orders,
            "taxi_queue": {
                "bay": bay["id"], "name": bay["name"], "zh": bay["zh"],
                "position": len(queue.taxis) + bool(queue.departing) + 1, "capacity": bay["capacity"],
                "front": queue_front and session.phase in {"available", "pickup"},
                "target": self.taxi_queue_target(session, bay),
                "waiting_groups": len(session.stand_queues[bay["id"]].groups),
                "passenger_capacity": session.stand_queues[bay["id"]].layout.capacity,
            } if bay and queue else None,
            "taxi_queue_taxis": self.taxi_queue_poses(session),
            "taxi_queue_at": session.elapsed,
            "stand_passengers": [
                person for key, passengers in session.stand_queues.items()
                for person in passengers.people(self.taxi_bays[key], session.point, CITIZEN_PRELOAD_RADIUS)
            ],
            "stand_boardings": [
                queue.boarding for key, queue in session.taxi_queues.items()
                if queue.boarding and math.dist(self.taxi_bays[key]["point"], session.point) <= CITIZEN_PRELOAD_RADIUS
            ],
            "pedestrian_collision": session.pedestrian_collision,
            "pedestrian_crossings": [
                crossing for crossing in self.walking.crossings
                if math.dist(crossing["point"], session.point) <= CITIZEN_PRELOAD_RADIUS
            ],
            "citizens": [
                {
                    "id": c.id,
                    "point": self.citizen_point(c),
                    "edge": self.stops[c.stop].edge,
                    "hailing": c.hailing,
                    "hit": c.hit,
                    "crossing": c.walk_link is not None
                    and self.walking.links[c.walk_link]["kind"] == "crossing",
                    "passenger": {
                        key: c.passenger[key]
                        for key in ("name", "zh", "role", "role_zh")
                    },
                    "traits": c.traits.data(),
                    "motion": (
                        {
                            "points": c.path,
                            "distance": c.distance,
                            "direction": c.direction,
                            "speed": 0 if c.hailing or c.waiting else c.speed,
                            "clamped": c.walk_link is not None,
                            "seeking_curb": c.seeking_curb,
                            "returning_to_walk": c.returning_to_walk,
                        }
                        if c.path
                        else None
                    ),
                    "ready": session.phase not in {"onboard", "boarding"}
                    and not session.boarding
                    and self.citizen_ready(session, c),
                }
                for c in session.citizens
            ],
            "citizens_at": session.elapsed,
            "citizen_hailing_distance": CITIZEN_HAIL_DISTANCE,
        }
