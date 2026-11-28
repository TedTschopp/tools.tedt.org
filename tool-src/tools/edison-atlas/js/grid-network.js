export const gridKinds = ["substations", "transmission", "distribution"];
export const gridNames = {substations:"Substations", transmission:"Transmission", distribution:"Distribution"};
const kinds = ["transmission", "distribution"];
const colors = {transmission:"#803758", distribution:"#126464", branches:"#287975"};
const branchScale = 20; // CSS pixels across a one-mile hex

export function showsRouteAlignments(scale, tiles) {
  return Boolean(tiles) && scale >= 3;
}

export function gridScaleNote(scale, tiles, filters) {
  if (!showsRouteAlignments(scale, tiles)) return "DRPEP route coverage · 1 mile per pixel";
  if (!filters?.has("distribution") || !tiles.branches?.length) return "DRPEP regional routes · tint shows coverage";
  return scale >= branchScale ? "DRPEP routes · shorter distribution branches shown" :
    "DRPEP regional routes · zoom in for shorter branches";
}

// The tile origin compresses the drawing and supports culling. The endpoints
// are geographic map coordinates; they need not fall on any tile or hex grid.
function makeSheets(corridors) {
  const tiles = {}, whole = {};
  for (const kind of [...kinds, "branches"]) {
    tiles[kind] = [];
    whole[kind] = new Path2D();
    for (const [ox, oy, segments] of corridors[kind] || []) {
      const path = new Path2D();
      let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
      for (let i = 0; i < segments.length; i += 4) {
        const x = (ox + segments[i]) / corridors.units, y = (oy + segments[i+1]) / corridors.units;
        const xx = (ox + segments[i+2]) / corridors.units, yy = (oy + segments[i+3]) / corridors.units;
        path.moveTo(x, y);
        path.lineTo(xx, yy);
        xmin = Math.min(xmin, x, xx); ymin = Math.min(ymin, y, yy);
        xmax = Math.max(xmax, x, xx); ymax = Math.max(ymax, y, yy);
      }
      tiles[kind].push({xmin, ymin, xmax, ymax, path});
      whole[kind].addPath(path);
    }
  }
  return {tiles, whole};
}

async function readImages(encodedImages, bounds, samplesPerMile) {
  const [x0,y0,x1,y1] = bounds;
  const images = {};
  await Promise.all(Object.entries(encodedImages).map(async ([key, encoded]) => {
    const img = new Image();
    img.src = "data:image/png;base64," + encoded;
    await img.decode();
    if (img.naturalWidth !== (x1-x0)*samplesPerMile || img.naturalHeight !== (y1-y0)*samplesPerMile)
      throw new Error("The grid image does not match its geographic registration");
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img,0,0);
    images[key] = canvas;
  }));
  return images;
}

export async function loadGridImages(network) {
  const [images, coverage] = await Promise.all([
    readImages(network.images, network.bounds, 1),
    network.routeCoverage && readImages(network.routeCoverage.images, network.bounds, network.routeCoverage.samplesPerMile),
  ]);
  const sheets = network.corridors ? makeSheets(network.corridors) : {};
  return {images, coverage, bounds:network.bounds, ...sheets};
}

export function drawGridLines(c, grid, filters, scale, boundary, view) {
  const t = filters.has("transmission"), d = filters.has("distribution");
  if (!t && !d) return;
  const [x0,y0,x1,y1] = grid.bounds;
  if (view && (view.x1 < x0 || view.x0 > x1 || view.y1 < y0 || view.y0 > y1)) return;
  c.save();
  if (boundary) c.clip(boundary, "evenodd");
  const image = grid.images[t && d ? "both" : t ? "transmission" : "distribution"];
  if (!showsRouteAlignments(scale, grid.tiles)) {
    // Average coverage only when several source miles must share a display pixel.
    c.imageSmoothingEnabled = c.getTransform().a < 1;
    c.imageSmoothingQuality = "high";
    c.drawImage(image, x0,y0,x1-x0,y1-y0);
  } else {
    // The complete print still accounts for branches that merge at this scale.
    const branches = d && grid.tiles.branches?.length && scale >= branchScale;
    c.save();
    c.imageSmoothingEnabled = true;
    const opacity = c.globalAlpha;
    if (grid.coverage) {
      for (const kind of kinds) {
        if (!filters.has(kind)) continue;
        c.globalAlpha = opacity * (kind === "transmission" ? 0.28 : branches ? 0.10 : 0.22);
        c.drawImage(grid.coverage[kind], x0,y0,x1-x0,y1-y0);
      }
    } else {
      c.globalAlpha = opacity * 0.13;
      c.drawImage(image, x0,y0,x1-x0,y1-y0);
    }
    c.restore();
    const full = !view || (view.x0 <= x0 && view.y0 <= y0 && view.x1 >= x1 && view.y1 >= y1);
    const margin = 2 / scale;
    const pens = [];
    for (const kind of branches ? ["branches", ...kinds] : kinds) {
      if (kind !== "branches" && !filters.has(kind)) continue;
      const paths = full ? [grid.whole[kind]] : grid.tiles[kind].filter(tile =>
        tile.xmin <= view.x1 + margin && tile.xmax >= view.x0 - margin &&
        tile.ymin <= view.y1 + margin && tile.ymax >= view.y0 - margin).map(tile => tile.path);
      const width = kind === "transmission" ? (d ? 2.4 : 1.8) : kind === "distribution" ? 1.25 : 1.05;
      pens.push({paths, color:colors[kind], width, halo:kind === "branches" ? 0.85 : 1.25});
    }
    c.lineCap = "round";
    c.strokeStyle = "rgba(255,248,221,.84)";
    for (const {paths, width, halo} of pens) {
      c.lineWidth = (width + halo) / scale;
      for (const path of paths) c.stroke(path);
    }
    // A slimmer teal stroke leaves the plum casing visible on shared routes.
    for (const {paths, color, width} of pens) {
      c.strokeStyle = color;
      c.lineWidth = width / scale;
      for (const path of paths) c.stroke(path);
    }
  }
  c.restore();
}

// Cache only native screen pixels. A pan can copy them directly, while a zoom
// gets fresh fixed-width strokes even when the terrain is showing a preview.
export function drawGridView(screen, grid, filters, view, boundary) {
  const transmission = filters.has("transmission"), distribution = filters.has("distribution");
  if (!transmission && !distribution) return;
  const px = view.s * view.dpr;
  const cameraX = Math.round(view.x0 * px), cameraY = Math.round(view.y0 * px);
  const [xmin, ymin, xmax, ymax] = grid.bounds;
  const left = Math.max(cameraX, Math.floor(xmin * px)), top = Math.max(cameraY, Math.floor(ymin * px));
  const right = Math.min(cameraX + screen.canvas.width, Math.ceil(xmax * px));
  const bottom = Math.min(cameraY + screen.canvas.height, Math.ceil(ymax * px));
  if (right <= left || bottom <= top) return;
  const saved = grid.frame;
  if (!saved || saved.px !== px || saved.dpr !== view.dpr ||
      saved.transmission !== transmission || saved.distribution !== distribution ||
      left < saved.left || top < saved.top || right > saved.right || bottom > saved.bottom) {
    const pad = Math.ceil(40 * view.dpr);
    const box = {
      left:Math.max(Math.floor(xmin * px), left - pad), top:Math.max(Math.floor(ymin * px), top - pad),
      right:Math.min(Math.ceil(xmax * px), right + pad), bottom:Math.min(Math.ceil(ymax * px), bottom + pad),
    };
    const canvas = grid.canvas ??= document.createElement("canvas");
    if (canvas.width !== box.right - box.left) canvas.width = box.right - box.left;
    if (canvas.height !== box.bottom - box.top) canvas.height = box.bottom - box.top;
    const ink = canvas.getContext("2d");
    ink.resetTransform();
    ink.clearRect(0,0,canvas.width,canvas.height);
    ink.save();
    ink.setTransform(px,0,0,px,-box.left,-box.top);
    drawGridLines(ink, grid, filters, view.s, null, {
      x0:box.left/px, y0:box.top/px, x1:box.right/px, y1:box.bottom/px,
    });
    // One territorial mask avoids reapplying the complex coastline and holes
    // for every individual stroke in WebKit.
    ink.globalCompositeOperation = "destination-in";
    ink.fill(boundary, "evenodd");
    ink.restore();
    grid.frame = {...box, px, dpr:view.dpr, transmission, distribution};
  }
  screen.save();
  screen.resetTransform();
  screen.drawImage(grid.canvas, left-grid.frame.left, top-grid.frame.top, right-left, bottom-top,
    left-cameraX, top-cameraY, right-left, bottom-top);
  screen.restore();
}
