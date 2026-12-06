"""Prepare mapped facility facade attachments from the retained OSM snapshot."""

import hashlib
import json
import math
import re
from pathlib import Path

from facilities import walls_overlap
from spatial import spatial_keys

if __package__:
    from .prepare_map import xy
else:
    from prepare_map import xy


ROOT = Path(__file__).resolve().parents[1]
MAX_FACADE_DISTANCE = 15.0
WALL_LENGTH = 6.0
KINDS = (
    "circle-k", "seven-eleven", "convenience", "mall", "restaurant", "marketplace",
    "street-vendor", "fuel", "parking", "multi-storey", "hospital", "clinic",
    "worship", "temple", "fire", "police",
)
AMENITY_KINDS = {
    "restaurant": "restaurant",
    "marketplace": "marketplace",
    "fuel": "fuel",
    "parking": "parking",
    "hospital": "hospital",
    "clinic": "clinic",
    "place_of_worship": "worship",
    "fire_station": "fire",
    "police": "police",
}


def facility_kind(tags: dict) -> str | None:
    shop = tags.get("shop")
    if shop == "convenience":
        names = " ".join(tags.get(key, "") for key in ("brand:en", "brand", "name:en", "name"))
        normalized = re.sub(r"[^a-z0-9]", "", names.casefold())
        if "circlek" in normalized:
            return "circle-k"
        if "7eleven" in normalized or "711" in normalized:
            return "seven-eleven"
        return "convenience"
    if shop == "mall":
        return "mall"
    if shop == "street_vendor":
        return "street-vendor"
    if tags.get("building") == "temple":
        return "temple"
    if tags.get("parking") == "multi-storey":
        return "multi-storey"
    if tags.get("amenity") in AMENITY_KINDS:
        return AMENITY_KINDS[tags["amenity"]]
    return None


def ground_level(tags: dict) -> bool:
    if tags.get("parking") in {"street_side", "lane"}:
        return False
    if tags.get("access") in {"no", "private"}:
        return False
    if tags.get("indoor", "").casefold() not in {"", "no", "false", "0"}:
        return False
    if tags.get("level") not in (None, ""):
        try:
            if float(tags["level"]) != 0:
                return False
        except (TypeError, ValueError):
            return False
    if tags.get("location", "").casefold() in {
        "indoor", "underground", "underwater", "roof", "rooftop", "elevated", "overground",
    }:
        return False
    if tags.get("amenity") == "parking" and tags.get("parking") in {"underground", "rooftop"}:
        return False
    return True


def feature_point(element: dict) -> list[float] | None:
    if element["type"] == "node":
        return xy(element["lat"], element["lon"])
    center = element.get("center")
    if center:
        return xy(center["lat"], center["lon"])
    return None


def contains(point: list[float], points: list[list[float]]) -> bool:
    px, py = point
    inside = False
    for a, b in zip(points, points[1:] + points[:1]):
        cross = (px - a[0]) * (b[1] - a[1]) - (py - a[1]) * (b[0] - a[0])
        if (abs(cross) < 1e-8 and min(a[0], b[0]) <= px <= max(a[0], b[0])
                and min(a[1], b[1]) <= py <= max(a[1], b[1])):
            return True
        if (a[1] > py) != (b[1] > py):
            crossing_x = a[0] + (py - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
            if px < crossing_x:
                inside = not inside
    return inside


def nearest_wall(
    point: list[float],
    buildings: list[tuple[int, dict]],
    excluded_buildings: list[tuple[int, dict]] | None = None,
) -> tuple[int, list[list[float]], float] | None:
    excluded_buildings = excluded_buildings or []
    def contains_point(shape: dict) -> bool:
        points = shape["points"]
        px, py = point
        if (px < min(p[0] for p in points) or px > max(p[0] for p in points)
                or py < min(p[1] for p in points) or py > max(p[1] for p in points)):
            return False
        return contains(point, points)

    containing = [
        (index, shape) for index, shape in buildings
        if contains_point(shape)
    ]
    if containing:
        buildings = containing
    elif any(contains_point(shape) for _, shape in excluded_buildings):
        return None
    best_distance = MAX_FACADE_DISTANCE
    best = None
    px, py = point
    for index, shape in buildings:
        points = shape["points"]
        if len(points) < 3:
            continue
        left, right = min(p[0] for p in points), max(p[0] for p in points)
        top, bottom = min(p[1] for p in points), max(p[1] for p in points)
        box_dx = max(left - px, 0, px - right)
        box_dy = max(top - py, 0, py - bottom)
        if math.hypot(box_dx, box_dy) > best_distance:
            continue
        for a, b in zip(points, points[1:] + points[:1]):
            dx, dy = b[0] - a[0], b[1] - a[1]
            edge_length = math.hypot(dx, dy)
            if edge_length < .5:
                continue
            fraction = max(0.0, min(1.0, ((px - a[0]) * dx + (py - a[1]) * dy) / (edge_length ** 2)))
            cx, cy = a[0] + fraction * dx, a[1] + fraction * dy
            distance = math.hypot(px - cx, py - cy)
            if distance > best_distance:
                continue
            length = min(WALL_LENGTH, edge_length)
            along = fraction * edge_length
            start = max(0.0, min(edge_length - length, along - length / 2))
            wall = [
                [round(a[0] + dx * (start / edge_length), 2),
                 round(a[1] + dy * (start / edge_length), 2)],
                [round(a[0] + dx * ((start + length) / edge_length), 2),
                 round(a[1] + dy * ((start + length) / edge_length), 2)],
            ]
            if math.dist(*wall) < .5:
                continue
            if distance < best_distance:
                best_distance = distance
                best = (index, wall, distance)
    return best


def build(source_path: Path, map_path: Path, models_path: Path,
          output_path: Path | None = None) -> dict:
    source_bytes = source_path.read_bytes()
    map_bytes = map_path.read_bytes()
    models_bytes = models_path.read_bytes()
    source = json.loads(source_bytes)
    district = json.loads(map_bytes)
    models = json.loads(models_bytes)
    replaced = {
        index for feature in models["features"] for index in feature["replaces"]
    }
    building_cells = {}
    for index, shape in enumerate(district["backdrop"]):
        if shape["kind"] == "building":
            for cell in spatial_keys(shape["points"]):
                building_cells.setdefault(cell, []).append(index)
    left, top, right, bottom = district["bounds"]
    exclusions = {"unsuitable": 0, "missing_position": 0, "outside_bounds": 0,
                  "no_nearby_facade": 0, "overlap": 0}
    overlap_by_kind = {kind: 0 for kind in KINDS}
    tagged_by_kind = {kind: 0 for kind in KINDS}
    attached_by_kind = {kind: 0 for kind in KINDS}
    attachments: dict[int, list[dict]] = {}
    seen = set()
    candidates = 0

    elements = sorted(source["elements"], key=lambda element: (
        facility_kind(element.get("tags", {})) not in {"circle-k", "seven-eleven"},
        element["type"], element["id"],
    ))
    for element in elements:
        tags = element.get("tags", {})
        kind = facility_kind(tags)
        if kind is None:
            continue
        candidates += 1
        tagged_by_kind[kind] += 1
        if not ground_level(tags):
            exclusions["unsuitable"] += 1
            continue
        point = feature_point(element)
        if point is None:
            exclusions["missing_position"] += 1
            continue
        if not left <= point[0] <= right or not top <= point[1] <= bottom:
            exclusions["outside_bounds"] += 1
            continue
        nearby = sorted({index for cell in spatial_keys([point], MAX_FACADE_DISTANCE)
                         for index in building_cells.get(cell, ())})
        buildings = [(index, district["backdrop"][index]) for index in nearby if index not in replaced]
        replaced_buildings = [(index, district["backdrop"][index]) for index in nearby if index in replaced]
        facade = nearest_wall(point, buildings, replaced_buildings)
        if facade is None:
            exclusions["no_nearby_facade"] += 1
            continue
        building_index, wall, _ = facade
        facility_id = f"osm-{element['type']}-{element['id']}"
        if facility_id in seen:
            raise ValueError(f"Duplicate facility ID in source: {facility_id}")
        seen.add(facility_id)
        if any(walls_overlap(wall, existing["wall"])
               for existing in attachments.get(building_index, [])):
            exclusions["overlap"] += 1
            overlap_by_kind[kind] += 1
            continue
        attachments.setdefault(building_index, []).append({
            "id": facility_id, "kind": kind, "wall": wall,
        })
        attached_by_kind[kind] += 1

    packaged_attachments = [
        {"building": index, "facilities": sorted(items, key=lambda item: item["id"])}
        for index, items in sorted(attachments.items())
    ]
    package = {
        "schema": 1,
        "map_version": district["version"],
        "source": "OpenStreetMap contributors",
        "license": "ODbL-1.0",
        "source_timestamp": source.get("osm3s", {}).get("timestamp_osm_base"),
        "source_sha256": hashlib.sha256(source_bytes).hexdigest(),
        "district_sha256": hashlib.sha256(map_bytes).hexdigest(),
        "building_models_sha256": hashlib.sha256(models_bytes).hexdigest(),
        "coverage": {
            "candidates": candidates,
            "attached": sum(attached_by_kind.values()),
            "tagged_by_kind": tagged_by_kind,
            "attached_by_kind": attached_by_kind,
            "excluded": exclusions,
            "overlap_by_kind": overlap_by_kind,
        },
        "attachments": packaged_attachments,
    }
    if output_path is not None:
        output_path.write_text(json.dumps(package, ensure_ascii=False, separators=(",", ":")),
                               encoding="utf-8")
    print(f"Prepared {package['coverage']['attached']} facade facilities from {candidates} OSM candidates")
    return package


if __name__ == "__main__":
    build(
        ROOT / "data/facility-source.osm.json",
        ROOT / "data/district.json",
        ROOT / "data/building-models.json",
        ROOT / "data/facilities.json",
    )
