import { assetUrl } from "./assets.js";

export const gridKinds = ["substations", "transmission", "distribution"];
export const gridNames = { substations: "Substations", transmission: "Transmission", distribution: "Distribution" };
export const gridScaleNote = "SCE DRPEP · original regional map images";
export const gridColors = {
  transmission: ["#ffaa00", "#8400a8"],
  distribution: ["#0000ff", "#cbc3e3", "#de40d9", "#ffa500", "#944a00", "#ffff00", "#ffcdcc", "#00ff00"],
};

async function sourceBitmap(file) {
  const response = await fetch(assetUrl("data/" + file));
  if (!response.ok) throw new Error("Could not load the DRPEP overlay " + file);
  const blob = await response.blob();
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
    const image = await sourceBitmap(layer.file);
    if (network.projection !== 3310 || image.width !== (x1 - x0) * p ||
        image.height !== (y1 - y0) * p)
      throw new Error("The DRPEP image does not match its California Albers extent");
    return [kind, image];
  }));
  return { bounds: network.bounds, images: Object.fromEntries(entries) };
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

export function drawGridLines(ctx, grid, filters, view) {
  ctx.save();
  for (const kind of ["distribution", "transmission"]) {
    if (filters.has(kind)) drawMapImage(ctx, grid.images[kind], grid.bounds, view);
  }
  ctx.restore();
}
