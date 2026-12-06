"""Download one bounded OSM extract and build the game's attributed road graph."""

import argparse
import datetime as dt
import hashlib
import json
import math
from pathlib import Path
import re
import urllib.error
import urllib.parse
import urllib.request
if __package__:
    from .prepare_road_widths import build as build_road_widths
else:
    from prepare_road_widths import build as build_road_widths

ROOT = Path(__file__).resolve().parents[1]
BOUNDS = (22.304, 114.161, 22.3393, 114.178)
LAT, LON = 22.314, 114.1695
SCALE_X = 111_320 * math.cos(math.radians(LAT))
SCALE_Y = 111_320
ROAD_TYPES = {
    "motorway", "trunk", "motorway_link", "trunk_link",
    "primary", "secondary", "tertiary", "unclassified", "residential",
    "living_street", "service", "primary_link", "secondary_link", "tertiary_link",
}
BBOX = ",".join(str(value) for value in BOUNDS)
QUERY = f"""
[out:json][timeout:90];
(
 way["highway"~"^(motorway|trunk|motorway_link|trunk_link|primary|secondary|tertiary|unclassified|residential|living_street|service|primary_link|secondary_link|tertiary_link)$"]({BBOX});
 way["building"]({BBOX});
 way["leisure"="park"]({BBOX});
 nwr["tourism"~"^(attraction|hotel|hostel|museum|gallery|guest_house)$"]({BBOX});
 nwr["amenity"~"^(arts_centre|cinema|community_centre|hospital|clinic|library|marketplace|restaurant|school|theatre|university|place_of_worship)$"]({BBOX});
 nwr["shop"~"^(department_store|mall|supermarket)$"]({BBOX});
 nwr["leisure"~"^(park|sports_centre|stadium|garden)$"]({BBOX});
 nwr["railway"="station"]({BBOX});
 nwr["amenity"="taxi"]({BBOX});
 nwr["amenity"="parking"]({BBOX});
 node["entrance"]({BBOX});
 node["highway"~"^(entrance|crossing|traffic_signals|bus_stop)$"]({BBOX});
 node["public_transport"~"^(stop_position|platform)$"]({BBOX});
 relation["type"="site"]({BBOX});
 relation["type"="restriction"]({BBOX});
);
out body;
>>;
out skel qt;
"""


def xy(lat: float, lon: float) -> list[float]:
    return [round((lon - LON) * SCALE_X, 2), round((LAT - lat) * SCALE_Y, 2)]


def taxi_restricted(tags: dict) -> bool:
    for key in ("taxi", "motorcar", "motor_vehicle", "vehicle", "access"):
        if tags.get(key):
            return tags[key] not in {"yes", "designated", "permissive"}
    return False


def download(destination: Path) -> None:
    payload = urllib.parse.urlencode({"data": QUERY}).encode()
    failures = []
    for endpoint in (
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
    ):
        request = urllib.request.Request(
            endpoint, data=payload,
            headers={"User-Agent": "HongKongTaxiPrototype/0.1 (bounded offline map preparation)"},
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                raw = response.read()
            parsed = json.loads(raw)
            if parsed.get("remark") or not parsed.get("elements"):
                raise ValueError(f"Incomplete Overpass response: {parsed.get('remark')}")
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(raw)
            return
        except (urllib.error.URLError, TimeoutError, ValueError) as error:
            failures.append(f"{endpoint}: {error}")
            print(f"Map source failed: {failures[-1]}")
    raise RuntimeError("No map extract downloaded. " + "; ".join(failures))


def boundary_ends(source, document, inside):
    osm_nodes = {str(e["id"]): e for e in source["elements"] if e["type"] == "node"}
    membership = {}

    def included(node):
        if node not in membership:
            data = osm_nodes[node]
            membership[node] = inside(xy(data["lat"], data["lon"]))
        return membership[node]

    edges = {}
    for edge in document["edges"]:
        edges.setdefault((edge["way"], *sorted((edge["a"], edge["b"]))), edge)
    ends = {}
    for way in (e for e in source["elements"] if e["type"] == "way" and e.get("tags", {}).get("highway") in ROAD_TYPES):
        ids = [str(n) for n in way.get("nodes", [])]
        for i, node in enumerate(ids):
            if node not in document["nodes"] or node not in osm_nodes or not included(node):
                continue
            for outside_index, adjacent_index in ((i - 1, i + 1), (i + 1, i - 1)):
                if not (0 <= outside_index < len(ids) and 0 <= adjacent_index < len(ids)):
                    continue
                outside = ids[outside_index]
                if outside not in osm_nodes or included(outside):
                    continue
                key = (way["id"], *sorted((node, ids[adjacent_index])))
                edge = edges.get(key)
                if edge:
                    ends[(edge["id"], node)] = {"edge": edge["id"], "node": node}
    return list(ends.values())


def build_boundaries(source: dict, document: dict, output: Path, inside) -> None:
    ends = boundary_ends(source, document, inside)
    output.write_text(json.dumps({"map_version": document["version"], "ends": ends},
                                 separators=(",", ":")), encoding="utf-8")
    print(f"Prepared {len(ends)} mapped boundary road ends")


def infer_turn_restriction(relation, nodes, edges):
    members = relation["members"]
    origins = [m["ref"] for m in members if m["role"] == "from" and m["type"] == "way"]
    targets = [m["ref"] for m in members if m["role"] == "to" and m["type"] == "way"]
    vias = [str(m["ref"]) for m in members if m["role"] == "via" and m["type"] == "node"]
    desired = {"only_left_turn": -90, "only_right_turn": 90, "only_straight_on": 0,
               "no_left_turn": -90, "no_right_turn": 90, "no_straight_on": 0, "no_u_turn": 180}
    rule = relation["tags"].get("restriction", "")
    if (rule not in desired or len(vias) != 1 or any(m["role"] == "via" and m["type"] == "way" for m in members)
            or len(origins) > 1 or len(targets) > 1
            or len(origins) + len(targets) != 1 or vias[0] not in nodes):
        return None
    via = vias[0]
    incoming = [e for e in edges if e["b"] == via and (not origins or e["way"] == origins[0])]
    outgoing = [e for e in edges if e["a"] == via and (not targets or e["way"] == targets[0])]
    candidates = []
    for a in incoming:
        for b in outgoing:
            if a["a"] == b["b"] and rule != "no_u_turn":
                continue
            p, q, r = nodes[a["a"]], nodes[via], nodes[b["b"]]
            x, y, u, v = q[0] - p[0], q[1] - p[1], r[0] - q[0], r[1] - q[1]
            angle = math.degrees(math.atan2(x * v - y * u, x * u + y * v))
            error = abs((angle - desired[rule] + 180) % 360 - 180)
            if error <= 45:
                candidates.append((error, a["id"], b["id"], a, b, angle))
    if not candidates:
        return None
    error, _, _, a, b, angle = min(candidates, key=lambda item: item[:3])
    inferred = {"from": a["way"], "to": b["way"], "via": via, "via_ways": [], "rule": rule,
                "from_edge": a["id"], "to_edge": b["id"]}
    audit = {"id": relation["id"], "rule": inferred, "angle_degrees": round(angle, 2),
             "candidates": len(candidates), "source": "estimated from connected directed road geometry"}
    return inferred, audit


def non_taxi_restriction(tags):
    conditional = tags.get("restriction:conditional", "")
    outer = re.fullmatch(r"no_(?:left|right)_turn\s*@\s*(\([^()]*\)|[^()]+)", conditional)
    condition = outer[1].strip() if outer else ""
    if condition.startswith("("):
        condition = condition[1:-1].strip()
    match = re.fullmatch(r"(length|lenght|maxlength)\s*>\s*(\d+(?:\.\d+)?)", condition)
    other_rules = {key for key in tags if key.startswith("restriction:")} - {"restriction:conditional"}
    if match and float(match[2]) >= 7 and not other_rules:
        return "Length condition estimated not to apply to the prototype taxi"
    if (tags.get("restriction:bus:conditional") == "give_way @ (franchised)"
            and tags.get("note:type") == "traffic_control" and not conditional
            and other_rules == {"restriction:bus:conditional"}):
        return "Franchised bus give-way control does not apply to the prototype taxi"
    return None


def build(raw_path: Path, output: Path, area=None) -> None:
    source = json.loads(raw_path.read_text(encoding="utf-8"))
    elements = source["elements"]
    osm_nodes = {e["id"]: e for e in elements if e["type"] == "node"}
    points = {str(k): xy(v["lat"], v["lon"]) for k, v in osm_nodes.items()}
    south, west, north, east = BOUNDS
    top_left, bottom_right = xy(north, west), xy(south, east)
    if area is not None:
        from shapely import intersects_xy, prepare
        prepare(area)

    def inside(point):
        return (top_left[0] <= point[0] <= bottom_right[0] and top_left[1] <= point[1] <= bottom_right[1]
                and (area is None or intersects_xy(area, point[0], point[1])))

    edges = []
    backdrop = []
    used_nodes = set()
    way_ids = set()
    for way in (e for e in elements if e["type"] == "way"):
        tags = way.get("tags", {})
        ids = [str(n) for n in way.get("nodes", [])]
        if any(n not in points for n in ids):
            raise ValueError(f"Missing geometry for OSM way {way['id']}")
        if tags.get("building") == "roof":
            backdrop.append({"kind": "roof", "osm_way": way["id"], "points": [points[n] for n in ids]})
        elif "building" in tags or tags.get("leisure") == "park":
            shape = {
                "kind": "park" if tags.get("leisure") == "park" else "building",
                "points": [points[n] for n in ids],
            }
            if shape["kind"] == "park" and tags.get("layer", "0") not in {"0", ""}:
                shape["layer"] = tags["layer"]
                shape["osm_way"] = way["id"]
            backdrop.append(shape)
        if tags.get("highway") not in ROAD_TYPES:
            continue
        if tags.get("area") == "yes":
            continue
        restricted = taxi_restricted(tags)
        oneway = tags.get("oneway", "yes" if tags.get("junction") == "roundabout"
                          or tags["highway"] == "motorway" else "no")
        for index, (a, b) in enumerate(zip(ids, ids[1:])):
            pa, pb = points[a], points[b]
            if not all(inside(p) for p in (pa, pb)):
                continue
            length = math.dist(pa, pb)
            if length == 0:
                continue
            pairs = [(a, b)] if oneway in {"yes", "1", "true"} else [(b, a)] if oneway == "-1" else [(a, b), (b, a)]
            for start, end in pairs:
                edges.append({
                    "id": f"{way['id']}:{index}:{start}",
                    "a": start, "b": end, "way": way["id"],
                    "length": round(length, 2), "name": tags.get("name:en", tags.get("name", "Local road")),
                    "zh": tags.get("name:zh", tags.get("name", "支路")),
                    "kind": tags["highway"], "oneway": len(pairs) == 1,
                    "lanes": tags.get("lanes"), "surface": tags.get("surface", ""),
                    "layer": tags.get("layer", "0"),
                    "bridge": tags.get("bridge", "no"), "tunnel": tags.get("tunnel", "no"),
                    "restricted": restricted,
                    "covered": tags.get("covered", "no"),
                })
                used_nodes.update((start, end))
                way_ids.add(way["id"])
    restrictions, omitted, conditional_notes = [], [], []
    for relation in (e for e in elements if e["type"] == "relation"):
        tags = relation.get("tags", {})
        members = relation.get("members", [])
        if tags.get("type") != "restriction":
            continue
        if any(mode in tags.get("except", "").split(";") for mode in ("motorcar", "motor_vehicle", "taxi")):
            continue
        origins = [m["ref"] for m in members if m["role"] == "from" and m["type"] == "way"]
        targets = [m["ref"] for m in members if m["role"] == "to" and m["type"] == "way"]
        if not any(w in way_ids for w in origins + targets):
            continue
        vias = [str(m["ref"]) for m in members if m["role"] == "via" and m["type"] == "node"]
        via_ways = [m["ref"] for m in members if m["role"] == "via" and m["type"] == "way"]
        rule = tags.get("restriction:motorcar", tags.get("restriction", ""))
        conditional = tags.get("restriction:conditional", "")
        if not rule and conditional in {"no_left_turn @ length > 8", "no_right_turn @ length>8"}:
            conditional_notes.append({"id": relation["id"], "reason": "Length > 8m condition does not apply to the prototype taxi"})
            continue
        note = non_taxi_restriction(tags) if not rule else None
        if note:
            conditional_notes.append({"id": relation["id"], "reason": note, "tags": tags})
            continue
        if len(origins) == len(targets) == 1 and (len(vias) == 1 or via_ways) and rule.startswith(("no_", "only_")):
            restrictions.append({
                "from": origins[0], "to": targets[0], "via": vias[0] if vias else None,
                "via_ways": via_ways, "rule": rule,
            })
        else:
            omitted.append({"id": relation["id"], "tags": tags, "members": members})
    nodes = {k: points[k] for k in sorted(used_nodes)}
    if len(edges) < 50:
        raise ValueError("Extract has too few drivable edges")
    # Keep the largest weak component to avoid offering isolated service-road jobs.
    neighbors: dict[str, set[str]] = {n: set() for n in nodes}
    for edge in edges:
        neighbors[edge["a"]].add(edge["b"])
        neighbors[edge["b"]].add(edge["a"])
    remaining = set(nodes)
    components = []
    while remaining:
        component = set()
        stack = [next(iter(remaining))]
        while stack:
            n = stack.pop()
            if n in component:
                continue
            component.add(n)
            stack.extend(neighbors[n] - component)
        remaining -= component
        components.append(component)
    largest = max(components, key=len)
    nodes = {k: v for k, v in nodes.items() if k in largest}
    edges = [e for e in edges if e["a"] in largest and e["b"] in largest]
    inferred, still_omitted = [], []
    for relation in omitted:
        estimate = infer_turn_restriction(relation, nodes, edges)
        if estimate:
            rule, audit = estimate
            restrictions.append(rule)
            inferred.append(audit)
        else:
            still_omitted.append(relation)
    omitted = still_omitted
    region = None
    if area is not None:
        from shapely.geometry import mapping
        region = mapping(area)
    geometry_key = json.dumps([BOUNDS, region], separators=(",", ":"), sort_keys=True).encode()
    result = {
        "version": hashlib.sha256(raw_path.read_bytes() + b"|district-schema-11|" + geometry_key).hexdigest()[:12],
        "source": "OpenStreetMap contributors", "license": "ODbL-1.0",
        "downloaded": dt.datetime.now(dt.timezone.utc).isoformat(),
        "origin": [LAT, LON], "bounds": top_left + bottom_right,
        "nodes": nodes, "edges": edges, "backdrop": backdrop,
        "restrictions": restrictions, "unsupported_restrictions": omitted,
        "inferred_restrictions": inferred,
        "conditional_notes": conditional_notes,
        "source_timestamp": source.get("osm3s", {}).get("timestamp_osm_base"),
        "supplemental_source_timestamp": source.get("supplemental_osm3s", {}).get("timestamp_osm_base"),
    }
    if region is not None:
        result["region"] = region
    if "expansion_source" in source:
        result["expansion_source"] = source["expansion_source"]
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    build_boundaries(source, result, output.with_name("map-boundaries.json"), inside)
    print(f"Prepared {len(nodes)} nodes, {len(edges)} directed edges, {len(backdrop)} backdrop shapes")
    print(f"Restrictions: {len(restrictions)} supported ({len(inferred)} estimated); {len(omitted)} require audit")
    print(f"Dataset version: {result['version']}")
    build_road_widths(output, raw_path, output.with_name("road-widths.json"))
    if __package__:
        from .prepare_places import build as build_places
    else:
        from prepare_places import build as build_places
    build_places(raw_path, output, output.with_name("places.json"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--download", action="store_true", help="Fetch a new bounded extract")
    parser.add_argument("--boundaries-only", action="store_true", help="Rebuild boundary metadata for the current map")
    args = parser.parse_args()
    raw_file = ROOT / "data" / "source.osm.json"
    if args.download:
        download(raw_file)
    if not raw_file.exists():
        parser.error("No source extract. Run with --download first.")
    if args.boundaries_only:
        document = json.loads((ROOT / "data" / "district.json").read_text(encoding="utf-8"))
        left, top, right, bottom = document["bounds"]
        source = json.loads(raw_file.read_text(encoding="utf-8"))
        if "region" in document:
            from shapely import intersects_xy, prepare
            from shapely.geometry import shape
            area = shape(document["region"])
            prepare(area)
            inside = lambda p: left <= p[0] <= right and top <= p[1] <= bottom and intersects_xy(area, p[0], p[1])
        else:
            inside = lambda p: left <= p[0] <= right and top <= p[1] <= bottom
        build_boundaries(source, document, ROOT / "data" / "map-boundaries.json", inside)
    else:
        build(raw_file, ROOT / "data" / "district.json")
