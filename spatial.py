import math


def road_segment_key(way, a, b):
    return ":".join(map(str, (way, *sorted((a, b)))))


def spatial_keys(points, margin=0):
    for x in range(math.floor((min(p[0] for p in points) - margin) / 40),
                   math.floor((max(p[0] for p in points) + margin) / 40) + 1):
        for y in range(math.floor((min(p[1] for p in points) - margin) / 40),
                       math.floor((max(p[1] for p in points) + margin) / 40) + 1):
            yield x, y
