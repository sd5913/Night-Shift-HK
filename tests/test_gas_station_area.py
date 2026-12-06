import unittest
from types import SimpleNamespace

from game import Game, Stop


class GasStationAreaTests(unittest.TestCase):
    def setUp(self):
        self.station = Stop("fuel-1568673944", "Esso", "", "parent",
                            (3718.773607325374, -819.1983140000467))
        footprint = [
            (3721.2658206416127, -843.1822079999238),
            (3735.3437363598773, -830.6253119999087),
            (3735.827761259238, -795.2144200001696),
            (3730.843334626761, -795.5372479999874),
            (3707.6307362166176, -819.6825560001687),
            (3705.0767324883177, -819.1370880001222),
            (3701.719453392974, -822.6770639999644),
        ]
        edge = SimpleNamespace(id="service", layer="0", bridge="no", tunnel="no")
        self.game = object.__new__(Game)
        self.game.roads = SimpleNamespace(edges={"service": edge}, gas_bays_by_edge={})
        self.game.gas_stations = [self.station]
        self.game.gas_station_areas = {self.station.id: [footprint]}
        self.session = SimpleNamespace(edge="service", point=(3717.035325097084, -823.703156451865),
                                       speed=0, phase="available", boarding=None)

    def test_station_road_inside_footprint_allows_stopped_taxi(self):
        self.assertIn(self.station, self.game.nearby_gas_stations(self.session))
        self.assertTrue(self.game.stop_valid(self.session, self.station))
        self.session.point = (3729, -806)
        self.assertIn(self.station, self.game.nearby_gas_stations(self.session))
        self.assertTrue(self.game.stop_valid(self.session, self.station))
        self.session.speed = 2
        self.assertFalse(self.game.stop_valid(self.session, self.station))
        self.session.speed = 0
        self.game.roads.edges["service"].tunnel = "building_passage"
        self.assertTrue(self.game.stop_valid(self.session, self.station))

    def test_nearby_road_and_overpass_do_not_allow_service(self):
        self.session.point = (3698, -819)
        self.assertFalse(self.game.stop_valid(self.session, self.station))
        self.session.point = (3717.035325097084, -823.703156451865)
        self.game.roads.edges["service"].bridge = "yes"
        self.assertFalse(self.game.stop_valid(self.session, self.station))
