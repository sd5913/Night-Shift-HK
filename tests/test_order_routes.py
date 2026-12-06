import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from game import Game, Order, Session, Stop


class OrderRouteTests(unittest.TestCase):
    def test_offered_pickup_route_follows_taxi_and_replans_when_needed(self):
        game = Game.__new__(Game)
        edges = {
            name: SimpleNamespace(id=name, a=str(index), b=str(index + 1), way=index,
                                  oneway=False, wrongway=False)
            for index, name in enumerate(("start", "next", "pickup", "detour"))
        }
        search = Mock(return_value=["start", "next", "pickup"])
        game.roads = SimpleNamespace(
            edges=edges, neighbors={}, version="test", route=search,
            stacked_choice=Mock(return_value=False), junction_choice=Mock(return_value=False),
        )
        pickup = Stop("pickup", "Pickup", "Pickup", "pickup", (250, 0))
        game.stops = {"pickup": pickup}
        game.depot = pickup
        game.taxi_bays = {}
        game.walking = SimpleNamespace(crossings=[])
        game.nearby_gas_stations = Mock(return_value=[])
        game.stop_valid = Mock(return_value=False)
        game.garage_valid = Mock(return_value=False)
        game.taxi_queue_poses = Mock(return_value=[])
        session = Session("test", (0, 0), 0, "start", (0,))
        session.offers = [Order("offer", "pickup", "pickup", {}, 10, 100)]

        self.assertEqual(game.snapshot(session)["offers"][0]["pickup_route"], ["start", "next", "pickup"])
        self.assertEqual(game.snapshot(session)["offers"][0]["pickup_route"], ["start", "next", "pickup"])
        search.assert_called_once()

        session.edge, session.point = "next", (100, 0)
        self.assertEqual(game.snapshot(session)["offers"][0]["pickup_route"], ["next", "pickup"])
        search.assert_called_once()

        session.edge, session.point = "detour", (50, 50)
        search.return_value = ["detour", "pickup"]
        self.assertEqual(game.snapshot(session)["offers"][0]["pickup_route"], ["detour", "pickup"])
        self.assertEqual(search.call_count, 2)

        session.closed = {2}
        search.return_value = None
        self.assertIsNone(game.snapshot(session)["offers"][0]["pickup_route"])
        self.assertEqual(search.call_count, 3)
