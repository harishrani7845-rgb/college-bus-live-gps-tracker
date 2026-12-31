// College Bus Live GPS Tracker — dependency-free Node.js server.
//
// Roles:
// - Admin (Harish only): add / edit / delete buses and stops, reset the
//   passenger count. The admin code comes ONLY from the ADMIN_CODE
//   environment variable — there is no default admin code in this file.
//   If ADMIN_CODE is not set, every admin API returns 503 and nobody can
//   make admin changes.
// - Driver (one code per bus): shares that bus's GPS location. Bus 131's
//   driver code comes from the DRIVER_CODE environment variable; buses
//   added later get their own driver code from the admin. Driver codes
//   are stored server-side only and never sent to students.
// - Students: view live bus location / ETA, vote seat crowd, tap
//   board/alight for the passenger count. Students cannot add anything.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

// App icons (PWA / iPhone Home Screen). The PNG files live in public/;
// icon-data.js holds the same PNGs as base64 so the icons still serve
// in deployments where the binary files are not present.
let ICON_DATA = {};
try { ICON_DATA = require("./public/icon-data.js"); } catch (e) { ICON_DATA = {}; }

const STATIC_FILES = {
  "/manifest.webmanifest": "application/manifest+json",
  "/apple-touch-icon.png": "image/png",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
  "/icon-maskable-512.png": "image/png",
  "/favicon.png": "image/png",
  "/favicon.ico": "image/png",
};

const PORT = process.env.PORT || 3000;

// Secrets come from the environment only. Harish sets these himself in
// Render -> Environment. No default values on purpose: an unset code
// means that role is locked until Harish sets it.
const ADMIN_CODE = process.env.ADMIN_CODE || "";
const BUS_131_DRIVER_CODE = process.env.DRIVER_CODE || "";
// Optional free database (Upstash Redis REST). Harish sets these two
// values himself in Render; without them the app still runs in memory.
const STORE_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const STORE_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const STORE_KEY = process.env.BUS_STORE_KEY || "college-bus-tracker:v1";
const DATA_FILE = process.env.BUS_DATA_FILE || "";
const storageMode = STORE_URL && STORE_TOKEN ? "database" : DATA_FILE ? "file" : "memory";

const COLLEGE =
  "The Kavery Engineering College, M. Kalipatti, Mecheri, Salem District, Tamil Nadu 636453";

// Bus 131 route stops in order (Karimangalam -> college). Coordinates are
// each town/village's bus stop on the main road the bus uses, not the
// village centre (checked against OpenStreetMap bus stops, 2026-12-31).
const BUS_131_STOPS = [
  { name: "Karimangalam", lat: 12.31098, lng: 78.204508 },
  { name: "Dharmapuri New Bus Stand", lat: 12.135454, lng: 78.135664 },
  { name: "Adhiyaman Kottai", lat: 12.079044, lng: 78.121588 },
  { name: "Gengalapuram", lat: 12.039102, lng: 78.103893 },
  { name: "Bagalahalli", lat: 12.036001, lng: 78.102518 },
  { name: "Palayampudur", lat: 12.024244, lng: 78.098552 },
  { name: "Thoppur", lat: 11.94195, lng: 78.049655 },
  { name: "Mecheri", lat: 11.834154, lng: 77.942514 },
  { name: "M. Kalipatti", lat: 11.82765, lng: 77.93259 },
  { name: "The Kavery Engineering College", lat: 11.82774, lng: 77.93574 },
];

function hashCode(code) {
  return code ? crypto.createHash("sha256").update(String(code)).digest("hex") : "";
}
function istDateString(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(now));
}
function makeBus(id, name, routeLabel, stops, driverCode) {
  return {
    id,
    name,
    routeLabel,
    stops: stops.map((x) => ({ ...x })),
    // Only a hash is kept, and it is never sent in public state.
    driverCodeHash: hashCode(driverCode || ""),
    latestPing: null,
    trail: [],
    crowdVotes: [], // {level, at, deviceHash}
    passengerCount: 0,
    boardedDevices: [], // device hashes, one count per phone
    tripDate: istDateString(),
    tripStartedAt: null,
  };
}

// State is loaded from the free database when configured (see
// loadState below); otherwise it runs in memory as a safe fallback.
let buses = [
  makeBus(
    "bus-131",
    "Bus 131",
    "Karimangalam → The Kavery Engineering College",
    BUS_131_STOPS,
    BUS_131_DRIVER_CODE
  ),
];
let busSeq = 131;

const findBus = (id) => buses.find((b) => b.id === id) || null;

function serializeState() {
  return JSON.stringify({
    version: 1,
    busSeq,
    buses: buses.map((b) => ({
      id: b.id, name: b.name, routeLabel: b.routeLabel, stops: b.stops,
      driverCodeHash: b.driverCodeHash || "",
      latestPing: b.latestPing, trail: (b.trail || []).slice(-100),
      crowdVotes: b.crowdVotes || [], passengerCount: b.passengerCount || 0,
      boardedDevices: b.boardedDevices || [], tripDate: b.tripDate,
      tripStartedAt: b.tripStartedAt,
    })),
  });
}
function restoreState(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.buses) || !data.buses.length) return false;
  const restored = data.buses.filter((b) => b && b.id && Array.isArray(b.stops)).map((b) => ({
    id: String(b.id), name: String(b.name || b.id),
    routeLabel: String(b.routeLabel || ""),
    stops: b.stops.filter((x) => validStop(x.name, Number(x.lat), Number(x.lng)))
      .map((x) => ({ name: String(x.name), lat: Number(x.lat), lng: Number(x.lng) })),
    driverCodeHash: /^[a-f0-9]{64}$/.test(b.driverCodeHash || "") ? b.driverCodeHash
      : hashCode(b.driverCode || ""),
    latestPing: b.latestPing || null,
    trail: Array.isArray(b.trail) ? b.trail.slice(-100) : [],
    crowdVotes: Array.isArray(b.crowdVotes) ? b.crowdVotes : [],
    passengerCount: Math.max(0, Number(b.passengerCount) || 0),
    boardedDevices: Array.isArray(b.boardedDevices) ? b.boardedDevices : [],
    tripDate: b.tripDate || istDateString(),
    tripStartedAt: b.tripStartedAt || null,
  }));
  if (!restored.length) return false;
  buses = restored;
  busSeq = Math.max(131, Number(data.busSeq) || 131);
  // The environment code always wins for Bus 131, so Harish can rotate
  // it in Render without touching the database.
  const first = findBus("bus-131") || buses[0];
  if (BUS_131_DRIVER_CODE && first) first.driverCodeHash = hashCode(BUS_131_DRIVER_CODE);
  return true;
}
let saveTimer = null, saving = false, saveAgain = false;
async function saveStateNow() {
  if (storageMode === "memory") return;
  if (saving) { saveAgain = true; return; }
  saving = true;
  try {
    const text = serializeState();
    if (storageMode === "database") {
      const r = await fetch(STORE_URL, {
        method: "POST",
        headers: { Authorization: "Bearer " + STORE_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(["SET", STORE_KEY, text]),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error("store " + r.status);
    } else {
      const tmp = DATA_FILE + ".tmp";
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, DATA_FILE);
    }
  } catch (e) {
    console.error("Could not save bus data:", e.message);
  } finally {
    saving = false;
    if (saveAgain) { saveAgain = false; scheduleSave(500); }
  }
}
function scheduleSave(delayMs = 2000) {
  if (storageMode === "memory") return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveStateNow, delayMs);
}
async function loadState() {
  try {
    if (storageMode === "database") {
      const r = await fetch(STORE_URL + "/get/" + encodeURIComponent(STORE_KEY), {
        headers: { Authorization: "Bearer " + STORE_TOKEN },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error("store " + r.status);
      const data = await r.json();
      if (data && data.result && restoreState(data.result)) {
        console.log("Bus data loaded from database.");
        return;
      }
      scheduleSave(100); // first run: seed the database
    } else if (storageMode === "file" && fs.existsSync(DATA_FILE)) {
      if (restoreState(fs.readFileSync(DATA_FILE, "utf8"))) {
        console.log("Bus data loaded from file.");
        return;
      }
    } else if (storageMode === "file") {
      scheduleSave(100);
    }
  } catch (e) {
    console.error("Could not load saved bus data, starting fresh:", e.message);
  }
}
function deviceHashOf(body) {
  const id = body && typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  return id ? crypto.createHash("sha256").update(id).digest("hex").slice(0, 24) : "";
}
// A new day or a new trip starts crowd/count from zero, so yesterday's
// votes never show as today's crowd.
function resetTrip(bus, now = Date.now()) {
  bus.crowdVotes = [];
  bus.passengerCount = 0;
  bus.boardedDevices = [];
  bus.tripDate = istDateString(now);
  bus.tripStartedAt = now;
}
function ensureFreshDay(bus) {
  if (bus.tripDate !== istDateString()) resetTrip(bus);
}

// Constant-time code comparison (hash first so lengths always match).
function codeMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function codeMatchesHash(given, expectedHash) {
  if (!given || !expectedHash) return false;
  const a = Buffer.from(hashCode(given), "hex");
  const b = Buffer.from(expectedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const toRad = (d) => (d * Math.PI) / 180;

// Straight-line distance between two points, in km.
function haversineKm(a, b) {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Cumulative distance of each stop from the route start, in km.
// A 1.25 factor approximates road distance vs straight-line distance.
const ROAD_FACTOR = 1.25;
// Real road distance between stops from OSRM (free), cached per stop
// list. Until it loads (or if routing is unreachable) the straight-line
// estimate with a road factor is used, so ETA never breaks.
const roadCache = new Map();
function stopsSignature(bus) {
  return bus.stops.map((x) => x.lat + "," + x.lng).join(";");
}
function refreshRoadDistances(bus) {
  const sig = stopsSignature(bus);
  const hit = roadCache.get(bus.id);
  if (bus.stops.length < 2 || (hit && hit.sig === sig) ||
      (hit && hit.sig === sig + ":loading")) return;
  roadCache.set(bus.id, { sig: sig + ":loading", dist: hit ? hit.dist : null });
  const coords = bus.stops.map((x) => x.lng + "," + x.lat).join(";");
  fetch("https://router.project-osrm.org/route/v1/driving/" + coords +
        "?overview=false&steps=false", { signal: AbortSignal.timeout(10000) })
    .then((r) => { if (!r.ok) throw new Error("routing " + r.status); return r.json(); })
    .then((data) => {
      const legs = data && data.routes && data.routes[0] && data.routes[0].legs;
      if (!Array.isArray(legs) || legs.length !== bus.stops.length - 1) throw new Error("no legs");
      const dist = [0];
      for (const leg of legs) dist.push(dist[dist.length - 1] + (leg.distance || 0) / 1000);
      roadCache.set(bus.id, { sig, dist });
    })
    .catch(() => { roadCache.delete(bus.id); });
}
function stopDistances(bus) {
  refreshRoadDistances(bus);
  const hit = roadCache.get(bus.id);
  if (hit && hit.dist && hit.dist.length === bus.stops.length &&
      (hit.sig === stopsSignature(bus) || hit.sig === stopsSignature(bus) + ":loading")) {
    return hit.dist.slice();
  }
  const dist = [0];
  for (let i = 1; i < bus.stops.length; i++) {
    dist.push(dist[i - 1] + haversineKm(bus.stops[i - 1], bus.stops[i]) * ROAD_FACTOR);
  }
  return dist;
}
// Smoothed live speed from recent GPS points (one jumpy fix should not
// swing the ETA). Falls back to a typical college-bus speed.
function smoothedSpeedKmh(bus) {
  const pts = (bus.trail || []).filter((x) => x.lat != null && x.kind !== "stopped");
  let ema = null;
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i].at - pts[i - 1].at) / 1000;
    const km = haversineKm(pts[i - 1], pts[i]);
    if (dt < 5 || dt > 180 || km < 0.02) continue;
    const v = (km / dt) * 3600;
    if (v > 90) continue;
    ema = ema === null ? v : ema * 0.65 + v * 0.35;
  }
  const pingSpeed = bus.latestPing && bus.latestPing.speedKmh;
  if (pingSpeed != null && pingSpeed >= 10 && pingSpeed <= 80) {
    ema = ema === null ? pingSpeed : ema * 0.6 + pingSpeed * 0.4;
  }
  if (ema === null || ema < 12) return 32; // stopped at a stop / no data yet
  return Math.max(15, Math.min(60, Math.round(ema)));
}

// Project the bus position onto its route line to find how far along the
// route it is, which two stops it is between, and the nearest stop.
function locateOnRoute(bus, ping, dist) {
  const stops = bus.stops;
  let best = null;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const kx = 111.32 * Math.cos(toRad((a.lat + b.lat) / 2));
    const ky = 110.57;
    const ax = a.lng * kx, ay = a.lat * ky;
    const bx = b.lng * kx, by = b.lat * ky;
    const px = ping.lng * kx, py = ping.lat * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const cx = ax + t * dx, cy = ay + t * dy;
    const offRouteKm = Math.hypot(px - cx, py - cy);
    if (!best || offRouteKm < best.offRouteKm) {
      best = {
        segmentIndex: i,
        fraction: t,
        offRouteKm,
        alongKm: dist[i] + t * (dist[i + 1] - dist[i]),
      };
    }
  }
  let nearestIndex = 0;
  let nearestKm = Infinity;
  stops.forEach((s, i) => {
    const d = haversineKm(ping, s);
    if (d < nearestKm) { nearestKm = d; nearestIndex = i; }
  });
  return { ...best, nearestIndex, nearestKm };
}

// Student-facing tracking summary for one bus: where it is, next stop,
// and approximate ETA to every upcoming stop.
function trackingSummary(bus) {
  const stops = bus.stops;
  const ping = bus.latestPing;
  if (!ping || ping.lat == null || stops.length < 2) {
    return {
      status: "none",
      message: "The driver has not started GPS yet",
      etaSpeedKmh: 32,
      roadStopDistancesKm: stopDistances(bus).map((d) => Math.round(d * 100) / 100),
      stops: stops.map((s, i) => ({ ...s, seq: i, status: "upcoming", distanceKm: null, etaMin: null, etaMinLow: null, etaMinHigh: null })),
    };
  }
  const dist = stopDistances(bus);
  const ageSec = Math.round((Date.now() - ping.at) / 1000);
  // Driver app battery/data saver uploads every ~15s moving and ~45s
  // stopped, so "live" allows up to 90s before showing signal weak.
  const status = ping.kind === "stopped" ? "stopped" : ageSec > 90 ? "stale" : "live";
  const loc = locateOnRoute(bus, ping, dist);
  const speedKmh = smoothedSpeedKmh(bus);
  const atStop = loc.nearestKm <= 0.4;
  const nextIndex = atStop
    ? Math.min(loc.nearestIndex + 1, stops.length - 1)
    : loc.segmentIndex + 1;

  const stopList = stops.map((s, i) => {
    const remainingKm = dist[i] - loc.alongKm;
    let stopStatus = "upcoming";
    if (atStop && i === loc.nearestIndex) stopStatus = "current";
    else if (remainingKm < -0.4) stopStatus = "passed";
    else if (!atStop && i === loc.segmentIndex) stopStatus = "passed";
    // ETA includes about half a minute of waiting at each stop still
    // ahead, and is shown as an honest range, not an exact minute.
    const stopsAhead = Math.max(0, i - nextIndex);
    const eta = stopStatus === "passed" ? null
      : Math.max(0, Math.round((Math.max(0, remainingKm) / speedKmh) * 60 + stopsAhead * 0.5));
    const spread = eta === null ? null : Math.max(2, Math.round(eta * 0.25));
    return {
      ...s,
      seq: i,
      status: stopStatus,
      distanceKm: stopStatus === "passed" ? null : Math.max(0, Math.round(remainingKm * 10) / 10),
      etaMin: eta,
      etaMinLow: eta === null ? null : Math.max(0, eta - spread),
      etaMinHigh: eta === null ? null : eta + spread,
    };
  });

  return {
    status,
    ageSec,
    lastUpdatedAt: ping.at,
    speedKmh: ping.speedKmh,
    etaSpeedKmh: speedKmh,
    nearestStop: stops[loc.nearestIndex].name,
    nearestStopKm: Math.round(loc.nearestKm * 10) / 10,
    atStop,
    between: atStop
      ? null
      : [stops[loc.segmentIndex].name, stops[loc.segmentIndex + 1].name],
    nextStop: stops[nextIndex].name,
    nextStopEtaMin: stopList[nextIndex].etaMin,
    routeLengthKm: Math.round(dist[dist.length - 1] * 10) / 10,
    roadStopDistancesKm: dist.map((d) => Math.round(d * 100) / 100),
    stops: stopList,
  };
}

function crowdSummary(bus) {
  ensureFreshDay(bus);
  const now = Date.now();
  const cutoff = now - 20 * 60 * 1000; // votes expire after 20 minutes
  bus.crowdVotes = (bus.crowdVotes || []).filter((v) => v.at >= cutoff);
  const votes = { empty: 0, medium: 0, full: 0 };
  const weighted = { empty: 0, medium: 0, full: 0 };
  for (const v of bus.crowdVotes) {
    if (!(v.level in votes)) continue;
    votes[v.level]++;
    weighted[v.level] += Math.max(0.25, 1 - (now - v.at) / (20 * 60 * 1000));
  }
  let level = null;
  for (const k of Object.keys(weighted)) {
    if (weighted[k] > 0 && (level === null || weighted[k] > weighted[level])) level = k;
  }
  const total = bus.crowdVotes.length;
  const agreement = total && level ? votes[level] / total : 0;
  const confidence = !total ? "none"
    : total >= 5 && agreement >= 0.7 ? "high"
    : total >= 3 && agreement >= 0.5 ? "medium" : "low";
  const lastVoteAt = total ? Math.max(...bus.crowdVotes.map((v) => v.at)) : null;
  return { level, votes, total, confidence, lastVoteAt };
}

// Public view of one bus — driver code is never included.
function publicBus(bus) {
  return {
    id: bus.id,
    name: bus.name,
    routeLabel: bus.routeLabel,
    college: COLLEGE,
    stops: bus.stops.map((s, i) => ({ ...s, seq: i })),
    latestPing: bus.latestPing,
    trail: bus.trail.slice(-50),
    tracking: trackingSummary(bus),
    crowd: crowdSummary(bus),
    passengerCount: bus.passengerCount,
    gpsSetupPending: !bus.driverCodeHash,
  };
}

function publicState() {
  const list = buses.map(publicBus);
  const first = list[0];
  return {
    busCount: buses.length,
    buses: list,
    // Backward-compatible top-level fields = first bus (Bus 131).
    bus: { id: first.id, name: first.name, routeLabel: first.routeLabel, college: COLLEGE },
    stops: first.stops,
    latestPing: first.latestPing,
    trail: first.trail,
    tracking: first.tracking,
    crowd: first.crowd,
    passengerCount: first.passengerCount,
    adminSetupPending: !ADMIN_CODE,
    storageMode,
    serverNow: new Date().toISOString(),
  };
}

function sendBody(req, res, code, body, type, cacheControl) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const etag = '"' + crypto.createHash("sha1").update(buf).digest("hex") + '"';
  const headers = { "Content-Type": type, ETag: etag };
  if (cacheControl) headers["Cache-Control"] = cacheControl;
  if (req.headers["if-none-match"] === etag && code === 200) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (buf.length > 1024 && /gzip/.test(req.headers["accept-encoding"] || "")) {
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
    res.writeHead(code, headers);
    return res.end(zlib.gzipSync(buf));
  }
  res.writeHead(code, headers);
  res.end(buf);
}
function sendJson(req, res, code, obj) {
  sendBody(req, res, code, JSON.stringify(obj), "application/json", "no-cache");
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); }
    });
  });
}

// Admin gate: Harish only. Returns true when the request may proceed;
// otherwise the error response has already been sent.
function requireAdmin(req, res, body) {
  if (!ADMIN_CODE) {
    sendJson(req, res, 503, {
      ok: false,
      error: "The admin code has not been set yet. Only Harish can set ADMIN_CODE in Render.",
    });
    return false;
  }
  const given = req.headers["x-admin-code"] || (body && body.adminCode);
  if (!codeMatches(given, ADMIN_CODE)) {
    sendJson(req, res, 401, { ok: false, error: "Incorrect admin code. Only Harish is the admin." });
    return false;
  }
  return true;
}

const validStop = (name, lat, lng) =>
  typeof name === "string" && name.trim().length > 0 && name.trim().length <= 80 &&
  isFinite(lat) && lat >= -90 && lat <= 90 && isFinite(lng) && lng >= -180 && lng <= 180;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;

  if (req.method === "GET" && p === "/healthz") {
    return sendJson(req, res, 200, { ok: true });
  }
  if (req.method === "GET" && p === "/api/state") {
    return sendJson(req, res, 200, publicState());
  }

  // Driver-only GPS ping for one bus. The code must match that bus's
  // own driver code; another bus's code (or the admin code) won't work.
  if (req.method === "POST" && p === "/api/ping") {
    const b = await readBody(req);
    const bus = b.busId ? findBus(String(b.busId)) : buses[0];
    if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
    if (!bus.driverCodeHash) {
      return sendJson(req, res, 503, {
        ok: false,
        error: "The driver code for this bus has not been set yet. Harish must set DRIVER_CODE in Render.",
      });
    }
    const code = req.headers["x-driver-code"] || b.driverCode;
    if (!codeMatchesHash(code, bus.driverCodeHash)) {
      return sendJson(req, res, 401, { ok: false, error: "Incorrect driver code. Only the driver can start GPS." });
    }
    const kind = b.kind === "stopped" ? "stopped" : "live";
    const lat = Number(b.lat), lng = Number(b.lng);
    if (kind === "live" && (!isFinite(lat) || !isFinite(lng))) {
      return sendJson(req, res, 400, { ok: false, error: "lat/lng required" });
    }
    const prev = bus.latestPing;
    // Heading for the direction arrow: use the driver phone heading if provided;
    // otherwise calculate the direction from the previous point.
    let heading = isFinite(Number(b.heading)) && b.heading != null
      ? ((Number(b.heading) % 360) + 360) % 360 : null;
    if (heading == null && prev && prev.lat != null && isFinite(lat) && isFinite(lng)) {
      const dLat = lat - prev.lat, dLng = lng - prev.lng;
      if (Math.hypot(dLat, dLng) > 0.0002) {
        heading = Math.round((Math.atan2(dLng, dLat) * 180 / Math.PI + 360) % 360);
      } else if (prev.heading != null) heading = prev.heading;
    }
    const ping = {
      lat: isFinite(lat) ? lat : prev ? prev.lat : null,
      lng: isFinite(lng) ? lng : prev ? prev.lng : null,
      speedKmh: isFinite(Number(b.speedKmh)) && b.speedKmh != null ? Number(b.speedKmh) : null,
      heading,
      kind,
      at: Date.now(),
    };
    ensureFreshDay(bus);
    // A live ping after Stop (or a long gap) is a new trip: yesterday's
    // or the morning trip's crowd/count must not carry over.
    if (kind === "live" && (!prev || prev.kind === "stopped" ||
        Date.now() - prev.at > 30 * 60 * 1000)) {
      resetTrip(bus);
      bus.trail = [];
    }
    bus.latestPing = ping;
    if (kind === "live") {
      bus.trail.push(ping);
      if (bus.trail.length > 200) bus.trail = bus.trail.slice(-200);
    }
    scheduleSave();
    return sendJson(req, res, 200, { ok: true, busId: bus.id });
  }

  // Passenger count: students inside a bus tap board/alight. One phone
  // counts once per trip, so double taps cannot inflate the count.
  if (req.method === "POST" && p === "/api/board") {
    const b = await readBody(req);
    const bus = b.busId ? findBus(String(b.busId)) : buses[0];
    if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
    ensureFreshDay(bus);
    const device = deviceHashOf(b);
    bus.boardedDevices = bus.boardedDevices || [];
    if (b.action === "board") {
      if (device && bus.boardedDevices.includes(device)) {
        return sendJson(req, res, 200, { ok: true, busId: bus.id, passengerCount: bus.passengerCount, alreadyCounted: true });
      }
      if (device) bus.boardedDevices.push(device);
      bus.passengerCount += 1;
    } else if (b.action === "alight") {
      if (device && !bus.boardedDevices.includes(device)) {
        return sendJson(req, res, 200, { ok: true, busId: bus.id, passengerCount: bus.passengerCount, alreadyCounted: true });
      }
      if (device) bus.boardedDevices = bus.boardedDevices.filter((d) => d !== device);
      bus.passengerCount = Math.max(0, bus.passengerCount - 1);
    } else return sendJson(req, res, 400, { ok: false, error: "action must be board|alight" });
    scheduleSave();
    return sendJson(req, res, 200, { ok: true, busId: bus.id, passengerCount: bus.passengerCount });
  }

  if (req.method === "POST" && p === "/api/crowd") {
    const b = await readBody(req);
    const bus = b.busId ? findBus(String(b.busId)) : buses[0];
    if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
    if (!["empty", "medium", "full"].includes(b.level)) {
      return sendJson(req, res, 400, { ok: false, error: "level must be empty|medium|full" });
    }
    ensureFreshDay(bus);
    const device = deviceHashOf(b);
    // One vote per phone: voting again replaces the old vote.
    if (device) bus.crowdVotes = bus.crowdVotes.filter((v) => v.deviceHash !== device);
    bus.crowdVotes.push({ level: b.level, at: Date.now(), deviceHash: device });
    scheduleSave();
    return sendJson(req, res, 200, { ok: true, busId: bus.id, crowd: crowdSummary(bus) });
  }

  // ---- Admin only (Harish) ----
  if (p.startsWith("/api/admin/")) {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    res.on("finish", () => { if (res.statusCode === 200) scheduleSave(300); });

    if (req.method === "POST" && p === "/api/admin/verify") {
      return sendJson(req, res, 200, { ok: true, busCount: buses.length, storageMode });
    }

    // Add a new bus (admin sets its driver code; never shown publicly).
    if (req.method === "POST" && p === "/api/admin/buses") {
      const name = String(b.name || "").trim();
      const routeLabel = String(b.routeLabel || "").trim();
      const driverCode = String(b.driverCode || "").trim();
      if (!name || name.length > 60) {
        return sendJson(req, res, 400, { ok: false, error: "Please enter the bus name or number." });
      }
      if (driverCode.length < 4) {
        return sendJson(req, res, 400, { ok: false, error: "The new bus driver code must be at least 4 characters." });
      }
      let stops = [];
      const copyFrom = b.copyStopsFromBusId ? findBus(String(b.copyStopsFromBusId)) : null;
      if (copyFrom) stops = copyFrom.stops;
      else if (b.copyStops) stops = buses[0].stops;
      busSeq += 1;
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "bus";
      let id = slug.startsWith("bus") ? slug : "bus-" + slug;
      if (findBus(id)) id = id + "-" + busSeq;
      const bus = makeBus(id, name, routeLabel || "Route not set yet", stops, driverCode);
      buses.push(bus);
      return sendJson(req, res, 200, { ok: true, busCount: buses.length, bus: publicBus(bus) });
    }

    const busMatch = p.match(/^\/api\/admin\/buses\/([^/]+)$/);
    if (busMatch && ["PUT", "PATCH", "DELETE"].includes(req.method)) {
      const bus = findBus(decodeURIComponent(busMatch[1]));
      if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
      if (req.method === "DELETE") {
        if (buses.length <= 1) {
          return sendJson(req, res, 400, { ok: false, error: "There is only one bus, so it cannot be deleted." });
        }
        buses.splice(buses.indexOf(bus), 1);
        return sendJson(req, res, 200, { ok: true, busCount: buses.length });
      }
      if (b.name != null) {
        const name = String(b.name).trim();
        if (!name || name.length > 60) return sendJson(req, res, 400, { ok: false, error: "Please enter a valid bus name." });
        bus.name = name;
      }
      if (b.routeLabel != null) bus.routeLabel = String(b.routeLabel).trim();
      if (b.driverCode != null && String(b.driverCode).trim() !== "") {
        const dc = String(b.driverCode).trim();
        if (dc.length < 4) return sendJson(req, res, 400, { ok: false, error: "The driver code must be at least 4 characters." });
        bus.driverCodeHash = hashCode(dc);
      }
      return sendJson(req, res, 200, { ok: true, busCount: buses.length, bus: publicBus(bus) });
    }

    const resetMatch = p.match(/^\/api\/admin\/buses\/([^/]+)\/count\/reset$/);
    if (resetMatch && req.method === "POST") {
      const bus = findBus(decodeURIComponent(resetMatch[1]));
      if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
      bus.passengerCount = 0;
      return sendJson(req, res, 200, { ok: true, busId: bus.id, passengerCount: 0 });
    }

    // Stop management for one bus.
    const stopsMatch = p.match(/^\/api\/admin\/buses\/([^/]+)\/stops$/);
    if (stopsMatch && req.method === "POST") {
      const bus = findBus(decodeURIComponent(stopsMatch[1]));
      if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
      const name = String(b.name || "").trim();
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!validStop(name, lat, lng)) {
        return sendJson(req, res, 400, { ok: false, error: "Please enter a valid stop name and latitude/longitude." });
      }
      let after = Number.isInteger(b.afterIndex) ? b.afterIndex : bus.stops.length - 1;
      after = Math.max(-1, Math.min(after, bus.stops.length - 1));
      bus.stops.splice(after + 1, 0, { name, lat, lng });
      return sendJson(req, res, 200, { ok: true, busId: bus.id, stops: bus.stops });
    }

    const stopMatch = p.match(/^\/api\/admin\/buses\/([^/]+)\/stops\/(\d+)(\/move)?$/);
    if (stopMatch && ["PUT", "PATCH", "DELETE", "POST"].includes(req.method)) {
      const bus = findBus(decodeURIComponent(stopMatch[1]));
      if (!bus) return sendJson(req, res, 404, { ok: false, error: "Bus not found." });
      const i = Number(stopMatch[2]);
      if (i < 0 || i >= bus.stops.length) return sendJson(req, res, 404, { ok: false, error: "Stop not found." });
      if (stopMatch[3] === "/move" && req.method === "POST") {
        const dir = b.direction === -1 ? -1 : 1;
        const j = i + dir;
        if (j < 0 || j >= bus.stops.length) return sendJson(req, res, 400, { ok: false, error: "This stop cannot be moved further." });
        [bus.stops[i], bus.stops[j]] = [bus.stops[j], bus.stops[i]];
      } else if (req.method === "DELETE") {
        if (bus.stops.length <= 2) return sendJson(req, res, 400, { ok: false, error: "At least 2 stops are required." });
        bus.stops.splice(i, 1);
      } else if (req.method === "PUT" || req.method === "PATCH") {
        const name = String(b.name != null ? b.name : bus.stops[i].name).trim();
        const lat = b.lat != null ? Number(b.lat) : bus.stops[i].lat;
        const lng = b.lng != null ? Number(b.lng) : bus.stops[i].lng;
        if (!validStop(name, lat, lng)) {
          return sendJson(req, res, 400, { ok: false, error: "Please enter a valid stop name and latitude/longitude." });
        }
        bus.stops[i] = { name, lat, lng };
      } else {
        return sendJson(req, res, 405, { ok: false, error: "Method not allowed" });
      }
      return sendJson(req, res, 200, { ok: true, busId: bus.id, stops: bus.stops });
    }

    // Legacy single-bus admin paths, now admin-only, targeting Bus 131.
    if (req.method === "POST" && p === "/api/admin/count/reset") {
      buses[0].passengerCount = 0;
      return sendJson(req, res, 200, { ok: true, passengerCount: 0 });
    }
    if (req.method === "POST" && p === "/api/admin/stops") {
      const name = String(b.name || "").trim();
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!validStop(name, lat, lng)) {
        return sendJson(req, res, 400, { ok: false, error: "Please enter a valid stop name and latitude/longitude." });
      }
      let after = Number.isInteger(b.afterIndex) ? b.afterIndex : buses[0].stops.length - 1;
      after = Math.max(-1, Math.min(after, buses[0].stops.length - 1));
      buses[0].stops.splice(after + 1, 0, { name, lat, lng });
      return sendJson(req, res, 200, { ok: true, stops: buses[0].stops });
    }

    return sendJson(req, res, 404, { ok: false, error: "Admin API not found." });
  }

  if (req.method === "GET" && (p === "/privacy" || p === "/privacy.html")) {
    const file = path.join(__dirname, "public", "privacy.html");
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(500); return res.end("privacy.html missing"); }
      sendBody(req, res, 200, data, "text/html; charset=utf-8", "public, max-age=300");
    });
    return;
  }

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    const file = path.join(__dirname, "public", "index.html");
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(500); return res.end("index.html missing"); }
      sendBody(req, res, 200, data, "text/html; charset=utf-8", "no-cache");
    });
    return;
  }

  // PWA manifest + app icons (iPhone Home Screen / Android install).
  if (req.method === "GET" && STATIC_FILES[p]) {
    const type = STATIC_FILES[p];
    const name = p === "/favicon.ico" ? "favicon.png" : p.slice(1);
    const file = path.join(__dirname, "public", name);
    fs.readFile(file, (err, data) => {
      if (!err) {
        return sendBody(req, res, 200, data, type, "public, max-age=604800, immutable");
      }
      const embedded = ICON_DATA[p] || ICON_DATA["/" + name];
      if (embedded) {
        return sendBody(req, res, 200, Buffer.from(embedded, "base64"), type, "public, max-age=604800, immutable");
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

loadState().finally(() => {
  buses.forEach(refreshRoadDistances);
  server.listen(PORT, () => {
    console.log(`College Bus Live GPS Tracker running at http://localhost:${PORT} (storage: ${storageMode})`);
  });
});
