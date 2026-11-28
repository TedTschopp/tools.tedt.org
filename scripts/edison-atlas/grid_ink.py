"""Make anonymous, one-mile cartographic symbols from SCE's map-scale line drawing."""

import base64
import hashlib
import io
import json
import math
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from itertools import pairwise

import numpy as np
from PIL import Image

from fetch import MILE, RAW
from grid_network import LAYERS, filename, request

# Subdivisions describe the drawing inside a symbol. All source vertices are
# quantized by the publisher to the centers of mile cells before we receive them.
DIVISIONS = 8
POINTS = (DIVISIONS + 1) ** 2


def ink_file(kind):
    return f"drpep/grid-{kind}-mile-symbols.json"


def registration(kind):
    raw = (RAW / filename(kind)).read_bytes()
    source = json.loads(raw)
    mask = np.array(Image.open(io.BytesIO(base64.b64decode(source["alpha"])))) > 0
    return source, mask, hashlib.sha256(raw).hexdigest()


def batch_segments(layer, ids, field, bounds):
    left, top, right, bottom = bounds
    extent = {
        "xmin": (left + 0.5) * MILE, "xmax": (right + 0.5) * MILE,
        "ymin": -(bottom + 0.5) * MILE, "ymax": -(top + 0.5) * MILE,
        "spatialReference": {"wkid": 3310},
    }
    response = request(layer + "/query", {
        "f": "json", "objectIds": ",".join(map(str, ids)), "outFields": field,
        "returnGeometry": "true", "outSR": 3310, "returnZ": "false", "returnM": "false",
        "quantizationParameters": json.dumps({
            "mode": "view", "originPosition": "upperLeft", "tolerance": MILE, "extent": extent,
        }),
    })
    features = response["features"]
    if response.get("exceededTransferLimit") or sorted(f["attributes"][field] for f in features) != ids:
        raise ValueError("Incomplete SCE cartography batch")
    transform = response["transform"]
    if (transform["originPosition"].lower() != "upperleft" or
            not np.allclose(transform["scale"][:2], [MILE, MILE], rtol=0, atol=1e-6)):
        raise ValueError("SCE did not return one-mile cartography")
    east, north = transform["translate"][:2]
    offset = [east / MILE - left - 0.5, -north / MILE - top - 0.5]
    if any(abs(v - round(v)) > 1e-5 for v in offset):
        raise ValueError("Cartographic symbols do not line up with the registered mile cells")
    ox, oy = map(round, offset)
    segments = set()
    for feature in features:
        for path in (feature.get("geometry") or {}).get("paths", []):
            if not path:
                continue
            x, y = path[0][:2]
            start = (ox + x, oy + y)
            for dx, dy, *_ in path[1:]:
                end = (start[0] + dx, start[1] + dy)
                if end != start:
                    segments.add(tuple(sorted((start, end))))
                start = end
    return segments


def mark_cells(start, end, mask, marks):
    x, y = start[0] + 0.5, start[1] + 0.5
    dx, dy = end[0] - start[0], end[1] - start[1]
    # Clip this single real, generalized segment at every mile boundary. Each
    # cell retains only its printed strokes; nearby occupied cells add no links.
    cuts = {0.0, 1.0}
    for origin, delta in ((x, dx), (y, dy)):
        low, high = sorted((origin, origin + delta))
        for boundary in range(math.ceil(low), math.ceil(high)):
            cuts.add((boundary - origin) / delta)
    height, width = mask.shape
    for first, last in pairwise(sorted(cuts)):
        mid = (first + last) / 2
        col, row = math.floor(x + dx * mid), math.floor(y + dy * mid)
        if not (0 <= col < width and 0 <= row < height and mask[row, col]):
            continue
        def point(t):
            sx = round((x + dx * t - col) * DIVISIONS)
            sy = round((y + dy * t - row) * DIVISIONS)
            return sy * (DIVISIONS + 1) + sx
        a, b = sorted((point(first), point(last)))
        if a != b:
            marks[row * width + col].add(a * POINTS + b)


def capture():
    sources = {}
    for kind, layer in LAYERS.items():
        name = ink_file(kind)
        sources[name] = layer + "/query"
        dest = RAW / name
        source, mask, digest = registration(kind)
        if dest.exists():
            previous = json.loads(dest.read_bytes())
            if previous["coverageSha256"] == digest and previous["divisions"] == DIVISIONS:
                continue
        info = request(layer + "/query", {"f": "json", "where": "1=1", "returnIdsOnly": "true"})
        ids, field = sorted(info["objectIds"]), info["objectIdFieldName"]
        if len(ids) != len(set(ids)) or len(ids) != source["records"] or not field.isidentifier():
            raise ValueError("Source inventory differs from the registered route image")
        batches = [ids[n:n + 250] for n in range(0, len(ids), 250)]
        segments = set()
        with ThreadPoolExecutor(max_workers=3) as pool:
            for batch in pool.map(lambda group: batch_segments(layer, group, field, source["bounds"]), batches):
                segments.update(batch)
        marks = defaultdict(set)
        for start, end in segments:
            mark_cells(start, end, mask, marks)
        if not marks:
            raise ValueError("No registered one-mile route strokes")
        glyph_index = {(): 0}  # Coverage with no representable segment uses a dot.
        cells = []
        for i in map(int, np.flatnonzero(mask)):
            stamp = tuple(sorted(marks.get(i, ())))
            glyph = glyph_index.setdefault(stamp, len(glyph_index))
            cells.extend((i, glyph))
        result = {
            "coverageSha256": digest, "bounds": source["bounds"], "pixelMiles": 1,
            "records": len(ids), "divisions": DIVISIONS, "glyphs": list(glyph_index), "cells": cells,
        }
        temp = dest.with_suffix(".part")
        temp.write_text(json.dumps(result, separators=(",", ":")))
        temp.replace(dest)
        print(f"{kind}: {len(ids):,} source records, {len(marks):,} stroked miles, "
              f"{len(cells)//2-len(marks):,} additional covered miles", flush=True)
    return sources


def route_ink():
    result = {}
    for kind in LAYERS:
        stored = json.loads((RAW / ink_file(kind)).read_bytes())
        source, mask, digest = registration(kind)
        if (stored["coverageSha256"] != digest or stored["bounds"] != source["bounds"] or
                stored["pixelMiles"] != 1 or stored["divisions"] != DIVISIONS or
                stored["records"] != source["records"] or
                not np.array_equal(stored["cells"][::2], np.flatnonzero(mask))):
            raise ValueError("Cartographic symbols and source coverage are from different snapshots")
        result[kind] = {k: stored[k] for k in ("glyphs", "cells")}
    return {"divisions": DIVISIONS, **result}


if __name__ == "__main__":
    capture()
