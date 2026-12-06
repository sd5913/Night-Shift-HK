import asyncio
import unittest
from unittest.mock import patch

import desktop


class DesktopLauncherTests(unittest.IsolatedAsyncioTestCase):
    async def test_opens_browser_only_after_server_is_ready(self):
        class Server:
            started = False
            should_exit = False

        server = Server()
        with patch("desktop.webbrowser.open", return_value=True) as open_browser:
            task = asyncio.create_task(desktop.open_when_ready(server, "http://127.0.0.1:1234/"))
            await asyncio.sleep(0)
            open_browser.assert_not_called()
            server.started = True
            await task
            open_browser.assert_called_once_with("http://127.0.0.1:1234/")

    async def test_does_not_open_browser_when_server_exits(self):
        class Server:
            started = False
            should_exit = True

        with patch("desktop.webbrowser.open") as open_browser:
            await desktop.open_when_ready(Server(), "http://127.0.0.1:1234/")
            open_browser.assert_not_called()
