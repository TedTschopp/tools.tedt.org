"""Archive and georeference unchanged regional PNGs rendered from SCE's DRPEP layers."""

import hashlib
import io
import json
import math
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import numpy as np
import shapely as sh
from PIL import Image

from fetch import MILE, OUT, RAW
from geography import territory

BASE = "https://drpep.sce.com/arcgis_server/rest/services/Hosted/"
LAYERS = {
    "transmission": BASE + "ICA_Layer/FeatureServer/19",
    "distribution": BASE + "Distribution_circuits/FeatureServer/0",
}
PRINT = "https://utility.arcgisonline.com/arcgis/rest/services/Utilities/PrintingTools/GPServer/Export%20Web%20Map%20Task/execute"
SR = {"wkid": 3310}
SAMPLES = 8
DPI = 32  # Gives a 1:253,440 regional source map.


def request(url, fields=None, binary=False):
    data = urlencode(fields).encode() if fields is not None else None
    for attempt in range(4):
        try:
            with urlopen(
                Request(
                    url, data=data, headers={"User-Agent": "Edison Atlas cartography"}
                ),
                timeout=90,
            ) as response:
                raw = response.read()
            if binary:
                return raw
            obj = json.loads(raw)
            if "error" in obj:
                raise ValueError(str(obj["error"])[:300])
            return obj
        except (OSError, ValueError):
            if attempt == 3:
                raise
            time.sleep(2**attempt)


def map_bounds(land):
    west, south, east, north = land.bounds
    return [
        math.floor(west / MILE) - 4,
        math.floor(-north / MILE) - 4,
        math.ceil(east / MILE) + 4,
        math.ceil(-south / MILE) + 4,
    ]


def spatial_controls(layer, mask, bounds, land):
    x0, y0, _, _ = bounds
    positive, negative = [], []
    for py in range(2, mask.shape[0] - 10, 8):
        for px in range(2, mask.shape[1] - 10, 8):
            region = sh.box(
                (x0 + px) * MILE,
                -(y0 + py + 8) * MILE,
                (x0 + px + 8) * MILE,
                -(y0 + py) * MILE,
            )
            if not land.covers(region):
                continue
            if mask[py + 2 : py + 6, px + 2 : px + 6].max() > 80:
                positive.append(region.bounds)
            elif not mask[py - 2 : py + 10, px - 2 : px + 10].any():
                negative.append(region.bounds)

    def samples(rows):
        if len(rows) < 12:
            raise ValueError("Insufficient geographic controls")
        return [rows[i] for i in np.linspace(0, len(rows) - 1, 12, dtype=int)]

    cases = [(r, True) for r in samples(positive)] + [
        (r, False) for r in samples(negative)
    ]

    def check(case):
        box, expected = case
        ans = request(
            layer + "/query",
            {
                "f": "json",
                "where": "1=1",
                "geometry": ",".join(map(str, box)),
                "inSR": 3310,
                "geometryType": "esriGeometryEnvelope",
                "spatialRel": "esriSpatialRelIntersects",
                "returnCountOnly": "true",
            },
        )
        if (ans["count"] > 0) != expected:
            raise ValueError(
                "A rendered area disagrees with SCE's independent spatial query"
            )

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(check, cases))
    return len(cases)


def source_paths(kind):
    stem = f"drpep/grid-{kind}-albers-{SAMPLES}ppm-{DPI}dpi"
    return stem + ".png", stem + ".json"


def source_map(kind, bounds, filters):
    x0, y0, x1, y1 = bounds
    layer = LAYERS[kind]
    size = [(x1 - x0) * SAMPLES, (y1 - y0) * SAMPLES]
    # Keep SCE's renderer. The ranges partition its inventory below the service's
    # per-layer export limit. All ranges draw in the same server-side map.
    layers = [{
        "id": kind + str(i), "url": layer, "layerType": "ArcGISFeatureLayer",
        "visibility": True, "showLabels": False, "minScale": 0, "maxScale": 0,
        "layerDefinition": {"definitionExpression": where, "minScale": 0, "maxScale": 0},
    } for i, where in enumerate(filters)]
    webmap = {
        "mapOptions": {"extent": {"xmin": x0*MILE, "ymin": -y1*MILE, "xmax": x1*MILE,
                       "ymax": -y0*MILE, "spatialReference": SR}, "spatialReference": SR,
                       "background": {"color": [0, 0, 0, 0]}, "showAttribution": False},
        "operationalLayers": layers, "exportOptions": {"outputSize": size, "dpi": DPI},
    }
    result = request(PRINT, {"f": "json", "Format": "PNG32", "Layout_Template": "MAP_ONLY",
                             "Web_Map_as_JSON": json.dumps(webmap)})
    issues = [m for m in result.get("messages", []) if m["type"] in
              {"esriJobMessageTypeError", "esriJobMessageTypeWarning"}]
    if issues:
        raise ValueError(f"{kind} export: {issues}")
    url = result["results"][0]["value"]["url"]
    data = request(url, binary=True)
    with Image.open(io.BytesIO(data)) as image:
        if image.format != "PNG" or list(image.size) != size:
            raise ValueError(f"Unexpected {kind} export dimensions or format")
        alpha = np.asarray(image.convert("RGBA").getchannel("A"))
    return data, alpha


def capture_layer(kind, land, bounds):
    layer = LAYERS[kind]
    png_name, report_name = source_paths(kind)
    png_file, report_file = RAW / png_name, RAW / report_name
    if report_file.exists() and png_file.exists():
        report = json.loads(report_file.read_bytes())
        if (report["sha256"] != hashlib.sha256(png_file.read_bytes()).hexdigest() or
                report["bounds"] != bounds or report["samplesPerMile"] != SAMPLES or report["dpi"] != DPI):
            raise ValueError(f"Archived {kind} overlay does not match its registration")
        return
    query = layer + "/query"
    inventory = request(query, {"f": "json", "where": "1=1", "returnIdsOnly": "true"})
    ids = sorted(inventory["objectIds"])
    field = inventory["objectIdFieldName"]
    def count(where):
        return request(query, {"f": "json", "where": where, "returnCountOnly": "true"})["count"]
    if not ids or not field.isidentifier() or len(set(ids)) != len(ids) or count("1=1") != len(ids):
        raise ValueError(f"Incomplete {kind} inventory")
    groups = [ids[i:i+750] for i in range(0, len(ids), 750)]
    filters = [f"{field} BETWEEN {group[0]} AND {group[-1]}" for group in groups]
    with ThreadPoolExecutor(max_workers=3) as pool:
        if list(pool.map(count, filters)) != list(map(len, groups)):
            raise ValueError(f"{kind} inventory changed during capture")
    data, alpha = source_map(kind, bounds, filters)
    if not alpha.any() or alpha.all():
        raise ValueError(f"Expected transparent map and visible marks for {kind}")
    rows, cols = alpha.shape
    mask = alpha.reshape(rows//SAMPLES, SAMPLES, cols//SAMPLES, SAMPLES).max(axis=(1, 3))
    checks = spatial_controls(layer, mask, bounds, land)
    report = {"source": layer, "exportService": PRINT, "projection": 3310, "bounds": bounds,
              "samplesPerMile": SAMPLES, "dpi": DPI, "scaleDenominator": 63360 * DPI / SAMPLES,
              "records": len(ids), "batches": len(groups),
              "geographicChecks": checks, "file": f"grid-{kind}.png",
              "sha256": hashlib.sha256(data).hexdigest()}
    png_file.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=png_file.parent) as folder:
        tmp = Path(folder)
        (tmp/"map.png").write_bytes(data)
        (tmp/"registration.json").write_text(json.dumps(report, indent=2) + "\n")
        (tmp/"map.png").replace(png_file)
        (tmp/"registration.json").replace(report_file)
    print(f"{kind}: {len(ids):,} records, {checks} spatial checks, {len(data):,} original bytes", flush=True)


def capture():
    land = territory()
    bounds = map_bounds(land)
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda kind: capture_layer(kind, land, bounds), LAYERS))
    return {name: layer for kind, layer in LAYERS.items() for name in source_paths(kind)}


def route_images():
    layers = {}
    for kind, layer in LAYERS.items():
        png_name, report_name = source_paths(kind)
        report = json.loads((RAW / report_name).read_bytes())
        if report["source"] != layer or hashlib.sha256((RAW / png_name).read_bytes()).hexdigest() != report["sha256"]:
            raise ValueError(f"Source overlay changed for {kind}")
        shutil.copyfile(RAW / png_name, OUT / report["file"])
        layers[kind] = report
    bounds = map_bounds(territory())
    if any(r["bounds"] != bounds or r["projection"] != 3310 or r["samplesPerMile"] != SAMPLES for r in layers.values()):
        raise ValueError("Inconsistent DRPEP image registration")
    return {"bounds": bounds, "projection": 3310, "samplesPerMile": SAMPLES, "layers": layers}
