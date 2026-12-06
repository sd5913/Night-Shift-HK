import heapq
import math


def grade_neighbors(nodes, edges):
    neighbors = {node: [] for node in nodes}
    for edge in edges:
        a, b = edge["a"], edge["b"]
        limit = math.dist(nodes[a], nodes[b]) * .12
        neighbors[a].append((b, limit))
        neighbors[b].append((a, limit))
    return neighbors


def grade_envelope(neighbors, seeds):
    costs = dict(seeds)
    queue = [(height, node) for node, height in costs.items()]
    heapq.heapify(queue)
    while queue:
        cost, node = heapq.heappop(queue)
        if cost != costs[node]:
            continue
        for other, limit in neighbors[node]:
            candidate = cost + limit
            if candidate < costs.get(other, math.inf):
                costs[other] = candidate
                heapq.heappush(queue, (candidate, other))
    return costs
