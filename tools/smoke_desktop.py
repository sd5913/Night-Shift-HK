import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


executable = Path("dist/Night-Shift-HK/Night-Shift-HK")
if os.name == "nt":
    executable = executable.with_suffix(".exe")

with tempfile.TemporaryFile(mode="w+t", encoding="utf-8") as output:
    environment = {**os.environ, "BROWSER": "false"}
    process = subprocess.Popen([str(executable.resolve())], stdout=output, stderr=subprocess.STDOUT, env=environment)
    try:
        deadline = time.monotonic() + 420
        url = None
        while time.monotonic() < deadline:
            output.seek(0)
            log = output.read()
            match = re.search(r"Starting Night Shift HK at (http://127\.0\.0\.1:\d+/)", log)
            if match:
                url = match.group(1)
                try:
                    with urllib.request.urlopen(url + "api/health", timeout=5) as response:
                        if json.load(response)["status"] == "ok":
                            break
                except urllib.error.URLError:
                    pass
            if process.poll() is not None:
                raise RuntimeError(f"Desktop launcher exited with {process.returncode}:\n{log}")
            time.sleep(2)
        else:
            raise RuntimeError(f"Desktop launcher did not become ready:\n{log}")

        with urllib.request.urlopen(url, timeout=30) as response:
            if response.status != 200:
                raise RuntimeError(f"Game page returned {response.status}")
        request = urllib.request.Request(url + "api/sessions", method="POST")
        with urllib.request.urlopen(request, timeout=90) as response:
            if not json.load(response).get("id"):
                raise RuntimeError("Game session did not contain an ID")
        print("Desktop package serves the game and creates a session.")
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=30)
