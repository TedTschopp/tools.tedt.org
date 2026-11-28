"""Build a regional drawing of DRPEP corridors independently of the reporting grid."""

import hashlib
import json
import math
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import shapely as sh

from grid_drawing import DRAWING_UNITS, distinct_strokes, tiles_for
from fetch import MILE, RAW
from geography import parts, territory
from grid_network import BRANCH_FILE, LAYERS, SUBPIXELS, filename, print_filename, request


SUPPORT_MILES = 1


def ink_file(kind):
    return f"drpep/grid-{kind}-regional-corridors.json"


def regional_stroke(path):
    """Average along the source path over one mile of arclength, in map miles."""
    points = np.asarray(path.coords)[:, :2] / [MILE, -MILE]
    steps = np.diff(points, axis=0)
    lengths = np.hypot(steps[:, 0], steps[:, 1])
    keep = lengths > 1e-10
    points = points[np.r_[True, keep]]
    lengths = lengths[keep]
    if not len(lengths):
        return None
    distance = np.r_[0.0, np.cumsum(lengths)]
    total = distance[-1]
    if total <= SUPPORT_MILES:
        return None
    # Each drawing vertex is the length-weighted mean of positions along the
    # same continuous source part. Its bearing and offset are independent of
    # both the hex grid and the square overview pixels.
    integral = np.vstack(([0., 0.], np.cumsum(
        (points[:-1] + points[1:]) * (lengths / 2)[:, None], axis=0)))
    def integral_at(stations):
        ix = np.clip(np.searchsorted(distance, stations, side="right") - 1, 0, len(lengths) - 1)
        delta = (stations - distance[ix])[:, None]
        tangent = (points[ix + 1] - points[ix]) / lengths[ix, None]
        return integral[ix] + delta * (points[ix] + tangent * delta / 2)
    stations = np.linspace(0, total - SUPPORT_MILES,
                           math.ceil((total - SUPPORT_MILES) / (SUPPORT_MILES / 2)) + 1)
    return (integral_at(stations + SUPPORT_MILES) - integral_at(stations)) / SUPPORT_MILES


def read_batch(layer, ids, field):
    # Generalization is requested from the map service in projected meters.
    # The response's original paths and feature identities are never archived.
    response = request(layer + "/query", {
        "f": "json", "objectIds": ",".join(map(str, ids)), "outFields": field,
        "returnGeometry": "true", "returnZ": "false", "returnM": "false",
        "outSR": 3310, "maxAllowableOffset": MILE * SUPPORT_MILES,
    })
    features = response["features"]
    if (response.get("exceededTransferLimit") or response.get("transform") or
            response.get("spatialReference", {}).get("wkid") != 3310 or
            sorted(f["attributes"][field] for f in features) != ids):
        raise ValueError("DRPEP returned incomplete cartography or a different projection")
    drawing = []
    for feature in features:
        paths = [p for p in (feature.get("geometry") or {}).get("paths", []) if len(p) >= 2]
        if not paths:
            continue
        # A source record may be stored as consecutive pieces. Only coincident
        # ends within that record are eligible for merging; gaps stay open.
        merged = sh.line_merge(sh.MultiLineString(paths))
        for part in parts(merged, "LineString"):
            stroke = regional_stroke(part)
            if stroke is not None:
                drawing.append(stroke)
    return drawing


def capture():
    sources = {}
    land = None
    for kind, layer in LAYERS.items():
        name = ink_file(kind)
        sources[name] = layer + "/query"
        dest = RAW / name
        original = (RAW / filename(kind)).read_bytes()
        digest = hashlib.sha256(original).hexdigest()
        source = json.loads(original)
        if dest.exists():
            stored = json.loads(dest.read_bytes())
            if (stored["coverageSha256"] == digest and stored["supportMiles"] == SUPPORT_MILES
                    and stored["units"] == DRAWING_UNITS):
                continue
        if land is None:
            land = sh.transform(territory(), lambda xy: xy / [MILE, -MILE])
        info = request(layer + "/query", {"f":"json", "where":"1=1", "returnIdsOnly":"true"})
        ids, field = sorted(info["objectIds"]), info["objectIdFieldName"]
        if len(ids) != len(set(ids)) or len(ids) != source["records"] or not field.isidentifier():
            raise ValueError("DRPEP record count differs from the registered overview")
        batches = [ids[n:n+150] for n in range(0, len(ids), 150)]
        drawing = []
        with ThreadPoolExecutor(max_workers=3) as pool:
            for batch in pool.map(lambda group: read_batch(layer, group, field), batches):
                drawing.extend(batch)
        tiles = tiles_for(drawing, land, source["bounds"])
        result = {"projection":3310, "coverageSha256":digest, "records":len(ids),
                  "supportMiles":SUPPORT_MILES, "units":DRAWING_UNITS, "tiles":tiles}
        tmp = dest.with_suffix(".part")
        tmp.write_text(json.dumps(result, separators=(",", ":")))
        tmp.replace(dest)
        print(f"{kind}: {len(ids):,} source records, {len(tiles)} regional drawing sheets", flush=True)
    return sources


def route_ink():
    graphic = {"supportMiles":SUPPORT_MILES, "units":DRAWING_UNITS}
    for kind in LAYERS:
        stored = json.loads((RAW / ink_file(kind)).read_bytes())
        original = (RAW / filename(kind)).read_bytes()
        if (stored["projection"] != 3310 or stored["coverageSha256"] != hashlib.sha256(original).hexdigest()
                or stored["records"] != json.loads(original)["records"] or stored["units"] != DRAWING_UNITS
                or stored["supportMiles"] != SUPPORT_MILES):
            raise ValueError("Regional drawing and overview have different source registrations")
        graphic[kind] = stored["tiles"]
    # The overview, regional lines, and additional close-up lines share one
    # geographic registration. Only the distribution layer gains a detail level.
    branch = json.loads((RAW / BRANCH_FILE).read_bytes())
    picture = (RAW / print_filename("distribution")).read_bytes()
    if (branch["projection"] != 3310 or branch["units"] != DRAWING_UNITS
            or branch["printSha256"] != hashlib.sha256(picture).hexdigest()
            or branch["supportMiles"] != SUPPORT_MILES or branch["samplesPerMile"] != SUBPIXELS
            or branch["records"] != json.loads(picture)["records"]):
        raise ValueError("Distribution branches and the regional print have different registrations")
    def segments(sheets):
        return np.vstack([(np.asarray(coords).reshape(-1, 4) + [ox, oy, ox, oy]) / DRAWING_UNITS
                          for ox, oy, coords in sheets])
    keep = distinct_strokes(segments(branch["tiles"]), segments(graphic["distribution"]), 0.35)
    offset = 0
    graphic["branches"] = []
    for ox, oy, coords in branch["tiles"]:
        rows = np.asarray(coords).reshape(-1, 4)
        visible = rows[keep[offset:offset + len(rows)]]
        if len(visible):
            graphic["branches"].append([ox, oy, visible.ravel().tolist()])
        offset += len(rows)
    return graphic


if __name__ == "__main__":
    capture()
