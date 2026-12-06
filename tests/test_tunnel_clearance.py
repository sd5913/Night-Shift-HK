import math
import unittest
import warnings
from dataclasses import replace
from pathlib import Path

from elevation import surface_pose
from roads import DRIVING, Edge, RoadMap, project
from tunnel_clearance import (
    _ground, _interval, _owners_within_cap, _portal_approaches, _surface_lower_bound, _underground, correct_tunnel_clearance,
    fit_tunnel_clearance, resolve_tunnel_clearance,
)


ROOT = Path(__file__).resolve().parents[1]


def edge(key, a, b, way, length, *, tunnel="no", layer="0", width=10):
    return Edge(key, a, b, way, length, "", "", "primary", False, layer, "no", tunnel, width=width)


class TunnelClearanceTests(unittest.TestCase):
    def test_clearance_uses_ground_height_at_overlap_not_distant_endpoint(self):
        nodes = {"a": (-10, 0), "b": (10, 0), "c": (0, -100), "d": (0, 100)}
        heights = {"a": 3, "b": 3, "c": 0, "d": 20}
        tunnel = edge("t", "a", "b", 1, 20, tunnel="yes", layer="-1", width=2)
        ground = edge("g", "c", "d", 2, 200, width=2)
        corrected, profiles, junctions, pieces, _ = correct_tunnel_clearance(
            nodes, heights, [tunnel, ground], DRIVING["widths"])
        self.assertEqual((corrected["a"], corrected["b"]), (3, 3))
        for x in (-1, 0, 1):
            for y in (-1, 0, 1):
                point = (x, y)
                self.assertGreaterEqual(
                    surface_pose(nodes, corrected, ground, point, 0, profiles, junctions, pieces)["height"]
                    - surface_pose(nodes, corrected, tunnel, point, 0, profiles, junctions, pieces)["height"], 6)

    def test_local_ground_bound_includes_junction_owners_and_zeroed_tangents(self):
        nodes = {"a": (-10, 0), "b": (10, 0), "c": (0, -20), "d": (0, 20),
                 "e": (-10, -20), "f": (10, 20)}
        heights = {"a": 0, "b": 0, "c": 2, "d": 12, "e": 1, "f": 9}
        tunnel = edge("t", "a", "b", 1, 20, tunnel="yes", layer="-1", width=4)
        ground = edge("g", "c", "d", 2, 40, width=4)
        owner = edge("o", "e", "f", 3, math.dist(nodes["e"], nodes["f"]), width=4)
        profiles = {"g": [.25, .25], "o": [.1, .2]}
        entry = {"id": "o", "a": "e", "b": "f", "node": "e", "priority": 0,
                 "radius": 2, "profile": profiles["o"]}
        junctions = {"g": [entry]}
        bound = _surface_lower_bound(nodes, heights, tunnel, 2, .2, .8, ground, profiles,
                                     junctions, {"g": ground, "o": owner}, {"c", "d", "e", "f"})
        for zero_ground in range(4):
            for zero_owner in range(4):
                ground_profile = [0 if zero_ground & (1 << i) else value for i, value in enumerate(profiles["g"])]
                owner_profile = [0 if zero_owner & (1 << i) else value for i, value in enumerate(profiles["o"])]
                for x in range(-6, 7):
                    for y in range(-2, 3):
                        height = surface_pose(nodes, heights, ground, (x, y), 0,
                                              {"g": ground_profile, "o": owner_profile},
                                              {"g": [{**entry, "profile": owner_profile}]})["height"]
                        self.assertLessEqual(bound, height + 1e-8)

    def test_tunnel_clearance_checks_only_nearby_surface_roads(self):
        class CountingWidths(dict):
            calls = 0

            def get(self, key, default=None):
                self.calls += 1
                return super().get(key, default)

        nodes = {"a": (-100, 0), "b": (100, 0), "c": (0, -20), "d": (0, 20)}
        heights = {"a": 0, "b": 0, "c": 10, "d": 10}
        tunnel = edge("t", "a", "b", 1, 200, tunnel="yes", layer="-1")
        ground = replace(edge("g", "c", "d", 2, 40), width=None)
        surfaces = [ground]
        for i in range(500):
            a, b = f"x{i}", f"y{i}"
            nodes[a], nodes[b] = (2000 + i * 20, -50), (2000 + i * 20, 50)
            heights[a] = heights[b] = 10
            surfaces.append(replace(edge(f"g{i}", a, b, 1000 + i, 100), width=None))
        tunnels = [tunnel]
        for i in range(1, 20):
            a, b = f"ta{i}", f"tb{i}"
            nodes[a], nodes[b] = (-100, -i * 300), (100, -i * 300)
            heights[a] = heights[b] = 0
            tunnels.append(edge(f"t{i}", a, b, 2000 + i, 200, tunnel="yes", layer="-1"))
        widths = CountingWidths(DRIVING["widths"])
        corrected, profiles, junctions, pieces, _ = correct_tunnel_clearance(
            nodes, heights, [*tunnels, *surfaces], widths)
        self.assertIn("t", pieces)
        self.assertGreaterEqual(
            surface_pose(nodes, corrected, ground, (0, 0), 0, profiles, junctions, pieces)["height"]
            - surface_pose(nodes, corrected, tunnel, (0, 0), 0, profiles, junctions, pieces)["height"], 6)
        self.assertLess(widths.calls, 4000)

    def test_junction_owner_bounds_cover_only_overlap_and_include_parents(self):
        nodes = {"a": (3, 1), "b": (7, 1), "c": (0, 0), "d": (10, 0)}
        heights = {"a": 0, "b": 0, "c": 10, "d": 10}
        tunnel = edge("t", "a", "b", 1, 4, tunnel="yes", layer="-1")
        owner = {"id": "o", "a": "c", "b": "d", "profile": [0, 0]}
        pieces = {"o": [[0, 10], [.3, 0], [.7, 0], [1, 10]]}
        junctions = {"t": [owner]}
        self.assertTrue(_owners_within_cap(nodes, heights, tunnel, 1, 0, 1, 0, junctions, pieces))
        self.assertFalse(_owners_within_cap(nodes, heights, tunnel, 1, 0, 1, -1, junctions, pieces))
        pieces["o"].insert(2, [.5, 1])
        self.assertFalse(_owners_within_cap(nodes, heights, tunnel, 1, 0, 1, 0, junctions, pieces))
        pieces["o"].pop(2)
        parent = {"id": "parent", "a": "c", "b": "d", "profile": [0, 0]}
        junctions["o"] = [parent]
        self.assertFalse(_owners_within_cap(nodes, heights, tunnel, 1, 0, 1, 0, junctions, pieces))

    def test_unsafe_junction_blending_closes_tunnel(self):
        nodes = {"a": (0, 0), "b": (100, 0), "c": (100, 20), "d": (20, -3), "e": (20, -1)}
        heights = {node: 10 for node in nodes}
        tunnel = replace(edge("t", "a", "b", 1, 100, tunnel="yes", layer="-1", width=2), kind="tertiary")
        main = edge("m", "a", "c", 2, 102, tunnel="yes", layer="-1", width=2)
        ground = edge("g", "d", "e", 3, 2, width=2)
        with self.assertRaisesRegex(ValueError, "clearance.*junction blending.*t"):
            correct_tunnel_clearance(nodes, heights, [tunnel, main, ground], DRIVING["widths"])
        *_, closed = resolve_tunnel_clearance(nodes, heights, [tunnel, main, ground], DRIVING["widths"], set())
        self.assertIn("1:a:b", closed)

    def test_oblique_overlap_reverse_profile_and_smooth_ramps(self):
        nodes = {"a": (0, 0), "b": (200, 0), "c": (75, -30), "d": (125, 30)}
        heights = {"a": 5, "b": 5, "c": 8, "d": 12}
        tunnel = edge("t", "a", "b", 1, 200, tunnel="yes", layer="-1")
        reverse = replace(tunnel, id="reverse", a="b", b="a")
        ground = edge("g", "c", "d", 2, math.dist(nodes["c"], nodes["d"]), width=14)
        heights, profiles, junctions, pieces, _ = correct_tunnel_clearance(
            nodes, heights, [tunnel, reverse, ground], DRIVING["widths"])
        at = lambda e, p, heading=0: surface_pose(nodes, heights, e, p, heading, profiles, junctions, pieces)
        for x in range(60, 141):
            for y in range(-5, 6):
                p = (x, y)
                if project(p, nodes["c"], nodes["d"])[1] <= 7:
                    self.assertGreaterEqual(at(ground, p)["height"] - at(tunnel, p)["height"], 6)
                self.assertAlmostEqual(at(tunnel, p)["height"], at(reverse, p)["height"], places=9)
        for t, _ in pieces["t"][1:-1]:
            x = t * 200
            self.assertLess(abs(at(tunnel, (x - 1e-5, 0))["grade"]
                                - at(tunnel, (x + 1e-5, 0))["grade"]), 1e-4)
        for x in (20, 50, 80, 120, 150, 180):
            numerical = (at(tunnel, (x + 1e-4, 0))["height"]
                         - at(tunnel, (x - 1e-4, 0))["height"]) / .0002
            self.assertAlmostEqual(at(tunnel, (x, 0))["grade"], numerical, places=6)
        for x in range(201):
            self.assertLessEqual(abs(at(tunnel, (x, 0))["grade"]), .120001)

    def test_connected_portal_approach_is_exempt_and_building_passage_unchanged(self):
        nodes = {"a": (-20, 0), "b": (-2, 0), "c": (0, 0), "d": (3, 0), "e": (15, 0),
                 "f": (0, 30), "g": (20, 30)}
        heights = {node: 5 for node in nodes}
        edges = [edge("g1", "a", "b", 1, 18), edge("g2", "b", "c", 1, 2),
                 edge("t1", "c", "d", 2, 3, tunnel="yes", layer="-1"),
                 edge("t2", "d", "e", 2, 12, tunnel="yes", layer="-1"),
                 edge("passage", "f", "g", 3, 20, tunnel="building_passage")]
        corrected, profiles, junctions, pieces, _ = correct_tunnel_clearance(nodes, heights, edges, DRIVING["widths"])
        self.assertEqual(corrected, heights)
        self.assertNotIn("t1", pieces)
        self.assertNotIn("t2", pieces)
        self.assertNotIn("passage", pieces)
        for e in edges:
            for node in (e.a, e.b):
                self.assertAlmostEqual(surface_pose(nodes, corrected, e, nodes[node], 0,
                                                    profiles, junctions, pieces)["height"], 5)

    def test_connected_portal_branch_is_open_but_independent_crossing_keeps_clearance(self):
        nodes = {"a": (-20, 0), "b": (-10, 0), "c": (0, 0), "d": (160, 0),
                 "e": (0, 2), "f": (130, -10), "g": (130, 10)}
        heights = {node: 0 for node in nodes}
        tunnel = edge("t", "c", "d", 3, 160, tunnel="yes", layer="-1", width=4)
        reverse = replace(tunnel, id="reverse", a="d", b="c")
        ground = edge("crossing", "f", "g", 4, 20, width=4)
        edges = [edge("approach1", "a", "b", 1, 10, width=4),
                 edge("approach2", "b", "c", 1, 10, width=4),
                 edge("branch", "b", "e", 2, math.dist(nodes["b"], nodes["e"]), width=4),
                 tunnel, reverse, ground]
        corrected, profiles, junctions, pieces, openings = correct_tunnel_clearance(
            nodes, heights, edges, DRIVING["widths"])
        self.assertTrue(any(low == 0 and high > 0 for low, high in openings["t"]))
        self.assertTrue(all(high <= 25 / 160 for _, high in openings["t"]))
        self.assertEqual(openings["reverse"],
                         [[1 - high, 1 - low] for low, high in reversed(openings["t"])])
        point = (130, 0)
        surface = surface_pose(nodes, corrected, ground, point, 0, profiles, junctions, pieces)["height"]
        underpass = surface_pose(nodes, corrected, tunnel, point, 0, profiles, junctions, pieces)["height"]
        self.assertGreaterEqual(surface - underpass, 6)

    def test_portal_opening_does_not_allow_an_unusable_ramp(self):
        nodes = {"a": (-20, 0), "b": (-10, 0), "c": (0, 0), "d": (10, 0), "e": (0, 2)}
        heights = {"a": 0, "b": 0, "c": 0, "d": -6, "e": 0}
        edges = [edge("approach1", "a", "b", 1, 10, width=4),
                 edge("approach2", "b", "c", 1, 10, width=4),
                 edge("branch", "b", "e", 2, math.dist(nodes["b"], nodes["e"]), width=4),
                 edge("t", "c", "d", 3, 10, tunnel="yes", layer="-1", width=4)]
        with self.assertRaisesRegex(ValueError, "Portal opening.*grade"):
            correct_tunnel_clearance(nodes, heights, edges, DRIVING["widths"])

    def test_portal_fit_is_bounded_and_preserves_pilot_anchors(self):
        nodes = {"a": (-20, 0), "b": (-10, 0), "c": (0, 0), "d": (10, 0), "e": (0, 2)}
        heights = {"a": 0, "b": 0, "c": 0, "d": -3, "e": 0}
        edges = [edge("approach1", "a", "b", 1, 10, width=4),
                 edge("approach2", "b", "c", 1, 10, width=4),
                 edge("branch", "b", "e", 2, math.dist(nodes["b"], nodes["e"]), width=4),
                 edge("t", "c", "d", 3, 10, tunnel="yes", layer="-1", width=4)]
        corrected, _, _, _, openings, changes = fit_tunnel_clearance(nodes, heights, edges, DRIVING["widths"], set())
        self.assertIn("t", openings)
        self.assertLess(corrected["c"], heights["c"])
        self.assertIn("c", changes)
        self.assertLessEqual(max(item["original"] - item["fitted"] for item in changes.values()), 5)
        self.assertEqual(heights["c"], 0)
        with self.assertRaisesRegex(ValueError, "pilot anchor"):
            fit_tunnel_clearance(nodes, heights, edges, DRIVING["widths"], {"c"})
        with self.assertRaisesRegex(ValueError, "exceeds 5 m"):
            fit_tunnel_clearance(nodes, {**heights, "d": -10}, edges, DRIVING["widths"], set())

    def test_unfittable_tunnel_is_closed_without_disabling_other_clearance_checks(self):
        nodes = {"a": (-20, 0), "b": (-10, 0), "c": (0, 0), "d": (10, 0), "e": (0, 2),
                 "f": (100, 0), "g": (120, 0), "h": (110, -10), "i": (110, 10)}
        heights = {"a": 0, "b": 0, "c": 0, "d": -10, "e": 0,
                   "f": -8, "g": -8, "h": 0, "i": 0}
        edges = [edge("approach1", "a", "b", 1, 10, width=4),
                 edge("approach2", "b", "c", 1, 10, width=4),
                 edge("branch", "b", "e", 2, math.dist(nodes["b"], nodes["e"]), width=4),
                 edge("t", "c", "d", 3, 10, tunnel="yes", layer="-1", width=4),
                 edge("safe", "f", "g", 3, 20, tunnel="yes", layer="-1", width=4),
                 edge("crossing", "h", "i", 4, 20, width=4)]
        corrected, profiles, junctions, pieces, openings, changes, closed = resolve_tunnel_clearance(
            nodes, heights, edges, DRIVING["widths"], set())
        self.assertEqual(set(closed), {"3:c:d"})
        self.assertIn("exceeds 5 m", closed["3:c:d"])
        self.assertIn("safe", profiles)
        self.assertIn("safe", pieces)
        point = (110, 0)
        self.assertGreaterEqual(
            surface_pose(nodes, corrected, edges[-1], point, 0, profiles, junctions, pieces)["height"]
            - surface_pose(nodes, corrected, edges[-2], point, 0, profiles, junctions, pieces)["height"], 6)
        self.assertNotIn("t", openings)
        self.assertEqual(changes, {})
        self.assertEqual(corrected, heights)

    def test_portal_opening_does_not_exempt_an_unconnected_crossing(self):
        nodes = {"a": (-20, 0), "b": (-10, 0), "c": (0, 0), "d": (160, 0),
                 "e": (0, 2), "f": (0, -10), "g": (0, 10)}
        heights = {node: 0 for node in nodes}
        edges = [edge("approach1", "a", "b", 1, 10, width=4),
                 edge("approach2", "b", "c", 1, 10, width=4),
                 edge("branch", "b", "e", 2, math.dist(nodes["b"], nodes["e"]), width=4),
                 edge("t", "c", "d", 3, 160, tunnel="yes", layer="-1", width=4),
                 edge("crossing", "f", "g", 4, 20, width=4)]
        with self.assertRaisesRegex(ValueError, "Tunnel clearance conflicts"):
            correct_tunnel_clearance(nodes, heights, edges, DRIVING["widths"])

    def test_district_footprints_and_central_kowloon_bypass(self):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            roads = RoadMap(ROOT / "data/district.json")
        self.assertFalse(any("Tunnel clearance may be overridden" in str(w.message) for w in caught))
        physical = {}
        for e in roads.edges.values():
            physical.setdefault((e.way, *sorted((e.a, e.b))), e)
        tunnel = [e for e in physical.values() if _underground(e)]
        ground = [e for e in physical.values() if _ground(e)]
        exempt = _portal_approaches(tunnel, ground)
        samples, bypass_samples = 0, 0
        for e in tunnel:
            a, b = roads.nodes[e.a], roads.nodes[e.b]
            dx, dy = b[0] - a[0], b[1] - a[1]
            length = math.hypot(dx, dy)
            for surface in ground:
                if surface.id in exempt[e.id]:
                    continue
                c, d = roads.nodes[surface.a], roads.nodes[surface.b]
                reach = roads.radius(e) + roads.radius(surface)
                if (max(a[0], b[0]) + reach < min(c[0], d[0]) or
                    max(c[0], d[0]) + reach < min(a[0], b[0]) or
                    max(a[1], b[1]) + reach < min(c[1], d[1]) or
                    max(c[1], d[1]) + reach < min(a[1], b[1])):
                    continue
                overlap = _interval(a, b, c, d, reach)
                if overlap is None:
                    continue
                for i in range(11):
                    t = overlap[0] + (overlap[1] - overlap[0]) * i / 10
                    for j in range(-4, 5):
                        side = roads.radius(e) * j / 4
                        point = (a[0] + dx * t - dy * side / length,
                                 a[1] + dy * t + dx * side / length)
                        if project(point, c, d)[1] > roads.radius(surface) + 1e-8:
                            continue
                        difference = roads.surface(surface, point, 0)["height"] - roads.surface(e, point, 0)["height"]
                        self.assertGreaterEqual(difference, 6, (e.id, surface.id, point))
                        samples += 1
                        if e.id == "504423499:2:13108582004" and surface.id == "1389172580:0:12859244962":
                            bypass_samples += 1
        self.assertGreater(samples, 500)
        self.assertGreater(bypass_samples, 0)


if __name__ == "__main__":
    unittest.main()
