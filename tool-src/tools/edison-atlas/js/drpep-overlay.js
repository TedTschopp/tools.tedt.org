import { decodeMapBitmap, intersectGridView } from "./grid-network.js";

const kinds = ["distribution", "transmission"];
const mile = 1609.344;
const albers = {wkid: 3310};
const closeZoom = 20; // CSS pixels across a one-mile hex, including on small phones.
const maxSamplesPerMile = 48;

function covers(frame, bounds, density) {
  if (!frame || frame.density < density * .9) return false;
  const b = frame.bounds;
  return b[0] <= bounds[0] && b[1] <= bounds[1] && b[2] >= bounds[2] && b[3] >= bounds[3];
}

function drawingArea(frame) {
  return frame.width * frame.height / (frame.density * frame.density);
}

function sameRequestArea(frame, visible, target) {
  // A smaller extent can succeed even if density has already reached its cap.
  return covers(frame, visible, target.density) && drawingArea(target) >= .9*drawingArea(frame);
}

function previewName(layers, affected, view, visible, hasVectors) {
  if (affected.every(k => covers(layers[k].sheet, visible, 0))) return "previous live drawing";
  if (affected.some(k => layers[k].sheet && intersectGridView(view, layers[k].sheet.bounds)))
    return "live and regional routes";
  return hasVectors ? "regional vectors" : "regional map";
}

function requestFrame(view, extent) {
  // Fetch a margin once so a short drag redraws immediately with the same camera.
  const padX = (view.x1-view.x0)*.22, padY = (view.y1-view.y0)*.22;
  const [left, top, right, bottom] = intersectGridView({
    x0: view.x0-padX, y0: view.y0-padY, x1: view.x1+padX, y1: view.y1+padY,
  }, extent);
  const density = Math.min(maxSamplesPerMile, view.s*1.25, 1534/(right-left), 1150/(bottom-top));
  const x = Math.floor(left*density), y = Math.floor(top*density);
  const width = Math.ceil(right*density)-x, height = Math.ceil(bottom*density)-y;
  return {density, width, height, bounds: [x/density, y/density, (x+width)/density, (y+height)/density]};
}

async function withinServiceLimit(state, source, extent, options) {
  if (!state.recordLimit) {
    const response = await fetch(source + "?f=json", options);
    if (!response.ok) throw new Error("SCE layer description unavailable");
    const metadata = await response.json();
    if (!Number.isInteger(metadata.maxRecordCount) || metadata.maxRecordCount < 1)
      throw new Error("SCE layer record limit unavailable");
    state.recordLimit = metadata.maxRecordCount;
  }
  // A successful print can silently stop at a feature service's record cap.
  // Count intersections only. Wider, denser views use the complete regional map.
  const params = new URLSearchParams({f: "json", where: "1=1", returnCountOnly: "true",
    returnGeometry: "false", inSR: "3310", geometryType: "esriGeometryEnvelope",
    spatialRel: "esriSpatialRelIntersects", geometry: JSON.stringify(extent)});
  const response = await fetch(source + "/query?" + params, options);
  if (!response.ok) throw new Error("SCE route coverage unavailable");
  const result = await response.json();
  if (!Number.isInteger(result.count) || result.count < 0) throw new Error("Invalid SCE route count");
  return result.count <= state.recordLimit;
}

async function sourceImage(layer, state, frame, signal) {
  const [west, north, east, south] = frame.bounds;
  const extent = {xmin: west*mile, ymin: -south*mile, xmax: east*mile,
    ymax: -north*mile, spatialReference: albers};
  const options = {signal, credentials: "omit", referrerPolicy: "no-referrer"};
  if (!await withinServiceLimit(state, layer.source, extent, options)) return null;
  const map = {
    mapOptions: {spatialReference: albers, extent,
      background: {color: [0, 0, 0, 0]}, showAttribution: false},
    operationalLayers: [{url: layer.source, id: "routes", layerType: "ArcGISFeatureLayer",
      visibility: true, showLabels: false}],
    // Match extent and pixel aspect exactly. Page DPI keeps the distribution
    // renderer in its published visibility range as the map window changes size.
    exportOptions: {outputSize: [frame.width, frame.height],
      dpi: Math.max(1, Math.floor(frame.density*38000/63360))},
  };
  const result = await fetch(layer.exportService, {...options, method: "POST",
    body: new URLSearchParams({f: "json", Format: "PNG32", Layout_Template: "MAP_ONLY",
      Web_Map_as_JSON: JSON.stringify(map)})});
  if (!result.ok) throw new Error("DRPEP map render failed");
  const job = await result.json();
  const url = job.results?.[0]?.value?.url;
  if (!url || job.error || job.messages?.some(m => /Warning|Error/.test(m.type)) ||
      new URL(url).origin !== new URL(layer.exportService).origin) {
    throw new Error("ArcGIS could not complete the route drawing");
  }
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("DRPEP route image unavailable");
  const image = await decodeMapBitmap(await response.blob());
  if (image.width !== frame.width || image.height !== frame.height) {
    image.close?.();
    throw new Error("DRPEP route image does not match its requested extent");
  }
  return image;
}

// Only the two current camera images stay in memory. The atlas handles all
// interaction and never uses a route graphic as a pointer target.
export class DrpepOverlay {
  constructor(network, repaint) {
    this.network = network;
    this.repaint = repaint;
    this.layers = Object.fromEntries(kinds.map(kind => [kind, {}]));
    this.active = false;
    this.failed = false;
  }

  accepts(scale) {
    return scale >= closeZoom && navigator.onLine !== false;
  }

  update(view, filters, enabled) {
    this.active = enabled && this.accepts(view.s) && kinds.some(k => filters.has(k));
    const visible = this.active && intersectGridView(view, this.network.bounds);
    const target = visible && requestFrame(view, this.network.bounds);
    const waiting = [], failed = [], regional = [];
    for (const kind of kinds) {
      const layer = this.layers[kind];
      if (!visible || !filters.has(kind) || covers(layer.sheet, visible, target.density)) {
        this.cancel(layer);
        layer.failure = layer.regional = null;
        continue;
      }
      if (sameRequestArea(layer.failure, visible, target)) {
        failed.push(kind);
        continue;
      }
      if (sameRequestArea(layer.regional, visible, target)) {
        regional.push(kind);
        continue;
      }
      waiting.push(kind);
      // Let a running draw of this area finish. It can appear immediately,
      // then refine to the new density. A pan outside still cancels it.
      if (covers(layer.pending, visible, layer.controller ? 0 : target.density)) continue;
      this.cancel(layer);
      layer.regional = null;
      layer.failure = null;
      layer.pending = target;
      layer.timer = setTimeout(() => this.load(kind, target), 450);
    }
    this.failed = failed.length > 0;
    if (!visible) this.note = "outside the route map extent";
    else if (failed.length || waiting.length) {
      const status = [];
      if (failed.length) status.push("live " + failed.join(" and ") + " unavailable");
      if (waiting.length) status.push("loading live " + waiting.join(" and ") + " routes…");
      status.push("showing " + previewName(this.layers, [...failed, ...waiting], view, visible, this.network.detail));
      this.note = status.join(" · ");
    }
    else if (regional.length) this.note = "regional " + regional.join(" and ") +
      (this.network.detail ? " vectors" : " map") + " · zoom in for original detail";
    else this.note = "original routes on map";
  }

  cancel(layer) {
    clearTimeout(layer.timer);
    layer.controller?.abort();
    layer.controller = layer.pending = null;
  }

  async load(kind, target) {
    const layer = this.layers[kind];
    if (layer.pending !== target) return;
    const controller = new AbortController();
    layer.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
      const image = await sourceImage(this.network.layers[kind], layer, target, controller.signal);
      if (layer.pending !== target || controller.signal.aborted) {
        image?.close?.();
        if (layer.pending === target) layer.failure = target;
      } else if (!image) {
        layer.regional = target;
      } else {
        layer.sheet?.image.close?.();
        layer.sheet = {...target, image};
      }
    } catch {
      if (layer.pending === target) layer.failure = target;
    } finally {
      clearTimeout(timeout);
      if (layer.pending === target) {
        layer.pending = layer.controller = null;
        this.repaint();
      }
    }
  }

  retry() {
    for (const layer of Object.values(this.layers)) layer.failure = null;
    this.repaint();
  }

  clear() {
    for (const layer of Object.values(this.layers)) {
      this.cancel(layer);
      layer.sheet?.image.close?.();
      layer.sheet = layer.failure = layer.regional = null;
    }
    this.active = this.failed = false;
  }
}
