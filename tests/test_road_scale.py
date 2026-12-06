import json
import math
from pathlib import Path
import tempfile
import unittest

from roads import DRIVING, RoadMap, straight_join
from tools.prepare_map import boundary_ends, infer_turn_restriction, non_taxi_restriction, taxi_restricted, xy
from tools.prepare_road_widths import GAP, MIN_WIDTH, parallel_spacing, prepare, tagged_width

ROOT = Path(__file__).resolve().parents[1]


class RoadScaleTests(unittest.TestCase):
    def test_inferred_turn_uses_direction_and_requires_a_plausible_junction(self):
        nodes = {"a": [-10, 0], "j": [0, 0], "left": [0, -10], "right": [0, 10]}
        edges = [
            {"id": "in", "way": 1, "a": "a", "b": "j"},
            {"id": "left", "way": 2, "a": "j", "b": "left"},
            {"id": "right", "way": 2, "a": "j", "b": "right"},
        ]
        relation = {"id": 42, "tags": {"restriction": "only_left_turn"},
                    "members": [{"type": "way", "role": "from", "ref": 1},
                                {"type": "node", "role": "via", "ref": "j"}]}
        rule, audit = infer_turn_restriction(relation, nodes, edges)
        self.assertEqual((rule["from_edge"], rule["to_edge"]), ("in", "left"))
        self.assertEqual(audit["id"], 42)
        self.assertIsNone(infer_turn_restriction(relation, nodes, edges[:1]))
        self.assertIsNone(infer_turn_restriction(relation, nodes, [edges[0], edges[2]]))
        self.assertIsNone(infer_turn_restriction({**relation, "members": relation["members"][:1]}, nodes, edges))

    def test_conditional_restriction_notes_do_not_hide_unknown_rules(self):
        self.assertIn("estimated", non_taxi_restriction(
            {"restriction:conditional": "no_left_turn @ (lenght>7)"}))
        self.assertIn("bus", non_taxi_restriction(
            {"restriction:bus:conditional": "give_way @ (franchised)", "note:type": "traffic_control"}))
        self.assertIsNone(non_taxi_restriction({"restriction:conditional": "no_left_turn @ (length>3)"}))
        self.assertIsNone(non_taxi_restriction({"restriction:conditional": "no_left_turn @ (weight>7)"}))
        self.assertIsNone(non_taxi_restriction({"restriction:conditional": "no_left_turn @ (length>7"}))
        self.assertIsNone(non_taxi_restriction({"restriction:conditional": "no_left_turn @ (length>7)",
                                                "restriction:motorcar:conditional": "no_left_turn @ (Mo-Fr)"}))

    def test_map_boundaries_mark_only_clipped_osm_ways(self):
        source = {"elements": [
            {"type": "node", "id": 1, "lat": 22.314, "lon": 114.168},
            {"type": "node", "id": 2, "lat": 22.314, "lon": 114.169},
            {"type": "node", "id": 3, "lat": 22.314, "lon": 114.170},
            {"type": "node", "id": 4, "lat": 22.314, "lon": 114.1685},
            {"type": "way", "id": 10, "nodes": [1, 2, 3], "tags": {"highway": "residential"}},
            {"type": "way", "id": 11, "nodes": [1, 4], "tags": {"highway": "residential"}},
        ]}
        document = {"nodes": {"1": [0, 0], "2": [1, 0], "4": [.5, 0]},
                    "edges": [{"id": "10:0:1", "way": 10, "a": "1", "b": "2"},
                              {"id": "10:0:2", "way": 10, "a": "2", "b": "1"},
                              {"id": "11:0:1", "way": 11, "a": "1", "b": "4"}]}
        self.assertEqual(boundary_ends(source, document, lambda point: point[0] < 0),
                         [{"edge": "10:0:1", "node": "2"}])

    def test_taxi_restrictions_follow_specific_access_tags(self):
        self.assertFalse(taxi_restricted({"vehicle": "no", "taxi": "yes"}))
        self.assertTrue(taxi_restricted({"vehicle": "no", "bus": "yes"}))
        self.assertTrue(taxi_restricted({"access": "private"}))
        self.assertTrue(taxi_restricted({"motorcar": "yes", "taxi": "no"}))
        self.assertFalse(taxi_restricted({"access": "yes"}))

    def test_olympian_park_station_roads_are_retained_and_drivable(self):
        roads = RoadMap(ROOT / "data/district.json")
        expected = {185084381: False, 185084385: False, 185084426: False, 185084428: False,
                    185084387: True, 314017119: True}
        for way, restricted in expected.items():
            edges = [edge for edge in roads.edges.values() if edge.way == way and not edge.wrongway]
            self.assertTrue(edges, way)
            for edge in edges:
                self.assertEqual(edge.restricted, restricted)
                point = tuple((a + b) / 2 for a, b in zip(roads.nodes[edge.a], roads.nodes[edge.b]))
                self.assertTrue(roads.body_fits(point, roads.angle(edge), edge), edge.id)
        self.assertTrue(any(edge.covered == "yes" for edge in roads.edges.values()))

    def test_central_park_side_roads_are_connected_and_drivable(self):
        roads = RoadMap(ROOT / "data/district.json")
        for way in (1365726722, 101515908):
            edges = [edge for edge in roads.edges.values() if edge.way == way and not edge.wrongway]
            self.assertTrue(edges, way)
            for edge in edges:
                self.assertFalse(edge.restricted)
                point = tuple((a + b) / 2 for a, b in zip(roads.nodes[edge.a], roads.nodes[edge.b]))
                self.assertTrue(roads.body_fits(point, roads.angle(edge), edge), edge.id)
        pairs = {(edge.way, edge.a, edge.b) for edge in roads.edges.values() if not edge.wrongway}
        self.assertIn((1365726722, "288991212", "1172166356"), pairs)
        self.assertIn((101515908, "1172166356", "1172166412"), pairs)
        self.assertIn((1365726722, "12647507206", "13464191437"), pairs)
        self.assertIn((1467999747, "13464191437", "288991214"), pairs)
        self.assertTrue(any(edge.way == 102548820 and not edge.restricted for edge in roads.edges.values()))

    def test_straight_merge_tolerance_and_real_collider_deduplication(self):
        self.assertTrue(straight_join([(0, 0), (1, 0)], (2, .01)))
        self.assertFalse(straight_join([(0, 0), (1, 0)], (2, .04)))
        self.assertFalse(straight_join([(0, 0), (100, 0)], (200, 1)))
        roads = RoadMap(ROOT / "data/district.json")
        duplicates = [next(iter(roads.edges.values()))] * 3
        self.assertEqual(len(roads.collider_segments(duplicates)), 1)
        edges = list(roads.edges.values())
        self.assertLess(len(roads.collider_segments(edges)), len(edges) / 2)

    def test_waterloo_short_slip_road_cannot_block_main_road(self):
        roads = RoadMap(ROOT / "data/district.json")
        side = roads.edges["102640421:1:6357916725"]
        main = roads.edges["1212555896:1:6357916726"]
        point = (448.7525, -274.046)
        heading = roads.angle(main)
        self.assertTrue(roads.body_fits(point, heading, main))
        self.assertTrue(roads.body_fits(point, heading, side))
        match = roads.corridor_match(point, heading, side)
        self.assertIsNotNone(match)
        self.assertEqual(match.edge.way, main.way)

    def test_width_tags_and_lane_estimates(self):
        self.assertEqual(tagged_width({"highway": "primary", "lanes": "2"}), (6, "estimated-osm-lanes-times-3m"))
        self.assertEqual(tagged_width({"highway": "residential", "lanes": "1", "oneway": "yes"})[0], 3)
        self.assertEqual(tagged_width({"highway": "residential", "width": "4.5 m", "lanes": "2"}), (4.5, "osm-width"))
        self.assertAlmostEqual(tagged_width({"highway": "service", "width": "10 ft"})[0], 3.048)
        for invalid in ("NaN", "-3", "100", "3;4"):
            self.assertEqual(tagged_width({"highway": "service", "width": invalid})[1], "estimated-road-class")

    def test_parallel_roads_shrink_but_junctions_and_stacked_crossings_do_not(self):
        nodes = {"a": [0, 0], "b": [100, 0], "c": [0, 4.6], "d": [100, 4.6]}
        first = dict(a="a", b="b", way=1, layer="0", bridge="no", tunnel="no")
        second = dict(a="c", b="d", way=2, layer="0", bridge="no", tunnel="no")
        self.assertEqual(parallel_spacing(first, second, nodes, set()), 4.6)
        self.assertIsNone(parallel_spacing(first, dict(second, layer="1", bridge="yes"), nodes, set()))
        self.assertIsNone(parallel_spacing(first, dict(second, a="b"), nodes, {"b"}))
        document = {"version": "fixture", "nodes": nodes, "edges": [
            dict(first, id="one", kind="residential"), dict(second, id="two", kind="primary"),
        ]}
        source = {"elements": [
            {"type": "way", "id": 1, "tags": {"highway": "residential", "lanes": "1"}},
            {"type": "way", "id": 2, "tags": {"highway": "primary", "lanes": "2"}},
            {"type": "way", "id": 1},  # Overpass repeats untagged skeletons.
        ]}
        result = prepare(document, source)
        widths = [item["width"] for item in result["values"].values()]
        self.assertTrue(all(width >= MIN_WIDTH for width in widths))
        self.assertLessEqual(sum(widths) / 2 + GAP, 4.6)
        self.assertEqual(result["conflicts"], [])
        nodes["c"][1] = nodes["d"][1] = 2
        self.assertEqual(len(prepare(document, source)["conflicts"]), 1)

    def test_close_pairs_at_short_connectors_are_recorded_as_junction_overlaps(self):
        nodes = {"a": [0, 0], "b": [10, 0], "c": [0, 2], "d": [10, 2]}
        document = {"version": "fixture", "nodes": nodes, "edges": [
            dict(id="one", a="a", b="b", way=1),
            dict(id="two", a="c", b="d", way=2),
            dict(id="connector", a="a", b="c", way=3),
        ]}
        source = {"elements": [
            {"type": "way", "id": way, "tags": {"highway": "service"}} for way in (1, 2, 3)
        ]}
        result = prepare(document, source)
        self.assertEqual(result["conflicts"], [])
        self.assertEqual([item["edges"] for item in result["junction_overlaps"]], [["one", "two"]])
        nodes["b"][0] = nodes["d"][0] = 100
        self.assertEqual(len(prepare(document, source)["conflicts"]), 1)
        nodes["b"][0] = nodes["d"][0] = 10
        document["edges"][2]["layer"] = "1"
        self.assertEqual(len(prepare(document, source)["conflicts"]), 1)

    def test_tagged_lane_transition_is_recorded_as_junction_overlap(self):
        nodes = {"a": [0, 0], "b": [20, 0], "c": [50, 0], "d": [20, 1], "e": [50, 1]}
        document = {"version": "fixture", "nodes": nodes, "edges": [
            dict(id="one", a="b", b="c", way=1),
            dict(id="two", a="d", b="e", way=2),
        ]}
        source = {"elements": [
            {"type": "way", "id": 1, "tags": {"highway": "service", "placement": "transition", "separation:right": "no"}},
            {"type": "way", "id": 2, "tags": {"highway": "service", "placement": "transition", "separation:left": "no"}},
        ]}
        self.assertEqual(len(prepare(document, source)["conflicts"]), 1)
        document["edges"].extend([dict(id="first-approach", a="a", b="b", way=1),
                                  dict(id="second-approach", a="a", b="d", way=2)])
        result = prepare(document, source)
        self.assertEqual(result["conflicts"], [])
        self.assertEqual([item["edges"] for item in result["junction_overlaps"]], [["one", "two"]])
        source["elements"][1]["tags"].pop("separation:left")
        self.assertEqual(len(prepare(document, source)["conflicts"]), 1)

    def test_packaged_widths_are_reproducible_and_every_constraint_has_clearance(self):
        document = json.loads((ROOT / "data/district.json").read_text())
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        package = json.loads((ROOT / "data/road-widths.json").read_text())
        regenerated = prepare(document, source)
        for field in ("values", "spacing_checks", "audit", "conflicts", "junction_overlaps", "warnings"):
            self.assertEqual(package[field], regenerated[field])
        conflicts = {frozenset(item["edges"]) for item in package["conflicts"]}
        self.assertIn(frozenset(("111048522:0:1266044559", "1018505752:2:9394240640")), conflicts)
        self.assertTrue({
            frozenset(("263354425:0:1184307078", "1395944889:1:12921071424")),
            frozenset(("263354425:1:8044314637", "1395944889:1:12921071424")),
            frozenset(("272254647:0:2772111178", "272254652:0:6702368661")),
            frozenset(("1418296168:1:13110380030", "1418296169:0:6283852188")),
            frozenset(("950169794:0:10864971480", "950169795:0:8796274193")),
        } <= {frozenset(item["edges"]) for item in package["junction_overlaps"]})
        self.assertGreater(package["audit"]["spacing_constrained"], 50)
        edge_ids = {}
        for edge in document["edges"]:
            key = ":".join(map(str, (edge["way"], *sorted((edge["a"], edge["b"])))))
            edge_ids.setdefault(key, edge["id"])
        for check in package["spacing_checks"]:
            first_edge, second_edge = edge_ids[check["first"]], edge_ids[check["second"]]
            if frozenset((first_edge, second_edge)) in conflicts:
                continue
            first, second = (package["values"][check[key]]["width"] for key in ("first", "second"))
            self.assertLessEqual((first + second) / 2 + GAP, check["spacing_m"] + 1e-8)

    def test_nathan_road_short_connector_remains_drivable(self):
        roads = RoadMap(ROOT / "data/district.json")
        previous = roads.edges["436371172:1:9891388476"]
        connector = roads.edges["436371172:2:9125470663"]
        following = roads.edges["987256904:0:5057028185"]
        self.assertLess(connector.length, .5)
        point = (193.14069793709123, 478.4369422355976)
        self.assertTrue(roads.body_fits(point, 1.0668896195141204, previous))
        current = previous
        heading = roads.angle(following)
        a, b = roads.nodes[following.a], roads.nodes[following.b]
        for distance in (.2, .5, 1, 2, 4):
            point = tuple(a[i] + (b[i] - a[i]) * distance / math.dist(a, b) for i in range(2))
            match = roads.corridor_match(point, heading, current)
            self.assertIsNotNone(match, point)
            current = match.edge
        self.assertEqual(current.id, following.id)

    def test_short_osm_segments_between_retained_nodes_are_present(self):
        document = json.loads((ROOT / "data/district.json").read_text())
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        nodes = document["nodes"]
        edges = {(edge["way"], edge["a"], edge["b"]) for edge in document["edges"]}
        checked = 0
        for way in source["elements"]:
            if way["type"] != "way" or "highway" not in way.get("tags", {}):
                continue
            for start, end in zip(way["nodes"], way["nodes"][1:]):
                a, b = str(start), str(end)
                if a not in nodes or b not in nodes or not 0 < math.dist(nodes[a], nodes[b]) < .5:
                    continue
                self.assertTrue((way["id"], a, b) in edges or (way["id"], b, a) in edges,
                                (way["id"], a, b))
                checked += 1
        self.assertGreater(checked, 1)

    def test_real_ferry_ching_ping_gap_taxi_fit_and_reverse_width(self):
        roads = RoadMap(ROOT / "data/district.json")
        side = roads.edges["485635353:2:6505945379"]
        main = roads.edges["1067815827:9:13108528146"]
        nodes = roads.document["nodes"]
        spacing = parallel_spacing(vars_edge(side), vars_edge(main), nodes, set())
        self.assertAlmostEqual(spacing, 4.5979747153)
        self.assertLessEqual(roads.radius(side) + roads.radius(main) + GAP, spacing)
        self.assertLess(side.width, 3.01)
        self.assertLess(main.width, 6.01)
        for edge in (side, main):
            reverse = roads.edges[f"~{edge.id}"]
            self.assertEqual(reverse.width, edge.width)
            a, b = roads.nodes[edge.a], roads.nodes[edge.b]
            point = tuple((x + y) / 2 for x, y in zip(a, b))
            heading = math.atan2(b[1] - a[1], b[0] - a[0])
            self.assertTrue(roads.body_fits(point, heading, edge))
        self.assertGreater(DRIVING["taxi_length"], DRIVING["taxi_width"])
        self.assertLess(DRIVING["taxi_width"], min(side.width, main.width))

    def test_geographic_metres_are_unchanged(self):
        document = json.loads((ROOT / "data/district.json").read_text())
        source = json.loads((ROOT / "data/source.osm.json").read_text())
        raw_nodes = {str(item["id"]): item for item in source["elements"] if item["type"] == "node"}
        for key in ("6505945379", "13108528146", "7121972975"):
            raw = raw_nodes[key]
            self.assertEqual(document["nodes"][key], xy(raw["lat"], raw["lon"]))
        roads = RoadMap(ROOT / "data/district.json")
        for edge in roads.edges.values():
            self.assertLess(abs(math.dist(roads.nodes[edge.a], roads.nodes[edge.b]) - edge.length), .006)

    def test_stale_package_is_an_explicit_error(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "map.json"
            path.write_text('{"version":"new"}')
            path.with_name("road-widths.json").write_text('{"map_version":"old"}')
            with self.assertRaisesRegex(ValueError, "Road-width package is stale"):
                RoadMap(path)


def vars_edge(edge):
    return {name: getattr(edge, name) for name in ("a", "b", "way", "layer", "bridge", "tunnel")}
