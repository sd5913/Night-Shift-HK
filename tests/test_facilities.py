import json
import math
import hashlib
import unittest
from pathlib import Path
from itertools import combinations
from unittest.mock import patch
from copy import deepcopy

from building_models import apply_building_models
from facilities import apply_facilities, walls_overlap
from map_streaming import VisualMap
from tools.prepare_facilities import build, facility_kind, ground_level, nearest_wall


ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"


class FacilityTests(unittest.TestCase):
    def test_all_facility_kinds_and_convenience_brand_rules(self):
        examples = {
            "circle-k": {"shop": "convenience", "brand:en": "Circle K"},
            "seven-eleven": {"shop": "convenience", "name": "7-11便利店"},
            "convenience": {"shop": "convenience", "brand": "Other Brand"},
            "mall": {"shop": "mall"},
            "restaurant": {"amenity": "restaurant"},
            "marketplace": {"amenity": "marketplace"},
            "street-vendor": {"shop": "street_vendor"},
            "fuel": {"amenity": "fuel"},
            "parking": {"amenity": "parking"},
            "multi-storey": {"amenity": "parking", "parking": "multi-storey"},
            "hospital": {"amenity": "hospital"},
            "clinic": {"amenity": "clinic"},
            "worship": {"amenity": "place_of_worship"},
            "temple": {"building": "temple"},
            "fire": {"amenity": "fire_station"},
            "police": {"amenity": "police"},
        }
        for expected, tags in examples.items():
            with self.subTest(kind=expected):
                self.assertEqual(facility_kind(tags), expected)
        self.assertEqual(facility_kind({"parking": "multi-storey"}), "multi-storey")
        self.assertIsNone(facility_kind({"shop": "supermarket"}))

    def test_private_indoor_and_non_ground_features_are_excluded(self):
        for tags in (
            {"access": "private"}, {"access": "no"}, {"indoor": "yes"},
            {"level": "1"}, {"level": "-1"}, {"location": "underground"},
            {"amenity": "parking", "parking": "underground"},
        ):
            with self.subTest(tags=tags):
                self.assertFalse(ground_level(tags))
        self.assertTrue(ground_level({"level": "0", "indoor": "no"}))
        self.assertTrue(ground_level({}))

    def test_roadside_parking_is_not_eligible_for_building_facades(self):
        for parking in ("street_side", "lane"):
            with self.subTest(parking=parking):
                self.assertFalse(ground_level({"amenity": "parking", "parking": parking}))
        self.assertTrue(ground_level({"amenity": "parking", "parking": "multi-storey"}))
        self.assertTrue(ground_level({"amenity": "parking", "parking": "surface"}))

    def test_selects_containing_facade_and_skips_replaced_buildings(self):
        footprint = {"kind": "building", "points": [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]}
        nearby = {"kind": "building", "points": [[10.1, 0], [12, 0], [12, 10], [10.1, 10], [10.1, 0]]}
        selected = nearest_wall([5, 5], [(7, footprint), (8, nearby)])
        self.assertEqual(selected[0], 7)
        self.assertIsNone(nearest_wall([9.9, 5], [(8, nearby)], [(7, footprint)]))

    def test_spatial_preparation_respects_large_replaced_building(self):
        source_path, district_path, models_path = Path("source"), Path("district"), Path("models")
        district = {"version": "test", "bounds": [-100, -100, 200, 200], "backdrop": [
            {"kind": "building", "points": [[0, 0], [100, 0], [100, 100], [0, 100]]},
            {"kind": "building", "points": [[-5, 40], [-1, 40], [-1, 60], [-5, 60]]},
        ]}
        source = {"elements": [{"type": "node", "id": 1, "lat": 0, "lon": 0,
                                "tags": {"amenity": "restaurant"}}]}
        models = {"features": [{"replaces": [0]}]}
        def read_bytes(path):
            return json.dumps({source_path: source, district_path: district, models_path: models}[path]).encode()
        with patch.object(Path, "read_bytes", read_bytes), patch("tools.prepare_facilities.xy", return_value=[1, 50]):
            package = build(source_path, district_path, models_path)
        self.assertEqual(package["coverage"]["excluded"]["no_nearby_facade"], 1)
        self.assertEqual(package["attachments"], [])

    def test_offline_package_rebuild_matches_the_checked_in_data(self):
        rebuilt = build(
            DATA / "facility-source.osm.json", DATA / "district.json",
            DATA / "building-models.json",
        )
        packaged = json.loads((DATA / "facilities.json").read_bytes())
        self.assertEqual(rebuilt, packaged)
        self.assertEqual(packaged["coverage"]["candidates"], 3114)
        self.assertEqual(packaged["coverage"]["candidates"],
                         packaged["coverage"]["attached"] + sum(packaged["coverage"]["excluded"].values()))
        self.assertEqual(packaged["coverage"]["excluded"]["overlap"],
                         sum(packaged["coverage"]["overlap_by_kind"].values()))
        self.assertGreater(packaged["coverage"]["excluded"]["overlap"], 0)
        self.assertGreater(packaged["coverage"]["excluded"]["no_nearby_facade"], 0)

    def test_facilities_attach_to_existing_walls_and_stream_with_their_buildings(self):
        document = json.loads((DATA / "district.json").read_bytes())
        document["elevation"] = json.loads((DATA / "elevation.json").read_bytes())
        apply_building_models(document, DATA)
        replaced = {
            index for feature in json.loads((DATA / "building-models.json").read_bytes())["features"]
            for index in feature["replaces"]
        }
        apply_facilities(document, DATA)

        package = json.loads((DATA / "facilities.json").read_bytes())
        source = json.loads((DATA / "facility-source.osm.json").read_bytes())
        roadside_ids = {
            f"osm-{element['type']}-{element['id']}" for element in source["elements"]
            if element.get("tags", {}).get("parking") in {"street_side", "lane"}
        }
        facility_ids = set()
        for attachment in package["attachments"]:
            index = attachment["building"]
            shape = document["backdrop"][index]
            self.assertEqual(shape["kind"], "building")
            self.assertNotIn(index, replaced)
            self.assertFalse(shape.get("model_replaced"))
            self.assertFalse(shape.get("model_reference"))
            self.assertEqual(shape["facilities"], attachment["facilities"])
            for facility in shape["facilities"]:
                self.assertGreaterEqual(math.dist(*facility["wall"]), .5)
                self.assertLessEqual(math.dist(*facility["wall"]), 8)
                self.assertTrue(any(
                    all(self._point_on_segment(point, a, b) for point in facility["wall"])
                    for a, b in zip(shape["points"], shape["points"][1:] + shape["points"][:1])
                ), (facility["id"], facility["wall"]))
                facility_ids.add(facility["id"])
            for first, second in combinations(shape["facilities"], 2):
                self.assertFalse(walls_overlap(first["wall"], second["wall"]))
        self.assertTrue(all(
            "facilities" in shape for shape in document["backdrop"]
            if shape["kind"] == "building"
        ))

        visual_map = VisualMap(document)
        streamed_ids = {
            facility["id"]
            for raw_chunk in visual_map.chunks.values()
            for shape in json.loads(raw_chunk)["backdrop"]
            for facility in shape.get("facilities", [])
        }
        self.assertEqual(streamed_ids, facility_ids)
        self.assertEqual(len(facility_ids), package["coverage"]["attached"])
        self.assertTrue(facility_ids.isdisjoint(roadside_ids))

    def test_overlap_detection_covers_duplicates_partial_overlap_and_distinct_walls(self):
        wall = [[0, 0], [6, 0]]
        self.assertTrue(walls_overlap(wall, wall))
        self.assertTrue(walls_overlap(wall, [[9, 0], [4, 0]]))
        self.assertFalse(walls_overlap(wall, [[6, 0], [12, 0]]))
        self.assertFalse(walls_overlap(wall, [[0, 1], [6, 1]]))
        self.assertFalse(walls_overlap(wall, [[3, -3], [3, 3]]))

    def test_overlap_selection_prefers_brands_and_is_independent_of_source_order(self):
        source_path, district_path, models_path = Path("source"), Path("district"), Path("models")
        district = {"version": "test", "bounds": [-20, -20, 20, 20], "backdrop": [
            {"kind": "building", "points": [[0, 0], [15, 0], [15, 10], [0, 10]]},
        ]}
        models = {"features": []}
        source = {"elements": [
            {"type": "node", "id": 1, "lat": 22.314, "lon": 114.1695,
             "tags": {"shop": "convenience"}},
            {"type": "node", "id": 2, "lat": 22.314, "lon": 114.1695,
             "tags": {"amenity": "restaurant"}},
            {"type": "node", "id": 3, "lat": 22.314, "lon": 114.1695,
             "tags": {"shop": "convenience", "brand": "Circle K"}},
        ]}
        def read_bytes(path):
            data = {source_path: source, district_path: district, models_path: models}
            return json.dumps(data[path]).encode()
        with patch.object(Path, "read_bytes", read_bytes):
            first = build(source_path, district_path, models_path)
            source["elements"].reverse()
            second = build(source_path, district_path, models_path)
        self.assertEqual(first["attachments"], second["attachments"])
        self.assertEqual(first["attachments"][0]["facilities"][0]["kind"], "circle-k")
        self.assertEqual(first["coverage"]["excluded"]["overlap"], 2)

    def test_short_footprint_edges_are_not_selected(self):
        footprint = {"points": [[0, 0], [.49, 0], [.49, .49], [0, .49]]}
        self.assertIsNone(nearest_wall([0, 0], [(0, footprint)]))
        footprint["points"] = [[0, 0], [.5, 0], [.5, .5], [0, .5]]
        self.assertGreaterEqual(math.dist(*nearest_wall([0, 0], [(0, footprint)])[1]), .5)

    def test_facility_download_endpoints_serve_the_packaged_inputs(self):
        from fastapi.testclient import TestClient
        from app import app
        client = TestClient(app)
        for endpoint, filename in (
            ("/api/facility-source", "facility-source.osm.json"),
            ("/api/facilities", "facilities.json"),
        ):
            response = client.get(endpoint)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.content, (DATA / filename).read_bytes())
            self.assertIn(filename, response.headers["content-disposition"])

    def test_runtime_rejects_short_or_overlapping_facades(self):
        document = json.loads((DATA / "district.json").read_bytes())
        package = json.loads((DATA / "facilities.json").read_bytes())
        original_read = Path.read_bytes
        for invalid in ("short", "overlap"):
            with self.subTest(invalid=invalid):
                modified = deepcopy(package)
                items = modified["attachments"][0]["facilities"]
                if invalid == "short":
                    a = items[0]["wall"][0]
                    items[0]["wall"] = [a, [a[0] + .49, a[1]]]
                else:
                    items.append({**items[0], "id": "osm-node-999999999999999"})
                def read_bytes(path):
                    if path == DATA / "facilities.json":
                        return json.dumps(modified).encode()
                    return original_read(path)
                with patch.object(Path, "read_bytes", read_bytes):
                    with self.assertRaisesRegex(ValueError, "facade"):
                        apply_facilities(deepcopy(document), DATA)

    def test_input_hashes_accept_lf_crlf_equivalence_but_reject_content_changes(self):
        document = json.loads((DATA / "district.json").read_bytes())
        package = json.loads((DATA / "facilities.json").read_bytes())
        original_read = Path.read_bytes
        inputs = {
            "district.json": "district_sha256",
            "building-models.json": "building_models_sha256",
            "facility-source.osm.json": "source_sha256",
        }
        for stored_ending, checkout_ending in ((b"\n", b"\r\n"), (b"\r\n", b"\n")):
            with self.subTest(stored=stored_ending, checkout=checkout_ending):
                modified = deepcopy(package)
                checkout = {}
                for filename, key in inputs.items():
                    lf = original_read(DATA / filename).replace(b"\r\n", b"\n")
                    if not lf.endswith(b"\n"):
                        lf += b"\n"
                    modified[key] = hashlib.sha256(lf.replace(b"\n", stored_ending)).hexdigest()
                    checkout[DATA / filename] = lf.replace(b"\n", checkout_ending)
                def read_bytes(path):
                    if path == DATA / "facilities.json":
                        return json.dumps(modified).encode()
                    return checkout.get(path, original_read(path))
                with patch.object(Path, "read_bytes", read_bytes):
                    apply_facilities(deepcopy(document), DATA)
                    for filename in inputs:
                        path = DATA / filename
                        unchanged = checkout[path]
                        checkout[path] += b" "
                        with self.subTest(changed=filename):
                            with self.assertRaisesRegex(ValueError, "stale"):
                                apply_facilities(deepcopy(document), DATA)
                        checkout[path] = unchanged

    @staticmethod
    def _point_on_segment(point, start, end):
        dx, dy = end[0] - start[0], end[1] - start[1]
        length = math.hypot(dx, dy)
        if not length:
            return False
        px, py = point[0] - start[0], point[1] - start[1]
        cross = abs(dx * py - dy * px) / length
        projection = (px * dx + py * dy) / (length * length)
        return cross <= .02 and -.002 <= projection <= 1.002


if __name__ == "__main__":
    unittest.main()
