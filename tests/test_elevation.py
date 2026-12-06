import json
import math
from pathlib import Path
import unittest

from elevation import road_profiles, road_junctions, surface_pose, slope_speed_limit
from game import Game, RuleError, Session
from roads import DRIVING, Edge, RoadMap, project
from tools.prepare_elevation import (
    apply_pilot_reference, building_height, building_min_height, limit_road_grades,
    reconstruct_ground_beneath_parks,
    road_layer_offset,
)

ROOT = Path(__file__).resolve().parents[1]


class ElevationTests(unittest.TestCase):
    def test_gas_driveway_joins_road_to_forecourt_height(self):
        roads = RoadMap.__new__(RoadMap)
        roads.nodes = {"a": (-50, 0), "b": (50, 0)}
        roads.elevation = {"node_heights": {"a": 2, "b": 2}}
        edge = Edge(id="ab", a="a", b="b", way=1, length=100, name="", zh="",
                    kind="residential", oneway=False, layer="0", bridge="no", tunnel="no")
        bay = {"edges": ["ab"], "start": (0, 0), "point": (0, 25), "heading": math.pi / 2,
               "radius": 5, "distance": 25, "height": 12,
               "polygon": [(-6, -2), (-6, 30), (6, 30), (6, -2)]}
        roads.gas_bays_by_edge = {"ab": [bay]}
        self.assertEqual(roads.surface(edge, (0, 0), math.pi / 2)["height"], 2)
        self.assertEqual(roads.surface(edge, (0, 5), math.pi / 2)["height"], 2)
        self.assertEqual(roads.surface(edge, (0, 15), math.pi / 2)["height"], 7)
        self.assertEqual(roads.surface(edge, (0, 15), math.pi / 2)["grade"], .5)
        self.assertEqual(roads.surface(edge, (0, 25), math.pi / 2)["height"], 12)

    def test_grade_limiting_converges_on_long_reverse_ordered_roads(self):
        nodes = {str(i): [i, 0] for i in range(302)}
        edges = [{"a": str(i), "b": str(i + 1)} for i in reversed(range(301))]
        heights = {node: 1000.0 for node in nodes}
        heights["0"] = 0.0
        limit_road_grades(nodes, edges, heights)
        self.assertAlmostEqual(heights["301"], 301 * .12)
        for edge in edges:
            self.assertLessEqual(abs(heights[edge["a"]] - heights[edge["b"]]), .12000001)

    def test_retained_pilot_restores_profile_and_rejects_stale_geometry(self):
        district = json.loads((ROOT / "data/district.json").read_text())
        elevation = json.loads((ROOT / "data/elevation.json").read_text())
        reference = json.loads((ROOT / "data/pilot-reference.json").read_text())
        package = {"node_heights": dict(elevation["node_heights"])}
        apply_pilot_reference(district, package, reference)
        self.assertEqual(package["pilot"], reference["pilot"])
        self.assertEqual(package["node_quality"], reference["node_quality"])
        for node, anchor in reference["anchors"].items():
            self.assertAlmostEqual(package["node_heights"][node], anchor["height"], places=5)
        edge = next(edge for edge in district["edges"] if edge["id"] == reference["pilot"]["ground"])
        original_way = edge["way"]
        edge["way"] = -1
        with self.assertRaisesRegex(ValueError, "road geometry changed"):
            apply_pilot_reference(district, package, reference)
        edge["way"] = original_way
        node = next(iter(reference["anchors"]))
        district["nodes"][node] = [999999, 999999]
        with self.assertRaisesRegex(ValueError, "geometry changed"):
            apply_pilot_reference(district, package, reference)

    def test_pilot_rejects_incompatible_anchor_heights(self):
        from tools.prepare_pilot import fit_anchor_heights
        document = {"nodes": {"a": [0, 0], "b": [1, 0]}, "edges": [{"a": "a", "b": "b"}]}
        with self.assertRaisesRegex(ValueError, "anchors conflict"):
            fit_anchor_heights(document, {"a": 0, "b": 0}, {"a": 0, "b": 10})

    def test_raised_park_ground_uses_outside_samples_without_changing_other_terrain(self):
        grid = {"origin": [0, 0], "spacing": 10, "width": 11, "height": 11,
                "values": [15 if 20 <= x <= 80 and 20 <= y <= 80 else 7
                           for y in range(0, 110, 10) for x in range(0, 110, 10)]}
        footprint = {"kind": "park", "layer": "2",
                     "points": [[20, 20], [80, 20], [80, 80], [20, 80], [20, 20]]}
        corrected = reconstruct_ground_beneath_parks(grid, [footprint])
        self.assertEqual(corrected["values"][5 * 11 + 5], 7)
        self.assertEqual(corrected["values"][0], grid["values"][0])
        self.assertEqual(grid["values"][5 * 11 + 5], 15)
        self.assertEqual(reconstruct_ground_beneath_parks(grid, [{**footprint, "layer": "0"}]), grid)

    def test_flyover_roofs_are_not_packaged_as_buildings(self):
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        elevation = json.loads((ROOT / "data/elevation.json").read_text())
        district = json.loads((ROOT / "data/district.json").read_text())
        ways = {item["id"]: item["tags"] for item in source["elements"]
                if item["type"] == "way" and "tags" in item}
        self.assertEqual(ways[1429930361]["building"], "roof")
        self.assertEqual(ways[1429930361]["layer"], "4")
        buildings = {item["osm_way"] for item in elevation["buildings"]}
        self.assertEqual({shape["osm_way"] for shape in district["backdrop"] if shape["kind"] == "roof"},
                         {way for way, tags in ways.items() if tags.get("building") == "roof"})
        self.assertTrue(buildings.isdisjoint({1429930361, 1375568987, 1431338189}))
        self.assertIn(160323946, buildings)  # Nearby Prosperous Garden apartment block.

    def test_building_types_and_uses_are_preserved_for_visual_styles(self):
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        elevation = json.loads((ROOT / "data/elevation.json").read_text())
        tags = {item["id"]: item["tags"] for item in source["elements"]
                if item["type"] == "way" and "building" in item.get("tags", {})}
        metadata = {item["osm_way"]: item for item in elevation["buildings"]}
        self.assertEqual(metadata[160323946]["building_type"], tags[160323946]["building"])
        self.assertEqual(metadata[102411832]["building_type"], tags[102411832]["building"])
        self.assertEqual(metadata[102411832]["building_use"], tags[102411832]["shop"])
        self.assertEqual(metadata[26379391]["building_layer"], tags[26379391]["layer"])

    def test_under_flyover_site_office_preserves_temporary_and_prefabricated_tags(self):
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        elevation = json.loads((ROOT / "data/elevation.json").read_text())
        tags = next(item["tags"] for item in source["elements"]
                    if item["type"] == "way" and item["id"] == 640289316)
        building = next(item for item in elevation["buildings"] if item["osm_way"] == 640289316)
        self.assertEqual(building["temporary"], tags.get("temporary") == "yes")
        self.assertEqual(building["prefabricated"], tags.get("building:prefabricated") == "yes")
        self.assertEqual(building["height"], 6.4)

    def test_road_lane_and_surface_tags_reach_the_render_dataset(self):
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        district = json.loads((ROOT / "data/district.json").read_text())
        tags = next(item["tags"] for item in source["elements"]
                    if item["type"] == "way" and item["id"] == 4793007)
        roads = [edge for edge in district["edges"] if edge["way"] == 4793007]
        self.assertTrue(roads)
        self.assertTrue(all(edge["lanes"] == tags["lanes"] and edge["surface"] == tags["surface"]
                            for edge in roads))

    def junction(self):
        nodes = {"a": (-100, 0), "b": (0, 0), "c": (100, 0), "d": (0, 100)}
        heights = {"a": 0, "b": 5, "c": 10, "d": 15}
        edges = [Edge(key, a, b, way, 100, "", "", kind, False, "0", "no", "no", width=width)
                 for key, a, b, way, kind, width in [
                     ("ab", "a", "b", 1, "primary", 16), ("bc", "b", "c", 1, "primary", 16),
                     ("bd", "b", "d", 2, "residential", 8)]]
        profiles = road_profiles(nodes, heights, edges)
        junctions = road_junctions(nodes, edges, profiles, DRIVING["widths"])
        return nodes, heights, edges, profiles, junctions

    def test_main_road_keeps_grade_and_side_road_matches_entire_overlap(self):
        nodes, heights, edges, profiles, junctions = self.junction()
        self.assertEqual(profiles["ab"], [.05, .05])
        self.assertEqual(profiles["bc"], [.05, .05])
        self.assertNotIn("ab", junctions)
        self.assertNotIn("bc", junctions)
        for x in (-4, -2, 0, 2, 4):
            main = edges[0] if x < 0 else edges[1]
            for y in (0, 2, 4, 6, 8):
                a = surface_pose(nodes, heights, main, (x, y), 0, profiles, junctions)
                b = surface_pose(nodes, heights, edges[2], (x, y), 0, profiles, junctions)
                self.assertAlmostEqual(a["height"], b["height"])
                self.assertAlmostEqual(a["grade"], b["grade"])
        at = lambda y: surface_pose(nodes, heights, edges[2], (2, y), math.pi / 2, profiles, junctions)
        for y in (8.2, 16.2):
            self.assertLess(abs(at(y - 1e-5)["height"] - at(y + 1e-5)["height"]), 1e-4)
            self.assertLess(abs(at(y - 1e-5)["grade"] - at(y + 1e-5)["grade"]), 1e-4)
        y, h = 12, 1e-5
        self.assertAlmostEqual(at(y)["grade"], (at(y + h)["height"] - at(y - h)["height"]) / (2 * h), places=7)
        self.assertEqual(junctions, road_junctions(nodes, list(reversed(edges)), profiles, DRIVING["widths"]))

    def test_priority_blends_respect_actual_width_reverse_edges_and_separate_levels(self):
        from dataclasses import replace
        nodes, heights, edges, profiles, _ = self.junction()
        reverse = replace(edges[2], id="db", a="d", b="b")
        nodes.update({"u": nodes["b"], "v": nodes["d"]})
        heights.update({"u": 30, "v": 40})
        deck = replace(edges[2], id="bridge", a="u", b="v", way=3, bridge="yes", layer="1")
        all_edges = [*edges, reverse, deck]
        profiles = road_profiles(nodes, heights, all_edges)
        junctions = road_junctions(nodes, all_edges, profiles, DRIVING["widths"])
        self.assertNotIn("bridge", junctions)
        for y in (0, 4, 8, 12, 16, 20, 50):
            self.assertAlmostEqual(
                surface_pose(nodes, heights, edges[2], (2, y), 0, profiles, junctions)["height"],
                surface_pose(nodes, heights, reverse, (2, y), 0, profiles, junctions)["height"])

    def test_smooth_ramp_preserves_heights_and_continuous_grade(self):
        nodes = {"a": (0, 0), "b": (100, 0), "c": (200, 0), "d": (300, 0)}
        heights = {"a": 0, "b": 0, "c": 10, "d": 10}
        edges = [Edge(key, a, b, 1, 100, "", "", "primary", False, "0", "no", "no")
                 for key, a, b in [("ab", "a", "b"), ("bc", "b", "c"), ("cd", "c", "d")]]
        profiles = road_profiles(nodes, heights, edges)
        at = lambda edge, x: surface_pose(nodes, heights, edge, (x, 0), 0, profiles)
        self.assertEqual(at(edges[1], 125)["height"], 1.5625)
        self.assertEqual(at(edges[1], 125)["grade"], .1125)
        for before, after in zip(edges, edges[1:]):
            x = nodes[before.b][0]
            self.assertEqual(at(before, x)["height"], at(after, x)["height"])
            self.assertEqual(at(before, x)["grade"], at(after, x)["grade"])
            self.assertLess(abs(at(before, x - .001)["pitch"] - at(after, x + .001)["pitch"]), .0001)
        for x in range(101):
            self.assertTrue(0 <= at(edges[1], 100 + x)["height"] <= 10)
        reverse = Edge("reverse", "c", "b", 1, 100, "", "", "primary", False, "0", "no", "no")
        reverse_profiles = road_profiles(nodes, heights, [*edges, reverse])
        for x in (100, 125, 150, 175, 200):
            self.assertAlmostEqual(surface_pose(nodes, heights, reverse, (x, 0), 0, reverse_profiles)["height"],
                                   at(edges[1], x)["height"])
        self.assertEqual(profiles, road_profiles(nodes, heights, list(reversed(edges))))

    def test_junctions_flatten_and_disconnected_levels_do_not_blend(self):
        nodes = {"a": (0, 0), "b": (100, 0), "c": (200, 0), "d": (100, 100),
                 "u": (0, 0), "v": (100, 0)}
        heights = {"a": 0, "b": 5, "c": 15, "d": 5, "u": 30, "v": 40}
        edge = lambda key, a, b: Edge(key, a, b, 1, 100, "", "", "primary", False, "0", "no", "no")
        edges = [edge("ab", "a", "b"), edge("bc", "b", "c")]
        profiles = road_profiles(nodes, heights, edges)
        self.assertAlmostEqual(profiles["ab"][1], 1 / 15)
        self.assertAlmostEqual(profiles["bc"][0], 1 / 15)
        fork = road_profiles(nodes, heights, [*edges, edge("bd", "b", "d"), edge("uv", "u", "v")])
        self.assertEqual(fork["ab"][1], 0)
        self.assertEqual(fork["bc"][0], 0)
        self.assertEqual(fork["uv"], [.1, .1])

    def test_shared_surface_equations(self):
        edge = Edge("ab", "a", "b", 1, 100, "", "", "primary", False, "0", "no", "no")
        nodes, heights = {"a": (0, 0), "b": (100, 0)}, {"a": 5, "b": 15}
        self.assertEqual(surface_pose(nodes, heights, edge, (50, 2), 0),
                         {"height": 10, "grade": .1, "pitch": math.atan(.1)})
        self.assertEqual(surface_pose(nodes, heights, edge, (50, 0), math.pi)["grade"], -.1)
        self.assertEqual(slope_speed_limit(40, .1), 32)
        self.assertEqual(surface_pose(nodes, None, edge, (50, 0), 0)["height"], 0)

    def test_building_height_provenance(self):
        self.assertEqual(building_height({"height": "255"})[0], 255)
        self.assertEqual(building_height({"building:levels": "10"}), (32, "estimated-levels-times-3.2m"))
        for value in ("NaN", "-1", "bad", "10000"):
            self.assertEqual(building_height({"height": value}), (18, "estimated-default-18m"))

    def test_building_min_height_prefers_explicit_height_to_levels(self):
        self.assertEqual(building_min_height({"min_height": "7.5", "building:min_level": "4"}), 7.5)
        self.assertEqual(building_min_height({"building:min_level": "3"}), 9.6)
        self.assertEqual(building_min_height({"min_height": "bad", "building:min_level": "2"}), 6.4)
        self.assertEqual(building_min_height({"min_height": "-1"}), 0)

    def test_packaged_building_preserves_tagged_clearance(self):
        package = json.loads((ROOT / "data/elevation.json").read_text())
        building = next(item for item in package["buildings"] if item["osm_way"] == 25608839)
        self.assertEqual(building["min_height"], 20)
        self.assertGreater(building["height"], building["min_height"])

    def test_road_layer_offsets_apply_without_bridge_or_tunnel_tags(self):
        edge = {"layer": "1", "bridge": "no", "tunnel": "no"}
        self.assertEqual(road_layer_offset(edge), 6)
        edge["layer"] = "2"
        self.assertEqual(road_layer_offset(edge), 12)
        edge["layer"] = "-1"
        self.assertEqual(road_layer_offset(edge), -6)
        edge.update(layer="0", bridge="yes")
        self.assertEqual(road_layer_offset(edge), 6)
        edge.update(bridge="no", tunnel="yes")
        self.assertEqual(road_layer_offset(edge), -6)
        edge.update(tunnel="building_passage")
        self.assertEqual(road_layer_offset(edge), 0)

    def test_packaged_curves_preserve_unblended_heights_and_all_junctions_connect(self):
        roads = RoadMap(ROOT / "data/district.json")
        node_surfaces = {}
        for edge in roads.edges.values():
            a, b = roads.nodes[edge.a], roads.nodes[edge.b]
            low, high = sorted(roads.elevation["node_heights"][node] for node in (edge.a, edge.b))
            for t in (0, .1, .25, .5, .75, .9, 1):
                point = tuple(a[i] + (b[i] - a[i]) * t for i in range(2))
                height = roads.surface(edge, point, 0)["height"]
                self.assertTrue(math.isfinite(height), edge.id)
                if (edge.id not in roads.elevation["road_junctions"]
                        and edge.id not in roads.elevation["tunnel_profiles"]):
                    self.assertGreaterEqual(height, low - 1e-9, edge.id)
                    self.assertLessEqual(height, high + 1e-9, edge.id)
            for node, point in ((edge.a, a), (edge.b, b)):
                height = roads.surface(edge, point, 0)["height"]
                self.assertAlmostEqual(height, node_surfaces.setdefault(node, height), places=6, msg=node)
                if edge.id not in roads.elevation["road_junctions"]:
                    self.assertAlmostEqual(height, roads.elevation["node_heights"][node])

    def test_connected_forks_require_compatible_surface_heights(self):
        roads = RoadMap(ROOT / "data/district.json")
        roads.nodes = {"a": (0, 0), "b": (100, 0), "c": (200, 0), "d": (200, 0)}
        roads.elevation = {"node_heights": {"a": 5, "b": 5, "c": 5, "d": 17}}
        ground = Edge("ground", "b", "c", 1, 100, "", "", "primary", False, "0", "no", "no")
        deck = Edge("deck", "b", "d", 2, 100, "", "", "primary", False, "1", "yes", "no")
        roads.outgoing = {"b": [ground, deck]}
        roads.bounds = [-100, -100, 300, 100]
        match = roads.corridor_match((108, 0), 0, ground, check_body=False)
        self.assertEqual(match.edge.id, "ground")
        self.assertEqual(roads.surface(ground, (100, 0), 0)["height"],
                         roads.surface(deck, (100, 0), 0)["height"])

    def test_packaged_side_road_overlaps_match_the_highest_priority_surface(self):
        roads = RoadMap(ROOT / "data/district.json")
        samples = 0
        for key, owners in roads.elevation["road_junctions"].items():
            if key.startswith("~"):
                continue
            edge = roads.edges[key]
            a, b = roads.nodes[edge.a], roads.nodes[edge.b]
            length = math.dist(a, b)
            for t in (0, .025, .05, .1, .25, .5, .75, .9, .95, .975, 1):
                for side in (-.45, 0, .45):
                    offset = (edge.width or 10) * side / length
                    point = (a[0] + (b[0] - a[0]) * t - (b[1] - a[1]) * offset,
                             a[1] + (b[1] - a[1]) * t + (b[0] - a[0]) * offset)
                    covering = [owner for owner in owners if project(
                        point, roads.nodes[owner["a"]], roads.nodes[owner["b"]])[1] <= owner["radius"]]
                    if not covering:
                        continue
                    owner = min(covering, key=lambda o: (o["priority"], project(
                        point, roads.nodes[o["a"]], roads.nodes[o["b"]])[1] - o["radius"], o["id"]))
                    difference = abs(roads.surface(edge, point, 0)["height"] -
                                     roads.surface(roads.edges[owner["id"]], point, 0)["height"])
                    self.assertLessEqual(difference, .005, (key, owner["id"], point))
                    samples += 1
        self.assertGreater(samples, 10000)

    def test_pilot_level_and_server_speed_validation(self):
        roads = RoadMap(ROOT / "data/district.json")
        game = Game(roads)
        pilot = roads.elevation["pilot"]
        bridge, ground = roads.edges[pilot["bridge"]], roads.edges[pilot["ground"]]
        point = tuple(pilot["point"])
        heading = math.atan2(roads.nodes[bridge.b][1] - roads.nodes[bridge.a][1],
                             roads.nodes[bridge.b][0] - roads.nodes[bridge.a][0])
        self.assertGreater(roads.surface(bridge, point, heading)["height"]
                           - roads.surface(ground, point, heading)["height"], 4)
        self.assertNotIn(ground.id, [e.id for e in roads.corridor_edges(point, bridge)])
        # Select a steep real packaged edge, so the server rejects a flat-road cap.
        edge = max(roads.edges.values(), key=lambda e: abs(roads.surface(e, roads.nodes[e.a],
                   math.atan2(roads.nodes[e.b][1] - roads.nodes[e.a][1],
                              roads.nodes[e.b][0] - roads.nodes[e.a][0]))["grade"]))
        heading = math.atan2(roads.nodes[edge.b][1] - roads.nodes[edge.a][1],
                             roads.nodes[edge.b][0] - roads.nodes[edge.a][0])
        point = tuple((a + b) / 2 for a, b in zip(roads.nodes[edge.a], roads.nodes[edge.b]))
        session = Session("elevation-test", point, heading, edge.id, (edge.way,), paused=False)
        session.next_offer = session.next_citizen = math.inf
        payload = dict(x=point[0], y=point[1], heading=heading, speed=DRIVING["max_speed"], dt=0)
        with self.assertRaisesRegex(RuleError, "slope limit"):
            game.update_position(session, payload)
        payload["speed"] = roads.speed_limit(edge, point, heading)
        game.update_position(session, payload)
        self.assertEqual(session.speed, payload["speed"])

    def test_gascoigne_flyover_crosses_drivable_nathan_road(self):
        roads = RoadMap(ROOT / "data/district.json")
        upper = roads.edges["452590572:1:1172166368"]
        lower = roads.edges["102506132:4:4353485231"]
        point = (174.75, 539.13)
        self.assertEqual((upper.kind, upper.layer, upper.bridge), ("trunk", "1", "yes"))
        self.assertGreater(roads.surface(upper, point, 0)["height"]
                           - roads.surface(lower, point, 0)["height"], 5.65)
        for current, other in ((upper, lower), (lower, upper)):
            self.assertTrue(roads.body_fits(point, roads.angle(current), current))
            self.assertNotIn(other.id, {edge.id for edge in roads.corridor_edges(point, current)})


if __name__ == "__main__":
    unittest.main()
