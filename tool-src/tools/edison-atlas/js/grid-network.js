export const gridKinds = ["substations", "transmission", "distribution"];
export const gridNames = {substations:"Substations", transmission:"Transmission", distribution:"Distribution"};
const kinds = ["transmission", "distribution"];
const colors = ["#803758", "#126464", "#2d3670"];
const tileMiles = 24;

export function gridScaleNote(scale, hasStrokes) {
  if (!hasStrokes || scale <= 1) return "SCE route coverage · 1 mile per pixel";
  return scale < 12 ? "SCE routes · one-mile resolution" : "One-mile routes · dots mark other covered miles";
}

// Build the symbol sheets once. Each stamp describes only its own source mile.
// The four paths are transmission, transmission in a shared mile, distribution,
// and distribution in a shared mile. Paths keep their identity when filters change.
function makeSheets(ink, bounds) {
  const [left, top, right, bottom] = bounds;
  const width = right - left, height = bottom - top;
  const columns = Math.ceil(width / tileMiles);
  const both = new Uint8Array(width * height);
  const sheets = new Map();
  const makePaths = () => Array.from({length:4}, () => new Path2D());
  const pointsPerSide = ink.divisions + 1, points = pointsPerSide ** 2;
  for (const kind of kinds) {
    const {cells} = ink[kind];
    for (let i = 0; i < cells.length; i += 2) both[cells[i]]++;
  }
  for (const [layer, kind] of kinds.entries()) {
    const {glyphs, cells} = ink[kind];
    const stamps = glyphs.map(glyph => glyph.flatMap(code => {
      const a = Math.floor(code / points), b = code % points;
      return [a % pointsPerSide, Math.floor(a / pointsPerSide),
              b % pointsPerSide, Math.floor(b / pointsPerSide)].map(v => v / ink.divisions);
    }));
    for (let i = 0; i < cells.length; i += 2) {
      const id = cells[i], col = id % width, row = Math.floor(id / width);
      const tx = Math.floor(col / tileMiles), ty = Math.floor(row / tileMiles);
      const key = ty * columns + tx;
      let sheet = sheets.get(key);
      if (!sheet) {
        sheet = {x:left + tx * tileMiles, y:top + ty * tileMiles, paths:makePaths()};
        sheets.set(key, sheet);
      }
      const path = sheet.paths[layer * 2 + (both[id] === 2 ? 1 : 0)];
      const x = left + col, y = top + row, stamp = stamps[cells[i + 1]];
      if (!stamp.length) {
        // A round pen tap retains occupied miles where the source line collapses.
        path.moveTo(x + 0.5, y + 0.5);
        path.lineTo(x + 0.501, y + 0.5);
      } else {
        for (let j = 0; j < stamp.length; j += 4) {
          path.moveTo(x + stamp[j], y + stamp[j + 1]);
          path.lineTo(x + stamp[j + 2], y + stamp[j + 3]);
        }
      }
    }
  }
  const tiles = [...sheets.values()], whole = makePaths();
  for (const tile of tiles) tile.paths.forEach((path, i) => whole[i].addPath(path));
  return {tiles, whole};
}

export async function loadGridImages(network) {
  const [x0,y0,x1,y1] = network.bounds;
  const images = {};
  await Promise.all(Object.entries(network.images).map(async ([key, encoded]) => {
    const img = new Image();
    img.src = "data:image/png;base64," + encoded;
    await img.decode();
    if (img.naturalWidth !== x1-x0 || img.naturalHeight !== y1-y0)
      throw new Error("The grid image does not match its one-mile map registration");
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img,0,0);
    images[key] = canvas;
  }));
  const sheets = network.ink ? makeSheets(network.ink, network.bounds) : {};
  return {images, bounds:network.bounds, ...sheets};
}

export function drawGridLines(c, grid, filters, scale, boundary, view) {
  const t = filters.has("transmission"), d = filters.has("distribution");
  if (!t && !d) return;
  const [x0,y0,x1,y1] = grid.bounds;
  if (view && (view.x1 < x0 || view.x0 > x1 || view.y1 < y0 || view.y0 > y1)) return;
  c.save();
  if (boundary) c.clip(boundary, "evenodd");
  if (!grid.tiles || scale <= 1) {
    // Average coverage only when several source miles must share a display pixel.
    c.imageSmoothingEnabled = c.getTransform().a < 1;
    c.imageSmoothingQuality = "high";
    c.drawImage(grid.images[t && d ? "both" : t ? "transmission" : "distribution"], x0,y0,x1-x0,y1-y0);
  } else {
    const full = !view || (view.x1-view.x0 >= x1-x0 && view.y1-view.y0 >= y1-y0);
    const visible = full ? [grid.whole] : grid.tiles.filter(tile =>
      tile.x <= view.x1 + 1 && tile.x + tileMiles >= view.x0 - 1 &&
      tile.y <= view.y1 + 1 && tile.y + tileMiles >= view.y0 - 1).map(tile => tile.paths);
    c.lineCap = "round";
    const pens = [];
    if (d) pens.push([2, colors[1], 1.25], [3, t ? colors[2] : colors[1], 1.25]);
    if (t) pens.push([0, colors[0], 1.8], [1, d ? colors[2] : colors[0], 1.8]);
    // An ivory hairline separates the inks from roads, rivers and detailed terrain.
    if (scale >= 3) {
      c.strokeStyle = "rgba(255,248,221,.84)";
      for (const [group, , width] of pens) {
        c.lineWidth = (width + 1.25) / scale;
        for (const paths of visible) c.stroke(paths[group]);
      }
    }
    for (const [group, color, width] of pens) {
      c.strokeStyle = color;
      c.lineWidth = width / scale;
      for (const paths of visible) c.stroke(paths[group]);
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
