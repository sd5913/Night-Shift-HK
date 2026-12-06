"""Versioned visual chunks; the complete driving graph stays in the bootstrap."""

import hashlib
import json
import math


CHUNK_SIZE = 256


class VisualMap:
    def __init__(self, document: dict):
        encoded = json.dumps(document, separators=(",", ":"), ensure_ascii=False).encode()
        self.version = hashlib.sha256(f"visual-map-v4:{CHUNK_SIZE}:".encode() + encoded).hexdigest()[:20]
        metadata = {item["index"]: item for item in document.get("elevation", {}).get("buildings", [])}
        chunks: dict[str, list[dict]] = {}
        overview = []
        for index, shape in enumerate(document["backdrop"]):
            xs, ys = zip(*shape["points"])
            left, right, top, bottom = min(xs), max(xs), min(ys), max(ys)
            overview_shape = {"id": index, "kind": shape["kind"], "points": [
                [left, top], [right, top], [right, bottom], [left, bottom],
            ]}
            if "layer" in shape:
                overview_shape["layer"] = shape["layer"]
            if shape.get("model_reference"):
                overview_shape["model_reference"] = True
            overview.append(overview_shape)
            item = {**shape, "id": index}
            if index in metadata:
                item["building"] = metadata[index]
            for x in range(math.floor(left / CHUNK_SIZE), math.floor(right / CHUNK_SIZE) + 1):
                for y in range(math.floor(top / CHUNK_SIZE), math.floor(bottom / CHUNK_SIZE) + 1):
                    chunks.setdefault(f"{x}:{y}", []).append(item)
        transport: dict[str, list[dict]] = {}
        bays = {bay["id"]: bay for bay in document.get("taxi_bays", [])}
        for item in document.get("transport", []):
            points = [item["point"]]
            if item["kind"] == "taxi" and item["id"] in bays:
                points.append(bays[item["id"]]["sign_point"])
            keys = {f"{math.floor(x / CHUNK_SIZE)}:{math.floor(y / CHUNK_SIZE)}" for x, y in points}
            for key in keys:
                transport.setdefault(key, []).append(item)
                chunks.setdefault(key, [])
        nodes = document.get("nodes", {})
        widths = document.get("driving", {}).get("widths", {})
        for edge in document.get("edges", []):
            a, b = nodes[edge["a"]], nodes[edge["b"]]
            radius = edge.get("width", widths.get(edge["kind"], 10)) / 2
            for x in range(math.floor((min(a[0], b[0]) - radius) / CHUNK_SIZE),
                           math.floor((max(a[0], b[0]) + radius) / CHUNK_SIZE) + 1):
                for y in range(math.floor((min(a[1], b[1]) - radius) / CHUNK_SIZE),
                               math.floor((max(a[1], b[1]) + radius) / CHUNK_SIZE) + 1):
                    chunks.setdefault(f"{x}:{y}", [])
        for bay in document.get("taxi_bays", []):
            if "polygon" not in bay:
                continue
            xs, ys = zip(*bay["polygon"])
            for x in range(math.floor(min(xs) / CHUNK_SIZE), math.floor(max(xs) / CHUNK_SIZE) + 1):
                for y in range(math.floor(min(ys) / CHUNK_SIZE), math.floor(max(ys) / CHUNK_SIZE) + 1):
                    chunks.setdefault(f"{x}:{y}", [])
        core = {**document, "backdrop": [], "overview": overview}
        if "transport" in document:
            core["transport"] = []
        if document.get("elevation"):
            core["elevation"] = {**document["elevation"], "buildings": []}
        core["visualChunks"] = {
            "version": self.version, "size": CHUNK_SIZE, "keys": sorted(chunks),
        }
        self.core = json.dumps(core, separators=(",", ":"), ensure_ascii=False).encode()
        self.chunks = {
            key: json.dumps({"version": self.version, "key": key, "backdrop": items,
                             "transport": transport.get(key, [])},
                            separators=(",", ":"), ensure_ascii=False).encode()
            for key, items in chunks.items()
        }
