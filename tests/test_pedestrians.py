import math
import random
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from building_models import apply_building_models
from facilities import apply_facilities
from game import Citizen, Game
from passenger_profiles import generate_passenger
from pedestrians import CITIZEN_CELL_SIZE, Sidewalks, advance_walk, path_pose, segment_distance
from roads import Edge, RoadMap, project
from walking_network import WalkingNetwork, _crossing_candidates, pedestrian_green
from tools.prepare_pedestrians import crossings_from_xml


class SidewalkTests(unittest.TestCase):
    def test_indexed_crossing_candidates_match_full_nearest_edge_scan(self):
        roads = self.roads()
        roads.bounds = [-100, -100, 300, 300]
        roads.nodes.update({"c": (-50, 8), "d": (180, 8), "e": (0, 100), "f": (100, 100)})
        first = roads.edges["ab"]
        second = replace(first, id="cd", a="c", b="d", way=2, width=30)
        third = replace(first, id="ef", a="e", b="f", way=3)
        edges = [first, second, third]
        records = [{"id": str(i), "point": point, "signalized": False}
                   for i, point in enumerate(((50, 0), (50, 4), (50, 5), (50, 80),
                                               (-45, 8), (250, 250), (400, 0)))]
        expected = {}
        for record in records:
            point = record["point"]
            if not (roads.bounds[0] <= point[0] <= roads.bounds[2]
                    and roads.bounds[1] <= point[1] <= roads.bounds[3]):
                continue
            distance, edge = min(((project(point, roads.nodes[e.a], roads.nodes[e.b])[1], e)
                                  for e in edges), key=lambda match: match[0])
            if distance <= roads.radius(edge) + 2:
                expected.setdefault(edge.id, []).append(record)
        self.assertEqual(_crossing_candidates(roads, edges, records), expected)
        self.assertEqual(_crossing_candidates(roads, [], records), {})

    def test_crossing_import_rejects_unmarked_and_forbidden_walking(self):
        tags = [
            '<tag k="crossing" v="uncontrolled"/><tag k="crossing:markings" v="no"/>',
            '<tag k="crossing" v="zebra"/><tag k="foot" v="no"/>',
            '<tag k="crossing" v="zebra"/><tag k="access" v="private"/>',
            '<tag k="crossing" v="traffic_signals"/><tag k="crossing:markings" v="no"/>',
            '<tag k="crossing" v="zebra"/>',
        ]
        xml = "<osm>" + "".join(
            f'<node id="{i}" lat="22.314" lon="114.1695">'
            f'<tag k="highway" v="crossing"/>{extra}</node>' for i, extra in enumerate(tags)
        ) + "</osm>"
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "crossings.xml"
            source.write_text(xml, encoding="utf-8")
            self.assertEqual([r["id"] for r in crossings_from_xml([source])], ["3", "4"])

    def test_prepared_cache_matches_runtime_buildings_with_visual_facilities(self):
        directory = Path(__file__).resolve().parents[1] / "data"
        roads = RoadMap(directory / "district.json")
        apply_building_models(roads.document, directory)
        apply_facilities(roads.document, directory)
        network = WalkingNetwork.load(roads)
        self.assertIsNotNone(network)
        self.assertGreater(len(network.crossings), 0)

    def game(self, roads, crossings=()):
        game = Game.__new__(Game)
        game.roads, game.sidewalks, game.stops = roads, Sidewalks(roads), {}
        game.walking = WalkingNetwork.build(roads, game.sidewalks, crossings)
        return game

    def roads(self, buildings=()):
        edge = Edge("ab", "a", "b", 1, 100, "Street", "Street", "residential",
                    False, "0", "no", "no", width=10)
        return SimpleNamespace(
            bounds=[-20, -40, 120, 40], nodes={"a": (0, 0), "b": (100, 0)},
            edges={"ab": edge}, places=[], map_labels=[], document={"backdrop": [
                {"kind": "building", "points": points} for points in buildings
            ]},
            radius=lambda edge: edge.width / 2,
            surface=lambda *args: {"height": 0},
        )

    def walker(self, game, index, origin):
        citizen = Citizen("walker", "", .5, 1, generate_passenger(random.Random(1)), math.inf, False)
        citizen.walk_home = tuple(game.walking.nodes[origin])
        points = game.walking.route(index, origin, .6, game.sidewalks)
        game.set_walking_link(citizen, index, origin, points)
        return citizen

    def test_wide_corridors_and_lane_changes_do_not_cut_through_buildings(self):
        game = self.game(self.roads([[(40, 8), (60, 8), (60, 15), (40, 15)]]))
        widths = []
        for index, link in enumerate(game.walking.links):
            if link["kind"] != "sidewalk":
                continue
            widths.append(sum(link["widths"]))
            for lane in (-1, -.4, .4, 1):
                points = game.walking.route(index, link["a"], lane, game.sidewalks)
                self.assertTrue(all(game.sidewalks.safe(a, b) for a, b in zip(points, points[1:])))
                changed = game.walking.route(index, link["a"], -lane, game.sidewalks, points[0])
                if changed is not None:
                    self.assertTrue(all(game.sidewalks.safe(a, b) for a, b in zip(changed, changed[1:])))
        self.assertEqual(max(widths), 3)
        self.assertLess(min(widths), 3)

    def test_wandering_turns_onto_connected_streets_without_crossing_buildings_or_roads(self):
        roads = self.roads()
        roads.bounds = [-20, -40, 120, 120]
        roads.nodes.update({"b": (50, 0), "c": (50, 50)})
        roads.edges["bc"] = replace(roads.edges["ab"], id="bc", a="b", b="c", way=2, length=50)
        game = self.game(roads)
        index = max(game.walking.by_edge[("ab", -1)],
                    key=lambda i: game.walking.nodes[game.walking.links[i]["b"]][0])
        citizen = self.walker(game, index, game.walking.links[index]["a"])
        citizen.walk_home = (50, -7)
        citizen.distance = citizen.path_length
        session = SimpleNamespace(elapsed=0, paused=False)
        streets = set()
        for step in range(300):
            session.elapsed = step + 1
            game.advance_citizen(session, citizen, 1)
            streets.add(citizen.stop)
            self.assertTrue(all(game.sidewalks.safe(a, b) for a, b in zip(citizen.path, citizen.path[1:])))
        self.assertEqual(streets, {"pedestrian-ab", "pedestrian-bc"})

    def crossing_game(self, signalized=True):
        game = self.game(self.roads(), [{"id": "1", "point": (50, 0), "signalized": signalized}])
        index = next(i for i, link in enumerate(game.walking.links) if link["kind"] == "crossing")
        link = game.walking.links[index]
        session = SimpleNamespace(elapsed=0, paused=False, citizens=[], point=(-1000, -1000),
                                  edge="ab", heading=0, speed=0, taxi_queues={}, pedestrian_collision=False)
        return game, index, link, session

    def test_signal_waiting_and_finishing_an_already_started_crossing(self):
        game, crossing_index, crossing_link, session = self.crossing_game()
        origin = crossing_link["a"]
        index = next(i for i in game.walking.adjacent[origin]
                     if game.walking.links[i]["kind"] == "sidewalk")
        link = game.walking.links[index]
        start = link["b"] if link["a"] == origin else link["a"]
        citizen = self.walker(game, index, start)
        citizen.distance, citizen.walk_next = citizen.path_length, crossing_index
        crossing = game.walking.crossings[0]
        session.elapsed = crossing["green_seconds"] + 1 - crossing["offset"]
        self.assertFalse(pedestrian_green(crossing, session.elapsed))
        game.advance_citizen(session, citizen, .1)
        self.assertTrue(citizen.waiting)
        self.assertEqual(citizen.walk_link, index)
        session.elapsed = crossing["cycle"] - crossing["offset"]
        game.advance_citizen(session, citizen, .1)
        self.assertEqual(citizen.walk_link, crossing_index)
        self.assertFalse(citizen.waiting)
        previous = citizen.distance
        session.elapsed += crossing["green_seconds"] + 1
        game.advance_citizen(session, citizen, .1)
        self.assertGreater(citizen.distance, previous)

    def test_zebra_traffic_gap_and_player_hit_recovery_preserve_the_citizen(self):
        game, index, link, session = self.crossing_game(False)
        crossing = game.walking.crossings[0]
        session.point, session.speed = (40, 0), 10
        self.assertFalse(game.crossing_clear(session, crossing, 1.1))
        session.heading = math.pi
        self.assertTrue(game.crossing_clear(session, crossing, 1.1))
        citizen = self.walker(game, index, link["a"])
        citizen.distance = citizen.path_length / 2
        session.citizens, session.point, session.heading = [citizen], (60, 0), 0
        game.hit_crossing_citizens(session, [(40, 0), (60, 0)], {})
        self.assertTrue(session.pedestrian_collision)
        self.assertEqual(session.speed, 6)
        self.assertEqual(citizen.hit["until"], 3)
        point = game.citizen_point(citizen)
        session.elapsed = 2.99
        game.advance_citizen(session, citizen, 2.99)
        self.assertEqual(game.citizen_point(citizen), point)
        session.elapsed = 3
        game.advance_citizen(session, citizen, .01)
        self.assertEqual(game.citizen_point(citizen), point)
        session.elapsed = 3.5
        game.advance_citizen(session, citizen, .5)
        self.assertLess(citizen.distance, citizen.path_length / 2)
        self.assertEqual(citizen.id, "walker")
        self.assertTrue(citizen.retreating)

    def test_unloaded_crossings_clamp_and_recovery_retreats_only_to_the_entry(self):
        game, index, link, session = self.crossing_game()
        citizen = self.walker(game, index, link["a"])
        citizen.distance, citizen.waiting = citizen.path_length / 2, True
        game.advance_citizen(session, citizen, 600, catch_up=True)
        self.assertEqual(citizen.distance, citizen.path_length)
        self.assertFalse(citizen.waiting)
        citizen.hit = {"at": 0, "until": 3}
        session.elapsed = 600
        game.advance_citizen(session, citizen, 600, catch_up=True)
        self.assertEqual(citizen.distance, 0)
        self.assertTrue(citizen.retreating)

    def test_swept_hit_still_detects_a_citizen_who_finished_crossing_during_the_move(self):
        game, index, link, session = self.crossing_game(False)
        citizen = self.walker(game, index, link["a"])
        citizen.distance = citizen.path_length - 2.5
        before = {citizen.id: (citizen, game.citizen_point(citizen),
                              (index, citizen.walk_origin, citizen.path))}
        session.citizens, session.elapsed = [citizen], 4
        game.advance_citizen(session, citizen, 4)
        self.assertNotEqual(citizen.walk_link, index)
        session.point, session.speed = (58, 4), 10
        game.hit_crossing_citizens(session, [(48, 4), (58, 4)], before)
        self.assertTrue(session.pedestrian_collision)
        self.assertEqual(citizen.walk_link, index)
        self.assertIsNotNone(citizen.hit)
        self.assertLess(citizen.distance, citizen.path_length)

    def test_paths_stay_outside_roads_and_split_at_buildings(self):
        sidewalks = Sidewalks(self.roads([[(40, 6), (60, 6), (60, 15), (40, 15)]]))
        paths = sidewalks.paths(sidewalks.edges[0])
        self.assertEqual({side for side, _ in paths}, {-1, 1})
        self.assertGreater(len(paths), 2)
        for side, points in paths:
            self.assertTrue(sidewalks.safe(*points))
            self.assertTrue(all(abs(p[1]) > 5 for p in points))
        self.assertFalse(sidewalks.safe((30, 7), (70, 7)))
        self.assertFalse(sidewalks.safe((30, 7), (30, -7)))
        self.assertFalse(sidewalks.safe((50, 8), (51, 8)))

    def test_crossing_permission_never_exempts_an_overlapping_flyover(self):
        roads = self.roads()
        road = (roads.nodes["a"], roads.nodes["b"])
        self.assertTrue(Sidewalks(roads).safe((50, -7), (50, 7), allowed_roads=[road]))
        roads.edges["bridge"] = replace(roads.edges["ab"], id="bridge", way=2, layer="1", bridge="yes")
        self.assertFalse(Sidewalks(roads).safe((50, -7), (50, 7), allowed_roads=[road]))

    def test_narrow_buildings_between_samples_cannot_be_crossed(self):
        sidewalks = Sidewalks(self.roads([[(40.8, 6), (41.2, 6), (41.2, 9), (40.8, 9)]]))
        for _, points in sidewalks.paths(sidewalks.edges[0]):
            self.assertTrue(sidewalks.safe(*points))
            if points[0][1] > 0:
                self.assertFalse(points[0][0] < 41 < points[1][0])

    def test_pedestrian_paths_do_not_cross_reserved_taxi_bays(self):
        roads = self.roads()
        roads.document["taxi_bays"] = [{"polygon": [[30, 4.9], [33, 8], [57, 8], [60, 4.9]]}]
        sidewalks = Sidewalks(roads)
        self.assertFalse(sidewalks.safe((40, 7), (50, 7)))
        self.assertTrue(sidewalks.safe((40, 9), (50, 9)))
        self.assertTrue(all(sidewalks.safe(*points) for _, points in sidewalks.paths(roads.edges["ab"])))

    def test_spawned_citizens_and_their_paths_avoid_flyovers(self):
        roads = self.roads()
        roads.nodes.update({"c": (50, -30), "d": (50, 30)})
        flyover = Edge("cd", "c", "d", 2, 60, "Flyover", "Flyover", "primary",
                       False, "1", "yes", "no", width=10)
        roads.edges[flyover.id] = flyover
        roads.places = [{"point": [50, 0], "category": "shop=mall"}]
        game = self.game(roads)
        self.assertTrue(game.sidewalks.popular_citizen_cells)
        self.assertTrue(all(game.sidewalks.safe(*path)
                            for paths in game.sidewalks.popular_citizen_cells.values()
                            for _, _, path, _, _ in paths))
        session = SimpleNamespace(point=(50, 0), rng=random.Random(2026), elapsed=0, citizens=[])
        for _ in range(100):
            game.spawn_citizen(session)
        self.assertEqual(len(session.citizens), 100)
        for citizen in session.citizens:
            for a, b in zip(citizen.path, citizen.path[1:]):
                self.assertTrue(game.sidewalks.safe(a, b))
                self.assertGreaterEqual(segment_distance(a, b, roads.nodes["c"], roads.nodes["d"]), 5.35)
            self.assertLessEqual(math.dist(session.point, game.citizen_point(citizen)), 220)

    def test_motorways_and_trunk_roads_are_not_spawn_paths(self):
        for kind in ("motorway", "trunk"):
            roads = self.roads()
            edge = roads.edges["ab"]
            roads.edges["ab"] = Edge(edge.id, edge.a, edge.b, edge.way, edge.length,
                                     edge.name, edge.zh, kind, False, "0", "no", "no", width=10)
            game = self.game(roads)
            session = SimpleNamespace(point=(50, 0), rng=random.Random(2026), elapsed=0, citizens=[])
            game.spawn_citizen(session)
            self.assertEqual(session.citizens, [], kind)

    def test_spawns_stay_on_outer_sidewalks_along_parallel_main_roads(self):
        roads = self.roads()
        roads.nodes.update({"c": (75, 14), "d": (25, 14)})
        roads.edges["ab"] = Edge("ab", "a", "b", 1, 100, "First", "First", "primary",
                                 True, "0", "no", "no", width=10)
        roads.edges["cd"] = Edge("cd", "c", "d", 2, 50, "Second", "Second", "secondary",
                                 True, "0", "no", "no", width=10)
        game = self.game(roads)
        session = SimpleNamespace(point=(50, 7), rng=random.Random(2026), elapsed=0, citizens=[])
        for _ in range(50):
            game.spawn_citizen(session)
        self.assertEqual(len(session.citizens), 50)
        self.assertTrue(all(not (25 <= x <= 75 and 0 < y < 14)
                            for x, y in map(game.citizen_point, session.citizens)))
        self.assertFalse(game.sidewalks.safe((10, 7), (90, 7)))
        for point in [(10, 7), (90, 7), (50, -7), (50, 21)]:
            self.assertTrue(game.sidewalks.safe(point, point), point)

    def test_nathan_road_median_is_not_a_spawn_path(self):
        roads = RoadMap(Path(__file__).resolve().parents[1] / "data" / "district.json")
        sidewalks = Sidewalks(roads)
        point = (75.33, -129.13)
        self.assertFalse(sidewalks.nearby(point, .1))

    def test_bridges_block_sidewalks_but_tunnels_do_not(self):
        for layer, bridge, tunnel, blocked in [
            ("0", "yes", "no", True),
            ("1", "no", "no", True),
            ("-1", "no", "yes", False),
        ]:
            roads = self.roads()
            roads.nodes.update({"c": (50, -30), "d": (50, 30)})
            roads.edges["cd"] = Edge("cd", "c", "d", 2, 60, "Other", "Other", "primary",
                                     False, layer, bridge, tunnel, width=10)
            sidewalks = Sidewalks(roads)
            self.assertEqual(sidewalks.safe((50, 7), (50, 7)), not blocked)

    def test_spawning_does_not_fall_back_when_flyover_blocks_all_paths(self):
        roads = self.roads()
        roads.nodes.update({"c": (50, -30), "d": (50, 30)})
        roads.edges["cd"] = Edge("cd", "c", "d", 2, 60, "Flyover", "Flyover", "primary",
                                 False, "1", "yes", "no", width=200)
        game = self.game(roads)
        session = SimpleNamespace(point=(50, 0), rng=random.Random(2026), elapsed=0, citizens=[])
        game.spawn_citizen(session)
        self.assertEqual(session.citizens, [])

    def test_entering_new_areas_uses_prepared_geometry(self):
        sidewalks = Sidewalks(self.roads())
        self.assertEqual(set(sidewalks.cache), {edge.id for edge in sidewalks.edges})
        with patch.object(sidewalks, "safe", side_effect=AssertionError("Geometry rebuilt during movement")):
            for point in ((0, 0), (50, 0), (100, 0)):
                self.assertTrue(sidewalks.nearby(point, 20))

    def test_population_cells_contain_only_safe_paths_inside_their_bounds(self):
        sidewalks = Sidewalks(self.roads())
        self.assertTrue(sidewalks.citizen_cells)
        for (x, y), paths in sidewalks.citizen_cells.items():
            for _, _, path, _, _ in paths:
                self.assertTrue(sidewalks.safe(*path))
                for point in path:
                    self.assertLessEqual(x * CITIZEN_CELL_SIZE - 1e-8, point[0])
                    self.assertLessEqual(point[0], (x + 1) * CITIZEN_CELL_SIZE + 1e-8)
                    self.assertLessEqual(y * CITIZEN_CELL_SIZE - 1e-8, point[1])
                    self.assertLessEqual(point[1], (y + 1) * CITIZEN_CELL_SIZE + 1e-8)

    def test_popular_paths_follow_safe_sidewalks_within_destination_radius(self):
        roads = self.roads()
        roads.bounds = [-20, -40, 520, 40]
        roads.nodes["b"] = (500, 0)
        roads.edges["ab"] = replace(roads.edges["ab"], length=500)
        roads.places = [{"point": [50, 0], "category": "shop=mall"}]
        roads.map_labels = [{"point": [250, 0], "kind": "estate"},
                            {"point": [450, 0], "kind": "carpark"}]
        sidewalks = Sidewalks(roads)
        self.assertIn((0, 0), sidewalks.popular_citizen_cells)
        self.assertIn((2, 0), sidewalks.popular_citizen_cells)
        self.assertNotIn((4, 0), sidewalks.popular_citizen_cells)
        for paths in sidewalks.popular_citizen_cells.values():
            for _, _, path, _, _ in paths:
                self.assertTrue(sidewalks.safe(*path))
                for point in path:
                    self.assertLessEqual(min(math.dist(point, centre) for centre in [(50, 0), (250, 0)]),
                                         100 + 1e-8)

    def test_path_sampling_and_bounce_preserve_arbitrary_timestep(self):
        self.assertEqual(path_pose(((0, 0), (10, 0), (10, 10)), 15), (10, 5))
        self.assertEqual(advance_walk(9, 1, 2, 10), (9, -1))
        self.assertEqual(advance_walk(1, -1, 2, 10), (1, 1))
        self.assertEqual(advance_walk(3, 1, 40, 10), (3, 1))


if __name__ == "__main__":
    unittest.main()
