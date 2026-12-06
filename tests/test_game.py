import json
import itertools
import math
from pathlib import Path
import tempfile
import unittest
from dataclasses import replace
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import app, game as api_game
from game import Game, RuleError
from roads import DRIVING, RoadMap

ROOT = Path(__file__).resolve().parents[1]


class RoadTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        nodes = {"a": [0, 0], "b": [40, 0], "c": [80, 0], "d": [80, 40], "e": [120, 0], "f": [40, 40]}
        edges = []
        for key, start, end, way in [("ab", "a", "b", 1), ("bc", "b", "c", 2), ("cd", "c", "d", 3), ("ce", "c", "e", 4), ("bf", "b", "f", 5)]:
            edges.append(dict(id=key, a=start, b=end, way=way, length=40, name=key, zh=key, kind="residential", oneway=True, layer="0", bridge="no", tunnel="no"))
        self.data = dict(version="test", bounds=[-10, -10, 200, 200], nodes=nodes, edges=edges, restrictions=[])

    def road_map(self):
        path = Path(self.directory.name) / "map.json"
        path.write_text(json.dumps(self.data), encoding="utf-8")
        return RoadMap(path)

    def test_node_restriction_and_closure(self):
        self.data["restrictions"] = [{"from": 1, "to": 5, "via": "b", "via_ways": [], "rule": "no_right_turn"}]
        r = self.road_map()
        self.assertIsNone(r.route(r.edges["ab"], r.edges["bf"], (1,), set(), {}))
        self.assertEqual(r.route(r.edges["ab"], r.edges["cd"], (1,), set(), {}), ["ab", "bc", "cd"])
        self.assertIsNone(r.route(r.edges["ab"], r.edges["cd"], (1,), {2}, {}))

    def test_via_way_no_turn(self):
        self.data["restrictions"] = [{"from": 1, "to": 3, "via": None, "via_ways": [2], "rule": "no_right_turn"}]
        r = self.road_map()
        self.assertIsNone(r.route(r.edges["ab"], r.edges["cd"], (1,), set(), {}))
        self.assertEqual(r.route(r.edges["ab"], r.edges["ce"], (1,), set(), {}), ["ab", "bc", "ce"])

    def test_via_way_only_turn_applies_at_entry_and_exit(self):
        self.data["restrictions"] = [{"from": 1, "to": 3, "via": None, "via_ways": [2], "rule": "only_right_turn"}]
        r = self.road_map()
        self.assertIsNone(r.route(r.edges["ab"], r.edges["bf"], (1,), set(), {}))
        self.assertIsNone(r.route(r.edges["ab"], r.edges["ce"], (1,), set(), {}))
        self.assertEqual(r.route(r.edges["ab"], r.edges["cd"], (1,), set(), {}), ["ab", "bc", "cd"])

    def test_compressed_route_history_preserves_overlapping_via_restrictions(self):
        self.data["restrictions"] = [
            {"from": 1, "to": 4, "via": None, "via_ways": [2, 3], "rule": "only_right_turn"},
            {"from": 2, "to": 5, "via": None, "via_ways": [3], "rule": "no_left_turn"},
            {"from": 5, "to": 4, "via": None, "via_ways": [1, 2], "rule": "no_right_turn"},
        ]
        roads = self.road_map()
        ways = (1, 2, 3, 4, 5, 99)
        for sequence in itertools.product(ways, repeat=4):
            full = compact = ()
            for way in sequence:
                full = roads.history(full, way)
                compact = roads.route_history(roads.history(compact, way))
            incoming = replace(roads.edges["ab"], way=sequence[-1])
            for way in ways:
                outgoing = replace(roads.edges["bf"], way=way)
                self.assertEqual(roads.legal(incoming, outgoing, full),
                                 roads.legal(incoming, outgoing, compact), (sequence, way))

    def test_junction_choice_includes_more_than_two_exits(self):
        self.data["nodes"]["g"] = [40, -40]
        self.data["edges"].append(dict(self.data["edges"][0], id="bg", a="b", b="g", way=6))
        r = self.road_map()
        self.assertEqual(len(r.branches(r.edges["ab"], set())), 3)
        self.assertFalse(r.stacked_choice(r.edges["ab"], set()))
        self.assertTrue(r.junction_choice(r.edges["ab"], set()))

    def test_matching_keeps_grade_separated_road(self):
        self.data["nodes"].update({"x": [0, 4], "y": [40, 4]})
        elevated = dict(self.data["edges"][0], id="xy", a="x", b="y", way=9, layer="1", bridge="yes")
        self.data["edges"].append(elevated)
        r = self.road_map()
        match = r.corridor_match((20, 2), 0, r.edges["ab"])
        self.assertEqual(match.edge.id, "ab")
        self.assertIsNone(r.corridor_match((20, 7), 0, r.edges["ab"]))

    def test_stacked_choices_require_a_connected_fork(self):
        self.data["edges"][2]["layer"] = "1"
        r = self.road_map()
        self.assertNotIn("b", r.document["stacked_junctions"])
        self.assertIn("c", r.document["stacked_junctions"])
        self.assertNotIn("a", r.document["stacked_junctions"])
        self.assertTrue(r.stacked_choice(r.edges["bc"], set()))
        self.assertFalse(r.stacked_choice(r.edges["bc"], {3}))
        self.assertFalse(r.stacked_choice(r.edges["~cd"], set()))

    def test_unconnected_crossing_is_not_a_branch(self):
        self.data["nodes"].update({"x": [20, -40], "y": [20, 40]})
        self.data["edges"].append(dict(self.data["edges"][0], id="xy", a="x", b="y", way=9, layer="1"))
        r = self.road_map()
        self.assertNotIn("xy", [e.id for e in r.corridor_edges((20, 0), r.edges["ab"])])
        self.assertEqual(r.document["stacked_junctions"], [])

    def test_wrongway_geometry_does_not_become_a_legal_gps_exit(self):
        r = self.road_map()
        reverse = r.edges["~ab"]
        self.assertTrue(reverse.wrongway)
        self.assertEqual(r.corridor_match((20, 0), math.pi, r.edges["ab"]).edge.id, "~ab")
        self.assertFalse(r.legal(r.edges["ab"], reverse, (1,)))

    def test_congestion_changes_the_suggested_route(self):
        self.data["edges"].append(dict(self.data["edges"][0], id="fc", a="f", b="c", way=6, length=56))
        r = self.road_map()
        self.assertEqual(r.route(r.edges["ab"], r.edges["cd"], (1,), set(), {}), ["ab", "bc", "cd"])
        self.assertEqual(r.route(r.edges["ab"], r.edges["cd"], (1,), set(), {2: 0.2}), ["ab", "bf", "fc", "cd"])


class GameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.roads = RoadMap(ROOT / "data" / "district.json")
        cls.game = Game(cls.roads)
        cls.initial = cls.game.create()

    def setUp(self):
        import copy
        source = self.game.sessions[self.initial["id"]]
        self.session = copy.deepcopy(source)
        self.session.id = self.id()
        self.game.sessions[self.session.id] = self.session

    def cmd(self, action, **payload):
        return self.game.command(self.session.id, self.session.seq + 1, action, payload)

    def at_stop(self, key):
        stop = self.game.stops[key]
        edge = self.roads.edges[stop.edge]
        point = stop.point
        if key == self.session.pickup and self.session.pickup_point is not None:
            point = self.session.pickup_point
        elif key == self.session.destination and self.session.destination_point is not None:
            point = self.session.destination_point
        self.session.point = point
        self.session.edge, self.session.heading = edge.id, self.roads.angle(edge)
        self.session.history = (edge.way,)
        self.session.speed = 0

    def test_map_audit(self):
        self.assertEqual(self.roads.document["unsupported_restrictions"], [])
        self.assertGreater(len(self.roads.restrictions), 250)
        self.assertEqual(len(self.roads.document["conditional_notes"]), 2)
        self.assertTrue(all(e.a in self.roads.nodes and e.b in self.roads.nodes for e in self.roads.edges.values()))
        for stop in self.game.stops.values():
            edge = self.roads.edges[stop.edge]
            self.assertEqual(edge.layer, "0")
            self.assertGreaterEqual(edge.length, 30)

    def test_district_route_avoids_irrelevant_history_explosion(self):
        start = self.roads.edges[self.game.depot.edge]
        target = self.roads.edges[self.game.stops["waterloo"].edge]
        with patch.object(self.roads, "speed_limit", wraps=self.roads.speed_limit) as speed_limit:
            path = self.roads.route(start, target, (start.way,), set(), {})
        with patch.object(self.roads, "route_history", side_effect=lambda history: history):
            with patch.object(self.roads, "speed_limit", wraps=self.roads.speed_limit) as original_speed_limit:
                original = self.roads.route(start, target, (start.way,), set(), {})
        self.assertIsNotNone(path)
        self.assertEqual(path, original)
        self.assertEqual((path[0], path[-1]), (start.id, target.id))
        self.assertLess(speed_limit.call_count, 10000)
        self.assertLess(speed_limit.call_count * 10, original_speed_limit.call_count)
        history = (start.way,)
        for current, following in zip(path, path[1:]):
            edge, next_edge = self.roads.edges[current], self.roads.edges[following]
            self.assertTrue(self.roads.legal(edge, next_edge, history), (current, following))
            history = self.roads.history(history, next_edge.way)

    def test_vehicle_cap_and_high_speed_path_validation(self):
        edge = next(e for e in self.roads.edges.values() if not e.wrongway and e.length > 100)
        a, b = self.roads.nodes[edge.a], self.roads.nodes[edge.b]
        self.session.point = (a[0] * 0.8 + b[0] * 0.2, a[1] * 0.8 + b[1] * 0.2)
        self.session.edge, self.session.heading = edge.id, self.roads.angle(edge)
        self.session.history = (edge.way,)
        self.cmd("pause", paused=False)
        maximum = DRIVING["max_speed"]
        self.assertEqual(maximum * 3.6, 160)
        x, y = self.session.point
        distance = maximum * 0.75
        self.cmd("move", x=x + math.cos(self.session.heading) * distance,
                 y=y + math.sin(self.session.heading) * distance,
                 heading=self.session.heading, speed=maximum, dt=0.75)
        self.assertEqual(self.session.speed, maximum)
        with self.assertRaisesRegex(RuleError, "speed"):
            self.cmd("move", x=self.session.point[0], y=self.session.point[1],
                     heading=self.session.heading, speed=maximum + 0.01, dt=0)
        self.session.upgrades = ["engine-3"]
        upgraded_maximum = 175 / 3.6
        surface = self.roads.surface
        with patch.object(
            self.roads,
            "surface",
            side_effect=lambda edge, point, heading: {
                **surface(edge, point, heading), "grade": 0,
            },
        ):
            self.cmd("move", x=self.session.point[0], y=self.session.point[1],
                     heading=self.session.heading, speed=upgraded_maximum, dt=0.01)
        self.assertAlmostEqual(self.session.speed, upgraded_maximum)

    def test_congested_roads_limit_taxi_speed_to_77_kmh(self):
        factor = next(iter(self.session.traffic.values()))
        self.assertAlmostEqual(DRIVING["max_speed"] * factor * 3.6, 77)

    def test_complete_trip_and_replay_cannot_pay_twice(self):
        self.cmd("accept")
        self.at_stop(self.session.pickup)
        self.cmd("service")
        self.session.elapsed += 2
        self.game.advance_city(self.session, 2)
        self.assertEqual(self.session.phase, "onboard")
        self.at_stop(self.session.destination)
        old_money = self.session.money
        response = self.cmd("service")
        self.assertEqual(self.session.money, old_money + self.session.fare)
        replay = self.game.command(self.session.id, self.session.seq, "service", {})
        self.assertEqual(response, replay)
        self.assertEqual(self.session.trips, 1)
        with self.assertRaises(RuleError):
            self.game.command(self.session.id, self.session.seq, "recover", {})
        self.cmd("next")
        self.assertEqual(self.session.phase, "available")

    def test_tip_upgrade_adds_one_completed_trip_bonus(self):
        self.cmd("accept")
        self.at_stop(self.session.pickup)
        self.cmd("service")
        self.session.elapsed += 2
        self.game.advance_city(self.session, 2)
        self.at_stop(self.session.destination)
        self.session.upgrades = ["tips-2"]
        fare = self.session.fare
        old_money = self.session.money

        response = self.cmd("service")

        self.assertEqual(self.session.tip, round(fare * 0.06, 1))
        self.assertEqual(self.session.money, round(old_money + fare + self.session.tip, 1))
        self.assertEqual(response["tip"], self.session.tip)

    def test_full_trip_by_driving_the_real_graph(self):
        self.cmd("accept")
        self.session.order.deadline = math.inf
        self.session.incident = 1_000_000
        self.cmd("pause", paused=False)
        for expected_phase in ("onboard", "complete"):
            target = self.game.target(self.session)
            route = self.roads.route(
                self.roads.edges[self.session.edge], self.roads.edges[target.edge],
                self.session.history, self.session.closed, self.session.traffic,
            )
            self.assertIsNotNone(route)
            vertices = [self.session.point, *[self.roads.nodes[self.roads.edges[key].b] for key in route[:-1]], target.point]
            vertices = [point for index, point in enumerate(vertices) if index == 0 or math.dist(point, vertices[index - 1]) > .01]

            def line_to(destination):
                origin = self.session.point
                steps = max(1, math.ceil(math.dist(origin, destination) / 10))
                heading = math.atan2(destination[1] - origin[1], destination[0] - origin[0])
                for i in range(1, steps + 1):
                    point = tuple(a + (b - a) * i / steps for a, b in zip(origin, destination))
                    self.cmd("move", x=point[0], y=point[1], heading=heading, speed=3,
                             dt=math.dist(self.session.point, point) / 3)

            # Narrow lanes require steering before the nose reaches a corner,
            # not instantaneous heading changes while following a sharp vertex.
            for index in range(1, len(vertices) - 1):
                before, node, after = vertices[index - 1:index + 2]
                incoming, outgoing = math.dist(before, node), math.dist(node, after)
                trim = min(3.5, incoming * .45, outgoing * .45)
                start = tuple(b + (a - b) * trim / incoming for a, b in zip(before, node))
                end = tuple(b + (a - b) * trim / outgoing for a, b in zip(after, node))
                line_to(start)
                for step in range(1, 21):
                    t = step / 20
                    point = tuple((1 - t) ** 2 * a + 2 * t * (1 - t) * b + t ** 2 * c
                                  for a, b, c in zip(start, node, end))
                    tangent = tuple((1 - t) * (b - a) + t * (c - b) for a, b, c in zip(start, node, end))
                    self.cmd("move", x=point[0], y=point[1], heading=math.atan2(tangent[1], tangent[0]),
                             speed=3, dt=math.dist(self.session.point, point) / 3)
            line_to(vertices[-1])
            self.cmd("move", x=self.session.point[0], y=self.session.point[1], heading=self.session.heading, speed=0, dt=0)
            self.cmd("service")
            if expected_phase == "onboard":
                self.cmd("move", x=self.session.point[0], y=self.session.point[1],
                         heading=self.session.heading, speed=0, dt=2)
            self.assertEqual(self.session.phase, expected_phase)
        self.assertEqual(self.session.trips, 1)

    def test_pickup_requires_stopped_and_correct_level(self):
        self.cmd("accept")
        with self.assertRaises(RuleError):
            self.cmd("service")
        self.at_stop(self.session.pickup)
        self.session.speed = 3
        with self.assertRaises(RuleError):
            self.cmd("service")
        self.session.speed = 0
        self.assertTrue(self.game.stop_valid(self.session, self.game.stops[self.session.pickup]))

    def test_paused_motion_and_nonfinite_values_rejected(self):
        with self.assertRaises(RuleError):
            self.cmd("move", x=self.session.point[0] + 1, y=self.session.point[1], speed=1, heading=0, dt=1)
        with self.assertRaises(RuleError):
            self.cmd("move", x=math.nan, y=0, speed=0, heading=0, dt=0)
        self.assertEqual(self.session.fuel, 100)
        self.assertEqual(self.session.elapsed, 0)

    def test_movement_fuel_congestion_and_pause_clock(self):
        self.cmd("pause", paused=False)
        x, y = self.session.point
        heading = self.session.heading
        point = (x + math.cos(heading) * 2, y + math.sin(heading) * 2)
        self.cmd("move", x=point[0], y=point[1], speed=2, heading=heading, dt=1)
        self.assertLess(self.session.fuel, 100)
        self.assertEqual(self.session.elapsed, 1)
        self.cmd("pause", paused=True)
        self.cmd("move", x=point[0], y=point[1], speed=0, heading=heading, dt=0)
        self.assertEqual(self.session.elapsed, 1)

    def test_efficiency_tier_reduces_server_fuel_consumption(self):
        self.session.upgrades = ["efficiency-2"]
        self.cmd("pause", paused=False)
        x, y = self.session.point
        point = (x + math.cos(self.session.heading) * 2, y + math.sin(self.session.heading) * 2)
        self.cmd("move", x=point[0], y=point[1], speed=2, heading=self.session.heading, dt=1)
        self.assertAlmostEqual(self.session.fuel, 100 - 2 * 0.003 * 0.75)

    def test_upgrades_recovery_refuel(self):
        self.cmd("upgrade", kind="efficiency")
        self.session.money = 180
        self.cmd("upgrade", kind="efficiency")
        self.assertIn("efficiency-2", self.session.upgrades)
        self.assertEqual(self.session.money, 20)
        with self.assertRaises(RuleError):
            self.cmd("upgrade", kind="efficiency")
        self.session.fuel = 0
        self.cmd("recover")
        self.assertEqual(self.session.money, 0)
        self.assertEqual(self.session.fuel, 0)
        with self.assertRaises(RuleError):
            self.cmd("refuel")
        self.session.money = 100
        self.cmd("refuel")
        self.assertEqual(self.session.fuel, 100)
        self.assertEqual(self.session.money, 0)

    def test_station_refuel_upgrade_and_passenger_restriction(self):
        station = self.game.gas_stations[0]
        self.assertNotIn(station, self.game.pickup_stops)
        self.at_stop(station.id)
        self.session.money, self.session.fuel = 1000, 60
        self.assertTrue(self.cmd("refuel")["garage_ready"])
        self.assertEqual(self.session.money, 960)
        self.cmd("upgrade", kind="engine")
        self.assertIn("engine-1", self.session.upgrades)
        self.session.speed = 2
        self.assertFalse(self.game.stop_valid(self.session, station))
        self.session.speed = 0
        self.session.phase = "onboard"
        with self.assertRaisesRegex(RuleError, "passenger"):
            self.cmd("refuel")
        with self.assertRaisesRegex(RuleError, "passenger"):
            self.cmd("upgrade", kind="engine")

    def test_stations_are_inside_map_and_reachable_from_their_roads(self):
        self.assertTrue(self.game.gas_stations)
        left, top, right, bottom = self.roads.bounds
        for bay in self.roads.document["gas_bays"]:
            with self.subTest(station=bay["id"]):
                x, y = bay["point"]
                self.assertTrue(left <= x <= right and top <= y <= bottom)
                edge = self.roads.edges[bay["edge"]]
                start = bay["start"]
                for step in range(1, 21):
                    fraction = step / 20
                    point = (start[0] + (x - start[0]) * fraction,
                             start[1] + (y - start[1]) * fraction)
                    match = self.roads.corridor_match(point, bay["heading"], edge)
                    self.assertIsNotNone(match)
                    edge = match.edge

    def test_recovery_uses_nearest_station(self):
        station = self.game.nearest_gas_station(self.session.point)
        self.cmd("recover")
        self.assertEqual(self.session.point, station.point)
        self.assertEqual(self.session.edge, station.edge)

    def test_upgrade_tiers_cost_more_and_stop_at_three(self):
        self.session.money = 1000
        for tier in range(1, 4):
            self.cmd("upgrade", kind="engine")
            self.assertIn(f"engine-{tier}", self.session.upgrades)
        self.assertEqual(self.session.money, 280)
        with self.assertRaisesRegex(RuleError, "maximum tier"):
            self.cmd("upgrade", kind="engine")

    def test_recovery_preserves_remaining_fuel(self):
        self.session.fuel = 7
        self.cmd("recover")
        self.assertEqual(self.session.fuel, 7)

    def test_stacked_choice_queues_exit_without_moving_or_changing_speed(self):
        for edge in self.roads.edges.values():
            options = self.roads.branches(edge, set())
            if self.roads.stacked_choice(edge, set()) and edge.length > 30:
                self.session.point = (
                    self.roads.nodes[edge.b][0] - math.cos(self.roads.angle(edge)) * 12,
                    self.roads.nodes[edge.b][1] - math.sin(self.roads.angle(edge)) * 12,
                )
                self.session.edge, self.session.heading = edge.id, self.roads.angle(edge)
                self.session.history = (edge.way,)
                self.session.speed = 18
                old = (self.session.speed, self.session.elapsed, self.session.fuel)
                position = (self.session.point, self.session.heading, self.session.edge, self.session.history)
                self.cmd("select_road", incoming=edge.id, exit=options[0].id)
                self.assertEqual((self.session.speed, self.session.elapsed, self.session.fuel), old)
                self.assertEqual(self.session.selected_exit, options[0].id)
                self.assertFalse(self.session.paused)
                chosen = options[0]
                self.assertEqual((self.session.point, self.session.heading, self.session.edge,
                                  self.session.history), position)
                node = self.roads.nodes[edge.b]
                a, b = node, self.roads.nodes[chosen.b]
                length = min(chosen.length * 0.5, 10)
                point = (a[0] + (b[0] - a[0]) * length / chosen.length,
                         a[1] + (b[1] - a[1]) * length / chosen.length)
                self.cmd("move", x=point[0], y=point[1], heading=self.roads.angle(chosen), speed=3, dt=1,
                         trail=[{"x": node[0], "y": node[1], "heading": self.roads.angle(edge)}])
                self.assertIsNone(self.session.selected_exit)
                return
        self.fail("No suitable real-data junction found")

    def test_gps_junction_choice_can_select_among_three_or_more_exits(self):
        for edge in self.roads.edges.values():
            options = self.roads.branches(edge, set())
            if len(options) <= 2 or edge.length <= 30:
                continue
            self.session.point = (
                self.roads.nodes[edge.b][0] - math.cos(self.roads.angle(edge)) * 12,
                self.roads.nodes[edge.b][1] - math.sin(self.roads.angle(edge)) * 12,
            )
            self.session.edge, self.session.heading = edge.id, self.roads.angle(edge)
            self.session.history = (edge.way,)
            self.session.paused = True
            self.session.speed = 18
            self.assertTrue(self.game.snapshot(self.session)["junction_choice"])
            self.cmd("select_road", incoming=edge.id, exit=options[0].id)
            self.assertEqual(self.session.selected_exit, options[0].id)
            self.assertEqual(self.session.selected_junction, edge.b)
            self.assertFalse(self.session.paused)
            self.assertEqual(self.session.speed, 18)
            return
        self.fail("No junction with at least three available exits was found")

    def test_selected_exit_cannot_be_bypassed_at_the_junction(self):
        for incoming in self.roads.edges.values():
            options = self.roads.branches(incoming, set())
            alternate_options = [
                option for option in options
                if option.length > 8
                and abs(math.sin(self.roads.angle(option) - self.roads.angle(options[0]))) > 0.7
            ] if options else []
            if (
                len(options) < 2 or incoming.length <= 30
                or not self.roads.junction_choice(incoming, set()) or not alternate_options
            ):
                continue
            self.session.point = (
                self.roads.nodes[incoming.b][0] - math.cos(self.roads.angle(incoming)) * 12,
                self.roads.nodes[incoming.b][1] - math.sin(self.roads.angle(incoming)) * 12,
            )
            self.session.edge, self.session.heading = incoming.id, self.roads.angle(incoming)
            self.session.history = (incoming.way,)
            self.session.paused = True
            chosen, alternate = options[0], alternate_options[0]
            self.cmd("select_road", incoming=incoming.id, exit=chosen.id)
            node = self.roads.nodes[incoming.b]
            length = min(alternate.length * 0.8, 10)
            point = (
                node[0] + (self.roads.nodes[alternate.b][0] - node[0]) * length / alternate.length,
                node[1] + (self.roads.nodes[alternate.b][1] - node[1]) * length / alternate.length,
            )
            with self.assertRaisesRegex(RuleError, "connected road"):
                self.cmd("move", x=point[0], y=point[1], heading=self.roads.angle(alternate),
                         speed=3, dt=1)
            return
        self.fail("No junction with alternate exits was found")

    def test_junction_pause_can_preserve_speed(self):
        self.session.speed = 18
        self.cmd("pause", paused=True, preserve_speed=True)
        self.assertTrue(self.session.paused)
        self.assertEqual(self.session.speed, 18)

    def test_selected_road_overlap_does_not_reject_a_valid_turn(self):
        from roads import project

        for incoming in self.roads.edges.values():
            options = self.roads.branches(incoming, set())
            long_options = [option for option in options if option.length > 11.5]
            if (
                incoming.length <= 30 or len(options) < 2
                or not self.roads.junction_choice(incoming, set()) or not long_options
            ):
                continue
            chosen = long_options[0]
            self.session.point = (
                self.roads.nodes[incoming.b][0] - math.cos(self.roads.angle(incoming)) * 12,
                self.roads.nodes[incoming.b][1] - math.sin(self.roads.angle(incoming)) * 12,
            )
            self.session.edge, self.session.heading = incoming.id, self.roads.angle(incoming)
            self.session.history = (incoming.way,)
            self.session.paused = True
            self.cmd("select_road", incoming=incoming.id, exit=chosen.id)

            ambiguous_id = "!test-overlap"
            ambiguous = replace(chosen, id=ambiguous_id, way=chosen.way + 1)
            self.roads.edges[ambiguous_id] = ambiguous
            self.roads.outgoing[ambiguous.a].append(ambiguous)
            self.roads.branch_levels[ambiguous_id] = self.roads.branch_levels[chosen.id]
            try:
                start = self.roads.nodes[chosen.a]
                end = self.roads.nodes[chosen.b]
                distance = min(5.7, chosen.length / 2)
                point = (
                    start[0] + (end[0] - start[0]) * distance / chosen.length,
                    start[1] + (end[1] - start[1]) * distance / chosen.length,
                )
                match = self.roads.corridor_match(point, self.roads.angle(chosen), ambiguous)
                self.assertEqual(match.edge.id, ambiguous_id)
                _, selected_distance, _ = project(point, start, end)
                self.assertLessEqual(selected_distance, self.roads.radius(chosen) + 1)
                node = self.roads.nodes[incoming.b]
                self.cmd("move", x=point[0], y=point[1], heading=self.roads.angle(chosen),
                         speed=3, dt=4,
                         trail=[{"x": node[0], "y": node[1], "heading": self.roads.angle(incoming)}])
                self.assertEqual(self.session.point, point)
            finally:
                self.roads.outgoing[ambiguous.a].remove(ambiguous)
                del self.roads.branch_levels[ambiguous_id]
                del self.roads.edges[ambiguous_id]
            return
        self.fail("No suitable selected-junction test case was found")

    def test_reverse_does_not_allow_remote_service_or_recovery_while_moving(self):
        self.cmd("accept")
        self.at_stop(self.session.pickup)
        self.session.speed = -3
        with self.assertRaises(RuleError):
            self.cmd("service")
        self.session.paused = False
        with self.assertRaises(RuleError):
            self.cmd("recover")

    def test_wrongway_and_restricted_turns_warn_without_blocking(self):
        for edge in self.roads.edges.values():
            if edge.oneway and not edge.wrongway and edge.length > 30:
                self.session.edge, self.session.point = edge.id, self.game.midpoint(edge)
                self.session.heading = self.roads.angle(edge)
                self.session.paused = False
                self.session.history = (edge.way,)
                a = self.session.point
                self.cmd("move", x=a[0] - math.cos(self.session.heading),
                         y=a[1] - math.sin(self.session.heading), heading=self.session.heading, speed=-2, dt=0.5)
                self.assertEqual(self.game.snapshot(self.session)["warning"], "wrongway")
                break
        else:
            self.fail("No one-way road found")
        for edge in self.roads.edges.values():
            if edge.wrongway or edge.length < 20:
                continue
            illegal = [e for e in self.roads.branches(edge, set()) if not self.roads.legal(edge, e, (edge.way,))]
            if not illegal:
                continue
            nxt = illegal[0]
            node = self.roads.nodes[edge.b]
            heading = self.roads.angle(edge)
            self.session.edge, self.session.point = edge.id, (node[0] - math.cos(heading), node[1] - math.sin(heading))
            self.session.heading, self.session.history = heading, (edge.way,)
            self.cmd("move", x=node[0], y=node[1], heading=self.roads.angle(nxt), speed=2, dt=0.5)
            self.assertIn(self.game.snapshot(self.session)["warning"], {"restricted", "wrongway"})
            return
        self.fail("No restricted real-road exit found")

    def test_offroad_and_corner_cutting_are_rejected_atomically(self):
        self.cmd("pause", paused=False)
        edge = self.roads.edges[self.session.edge]
        x, y = self.session.point
        heading = self.roads.angle(edge)
        original = (self.session.point, self.session.edge, self.session.fuel)
        with self.assertRaisesRegex(RuleError, "footprint"):
            self.cmd("move", x=x - math.sin(heading) * 15, y=y + math.cos(heading) * 15,
                     heading=heading, speed=10, dt=1)
        self.assertEqual((self.session.point, self.session.edge, self.session.fuel), original)
        with self.assertRaisesRegex(RuleError, "footprint"):
            self.cmd("move", x=x, y=y, heading=heading, speed=0, dt=1,
                     trail=[{"x": x - math.sin(heading) * 12, "y": y + math.cos(heading) * 12, "heading": heading}])
        self.assertEqual((self.session.point, self.session.edge, self.session.fuel), original)

    def test_occupied_closure_allows_driving_out(self):
        edge = self.roads.edges[self.session.edge]
        self.session.closed = {edge.way}
        self.cmd("pause", paused=False)
        a = self.session.point
        heading = self.roads.angle(edge)
        destination = (a[0] + math.cos(heading) * 2, a[1] + math.sin(heading) * 2)
        self.cmd("move", x=destination[0], y=destination[1], speed=2, heading=heading, dt=1)
        self.assertEqual(self.session.point, destination)
        self.cmd("move", x=a[0], y=a[1], speed=-2, heading=heading, dt=1)
        self.assertEqual(self.session.point, a)

    def test_unreachable_job_and_expired_session_are_explicit(self):
        self.cmd("accept")
        target = self.game.stops[self.session.pickup]
        self.session.closed = {self.roads.edges[target.edge].way}
        self.session.route_key = None
        self.assertTrue(self.game.snapshot(self.session)["no_route"])
        self.session.last_seen -= 3601
        with self.assertRaisesRegex(RuleError, "expired"):
            self.cmd("pause", paused=True)


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app)
        cls.state = cls.client.post("/api/sessions").json()

    def test_health_assets_attribution_and_data(self):
        self.assertEqual(self.client.get("/api/health").status_code, 200)
        self.assertIn("OpenStreetMap contributors", self.client.get("/").text)
        self.assertEqual(self.client.get("/api/map").json()["version"], self.state["version"])
        self.assertEqual(self.client.get("/data-license.html").status_code, 200)
        self.assertEqual(self.client.get("/api/source").status_code, 200)
        self.assertTrue(self.client.get("/app.mjs").headers["content-type"].startswith("text/javascript"))

    def test_strict_payloads_and_expired_session(self):
        url = f"/api/sessions/{self.state['id']}/commands"
        bad = self.client.post(url, json={"seq": 1, "command": {"action": "move", "x": 0, "y": 0, "heading": 0, "dt": 1, "speed": 999}})
        self.assertEqual(bad.status_code, 422)
        missing = self.client.post("/api/sessions/missing/commands", json={"seq": 1, "command": {"action": "accept"}})
        self.assertEqual(missing.status_code, 404)

    def test_api_vehicle_cap_matches_driving_configuration(self):
        state = self.client.post("/api/sessions").json()
        url = f"/api/sessions/{state['id']}/commands"
        command = {"action": "move", "x": state["x"], "y": state["y"],
                   "heading": state["heading"], "dt": 0, "speed": DRIVING["max_speed"]}
        self.assertEqual(self.client.post(url, json={"seq": 1, "command": command}).status_code, 200)
        command["speed"] = DRIVING["max_speed"] + 0.01
        self.assertEqual(self.client.post(url, json={"seq": 2, "command": command}).status_code, 422)
        self.assertEqual(self.client.get("/api/map").json()["driving"]["max_speed"], DRIVING["max_speed"])

    def test_boundary_rejection_recovers_authoritative_state_and_logs_bounded_diagnostics(self):
        state = self.client.post("/api/sessions").json()
        url = f"/api/sessions/{state['id']}/commands"
        state = self.client.post(url, json={"seq": 1, "command": {"action": "pause", "paused": False}}).json()
        x, y, heading = state["x"], state["y"], state["heading"]
        command = {"action": "move", "x": x - math.sin(heading) * 15,
                   "y": y + math.cos(heading) * 15, "heading": heading, "speed": 10, "dt": 1,
                   "trail": [{"x": x, "y": y, "heading": heading}]}
        api_game.sessions[state["id"]].speed = 5
        with self.assertLogs("app", level="WARNING") as logs:
            response = self.client.post(url, json={"seq": 2, "command": command})
        self.assertEqual(response.status_code, 409)
        body = response.json()
        self.assertEqual(body["code"], "movement_boundary")
        restored = body["state"]
        for key in ["x", "y", "heading", "edge", "fuel", "elapsed", "seq"]:
            self.assertEqual(restored[key], state[key], key)
        self.assertEqual(restored["speed"], 0)
        self.assertFalse(restored["paused"])
        diagnostic = body["diagnostic"]
        self.assertEqual(diagnostic["trail"], command["trail"])
        self.assertEqual(diagnostic["confirmed"]["edge"], state["edge"])
        self.assertIn("rejected_sample", diagnostic)
        self.assertIn("movement_boundary", logs.output[0])
        self.assertEqual(len(logs.output), 1)
        with self.assertNoLogs("app", level="WARNING"):
            self.assertEqual(self.client.post(url, json={"seq": 2, "command": command}).status_code, 409)
        self.assertEqual(api_game.sessions[state["id"]].boundary_logs_suppressed, 1)
        api_game.sessions[state["id"]].last_boundary_log -= 5
        with self.assertLogs("app", level="WARNING") as logs:
            self.assertEqual(self.client.post(url, json={"seq": 2, "command": command}).status_code, 409)
        self.assertIn('"suppressed_since_last_log": 1', logs.output[0])
        command.update(x=x, y=y, speed=0, dt=0, trail=[])
        accepted = self.client.post(url, json={"seq": 2, "command": command})
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(accepted.json()["seq"], 2)


if __name__ == "__main__":
    unittest.main()
