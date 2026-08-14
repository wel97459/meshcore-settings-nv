#!/usr/bin/env node
/*
 * Generates a CoreScope config fragment from the Nevada MeshCore region tree.
 *
 *   node scripts/gen-corescope-config.mjs            # write corescope-areas.json
 *   node scripts/gen-corescope-config.mjs --stdout   # print to stdout
 *
 * What it produces (a drop-in section for CoreScope's config.json):
 *
 *   areas      — one GPS-polygon display filter per county and per macro-region,
 *                built as the convex hull of the member towns' lat/lon. These
 *                become filter pills in the CoreScope dashboard; packets/nodes
 *                are attributed to an area by the TRANSMITTING node's own GPS.
 *   geo_filter — the bounding polygon of all of Nevada, so the ingestor/API
 *                restrict to in-state nodes (+ bufferKm).
 *
 * The firmware scope chain for a place is root + trail + code
 * (e.g. "west nv snv cla las"). We carry that full chain in `scope` so the
 * area entry records the exact MeshCore region a node would be tagged with,
 * even though CoreScope's area filter only needs the polygon.
 *
 * Why polygons per county rather than a tiny box per town: a single town point
 * makes a degenerate filter; grouping towns into their county (and counties into
 * their macro-region) yields meaningful, mostly-non-overlapping display areas.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGIONS = join(root, "data/regions.json");
const OUT = join(root, "corescope-areas.json");
const stdout = process.argv.includes("--stdout");

const data = JSON.parse(readFileSync(REGIONS, "utf8"));
const rootCodes = (data.root || []).map((r) => r.code);

/* ---------- collect every place with its full scope chain ---------- */
const places = [];
(function walk(list, trail) {
  for (const node of list || []) {
    const chain = rootCodes.concat(trail, [node.code]);
    places.push({
      code: node.code,
      name: node.name,
      chain,
      scope: chain.join(" "),
      depth: trail.length,
      kind: node.kind,
      lat: typeof node.lat === "number" ? node.lat : null,
      lon: typeof node.lon === "number" ? node.lon : null,
      children: node.children || []
    });
    walk(node.children || [], trail.concat([node.code]));
  }
})(data.places, []);

/* ---------- convex hull (Andrew's monotone chain) over [lat, lon] ---------- */
function convexHull(pts) {
  const p = [...pts].sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  if (p.length < 3) return null;
  const cross = (o, a, b) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// Pad a degenerate point set into a small box so every area has a polygon.
function boxAround(pts, span = 0.12) {
  const lats = pts.map((p) => p[0]);
  const lons = pts.map((p) => p[1]);
  const latMin = Math.min(...lats), latMax = Math.max(...lats);
  const lonMin = Math.min(...lons), lonMax = Math.max(...lons);
  return [
    [latMin - span, lonMin - span],
    [latMin - span, lonMax + span],
    [latMax + span, lonMax + span],
    [latMax + span, lonMin - span]
  ];
}

function polygonFor(pts) {
  const hull = convexHull(pts);
  return hull && hull.length >= 3 ? hull : boxAround(pts);
}

/* ---------- counties + macro-regions become areas ---------- */
const byCode = new Map(places.map((p) => [p.code, p]));
const areas = {};

for (const p of places) {
  if (!p.children.length) continue; // leaves are towns, grouped into their parent
  const descendantPts = [];
  (function collect(node) {
    if (node.lat != null && node.lon != null) descendantPts.push([node.lat, node.lon]);
    for (const c of node.children) collect(byCode.get(c.code) || c);
  })(p);
  if (!descendantPts.length) continue;

  const polygon = polygonFor(descendantPts);
  // Walk the chain to build a human label ("Southern Nevada › Clark County").
  const labelPath = p.chain.map((code) => (byCode.get(code) || { name: code }).name);
  areas[p.code] = {
    label: p.name,
    scope: p.scope,
    polygon,
    _path: labelPath.join(" › ")
  };
}

/* ---------- Nevada-wide geo_filter from every town point ---------- */
const allPts = places.filter((p) => p.lat != null && p.lon != null).map((p) => [p.lat, p.lon]);
const nvPolygon = allPts.length ? polygonFor(allPts) : null;

const fragment = {
  _comment_areas:
    "Generated from meshcore-settings/data/regions.json by scripts/gen-corescope-config.mjs. " +
    "Each area is the convex hull of its member towns' GPS; packets/nodes are attributed by the " +
    "transmitting node's own GPS. `scope` is the exact MeshCore region chain a node in that area " +
    "would be tagged with (root + trail + code). See regions.yaml for the editable source of truth.",
  areas,
  geo_filter: nvPolygon
    ? {
        _comment:
          "Bounding polygon of all Nevada towns in the region tree + bufferKm. Restricts ingest " +
          "and API responses to in-state nodes (nodes with no GPS fix are always allowed).",
        polygon: nvPolygon,
        bufferKm: 25
      }
    : undefined
};

const text = JSON.stringify(fragment, null, 2) + "\n";
if (stdout) {
  process.stdout.write(text);
} else {
  writeFileSync(OUT, text);
  const areaCount = Object.keys(areas).length;
  console.log(`wrote ${OUT}: ${areaCount} areas (counties + macro-regions), Nevada geo_filter ${nvPolygon ? "set" : "omitted"}`);
}
