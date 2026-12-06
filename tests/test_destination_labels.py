import json
import unittest
from pathlib import Path
from types import SimpleNamespace

from game import Game, Order, Session, Stop
from spatial import spatial_keys


class DestinationLabelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        source = json.loads((Path(__file__).resolve().parents[1] / "data/district-boundaries.geojson").read_text())
        cls.boundaries = []
        for feature in source["features"]:
            for polygon in feature["geometry"]["coordinates"]:
                outer = polygon[0]
                bounds = (min(p[0] for p in outer), min(p[1] for p in outer),
                          max(p[0] for p in outer), max(p[1] for p in outer))
                cls.boundaries.append((bounds, polygon, feature["properties"]))

    def setUp(self):
        self.game = Game.__new__(Game)
        named = SimpleNamespace(id="named", a="a", b="b", name="Nathan Road", zh="彌敦道")
        local = SimpleNamespace(id="local", a="c", b="d", name="Local road", zh="支路")
        self.game.roads = SimpleNamespace(
            document={"origin": [22.314, 114.1695]},
            nodes={"a": (-50, 20), "b": (50, 20), "c": (-50, 0), "d": (50, 0)},
            edges={"named": named, "local": local},
        )
        self.game.named_road_edges = [named]
        self.game.named_road_cells = {cell: [0] for cell in spatial_keys(((-50, 20), (50, 20)))}
        self.game.district_boundaries = self.boundaries

    def test_shop_destination_includes_actual_road_and_official_district(self):
        stop = Stop("osm-shop", "Near Shop", "商店附近", "named", (0, 0))
        en, zh = self.game.destination_description(stop, (0, 0))
        self.assertEqual(en, "Near Shop · Nathan Road · Yau Tsim Mong District")
        self.assertEqual(zh, "商店附近 · 彌敦道 · 油尖旺區")

    def test_unnamed_road_uses_nearby_named_road_and_does_not_guess_district(self):
        farther = SimpleNamespace(id="farther", a="e", b="f", name="Other Road", zh="其他路")
        self.game.roads.nodes.update({"e": (-50, 40), "f": (50, 40)})
        self.game.named_road_edges.append(farther)
        for cell in spatial_keys(((-50, 40), (50, 40))):
            self.game.named_road_cells.setdefault(cell, []).append(1)
        stop = Stop("street-local", "Local road", "支路", "local", (0, 0))
        en, zh = self.game.destination_description(stop, (0, 0))
        self.assertEqual(en, "Near Nathan Road · Yau Tsim Mong District")
        self.assertEqual(zh, "彌敦道附近 · 油尖旺區")
        outside = Stop("street-named", "Nathan Road", "彌敦道", "named", (0, 0))
        self.assertEqual(self.game.destination_description(outside, (100000, 100000)),
                         ("Nathan Road", "彌敦道"))

    def test_display_order_keeps_destination_description(self):
        order = Order("id", "pickup", "destination", {}, 30, 60,
                      destination_name="Shop · Nathan Road", destination_zh="商店 · 彌敦道")
        session = Session("id", (0, 0), 0, "named", ())
        self.game.display_order(session, order, "onboard", "arrival")
        self.assertEqual((session.destination_name, session.destination_zh),
                         ("Shop · Nathan Road", "商店 · 彌敦道"))

    def test_street_boarding_does_not_expose_destination_description(self):
        order = Order("id", "pickup", "destination", {}, 30, 60, source="street",
                      destination_name="Shop · Nathan Road", destination_zh="商店 · 彌敦道")
        session = Session("id", (0, 0), 0, "named", ())
        session.order = order
        self.game.display_order(session, order, "boarding", "arrival")
        edge = self.game.roads.edges["named"]
        edge.oneway = False
        edge.wrongway = False
        self.game.roads.version = "test"
        self.game.roads.neighbors = {}
        self.game.roads.stacked_choice = lambda *args: None
        self.game.roads.junction_choice = lambda *args: None
        self.game.target = lambda session: None
        self.game.nearby_gas_stations = lambda session: []
        self.game.garage_valid = lambda session: False
        self.game.stop_valid = lambda session, stop: False
        self.game.taxi_queue_poses = lambda session: []
        self.game.taxi_bays = {}
        self.game.depot = Stop("depot", "", "", "named", (0, 0))
        self.game.walking = SimpleNamespace(crossings=[])
        hidden = self.game.snapshot(session)
        self.assertEqual((hidden["destination_name"], hidden["destination_zh"]), ("", ""))
        session.phase = "onboard"
        visible = self.game.snapshot(session)
        self.assertEqual((visible["destination_name"], visible["destination_zh"]),
                         ("Shop · Nathan Road", "商店 · 彌敦道"))


if __name__ == "__main__":
    unittest.main()
