"""Encode regional map strokes and trace distinguishable distribution marks in SCE prints."""

import math
from collections import defaultdict

import contourpy
import numpy as np
import shapely as sh
from geography import parts
from PIL import Image, ImageFilter


TILE_MILES = 24
# These fixed-point units encode the finished illustration.
DRAWING_UNITS = 64


def on_print(segments, ink):
    """Check the generating print at intervals no greater than a fifth of a pixel."""
    start, end = segments[:, :2], segments[:, 2:]
    steps = np.maximum(1, np.ceil(np.linalg.norm(end - start, axis=1) * 5).astype(int))
    supported = np.ones(len(segments), dtype=bool)
    for n in np.unique(steps):
        ids = np.flatnonzero(steps == n)
        for f in np.linspace(0, 1, n + 1):
            x, y = np.floor(start[ids] + (end[ids] - start[ids]) * f + 0.5).astype(int).T
            supported[ids] &= ink[y, x]
    return supported


def trace_print(ink, samples_per_mile):
    """Return regional pen strokes in print coordinates, with centers at integer pixels."""
    radius = samples_per_mile / math.sqrt(8 * math.log(2))
    picture = Image.fromarray(ink.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(radius))
    density = np.asarray(picture, dtype=np.float32)
    gy, gx = np.gradient(density)
    yx, xx = np.gradient(gx)
    yy, xy = np.gradient(gy)
    xy = (xy + yx) * 0.5
    gap = np.hypot(xx - yy, 2 * xy)
    across = (xx + yy - gap) * 0.5
    along = across + gap
    # A line forms a pronounced crest across its width. A filled patch or a dot
    # has no clear lateral direction and stays in the coverage image.
    clear = (density >= 39) & (across < -3) & (np.abs(along) < -0.57 * across)
    pieces = []
    # Each projection vanishes at the same crest. Choose the better-conditioned
    # axis at the middle of each edge so diagonal marks can flow across rows.
    for weight, gradient, x_axis in (
        (yy - across, (yy - across) * gx - xy * gy, True),
        (xx - across, (xx - across) * gy - xy * gx, False),
    ):
        usable = clear & (weight > 0.16 * gap)
        field = np.ma.array(gradient, mask=~usable)
        for points in contourpy.contour_generator(z=field, corner_mask=True).lines(0):
            middle = (points[:-1] + points[1:]) / 2
            x, y = np.rint(middle).astype(int).T
            keep = (xx[y, x] <= yy[y, x]) == x_axis
            for first, stop in np.flatnonzero(np.diff(np.r_[False, keep, False])).reshape(-1, 2):
                line = sh.LineString(points[first:stop + 1])
                if line.length < 0.8:
                    continue
                path = sh.get_coordinates(line.simplify(0.20, preserve_topology=False))
                pieces.append(np.column_stack((path[:-1], path[1:])))
    if not pieces:
        return np.empty((0, 4))
    segments = np.vstack(pieces)
    return segments[on_print(segments, ink)]


def distinct_strokes(strokes, existing, tolerance):
    """Keep crossings and ends that extend beyond an already represented line."""
    keep = np.ones(len(strokes), dtype=bool)
    if not len(strokes) or not len(existing):
        return keep
    starts, ends = strokes[:, :2], strokes[:, 2:]
    reference = sh.linestrings(existing.reshape(-1, 2, 2))
    i, j = sh.STRtree(reference).query(sh.points((starts + ends) / 2), predicate="dwithin", distance=tolerance)
    directions = ends[i] - starts[i]
    other = existing[j, 2:] - existing[j, :2]
    lengths = np.linalg.norm(directions, axis=1) * np.linalg.norm(other, axis=1)
    parallel = np.abs((directions * other).sum(axis=1)) >= 0.90 * lengths
    i, j = i[parallel], j[parallel]
    covered = (sh.distance(sh.points(starts[i]), reference[j]) <= tolerance) & (
        sh.distance(sh.points(ends[i]), reference[j]) <= tolerance)
    keep[i[covered]] = False
    return keep


def tiles_for(drawing, land, bounds):
    left, top, _, _ = bounds
    tiles = defaultdict(set)
    lines = [sh.LineString(stroke) for stroke in drawing]
    for clipped in sh.intersection(lines, land):
        for part in parts(clipped, "LineString"):
            pts = np.rint(sh.get_coordinates(part) * DRAWING_UNITS).astype(int).tolist()
            for a, b in zip(pts, pts[1:]):
                if a == b:
                    continue
                # A sheet groups drawing commands for viewport culling. Its
                # actual bounds include every endpoint, including overhangs.
                tx = math.floor(((a[0] + b[0]) / (2 * DRAWING_UNITS) - left) / TILE_MILES)
                ty = math.floor(((a[1] + b[1]) / (2 * DRAWING_UNITS) - top) / TILE_MILES)
                first, last = sorted((a, b))
                tiles[tx, ty].add((*first, *last))
    result = []
    for (tx, ty), segments in sorted(tiles.items()):
        ox = (left + tx * TILE_MILES) * DRAWING_UNITS
        oy = (top + ty * TILE_MILES) * DRAWING_UNITS
        strokes = []
        for x, y, xx, yy in sorted(segments):
            strokes.extend((x-ox, y-oy, xx-ox, yy-oy))
        result.append([ox, oy, strokes])
    if not result:
        raise ValueError("The public map returned no regional corridors inside SCE")
    return result
