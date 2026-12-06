import json
import gzip
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import app as app_module
from app import app, game, roads, visual_map
from map_streaming import VisualMap


class MapStreamingTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_static_cache_policy_revalidates_html_and_immutably_caches_fingerprints(self):
        html = self.client.get("/")
        self.assertEqual(html.status_code, 200)
        self.assertIn("no-cache", html.headers["cache-control"])
        asset = self.client.get("/app.mjs?v=cache-test")
        self.assertEqual(asset.status_code, 200)
        self.assertIn("immutable", asset.headers["cache-control"])
        plain_asset = self.client.get("/app.mjs")
        self.assertIn("max-age=3600", plain_asset.headers["cache-control"])

    def test_road_geometry_packages_are_versioned_and_missing_batches_fail(self):
        fingerprint = "a" * 64
        with tempfile.TemporaryDirectory() as temporary, \
                patch.object(app_module, "ROOT", Path(temporary)), \
                patch.object(app_module, "road_geometry_fingerprint", return_value=fingerprint):
            self.assertEqual(self.client.get("/api/road-geometry").json(), {"available": False})
            folder = Path(temporary) / "data" / "road-geometry" / fingerprint
            folder.mkdir(parents=True)
            (folder / "manifest.json").write_text(json.dumps({"fingerprint": fingerprint, "batches": 1}))
            (folder / "0.bin.gz").write_bytes(gzip.compress(b"road data"))
            self.assertEqual(self.client.get("/api/road-geometry").json()["batches"], 1)
            response = self.client.get(f"/api/road-geometry/{fingerprint}/0")
            self.assertEqual(response.content, b"road data")
            self.assertIn("immutable", response.headers["cache-control"])
            self.assertEqual(self.client.get(f"/api/road-geometry/{'b' * 64}/0").status_code, 404)
            (folder / "0.bin.gz").unlink()
            self.assertEqual(self.client.get(f"/api/road-geometry/{fingerprint}/0").status_code, 500)

    def test_session_count_is_exposed_with_the_active_limit(self):
        response = self.client.get("/api/sessions/count")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["limit"], 200)
        self.assertGreaterEqual(response.json()["active"], 0)

    def test_bootstrap_preserves_all_driving_and_elevation_data(self):
        response = self.client.get("/api/map?stream=true")
        self.assertEqual(response.status_code, 200)
        core = response.json()
        self.assertEqual(core["backdrop"], [])
        for key in ("nodes", "edges", "driving", "restrictions", "branch_levels"):
            self.assertEqual(core[key], json.loads(json.dumps(roads.document[key])))
        self.assertEqual(core["transport"], [])
        for key, value in roads.document["elevation"].items():
            if key != "buildings":
                self.assertEqual(core["elevation"][key], json.loads(json.dumps(value)))
        self.assertEqual(core["elevation"]["buildings"], [])
        self.assertLess(len(response.content), len(json.dumps(roads.document).encode()))
        self.assertEqual(self.client.get("/api/map").json()["backdrop"],
                         json.loads(json.dumps(roads.document["backdrop"])))

    def test_chunks_reconstruct_every_shape_and_building_metadata(self):
        shapes = {}
        transport = {}
        for content in visual_map.chunks.values():
            chunk = json.loads(content)
            self.assertEqual(chunk["version"], visual_map.version)
            for shape in chunk["backdrop"]:
                shapes[shape["id"]] = shape
            for feature in chunk["transport"]:
                transport[feature["id"]] = feature
        self.assertEqual(len(shapes), len(roads.document["backdrop"]))
        self.assertEqual(transport, {feature["id"]: feature for feature in roads.document["transport"]})
        metadata = {item["index"]: item for item in roads.document["elevation"]["buildings"]}
        for index, original in enumerate(roads.document["backdrop"]):
            self.assertEqual(shapes[index]["points"], json.loads(json.dumps(original["points"])))
            self.assertEqual(shapes[index]["kind"], original["kind"])
            if index in metadata:
                self.assertEqual(shapes[index]["building"], metadata[index])

    def test_northern_extension_is_reachable_and_has_streamed_buildings(self):
        depot = roads.edges[game.depot.edge]
        stops = [stop for stop in game.street_stops
                 if stop.name == "Maple Street" and stop.point[1] < -1113.2]
        self.assertTrue(any(roads.route(depot, roads.edges[stop.edge], (depot.way,), set(), {})
                            for stop in stops))
        self.assertTrue(any(stop.point[1] < -1113.2 for stop in game.destination_stops))
        self.assertTrue(any(point[1] < -1113.2 for point in game.walking.nodes))
        self.assertIn("101515910:0:1172166343", roads.edges)
        key, content = next((key, content) for key, content in visual_map.chunks.items()
                            if any(shape["kind"] == "building"
                                   and all(point[1] < -1113.2 for point in shape["points"])
                                   for shape in json.loads(content)["backdrop"]))
        x, y = key.split(":")
        response = self.client.get(f"/api/map/chunks/{visual_map.version}/{x}/{y}")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), json.loads(content))

    def test_farther_north_has_reachable_destinations_transit_and_visual_chunks(self):
        depot = roads.edges[game.depot.edge]
        stops = [stop for stop in game.street_stops
                 if stop.name == "Cheung Sha Wan Road" and stop.point[1] < -1781.12]
        self.assertTrue(any(roads.route(depot, roads.edges[stop.edge], (depot.way,), set(), {})
                            for stop in stops))
        self.assertTrue(any(stop.point[1] < -1781.12 for stop in game.destination_stops))
        self.assertTrue(any(point[1] < -1781.12 for point in game.walking.nodes))
        transit = [feature for feature in roads.document["transport"] if feature["point"][1] < -1781.12]
        self.assertTrue({"bus", "taxi", "mtr"} <= {feature["kind"] for feature in transit})
        self.assertTrue(any(feature.get("station", {}).get("name") for feature in transit
                            if feature["kind"] == "mtr"))
        key, content = next((key, content) for key, content in visual_map.chunks.items()
                            if any(shape["kind"] == "building"
                                   and all(point[1] < -1781.12 for point in shape["points"])
                                   for shape in json.loads(content)["backdrop"]))
        x, y = key.split(":")
        response = self.client.get(f"/api/map/chunks/{visual_map.version}/{x}/{y}")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), json.loads(content))

    def test_newest_northern_extension_has_route_transit_and_streamed_buildings(self):
        depot = roads.edges[game.depot.edge]
        stops = [stop for stop in game.street_stops
                 if stop.name == "Nam Cheong Street" and stop.point[1] < -2700]
        self.assertTrue(any(roads.route(depot, roads.edges[stop.edge], (depot.way,), set(), {})
                            and roads.route(roads.edges[stop.edge], depot,
                                            (roads.edges[stop.edge].way,), set(), {})
                            for stop in stops))
        self.assertTrue(any(stop.point[1] < -2671.68 for stop in game.destination_stops))
        self.assertTrue(any(point[1] < -2671.68 for point in game.walking.nodes))
        self.assertTrue(any(feature["kind"] == "bus" and feature["point"][1] < -2671.68
                            for feature in roads.document["transport"]))
        key, content = next((key, content) for key, content in visual_map.chunks.items()
                            if any(shape["kind"] == "building"
                                   and all(point[1] < -2671.68 for point in shape["points"])
                                   for shape in json.loads(content)["backdrop"]))
        x, y = key.split(":")
        response = self.client.get(f"/api/map/chunks/{visual_map.version}/{x}/{y}")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), json.loads(content))

    def test_elevated_park_layer_survives_overview_and_chunks(self):
        index, park = next((index, shape) for index, shape in enumerate(roads.document["backdrop"])
                           if shape.get("osm_way") == 185084371)
        core = json.loads(visual_map.core)
        self.assertEqual(park["layer"], "2")
        self.assertEqual(core["overview"][index]["layer"], park["layer"])
        chunks = [shape for content in visual_map.chunks.values()
                  for shape in json.loads(content)["backdrop"] if shape["id"] == index]
        self.assertTrue(chunks)
        self.assertTrue(all(shape["layer"] == park["layer"] for shape in chunks))

    def test_reference_models_stream_without_geometry_in_the_bootstrap(self):
        core = json.loads(visual_map.core)
        self.assertEqual(core["building_models"]["triangles"], roads.document["building_models"]["triangles"])
        self.assertNotIn('"positions"', visual_map.core.decode())
        models = {shape["building"]["model_id"]: shape for content in visual_map.chunks.values()
                  for shape in json.loads(content)["backdrop"] if shape.get("model_reference")}
        self.assertEqual(len(models), core["building_models"]["features"])
        self.assertTrue(all(shape["building"]["model"]["indices"] for shape in models.values()))
        self.assertTrue(all(shape.get("model_reference") for shape in core["overview"]
                            if shape["id"] in {s["id"] for s in models.values()}))
        response = self.client.get("/api/building-models")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["triangles"], core["building_models"]["triangles"])

    def test_versioned_chunks_revalidate_and_reject_missing_or_stale_data(self):
        key = next(iter(visual_map.chunks))
        x, y = key.split(":")
        url = f"/api/map/chunks/{visual_map.version}/{x}/{y}"
        response = self.client.get(url)
        self.assertEqual(response.status_code, 200)
        self.assertIn("immutable", response.headers["cache-control"])
        self.assertEqual(self.client.get(url, headers={"If-None-Match": response.headers["etag"]}).status_code, 304)
        self.assertEqual(self.client.get(f"/api/map/chunks/outdated/{x}/{y}").status_code, 409)
        self.assertEqual(self.client.get(f"/api/map/chunks/{visual_map.version}/99999/99999").status_code, 404)
        core = self.client.get("/api/map?stream=true")
        self.assertEqual(self.client.get("/api/map?stream=true",
                                        headers={"If-None-Match": core.headers["etag"]}).status_code, 304)

    def test_chunk_membership_includes_cross_boundary_footprints_and_negative_coordinates(self):
        document = {"backdrop": [{"kind": "building", "points": [[-10, -10], [270, -10], [270, 10]]}]}
        first = VisualMap(document)
        self.assertEqual(set(first.chunks), {"-1:-1", "0:-1", "1:-1", "-1:0", "0:0", "1:0"})
        second = VisualMap(document)
        self.assertEqual(first.version, second.version)
        document["backdrop"][0]["points"][0][0] = -11
        self.assertNotEqual(first.version, VisualMap(document).version)

    def test_transport_is_streamed_at_its_marker_and_taxi_bay_sign(self):
        feature = {"id": "taxi-1", "kind": "taxi", "point": [-1, 10], "name": "", "zh": "", "ref": ""}
        document = {"backdrop": [], "transport": [feature],
                    "taxi_bays": [{"id": "taxi-1", "sign_point": [257, 10]}]}
        visual = VisualMap(document)
        self.assertEqual(json.loads(visual.core)["transport"], [])
        self.assertEqual(set(visual.chunks), {"-1:0", "1:0"})
        for content in visual.chunks.values():
            self.assertEqual(json.loads(content)["transport"], [feature])

    def test_road_and_bay_cells_exist_without_buildings(self):
        document = {"backdrop": [], "nodes": {"a": [-5, 0], "b": [520, 0]},
                    "driving": {"widths": {"residential": 10}},
                    "edges": [{"id": "road", "a": "a", "b": "b", "kind": "residential"}],
                    "taxi_bays": [{"id": "stand", "polygon": [[10, 255], [20, 260], [10, 260]]}]}
        visual = VisualMap(document)
        self.assertTrue({"-1:0", "0:0", "1:0", "2:0", "0:1"} <= set(visual.chunks))
        self.assertTrue(all(json.loads(content)["backdrop"] == [] for content in visual.chunks.values()))
