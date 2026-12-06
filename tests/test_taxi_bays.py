import math
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from pedestrians import segment_distance
from roads import DRIVING, Edge
from taxi_bays import TaxiQueue, build_taxi_bays, point_in_bay


class TaxiBayTests(unittest.TestCase):
    def bay(self, length=80, stand=(40, 3)):
        edge = Edge("road", "a", "b", 1, length, "Road", "Road", "residential",
                    True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (length, 0)},
                                edges={edge.id: edge}, radius=lambda _: 1.5, document={"backdrop": []},
                                permanent_closures=set())
        return build_taxi_bays(roads, [{"id": "stand", "kind": "taxi", "point": stand}])[0]

    def test_bay_adds_a_single_lane_without_consuming_the_through_road(self):
        bay = self.bay()
        self.assertTrue(point_in_bay((bay["point"][0], 3), bay))
        self.assertFalse(point_in_bay((bay["point"][0], 0), bay))
        self.assertFalse(point_in_bay((bay["point"][0], 4.6), bay))
        for point in bay["slots"]:
            self.assertTrue(point_in_bay(tuple(point), bay))
        self.assertLessEqual(bay["capacity"], 4)

    def test_short_road_shortens_bay_and_far_stand_remains_a_marker(self):
        bay = self.bay(16, (8, 3))
        self.assertEqual(bay["length"], 12)
        self.assertEqual(bay["capacity"], 1)
        self.assertTrue(all(2 <= p[0] <= 14 for p in bay["polygon"]))
        edge = Edge("road", "a", "b", 1, 80, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (80, 0)},
                                edges={edge.id: edge}, radius=lambda _: 1.5, document={"backdrop": []},
                                permanent_closures=set())
        with self.assertLogs("taxi_bays", level="WARNING"):
            self.assertEqual(build_taxi_bays(roads, [{"id": "far", "kind": "taxi", "point": (40, 100)}]), [])

    def test_short_nearest_segment_uses_connected_same_way(self):
        short = Edge("short", "a", "b", 1, 6, "Road", "", "residential",
                     True, "0", "no", "no", width=3)
        long = Edge("long", "b", "c", 1, 34, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (6, 0), "c": (40, 0)},
                                edges={e.id: e for e in (short, long)}, radius=lambda _: 1.5,
                                document={"backdrop": []}, permanent_closures=set())
        bays = build_taxi_bays(roads, [{"id": "stand", "kind": "taxi", "point": (4, 3)}])
        self.assertEqual([bay["edge"] for bay in bays], ["long"])

    def test_buildings_are_not_removed_to_make_room_for_a_bay(self):
        edge = Edge("road", "a", "b", 1, 80, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (80, 0)},
                                edges={edge.id: edge}, radius=lambda _: 1.5,
                                document={"backdrop": [{"kind": "building",
                                                       "points": [[30, 2], [40, 2], [40, 6], [30, 6]]}]},
                                permanent_closures=set())
        with self.assertLogs("taxi_bays", level="WARNING"):
            self.assertEqual(build_taxi_bays(roads, [{"id": "stand", "kind": "taxi", "point": (40, 3)}]), [])

    def test_building_index_checks_waiting_clearance_across_cell_boundaries(self):
        edge = Edge("road", "a", "b", 1, 80, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        distant = [{"kind": "building", "points": [[1000 + i * 50, 0], [1001 + i * 50, 0],
                                                     [1001 + i * 50, 1], [1000 + i * 50, 1]]}
                   for i in range(100)]
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (80, 0)}, edges={edge.id: edge},
                                radius=lambda _: 1.5, document={"backdrop": distant}, permanent_closures=set())
        feature = {"id": "stand", "kind": "taxi", "point": (40.2, 3)}
        with patch("pedestrians.segment_distance", wraps=segment_distance) as distance:
            self.assertEqual(len(build_taxi_bays(roads, [feature])), 1)
            self.assertLess(distance.call_count, 20)
        roads.document["backdrop"].append({"kind": "building",
                                           "points": [[40, 4.9], [41, 4.9], [41, 5.1], [40, 5.1]]})
        with self.assertLogs("taxi_bays", level="WARNING"):
            self.assertEqual(build_taxi_bays(roads, [feature]), [])

    def test_waiting_point_checks_nearby_road_across_cell_boundary(self):
        road = Edge("road", "a", "b", 1, 80, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        other = Edge("other", "c", "d", 2, 20, "Other", "", "residential",
                     True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (80, 0), "c": (40.4, 6.5), "d": (60.4, 6.5)},
                                edges={e.id: e for e in (road, other)}, radius=lambda _: 1.5,
                                document={"backdrop": []}, permanent_closures=set())
        with self.assertLogs("taxi_bays", level="WARNING"):
            self.assertEqual(build_taxi_bays(roads, [{"id": "stand", "kind": "taxi",
                                                       "point": (40.2, 3)}]), [])

    def test_overlapping_stands_share_no_reserved_lane_space(self):
        edge = Edge("road", "a", "b", 1, 80, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (80, 0)}, edges={edge.id: edge},
                                radius=lambda _: 1.5, document={"backdrop": []}, permanent_closures=set())
        with self.assertLogs("taxi_bays", level="WARNING"):
            bays = build_taxi_bays(roads, [{"id": "first", "kind": "taxi", "point": (40, 3)},
                                         {"id": "second", "kind": "taxi", "point": (45, 3)}])
        self.assertEqual([bay["id"] for bay in bays], ["first"])

    def test_conflicting_width_road_cannot_host_a_taxi_bay(self):
        edge = Edge("road", "a", "b", 1, 80, "Road", "", "residential",
                    True, "0", "no", "no", width=3)
        roads = SimpleNamespace(nodes={"a": (0, 0), "b": (80, 0)}, edges={edge.id: edge},
                                radius=lambda _: 1.5, document={"backdrop": []}, permanent_closures={"1:a:b"})
        with self.assertLogs("taxi_bays", level="WARNING"):
            self.assertEqual(build_taxi_bays(roads, [{"id": "stand", "kind": "taxi", "point": (40, 3)}]), [])

    def test_queue_advances_single_file_after_front_departure_without_overlap(self):
        bay = self.bay()
        queue = TaxiQueue.create(bay)
        initial = [pose["point"] for pose in queue.poses(bay)]
        for step in range(200):
            queue.advance(bay, .2, (step + 1) * .2, None, 0,
                          DRIVING["taxi_length"], DRIVING["taxi_width"])
            for first, second in zip(queue.taxis, queue.taxis[1:]):
                self.assertGreaterEqual(second["distance"] - first["distance"], 5 - 1e-8)
        self.assertLess(len(queue.taxis), len(initial))
        self.assertTrue(all(math.isfinite(coordinate) for pose in queue.poses(bay) for coordinate in pose["point"]))
