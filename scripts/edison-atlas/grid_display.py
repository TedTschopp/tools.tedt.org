"""Regional display strokes supplied by SCE on the same pixel grid as its map prints."""

import hashlib
import json
import os
import shutil
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from tempfile import NamedTemporaryFile

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from fetch import MILE, OUT, RAW
from grid_network import LAYERS, SAMPLES, SR, request, source_paths

TILE = 64  # Source pixels across each eight-mile drawing tile.


def source_name(kind):
    return f"drpep/grid-{kind}-publisher-paths-{SAMPLES}ppm.json"


def styles_for(info):
    renderer = info["drawingInfo"]["renderer"]
    field = renderer["field1"]
    if (renderer["type"] != "uniqueValue" or not field.isidentifier() or renderer.get("field2")
            or renderer.get("field3") or renderer.get("defaultSymbol")):
        raise ValueError("SCE changed the display renderer")
    numeric = next(f["type"] for f in info["fields"] if f["name"] == field) in {
        "esriFieldTypeInteger", "esriFieldTypeSmallInteger", "esriFieldTypeDouble", "esriFieldTypeSingle"}
    styles, keys = [], {}
    for item in renderer["uniqueValueInfos"]:
        symbol = item["symbol"]
        if symbol["type"] != "esriSLS" or symbol["style"] != "esriSLSSolid" or symbol["color"][3] != 255:
            raise ValueError("Unsupported source pen")
        key = float(item["value"]) if numeric else item["value"]
        keys[key] = len(styles)
        styles.append({"color": "#{:02x}{:02x}{:02x}".format(*symbol["color"][:3]), "points": symbol["width"]})
    return field, styles, keys


def display_batch(layer, field, ids, bounds):
    west, north, east, south = bounds
    step = MILE / SAMPLES
    extent = {"xmin": west*MILE, "ymax": -north*MILE, "xmax": east*MILE,
              "ymin": -south*MILE, "spatialReference": SR}
    obj = request(layer + "/query", {
        "f": "json", "objectIds": ",".join(map(str, ids)), "outFields": field,
        "outSR": 3310, "returnGeometry": "true", "returnZ": "false", "returnM": "false",
        "quantizationParameters": json.dumps({"mode": "view", "originPosition": "upperLeft",
                                               "tolerance": step, "extent": extent}),
    })
    transform = obj.get("transform", {})
    projection = obj.get("spatialReference", {})
    if (obj.get("exceededTransferLimit") or obj.get("geometryType") != "esriGeometryPolyline"
            or projection.get("latestWkid", projection.get("wkid")) != 3310
            or transform.get("originPosition") != "upperLeft"
            or len(transform.get("scale", [])) < 2 or len(transform.get("translate", [])) < 2
            or not np.allclose(transform.get("scale", [])[:2], [step, step], rtol=0, atol=1e-7)
            or not np.allclose(transform.get("translate", [])[:2], [extent["xmin"], extent["ymax"]], rtol=0, atol=1e-5)
            or len(obj["features"]) != len(ids)):
        raise ValueError("Incomplete drawing or unexpected source display grid")
    return obj["features"]


def fingerprint(pen, paths):
    # Hash whole geometries, including pen, multipart boundaries, repeated points,
    # direction and vertex order. Sorting the hashes permits only paint reordering.
    return hashlib.sha256(json.dumps([pen, paths], separators=(",", ":")).encode()).digest()


def geometry_digest(hashes):
    return hashlib.sha256(b"".join(sorted(hashes))).hexdigest()


def decoded(path):
    if not path or any(len(pair) != 2 or any(type(v) is not int for v in pair) for pair in path):
        raise ValueError("Expected SCE's integer display coordinates")
    x, y = path[0]
    yield x, y
    for dx, dy in path[1:]:
        x += dx
        y += dy
        yield x, y


def path_extent(paths):
    points = (point for path in paths for point in decoded(path))
    x0, y0 = x1, y1 = next(points)
    for x, y in points:
        x0, y0, x1, y1 = min(x0, x), min(y0, y), max(x1, x), max(y1, y)
    return x0, y0, x1, y1


def add_page(features, field, keys, tiles, hashes):
    for f in features:
        pen = keys.get(f["attributes"].get(field))
        paths = (f.get("geometry") or {}).get("paths", [])
        if pen is None or not any(paths):
            continue  # The source has no drawable geometry or symbol for this record.
        hashes.append(fingerprint(pen, paths))
        left, top, right, bottom = path_extent(paths)
        # These bounds index the drawing. The source paths themselves are kept
        # verbatim, including multipart shapes that cross spatial buckets.
        key = ((left+right)//(2*TILE), (top+bottom)//(2*TILE))
        bucket = tiles.setdefault(key, ([left, top, right, bottom], defaultdict(list)))
        bounds, colors = bucket
        bounds[:] = [min(bounds[0], left), min(bounds[1], top),
                     max(bounds[2], right), max(bounds[3], bottom)]
        colors[pen].append(paths)


def registration(page, styles, png):
    with Image.open(png) as original:
        source = original.convert("RGBA").getchannel("A")
    marks = Image.new("L", source.size)
    ink = ImageDraw.Draw(marks)
    hashes = []
    parts = vertices = 0
    for left, top, right, bottom, groups in page:
        for pen, geometries in groups:
            if not (0 <= pen < len(styles) and geometries):
                raise ValueError("Missing source pen or drawing")
            for paths in geometries:
                hashes.append(fingerprint(pen, paths))
                for path in paths:
                    points = list(decoded(path))
                    if any(not (left <= x <= right and top <= y <= bottom) for x, y in points):
                        raise ValueError("A source path falls outside its drawing index")
                    ink.line(points, fill=255)
                    parts += 1
                    vertices += len(points)
    def matched(a, b):
        pixels = np.asarray(a) > 0
        if not pixels.any():
            raise ValueError("Empty regional drawing")
        return float(np.mean(np.asarray(b.filter(ImageFilter.MaxFilter(5)))[pixels] > 0))
    return {"geometrySha256": geometry_digest(hashes), "geometries": len(hashes),
            "parts": parts, "vertices": vertices, "linesOnPrint": round(matched(marks, source), 6),
            "printNearLines": round(matched(source, marks), 6), "tolerancePixels": 2}


def capture_layer(kind):
    layer = LAYERS[kind]
    png_name, report_name = source_paths(kind)
    source = json.loads((RAW / report_name).read_bytes())
    dest = RAW / source_name(kind)
    if dest.exists():
        saved = json.loads(dest.read_bytes())
        if saved["printSha256"] != source["sha256"] or saved["bounds"] != source["bounds"]:
            raise ValueError("Display drawing does not match the archived regional print")
        return
    info = request(layer, {"f": "json"})
    if not info.get("supportsCoordinatesQuantization"):
        raise ValueError("SCE did not advertise regional display coordinates")
    field, styles, keys = styles_for(info)
    ids = sorted(request(layer + "/query", {"f": "json", "where": "1=1", "returnIdsOnly": "true"})["objectIds"])
    if len(set(ids)) != len(ids) or len(ids) != source["records"]:
        raise ValueError("SCE inventory has changed since the regional print")
    tiles, hashes = {}, []
    batches = [ids[start:start+200] for start in range(0, len(ids), 200)]
    with ThreadPoolExecutor(max_workers=3) as pool:
        for features in pool.map(lambda group: display_batch(layer, field, group, source["bounds"]), batches):
            add_page(features, field, keys, tiles, hashes)
    page = [[*bounds, sorted(colors.items())] for _, (bounds, colors) in sorted(tiles.items())]
    checks = registration(page, styles, RAW / png_name)
    if checks["geometrySha256"] != geometry_digest(hashes):
        raise ValueError("Shipped paths differ from the paths returned by SCE")
    print(kind, "source geometry and print registration", checks, flush=True)
    if min(checks["linesOnPrint"], checks["printNearLines"]) < .97:
        raise ValueError(f"{kind} display lines disagree with the registered SCE print")
    obj = {"version": 2, "source": layer, "projection": 3310, "samplesPerMile": SAMPLES,
           "bounds": source["bounds"], "printSha256": source["sha256"], "records": len(ids),
           "registration": checks, "styles": styles, "tiles": page}
    with NamedTemporaryFile("w", dir=dest.parent, delete=False) as temp:
        json.dump(obj, temp, separators=(",", ":"), allow_nan=False)
    os.replace(temp.name, dest)
    print(kind, len(tiles), "drawing tiles,", dest.stat().st_size, "bytes", flush=True)


def capture():
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(capture_layer, LAYERS))
    return {source_name(kind): url + "/query" for kind, url in LAYERS.items()}


def publish():
    detail = {}
    for kind in LAYERS:
        src = RAW / source_name(kind)
        name = f"grid-{kind}-lines.json"
        shutil.copyfile(src, OUT / name)
        detail[kind] = {"file": name, "sha256": hashlib.sha256(src.read_bytes()).hexdigest()}
    return detail
