"""Conservative clearance constraints for independent surface and tunnel roads."""

import heapq
import math

from elevation import _surface, road_junctions, road_profiles
from spatial import road_segment_key, spatial_keys
from tools.grade_limits import grade_envelope, grade_neighbors


COVERED_CLEARANCE = 6.05
PORTAL_APPROACH_LENGTH = 25.0
RAMP_SLOPE = .08
MAX_PORTAL_ADJUSTMENT = 5.0


class PortalGradeError(ValueError):
    def __init__(self, edge, a_height, b_height):
        super().__init__(f"Portal opening exceeds the road grade limit: {edge.id}")
        self.edge, self.a_height, self.b_height = edge, a_height, b_height


class PortalClearanceError(ValueError):
    def __init__(self, edge, limits):
        super().__init__(f"Tunnel clearance conflicts with portal height: {edge.id}")
        self.edge, self.limits = edge, limits


class PortalFitError(ValueError):
    def __init__(self, edge, message):
        super().__init__(message)
        self.edge = edge


def fit_tunnel_clearance(nodes, heights, edges, widths, anchors, closed_segments=frozenset()):
    """Fit estimated portal heights within the DTM accuracy, preserving fixed anchors."""
    initial = heights.copy()
    fitted = heights.copy()
    neighbors = None
    for _ in range(16):
        try:
            result = correct_tunnel_clearance(nodes, fitted, edges, widths, closed_segments)
            changes = {node: {"original": initial[node], "fitted": height}
                       for node, height in fitted.items() if height < initial[node] - 1e-8}
            return (*result, changes)
        except (PortalGradeError, PortalClearanceError) as error:
            edge = error.edge
            if isinstance(error, PortalGradeError):
                high, low = ((edge.a, error.b_height) if error.a_height > error.b_height
                             else (edge.b, error.a_height))
                targets = {high: low + RAMP_SLOPE * math.dist(nodes[edge.a], nodes[edge.b])}
            else:
                targets = error.limits
            if not any(target < fitted[node] - 1e-8 for node, target in targets.items()):
                raise PortalFitError(edge, f"Portal cannot be fitted by lowering its endpoints: {edge.id}") from error
            for node, target in targets.items():
                fitted[node] = min(fitted[node], target)
            if neighbors is None:
                neighbors = grade_neighbors(nodes, [{"a": edge.a, "b": edge.b} for edge in edges])
            bounded = grade_envelope(neighbors, fitted)
            fitted = {node: initial[node] if initial[node] - height <= 1e-6 else height
                      for node, height in bounded.items()}
            excessive = next((node for node, height in fitted.items()
                              if initial[node] - height > MAX_PORTAL_ADJUSTMENT + 1e-8), None)
            if excessive is not None:
                raise PortalFitError(edge, f"Portal fitting exceeds {MAX_PORTAL_ADJUSTMENT:g} m at node {excessive}") from error
            changed_anchor = next((node for node in anchors if fitted[node] < initial[node] - 1e-8), None)
            if changed_anchor is not None:
                raise PortalFitError(edge, f"Portal fitting would change pilot anchor {changed_anchor}") from error
    raise PortalFitError(edge, "Portal fitting did not converge")


def resolve_tunnel_clearance(nodes, heights, edges, widths, anchors):
    closed = {}
    while True:
        try:
            result = fit_tunnel_clearance(nodes, heights, edges, widths, anchors, set(closed))
            return (*result, closed)
        except PortalFitError as error:
            key = road_segment_key(error.edge.way, error.edge.a, error.edge.b)
            if key in closed:
                raise ValueError(f"Tunnel closure did not resolve {error.edge.id}") from error
            closed[key] = str(error)


def _tagged(value):
    return str(value or "") not in ("", "0", "no")


def _layer(edge):
    try:
        return int(edge.layer)
    except (TypeError, ValueError):
        return 0


def _underground(edge):
    return edge.tunnel != "building_passage" and (
        _tagged(edge.tunnel) or _layer(edge) < 0)


def _ground(edge):
    return not _tagged(edge.bridge) and not _tagged(edge.tunnel) and _layer(edge) == 0


def _interval(a, b, c, d, radius):
    """Interval of a--b inside the capsule around c--d."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    ux, uy = d[0] - c[0], d[1] - c[1]
    length = math.hypot(ux, uy)
    ux, uy = ux / length, uy / length
    x, y = (a[0] - c[0]) * ux + (a[1] - c[1]) * uy, -(a[0] - c[0]) * uy + (a[1] - c[1]) * ux
    vx, vy = dx * ux + dy * uy, -dx * uy + dy * ux
    low, high = 0.0, 1.0
    for pos, velocity, minimum, maximum in ((x, vx, 0, length), (y, vy, -radius, radius)):
        if abs(velocity) < 1e-12:
            if not minimum <= pos <= maximum:
                low, high = 1, 0
                break
        else:
            p, q = (minimum - pos) / velocity, (maximum - pos) / velocity
            low, high = max(low, min(p, q)), min(high, max(p, q))
    intervals = [(low, high)] if low <= high else []
    aa = dx * dx + dy * dy
    for point in (c, d):
        x, y = a[0] - point[0], a[1] - point[1]
        bb, cc = 2 * (x * dx + y * dy), x * x + y * y - radius * radius
        discriminant = bb * bb - 4 * aa * cc
        if discriminant >= 0:
            root = math.sqrt(discriminant)
            lo, hi = max(0, (-bb - root) / (2 * aa)), min(1, (-bb + root) / (2 * aa))
            if lo <= hi:
                intervals.append((lo, hi))
    if not intervals:
        return None
    return min(i[0] for i in intervals), max(i[1] for i in intervals)


def _portal_approaches(tunnel, ground):
    def index(edges):
        result = {}
        for edge in edges:
            for node in (edge.a, edge.b):
                result.setdefault(node, []).append(edge)
        return result

    ground_incident, tunnel_incident = index(ground), index(tunnel)

    def nearby(node, incident, way=None):
        pending, distances, found = [(0.0, node)], {}, set()
        while pending:
            distance, current = heapq.heappop(pending)
            if distance > PORTAL_APPROACH_LENGTH or distance >= distances.get(current, math.inf):
                continue
            distances[current] = distance
            for candidate in incident.get(current, ()):
                if way is not None and candidate.way != way:
                    continue
                found.add(candidate.id)
                other = candidate.b if current == candidate.a else candidate.a
                heapq.heappush(pending, (distance + candidate.length, other))
        return found

    result = {edge.id: set() for edge in tunnel}
    for node in ground_incident.keys() & tunnel_incident.keys():
        approaches = set()
        for edge in ground_incident[node]:
            approaches.update(nearby(node, ground_incident, edge.way))
        for edge_id in nearby(node, tunnel_incident):
            result[edge_id].update(approaches)
    return result


def _owners_within_cap(nodes, heights, edge, radius, low, high, cap, junctions, pieces):
    # The overlap lies within this rectangle; monotone profile pieces peak at its projected endpoints or knots.
    a, b = nodes[edge.a], nodes[edge.b]
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = math.hypot(dx, dy)
    corners = [(a[0] + dx * t - dy * side / length, a[1] + dy * t + dx * side / length)
               for t in (low, high) for side in (-radius, radius)]

    def safe(owner, seen):
        if owner["id"] in seen:
            raise ValueError(f"Cyclic road junction owners at {owner['id']}")
        seen = seen | {owner["id"]}
        c, d = nodes[owner["a"]], nodes[owner["b"]]
        ux, uy = d[0] - c[0], d[1] - c[1]
        squared = ux * ux + uy * uy
        fractions = [max(0, min(1, ((x - c[0]) * ux + (y - c[1]) * uy) / squared)) for x, y in corners]
        start, end = min(fractions), max(fractions)
        knots = [t for t, _ in pieces.get(owner["id"], ()) if start < t < end]
        for t in (start, end, *knots):
            point = (c[0] + t * ux, c[1] + t * uy)
            height, _, _ = _surface(nodes, heights, owner["a"], owner["b"], point,
                                    owner["profile"], pieces.get(owner["id"]))
            if height > cap + 1e-9:
                return False
        return all(safe(parent, seen) for parent in junctions.get(owner["id"], ()))

    return all(safe(owner, {edge.id}) for owner in junctions.get(edge.id, ()))


def _surface_lower_bound(nodes, heights, tunnel, radius, low, high, surface, profiles, junctions, by_id, zeroable_nodes):
    a, b = nodes[tunnel.a], nodes[tunnel.b]
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = math.hypot(dx, dy)
    corners = [(a[0] + dx * t - dy * side / length, a[1] + dy * t + dx * side / length)
               for t in (low, high) for side in (-radius, radius)]

    def split(control, t):
        a, b, c, d = control
        ab, bc, cd = a + (b - a) * t, b + (c - b) * t, c + (d - c) * t
        abc, bcd = ab + (bc - ab) * t, bc + (cd - bc) * t
        center = abc + (bcd - abc) * t
        return [a, ab, abc, center], [center, bcd, cd, d]

    def bound(edge, seen):
        if edge.id in seen:
            raise ValueError(f"Cyclic road junction owners at {edge.id}")
        seen = seen | {edge.id}
        c, d = nodes[edge.a], nodes[edge.b]
        ux, uy = d[0] - c[0], d[1] - c[1]
        squared = ux * ux + uy * uy
        fractions = [max(0, min(1, ((x - c[0]) * ux + (y - c[1]) * uy) / squared))
                     for x, y in corners]
        start, end = min(fractions), max(fractions)
        edge_length = math.sqrt(squared)
        m0, m1 = (grade * edge_length for grade in profiles[edge.id])
        z0, z1 = heights[edge.a], heights[edge.b]
        # Either tangent may later be zeroed at a corrected tunnel junction.
        control = [z0, z0 + (min(0, m0) if edge.a in zeroable_nodes else m0) / 3,
                   z1 - (max(0, m1) if edge.b in zeroable_nodes else m1) / 3, z1]
        if end < 1:
            control, _ = split(control, end)
        if start > 0 and end > 0:
            _, control = split(control, start / end)
        values = [min(control)]
        values.extend(bound(by_id[owner["id"]], seen) for owner in junctions.get(edge.id, ()))
        return min(values)

    return bound(surface, set())


def _portal_branch_openings(nodes, tunnel, ground, constraints, heights, lower_bound, radius):
    def incident(edges):
        result = {}
        for edge in edges:
            for node in (edge.a, edge.b):
                result.setdefault(node, []).append(edge)
        return result

    def distances(start, graph, limit):
        result, pending = {}, [(0.0, start)]
        while pending:
            distance, node = heapq.heappop(pending)
            if distance > limit or distance >= result.get(node, math.inf):
                continue
            result[node] = distance
            for edge in graph.get(node, ()):
                other = edge.b if edge.a == node else edge.a
                heapq.heappush(pending, (distance + math.dist(nodes[edge.a], nodes[edge.b]), other))
        return result

    ground_incident, tunnel_incident = incident(ground), incident(tunnel)
    if not ground or not tunnel:
        return {}
    reach = None
    openings = {}
    for portal in ground_incident.keys() & tunnel_incident.keys():
        direct = []
        for edge in tunnel_incident[portal]:
            for low, high, surface in constraints.get(edge.id, ()):
                touches = (edge.a == portal and low <= 1e-10) or (edge.b == portal and high >= 1 - 1e-10)
                if touches and heights[portal] > lower_bound(surface, set()) - COVERED_CLEARANCE + 1e-8:
                    direct.append((edge, surface))
        if not direct:
            continue
        if reach is None:
            reach = PORTAL_APPROACH_LENGTH + max(map(radius, ground)) + max(map(radius, tunnel))
        ground_distance = distances(portal, ground_incident, reach)
        def nearby(surface, edge):
            return min(ground_distance.get(surface.a, math.inf), ground_distance.get(surface.b, math.inf)) <= (
                PORTAL_APPROACH_LENGTH + radius(surface) + radius(edge))

        branch_ways = {surface.way for edge, surface in direct if nearby(surface, edge)}
        if not branch_ways:
            continue
        tunnel_distance = distances(portal, tunnel_incident, PORTAL_APPROACH_LENGTH)
        nearby_tunnels = {edge.id: edge for node in tunnel_distance for edge in tunnel_incident.get(node, ())}
        for edge in nearby_tunnels.values():
            length = math.dist(nodes[edge.a], nodes[edge.b])
            windows = []
            if edge.a in tunnel_distance:
                windows.append((0.0, min(1.0, (PORTAL_APPROACH_LENGTH - tunnel_distance[edge.a]) / length)))
            if edge.b in tunnel_distance:
                windows.append((max(0.0, 1 - (PORTAL_APPROACH_LENGTH - tunnel_distance[edge.b]) / length), 1.0))
            for low, high, surface in constraints.get(edge.id, ()):
                if surface.way not in branch_ways or not nearby(surface, edge):
                    continue
                for start, end in windows:
                    first, last = max(low, start), min(high, end)
                    if first < last:
                        openings.setdefault(edge.id, []).append((first, last, surface.id))
    return openings


def correct_tunnel_clearance(nodes, heights, edges, widths, closed_segments=frozenset()):
    """Return adjusted heights, profiles, junctions and piecewise tunnel profiles."""
    physical = {}
    for edge in sorted(edges, key=lambda e: e.id):
        physical.setdefault((edge.way, *sorted((edge.a, edge.b))), edge)
    tunnel = [e for e in physical.values()
              if _underground(e) and road_segment_key(e.way, e.a, e.b) not in closed_segments]
    ground = [e for e in physical.values() if _ground(e)]
    excluded = _portal_approaches(tunnel, ground)
    radius = lambda e: (e.width if e.width is not None else widths.get(e.kind, 10)) / 2
    cells = {}
    ground_radii = [radius(surface) for surface in ground]
    for index, surface in enumerate(ground):
        for cell in spatial_keys((nodes[surface.a], nodes[surface.b]), ground_radii[index]):
            cells.setdefault(cell, []).append(index)
    constraints = {}
    for edge in tunnel:
        a, b = nodes[edge.a], nodes[edge.b]
        r = radius(edge)
        candidates = {index for cell in spatial_keys((a, b), r) for index in cells.get(cell, ())}
        for index in sorted(candidates):
            surface = ground[index]
            if surface.id in excluded[edge.id]:
                continue
            c, d = nodes[surface.a], nodes[surface.b]
            reach = r + ground_radii[index]
            if (max(a[0], b[0]) + reach < min(c[0], d[0]) or
                max(c[0], d[0]) + reach < min(a[0], b[0]) or
                max(a[1], b[1]) + reach < min(c[1], d[1]) or
                max(c[1], d[1]) + reach < min(a[1], b[1])):
                continue
            interval = _interval(a, b, c, d, reach)
            if interval:
                constraints.setdefault(edge.id, []).append((*interval, surface))

    heights = heights.copy()
    # Junction blending is a convex combination of monotone road profiles.
    # The smallest endpoint in its owner tree bounds the whole surface below.
    portal_nodes = {n for edge in tunnel for n in (edge.a, edge.b)} & {
        n for edge in physical.values() if _ground(edge) or edge.tunnel == "building_passage"
        for n in (edge.a, edge.b)}
    tunnel_incident = {}
    for edge in tunnel:
        for node in (edge.a, edge.b):
            tunnel_incident.setdefault(node, []).append(edge)
    by_id = {edge.id: edge for edge in edges}
    profiles = road_profiles(nodes, heights, edges)
    junctions = road_junctions(nodes, edges, profiles, widths)

    def lower_bound(edge, seen):
        if edge.id in seen:
            raise ValueError(f"Cyclic road junction owners at {edge.id}")
        seen = seen | {edge.id}
        values = [heights[edge.a], heights[edge.b]]
        for owner in junctions.get(edge.id, ()):
            values.append(lower_bound(by_id[owner["id"]], seen))
        return min(values)

    openings = _portal_branch_openings(nodes, tunnel, ground, constraints, heights, lower_bound, radius)
    for edge_id, ranges in list(constraints.items()):
        remaining = []
        for low, high, surface in ranges:
            intervals = [(low, high)]
            for start, end, surface_id in openings.get(edge_id, ()):
                if surface_id != surface.id:
                    continue
                intervals = [(a, b) for first, last in intervals
                             for a, b in ((first, min(last, start)), (max(first, end), last)) if a < b]
            remaining.extend((first, last, surface) for first, last in intervals)
        constraints[edge_id] = remaining
    zeroable_nodes = {node for edge in tunnel if constraints.get(edge.id) for node in (edge.a, edge.b)}
    for iteration in range(len(nodes) + 1):
        profiles = road_profiles(nodes, heights, edges)
        junctions = road_junctions(nodes, edges, profiles, widths)
        limits = {node: heights[node] for node in tunnel_incident}
        for edge in tunnel:
            for low, high, surface in constraints.get(edge.id, ()):
                cap = _surface_lower_bound(nodes, heights, edge, radius(edge), low, high,
                                           surface, profiles, junctions, by_id, zeroable_nodes) - COVERED_CLEARANCE
                length = math.dist(nodes[edge.a], nodes[edge.b])
                for node, distance in ((edge.a, low * length), (edge.b, (1 - high) * length)):
                    if node not in portal_nodes:
                        limits[node] = min(limits[node], cap + RAMP_SLOPE * distance)
        pending = [(height, node) for node, height in limits.items()]
        heapq.heapify(pending)
        while pending:
            height, node = heapq.heappop(pending)
            if height != limits[node]:
                continue
            for edge in tunnel_incident[node]:
                other = edge.b if edge.a == node else edge.a
                value = height + RAMP_SLOPE * math.dist(nodes[edge.a], nodes[edge.b])
                if other not in portal_nodes and value < limits[other]:
                    limits[other] = value
                    heapq.heappush(pending, (value, other))
        changed = any(limits[node] < heights[node] - 1e-9 for node in limits)
        heights.update(limits)
        if not changed:
            break
    else:
        raise ValueError("Tunnel clearance constraints did not converge")

    pieces = {}
    affected_nodes = set()
    for edge in tunnel:
        ranges = [(low, high, _surface_lower_bound(nodes, heights, edge, radius(edge), low, high,
                                                   surface, profiles, junctions, by_id, zeroable_nodes) - COVERED_CLEARANCE)
                  for low, high, surface in constraints.get(edge.id, ())]
        if not ranges:
            continue
        points = sorted({0.0, 1.0, *(t for low, high, _ in ranges for t in (low, high))})
        za, zb = heights[edge.a], heights[edge.b]
        knots = []
        for t in points:
            baseline = za + (zb - za) * t
            caps = [cap for low, high, cap in ranges if low - 1e-10 <= t <= high + 1e-10]
            knots.append([t, min([baseline, *caps])])
        length = math.dist(nodes[edge.a], nodes[edge.b])
        for i in range(1, len(knots) - 1):
            t, height = knots[i]
            knots[i][1] = min(height, *(z + RAMP_SLOPE * length * abs(t - u) for u, z in knots))
        if knots[0][1] < za - 1e-8 or knots[-1][1] < zb - 1e-8:
            raise PortalClearanceError(edge, {edge.a: knots[0][1], edge.b: knots[-1][1]})
        pieces[edge.id] = knots
        affected_nodes.update((edge.a, edge.b))

    profiles = road_profiles(nodes, heights, edges)
    for edge in edges:
        if edge.a in affected_nodes:
            profiles[edge.id][0] = 0
        if edge.b in affected_nodes:
            profiles[edge.id][1] = 0
    for edge_id in openings:
        edge = by_id[edge_id]
        length = math.dist(nodes[edge.a], nodes[edge.b])
        knots = pieces.get(edge_id)
        if knots:
            maximum = max(1.5 * abs(z1 - z0) / ((t1 - t0) * length)
                          for (t0, z0), (t1, z1) in zip(knots, knots[1:]))
        else:
            m0, m1 = (grade * length for grade in profiles[edge_id])
            delta = heights[edge.b] - heights[edge.a]
            quadratic = 3 * delta - 2 * m0 - m1
            cubic = m0 + m1 - 2 * delta
            points = [0.0, 1.0]
            if cubic and 0 < -quadratic / (3 * cubic) < 1:
                points.append(-quadratic / (3 * cubic))
            maximum = max(abs(m0 + 2 * quadratic * t + 3 * cubic * t * t) / length for t in points)
        if maximum > .12 + 1e-6:
            raise PortalGradeError(edge, heights[edge.a], heights[edge.b])
    for edge in edges:
        key = (edge.way, *sorted((edge.a, edge.b)))
        original = physical[key]
        if original.id in pieces and edge.id != original.id:
            points = pieces[original.id]
            pieces[edge.id] = points if edge.a == original.a else [[1 - t, z] for t, z in reversed(points)]
    junctions = road_junctions(nodes, edges, profiles, widths)
    unresolved = [
        edge.id for edge in tunnel if edge.id in pieces and any(
            not _owners_within_cap(nodes, heights, edge, radius(edge), low, high,
                                   _surface_lower_bound(nodes, heights, edge, radius(edge), low, high,
                                                        surface, profiles, junctions, by_id, zeroable_nodes) - COVERED_CLEARANCE,
                                   junctions, pieces)
            for low, high, surface in constraints.get(edge.id, ()))
    ]
    if unresolved:
        raise PortalFitError(by_id[unresolved[0]],
                             f"Tunnel clearance is overridden by junction blending: {', '.join(unresolved)}")
    def adjusted_owner(edge, seen):
        if edge.id in seen:
            return False
        seen = seen | {edge.id}
        return edge.id in pieces or any(
            adjusted_owner(by_id[owner["id"]], seen) for owner in junctions.get(edge.id, ()))

    for ranges in constraints.values():
        for _, _, surface in ranges:
            if adjusted_owner(surface, set()):
                raise ValueError(f"Ground clearance bound depends on a corrected tunnel: {surface.id}")
    open_ranges = {}
    for edge in edges:
        original = physical[(edge.way, *sorted((edge.a, edge.b)))]
        ranges = sorted((low, high) for low, high, _ in openings.get(original.id, ()))
        merged = []
        for low, high in ranges:
            if merged and low <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], high)
            else:
                merged.append([low, high])
        if merged:
            open_ranges[edge.id] = (merged if edge.a == original.a
                                    else [[1 - high, 1 - low] for low, high in reversed(merged)])
    return heights, profiles, junctions, pieces, open_ranges
