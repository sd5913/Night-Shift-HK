import asyncio
import contextlib
import socket
import webbrowser

import uvicorn


async def open_when_ready(server: uvicorn.Server, url: str) -> None:
    while not server.started and not server.should_exit:
        await asyncio.sleep(0.1)
    if server.started and not webbrowser.open(url):
        print(f"Could not open a browser. Open {url} manually.", flush=True)


async def serve(application) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(2048)
        url = f"http://127.0.0.1:{listener.getsockname()[1]}/"
        print(f"Starting Night Shift HK at {url}\nLeave this window open; press Ctrl+C to stop.", flush=True)
        server = uvicorn.Server(uvicorn.Config(application, log_level="warning"))
        browser = asyncio.create_task(open_when_ready(server, url))
        try:
            await server.serve(sockets=[listener])
        finally:
            browser.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await browser


def main() -> None:
    print("Loading game data. This can take more than a minute.", flush=True)
    from app import app

    asyncio.run(serve(app))


if __name__ == "__main__":
    main()
