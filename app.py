from pathlib import Path
from functools import lru_cache
import hashlib
import json
import logging
import mimetypes
import time
import asyncio
from threading import RLock
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, ConfigDict, Field

from game import Game, MovementBoundaryError, RuleError
from roads import DRIVING, RoadMap
from map_streaming import VisualMap
from building_models import apply_building_models
from facilities import apply_facilities

ROOT = Path(__file__).resolve().parent
mimetypes.add_type("text/javascript", ".mjs")
roads = RoadMap(ROOT / "data" / "district.json")
apply_building_models(roads.document, ROOT / "data")
apply_facilities(roads.document, ROOT / "data")
game = Game(roads)
game_lock = RLock()
visual_map = VisualMap(roads.document)
app = FastAPI(title="Night Shift HK", docs_url=None, redoc_url=None)
app.add_middleware(GZipMiddleware, minimum_size=1000)
logger = logging.getLogger(__name__)

SESSION_TTL_SECONDS = 3600


def cleanup_expired_sessions() -> int:
    now = time.monotonic()
    expired = [
        session_id for session_id, session in game.sessions.items()
        if now - session.last_seen >= SESSION_TTL_SECONDS
    ]
    for session_id in expired:
        del game.sessions[session_id]
    return len(expired)


async def session_cleanup_loop() -> None:
    while True:
        await asyncio.sleep(60)
        with game_lock:
            cleanup_expired_sessions()


@app.on_event("startup")
async def start_session_cleanup() -> None:
    app.state.session_cleanup_task = asyncio.create_task(session_cleanup_loop())


@app.on_event("shutdown")
async def stop_session_cleanup() -> None:
    task = getattr(app.state, "session_cleanup_task", None)
    if task:
        task.cancel()


@app.get("/api/sessions/count")
def session_count() -> dict:
    with game_lock:
        cleanup_expired_sessions()
        return {"active": len(game.sessions), "limit": 200}


@app.middleware("http")
async def static_cache_policy(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path.startswith("/api/"):
        return response
    if path == "/" or path.endswith(".html") or not path:
        response.headers["Cache-Control"] = "no-cache"
    elif request.url.query:
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    else:
        response.headers["Cache-Control"] = "public, max-age=3600"
    return response


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Position(StrictModel):
    x: float = Field(allow_inf_nan=False)
    y: float = Field(allow_inf_nan=False)
    heading: float = Field(allow_inf_nan=False)


class Move(Position):
    action: Literal["move"]
    speed: float = Field(ge=-4, le=DRIVING["max_speed"], allow_inf_nan=False)
    dt: float = Field(ge=0, le=4, allow_inf_nan=False)
    trail: list[Position] = Field(default_factory=list, max_length=240)
    visible_citizens: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(default_factory=list, max_length=100)


class Pause(StrictModel):
    action: Literal["pause"]
    paused: bool
    preserve_speed: bool = False


class SelectRoad(StrictModel):
    action: Literal["select_road"]
    incoming: str = Field(max_length=100)
    exit: str = Field(max_length=100)


class Upgrade(StrictModel):
    action: Literal["upgrade"]
    kind: Literal["engine", "brakes", "efficiency", "tips", "durability"]


class Simple(StrictModel):
    action: Literal["service", "next", "recover", "refuel"]


class Accept(StrictModel):
    action: Literal["accept"]
    order: str | None = Field(default=None, max_length=100)


class Door(StrictModel):
    action: Literal["door"]
    citizen: str = Field(min_length=1, max_length=100)


class Command(StrictModel):
    seq: int = Field(ge=1)
    command: Annotated[Move | Pause | SelectRoad | Upgrade | Accept | Door | Simple, Field(discriminator="action")]


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok", "dataset": roads.version}


@lru_cache(maxsize=1)
def road_geometry_fingerprint() -> str:
    digest = hashlib.sha256(visual_map.core)
    for path in sorted(path for path in (ROOT / "web").rglob("*")
                       if path.is_file() and path.suffix in {".js", ".mjs"}):
        digest.update(path.relative_to(ROOT).as_posix().encode())
        digest.update(b"\0")
        digest.update(path.read_bytes())
    digest.update(b"tools/prepare_road_geometry.mjs\0")
    digest.update((ROOT / "tools" / "prepare_road_geometry.mjs").read_bytes())
    return digest.hexdigest()


@app.get("/api/road-geometry")
def road_geometry_manifest() -> dict:
    fingerprint = road_geometry_fingerprint()
    path = ROOT / "data" / "road-geometry" / fingerprint / "manifest.json"
    if not path.is_file():
        return {"available": False}
    manifest = json.loads(path.read_text())
    if manifest.get("fingerprint") != fingerprint or not isinstance(manifest.get("batches"), int) or manifest["batches"] <= 0:
        raise HTTPException(status_code=500, detail="Invalid offline road geometry manifest")
    return manifest


@app.get("/api/road-geometry/{fingerprint}/{batch}")
def road_geometry_batch(fingerprint: str, batch: int) -> FileResponse:
    manifest = road_geometry_manifest()
    if fingerprint != manifest.get("fingerprint") or batch < 0 or batch >= manifest.get("batches", 0):
        raise HTTPException(status_code=404, detail="Road geometry batch not found")
    path = ROOT / "data" / "road-geometry" / fingerprint / f"{batch}.bin.gz"
    if not path.is_file():
        raise HTTPException(status_code=500, detail=f"Road geometry batch {batch} is missing")
    return FileResponse(path, media_type="application/octet-stream", headers={
        "Content-Encoding": "gzip", "Cache-Control": "public, max-age=31536000, immutable",
    })


def cached_map_response(request: Request, content: bytes, tag: str, immutable: bool = False) -> Response:
    headers = {"ETag": f'W/"{tag}"', "Vary": "Accept-Encoding",
               "Cache-Control": "public, max-age=31536000, immutable" if immutable else "no-cache"}
    if request.headers.get("if-none-match") == headers["ETag"]:
        return Response(status_code=304, headers=headers)
    return Response(content, media_type="application/json", headers=headers)


@app.get("/api/map")
def map_data(request: Request, stream: bool = False):
    if stream:
        return cached_map_response(request, visual_map.core, visual_map.version)
    return roads.document


@app.get("/api/map/chunks/{version}/{x}/{y}")
def map_chunk(request: Request, version: str, x: int, y: int) -> Response:
    if version != visual_map.version:
        raise HTTPException(status_code=409, detail="Map dataset changed. Refresh to load the new map.")
    key = f"{x}:{y}"
    if key not in visual_map.chunks:
        raise HTTPException(status_code=404, detail="Unknown visual map chunk.")
    return cached_map_response(request, visual_map.chunks[key], f"{version}:{key}", immutable=True)


@app.get("/api/source")
def map_source() -> FileResponse:
    return FileResponse(ROOT / "data" / "source.osm.json", media_type="application/json", filename="source.osm.json")


@app.get("/api/places")
def places_source() -> FileResponse:
    return FileResponse(ROOT / "data" / "places.json", media_type="application/json", filename="places.json")


@app.get("/api/facility-source")
def facility_source() -> FileResponse:
    return FileResponse(ROOT / "data/facility-source.osm.json", media_type="application/json",
                        filename="facility-source.osm.json")


@app.get("/api/facilities")
def facilities_source() -> FileResponse:
    return FileResponse(ROOT / "data/facilities.json", media_type="application/json",
                        filename="facilities.json")


@app.get("/api/transport")
def transport_source() -> FileResponse:
    return FileResponse(ROOT / "data" / "transport.json", media_type="application/json", filename="transport.json")


@app.get("/api/stops")
def stops() -> list[dict]:
    return [
        {
            "id": s.id, "name": s.name, "zh": s.zh, "edge": s.edge, "point": s.point,
            **({"kind": "fuel", "map_point": s.anchor} if s.id.startswith("fuel-") else {}),
        }
        for s in game.stops.values()
    ]


@app.get("/api/elevation")
def elevation_source() -> FileResponse:
    return FileResponse(ROOT / "data/elevation.json", media_type="application/json", filename="elevation.json")


@app.get("/api/building-models")
def building_model_source() -> FileResponse:
    return FileResponse(ROOT / "data/building-models.json", media_type="application/json", filename="building-models.json")


@app.post("/api/sessions")
def create_session() -> dict:
    try:
        with game_lock:
            cleanup_expired_sessions()
            return game.create()
    except RuleError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


@app.post("/api/sessions/{session_id}/commands", response_model=None)
def command(session_id: str, body: Command) -> dict | JSONResponse:
    try:
        payload = body.command.model_dump()
        action = payload.pop("action")
        with game_lock:
            try:
                return game.command(session_id, body.seq, action, payload)
            except MovementBoundaryError as error:
                session = game.sessions[session_id]
                session.speed = 0
                diagnostic = {
                    "code": "movement_boundary", "reason": str(error), "seq": body.seq,
                    "version": roads.version,
                    "confirmed": {"x": session.point[0], "y": session.point[1],
                                  "heading": session.heading, "edge": session.edge},
                    "selected_exit": session.selected_exit, "selected_junction": session.selected_junction,
                    "rejected_sample": error.sample,
                    "movement": {key: payload[key] for key in ("x", "y", "heading", "speed", "dt")},
                    "trail": payload["trail"],
                }
                now = time.monotonic()
                if now - session.last_boundary_log >= 5:
                    logger.warning("Movement rejected: %s", json.dumps({
                        **diagnostic, "suppressed_since_last_log": session.boundary_logs_suppressed,
                    }))
                    session.last_boundary_log = now
                    session.boundary_logs_suppressed = 0
                else:
                    session.boundary_logs_suppressed += 1
                return JSONResponse(status_code=409, content={
                    "detail": str(error), "code": "movement_boundary",
                    "state": game.snapshot(session), "diagnostic": diagnostic,
                })
    except RuleError as error:
        status = 404 if session_id not in game.sessions else 409
        raise HTTPException(status_code=status, detail=str(error)) from error


app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="web")
