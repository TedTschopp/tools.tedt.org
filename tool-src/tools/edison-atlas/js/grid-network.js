import { assetUrl, portable } from "./assets.js";

export const gridKinds = ["substations", "transmission", "distribution"];
export const gridNames = { substations: "Substations", transmission: "Transmission", distribution: "Distribution" };
export const gridColors = {
  transmission: ["#ffaa00", "#8400a8"],
  distribution: ["#0000ff", "#cbc3e3", "#de40d9", "#ffa500", "#944a00", "#ffff00", "#ffcdcc", "#00ff00"],
};

// Transition as the original print goes from one to two CSS pixels per sample.
// CSS pixels keep the same apparent line width on standard and Retina displays.
function detailMix(scale, grid) {
  if (!grid.details || !scale) return 0;
  const t = Math.max(0, Math.min(1, scale / grid.samplesPerMile - 1));
  return t * t * (3 - 2 * t);
}

export function gridScaleNote(scale, grid) {
  if (grid.live?.active && grid.live.accepts(scale))
    return "SCE DRPEP · " + grid.live.note;
  const mix = detailMix(scale, grid);
  if (!mix) return "SCE DRPEP · original regional map images";
  if (mix === 1) return (portable || navigator.onLine === false ? "Offline atlas" : "SCE DRPEP") +
    " · regional vector lines · ⅛-mile precision";
  return "SCE DRPEP · regional images and vector lines";
}

export function originalGridNetwork(map) {
  if (!map.opts.utility) return null;
  const transmission = map.gridFilters.has("transmission");
  if (map.gridFilters.has("distribution") && (!transmission || 63360 * 96 / map.scale < 320000))
    return "distribution";
  return transmission ? "transmission" : null;
}

export function originalGridView(map, kind = originalGridNetwork(map)) {
  // widget_6 is the Map widget in SCE's published Experience Builder app.
  // Its distribution layer starts at 1:40,000; its web map hides transmission
  // closer than 1:320,000. Keep the atlas scale whenever that layer can draw.
  let scale = Math.round(63360 * 96 / map.scale);
  if (kind === "distribution" && scale > 40000) scale = 38000;
  if (kind === "transmission" && scale < 320000) scale = 330000;
  const viewpoint = {targetGeometry: {spatialReference: {wkid: 3310},
    x: map.x * 1609.344, y: -map.y * 1609.344}, scale, rotation: 0};
  const source = "widget_6-dataSource_2";
  const visibility = {[source]: {
    [source + "-transmissionCircuits"]: map.opts.utility && map.gridFilters.has("transmission"),
    [source + "-distributionCircuits"]: map.opts.utility && map.gridFilters.has("distribution"),
  }};
  return "https://drpep.sce.com/drpep/?page=Page#widget_6=viewpoint:" +
    encodeURIComponent(JSON.stringify(viewpoint)) + ",layer_visibility:" +
    encodeURIComponent(JSON.stringify(visibility));
}

async function sourceBitmap(file) {
  const response = await fetch(assetUrl("data/" + file));
  if (!response.ok) throw new Error("Could not load the DRPEP overlay " + file);
  return decodeMapBitmap(await response.blob());
}

export async function decodeMapBitmap(blob) {
  // WebKit can discard an HTMLImageElement's decoded pixels while the map is
  // idle. Retain the original pixels so the first drag never decodes the PNG.
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(blob); } catch { /* Try the image decoder below. */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ink = canvas.getContext("2d", {willReadFrequently: true});
    ink.drawImage(image, 0, 0);
    ink.getImageData(0, 0, 1, 1);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function loadGridImages(network) {
  const [x0, y0, x1, y1] = network.bounds;
  const p = network.samplesPerMile;
  const entries = await Promise.all(Object.entries(network.layers).map(async ([kind, layer]) => {
    const [image, detail] = await Promise.all([
      sourceBitmap(layer.file), loadDrawing(network, kind),
    ]);
    if (network.projection !== 3310 || image.width !== (x1 - x0) * p ||
        image.height !== (y1 - y0) * p)
      throw new Error("The DRPEP image does not match its California Albers extent");
    return {kind, image, detail};
  }));
  return { bounds: network.bounds, samplesPerMile: p,
    images: Object.fromEntries(entries.map(({kind, image}) => [kind, image])),
    details: network.detail && Object.fromEntries(entries.map(({kind, detail}) => [kind, detail])),
  };
}

async function loadDrawing(network, kind) {
  if (!network.detail) return null; // Older offline snapshots have only the prints.
  const response = await fetch(assetUrl("data/" + network.detail[kind].file));
  if (!response.ok) throw new Error("Could not load DRPEP line detail for " + kind);
  const drawing = await response.json();
  if (drawing.version !== 2 || drawing.projection !== network.projection ||
      drawing.samplesPerMile !== network.samplesPerMile || drawing.bounds.length !== 4 ||
      drawing.bounds.some((v, i) => v !== network.bounds[i]) ||
      drawing.printSha256 !== network.layers[kind].sha256 ||
      !drawing.tiles.length || !drawing.styles.length)
    throw new Error("The DRPEP lines do not match the registered " + kind + " map");
  return drawing;
}

// The context already carries the terrain camera. Crop in source pixels and
// place the same rectangle in map miles. The map canvas owns all click targets.
export function drawMapImage(ctx, image, bounds, view) {
  const [west, north, east, south] = bounds;
  const dx = (east - west) / image.width, dy = (south - north) / image.height;
  const left = Math.max(0, Math.floor((view.x0 - west) / dx) - 2);
  const top = Math.max(0, Math.floor((view.y0 - north) / dy) - 2);
  const width = Math.min(image.width, Math.ceil((view.x1 - west) / dx) + 2) - left;
  const height = Math.min(image.height, Math.ceil((view.y1 - north) / dy) + 2) - top;
  if (width > 0 && height > 0)
    ctx.drawImage(image, left, top, width, height,
      west + left * dx, north + top * dy, width * dx, height * dy);
}

export function intersectGridView(view, bounds) {
  const left = Math.max(view.x0, bounds[0]), top = Math.max(view.y0, bounds[1]);
  const right = Math.min(view.x1, bounds[2]), bottom = Math.min(view.y1, bounds[3]);
  return left < right && top < bottom ? [left, top, right, bottom] : null;
}

function sourcePath(geometries) {
  const path = new Path2D();
  for (const multipart of geometries) for (const part of multipart) {
    let [x, y] = part[0];
    path.moveTo(x, y);
    for (let i = 1; i < part.length; i++) {
      x += part[i][0];
      y += part[i][1];
      path.lineTo(x, y);
    }
  }
  return path;
}

function drawDetail(ctx, drawing, grid, view) {
  const [west, north, east, south] = grid.bounds, p = grid.samplesPerMile;
  const unitsPerPixel = p / view.s;
  // Include the outside half of the widest stroke at a viewport boundary.
  const pad = 3 * unitsPerPixel;
  const left = (view.x0-west)*p - pad, right = (view.x1-west)*p + pad;
  const top = (view.y0-north)*p - pad, bottom = (view.y1-north)*p + pad;
  ctx.save();
  ctx.translate(west, north);
  ctx.scale(1/p, 1/p);
  ctx.beginPath();
  ctx.rect(0, 0, (east-west)*p, (south-north)*p);
  ctx.clip();
  ctx.lineCap = "butt";
  ctx.lineJoin = "round";
  for (const [x0, y0, x1, y1, pens] of drawing.tiles) {
    if (x0 > right || y0 > bottom || x1 < left || y1 < top) continue;
    for (const group of pens) {
      const style = drawing.styles[group[0]];
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.points * (96/72) * unitsPerPixel;
      // Compile only visible tiles. Subsequent pans and zooms reuse each path.
      group[2] ??= sourcePath(group[1]);
      ctx.stroke(group[2]);
    }
  }
  ctx.restore();
}

function drawRegionalRoutes(ctx, grid, kind, view) {
  if (grid.details?.[kind]) drawDetail(ctx, grid.details[kind], grid, view);
  else drawMapImage(ctx, grid.images[kind], grid.bounds, view);
}

function drawLiveRoutes(ctx, grid, kind, view) {
  const {sheet,regional} = grid.live.layers[kind];
  const overlap = !regional && sheet && intersectGridView(view, sheet.bounds);
  if (!overlap) {
    drawRegionalRoutes(ctx, grid, kind, view);
    return;
  }

  const [left,top,right,bottom] = overlap;
  if (left > view.x0 || top > view.y0 || right < view.x1 || bottom < view.y1) {
    // Fill only new ground during a pan. Transparent pixels inside a live
    // drawing belong to the publisher, including places with no route.
    const uncovered = new Path2D();
    uncovered.rect(view.x0, view.y0, view.x1-view.x0, view.y1-view.y0);
    uncovered.rect(left, top, right-left, bottom-top);
    ctx.save();
    ctx.clip(uncovered, "evenodd");
    drawRegionalRoutes(ctx, grid, kind, view);
    ctx.restore();
  }
  const [west,north,east,south] = sheet.bounds;
  ctx.drawImage(sheet.image, west, north, east-west, south-north);
}

export function drawGridLines(ctx, grid, filters, view) {
  const mix = detailMix(view.s, grid), alpha = ctx.globalAlpha;
  ctx.save();
  for (const kind of ["distribution", "transmission"]) {
    if (!filters.has(kind)) continue;
    if (grid.live?.active && grid.live.accepts(view.s)) {
      drawLiveRoutes(ctx, grid, kind, view);
      continue;
    }
    if (mix < 1) {
      ctx.globalAlpha = alpha * (1-mix);
      drawMapImage(ctx, grid.images[kind], grid.bounds, view);
    }
    if (mix > 0) {
      ctx.globalAlpha = alpha * mix;
      drawDetail(ctx, grid.details[kind], grid, view);
    }
  }
  ctx.restore();
}
