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

function makeBus(id, name, routeLabel, stops, driverCode) {
  return {
    id,
    name,
    routeLabel,
    stops: stops.map((s) => ({ ...s })),
    driverCode: driverCode || "", // private — never sent in public state
    latestPing: null, // {lat,lng,speedKmh,heading,kind:'live'|'stopped',at}
    trail: [],
    crowdVotes: [], // {level:'empty'|'medium'|'full', at}
    passengerCount: 0,
  };
}

// In-memory state (resets on restart — fine for a college project;
// swap for a database for permanent buses/stops).
const buses = [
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

// Constant-time code comparison (hash first so lengths always match).
function codeMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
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
function stopDistances(bus) {
  const dist = [0];
  for (let i = 1; i < bus.stops.length; i++) {
    dist.push(dist[i - 1] + haversineKm(bus.stops[i - 1], bus.stops[i]) * ROAD_FACTOR);
  }
  return dist;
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
      stops: stops.map((s, i) => ({ ...s, seq: i, status: "upcoming", distanceKm: null, etaMin: null })),
    };
  }
  const dist = stopDistances(bus);
  const ageSec = Math.round((Date.now() - ping.at) / 1000);
  // Driver app battery/data saver uploads every ~15s moving and ~45s
  // stopped, so "live" allows up to 90s before showing signal weak.
  const status = ping.kind === "stopped" ? "stopped" : ageSec > 90 ? "stale" : "live";
  const loc = locateOnRoute(bus, ping, dist);
  const speedKmh =
    ping.speedKmh != null && ping.speedKmh >= 10
      ? Math.min(ping.speedKmh, 65)
      : 35;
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
    return {
      ...s,
      seq: i,
      status: stopStatus,
      distanceKm: stopStatus === "passed" ? null : Math.max(0, Math.round(remainingKm * 10) / 10),
      etaMin:
        stopStatus === "passed"
          ? null
          : Math.max(0, Math.round((Math.max(0, remainingKm) / speedKmh) * 60)),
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
    stops: stopList,
  };
}

function crowdSummary(bus) {
  const cutoff = Date.now() - 15 * 60 * 1000;
  const recent = bus.crowdVotes.filter((v) => v.at >= cutoff);
  const votes = { empty: 0, medium: 0, full: 0 };
  for (const v of recent) votes[v.level]++;
  let level = null;
  for (const k of Object.keys(votes)) {
    if (votes[k] > 0 && (level === null || votes[k] > votes[level])) level = k;
  }
  return { level, votes, total: recent.length };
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
    gpsSetupPending: !bus.driverCode,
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
    serverNow: new Date().toISOString(),
  };
}

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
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
    sendJson(res, 503, {
      ok: false,
      error: "The admin code has not been set yet. Only Harish can set ADMIN_CODE in Render.",
    });
    return false;
  }
  const given = req.headers["x-admin-code"] || (body && body.adminCode);
  if (!codeMatches(given, ADMIN_CODE)) {
    sendJson(res, 401, { ok: false, error: "Incorrect admin code. Only Harish is the admin." });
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

  if (req.method === "GET" && p === "/api/state") {
    return sendJson(res, 200, publicState());
  }

  // Driver-only GPS ping for one bus. The code must match that bus's
  // own driver code; another bus's code (or the admin code) won't work.
  if (req.method === "POST" && p === "/api/ping") {
    const b = await readBody(req);
    const bus = b.busId ? findBus(String(b.busId)) : buses[0];
    if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
    if (!bus.driverCode) {
      return sendJson(res, 503, {
        ok: false,
        error: "The driver code for this bus has not been set yet. Harish must set DRIVER_CODE in Render.",
      });
    }
    const code = req.headers["x-driver-code"] || b.driverCode;
    if (!codeMatches(code, bus.driverCode)) {
      return sendJson(res, 401, { ok: false, error: "Incorrect driver code. Only the driver can start GPS." });
    }
    const kind = b.kind === "stopped" ? "stopped" : "live";
    const lat = Number(b.lat), lng = Number(b.lng);
    if (kind === "live" && (!isFinite(lat) || !isFinite(lng))) {
      return sendJson(res, 400, { ok: false, error: "lat/lng required" });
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
    bus.latestPing = ping;
    if (kind === "live") bus.trail.push(ping);
    return sendJson(res, 200, { ok: true, busId: bus.id });
  }

  // Passenger count: students inside a bus tap board/alight.
  if (req.method === "POST" && p === "/api/board") {
    const b = await readBody(req);
    const bus = b.busId ? findBus(String(b.busId)) : buses[0];
    if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
    if (b.action === "board") bus.passengerCount += 1;
    else if (b.action === "alight") bus.passengerCount = Math.max(0, bus.passengerCount - 1);
    else return sendJson(res, 400, { ok: false, error: "action must be board|alight" });
    return sendJson(res, 200, { ok: true, busId: bus.id, passengerCount: bus.passengerCount });
  }

  if (req.method === "POST" && p === "/api/crowd") {
    const b = await readBody(req);
    const bus = b.busId ? findBus(String(b.busId)) : buses[0];
    if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
    if (!["empty", "medium", "full"].includes(b.level)) {
      return sendJson(res, 400, { ok: false, error: "level must be empty|medium|full" });
    }
    bus.crowdVotes.push({ level: b.level, at: Date.now() });
    return sendJson(res, 200, { ok: true, busId: bus.id, crowd: crowdSummary(bus) });
  }

  // ---- Admin only (Harish) ----
  if (p.startsWith("/api/admin/")) {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;

    if (req.method === "POST" && p === "/api/admin/verify") {
      return sendJson(res, 200, { ok: true, busCount: buses.length });
    }

    // Add a new bus (admin sets its driver code; never shown publicly).
    if (req.method === "POST" && p === "/api/admin/buses") {
      const name = String(b.name || "").trim();
      const routeLabel = String(b.routeLabel || "").trim();
      const driverCode = String(b.driverCode || "").trim();
      if (!name || name.length > 60) {
        return sendJson(res, 400, { ok: false, error: "Please enter the bus name or number." });
      }
      if (driverCode.length < 4) {
        return sendJson(res, 400, { ok: false, error: "The new bus driver code must be at least 4 characters." });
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
      return sendJson(res, 200, { ok: true, busCount: buses.length, bus: publicBus(bus) });
    }

    const busMatch = p.match(/^\/api\/admin\/buses\/([^/]+)$/);
    if (busMatch && ["PUT", "PATCH", "DELETE"].includes(req.method)) {
      const bus = findBus(decodeURIComponent(busMatch[1]));
      if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
      if (req.method === "DELETE") {
        if (buses.length <= 1) {
          return sendJson(res, 400, { ok: false, error: "There is only one bus, so it cannot be deleted." });
        }
        buses.splice(buses.indexOf(bus), 1);
        return sendJson(res, 200, { ok: true, busCount: buses.length });
      }
      if (b.name != null) {
        const name = String(b.name).trim();
        if (!name || name.length > 60) return sendJson(res, 400, { ok: false, error: "Please enter a valid bus name." });
        bus.name = name;
      }
      if (b.routeLabel != null) bus.routeLabel = String(b.routeLabel).trim();
      if (b.driverCode != null && String(b.driverCode).trim() !== "") {
        const dc = String(b.driverCode).trim();
        if (dc.length < 4) return sendJson(res, 400, { ok: false, error: "The driver code must be at least 4 characters." });
        bus.driverCode = dc;
      }
      return sendJson(res, 200, { ok: true, busCount: buses.length, bus: publicBus(bus) });
    }

    const resetMatch = p.match(/^\/api\/admin\/buses\/([^/]+)\/count\/reset$/);
    if (resetMatch && req.method === "POST") {
      const bus = findBus(decodeURIComponent(resetMatch[1]));
      if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
      bus.passengerCount = 0;
      return sendJson(res, 200, { ok: true, busId: bus.id, passengerCount: 0 });
    }

    // Stop management for one bus.
    const stopsMatch = p.match(/^\/api\/admin\/buses\/([^/]+)\/stops$/);
    if (stopsMatch && req.method === "POST") {
      const bus = findBus(decodeURIComponent(stopsMatch[1]));
      if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
      const name = String(b.name || "").trim();
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!validStop(name, lat, lng)) {
        return sendJson(res, 400, { ok: false, error: "Please enter a valid stop name and latitude/longitude." });
      }
      let after = Number.isInteger(b.afterIndex) ? b.afterIndex : bus.stops.length - 1;
      after = Math.max(-1, Math.min(after, bus.stops.length - 1));
      bus.stops.splice(after + 1, 0, { name, lat, lng });
      return sendJson(res, 200, { ok: true, busId: bus.id, stops: bus.stops });
    }

    const stopMatch = p.match(/^\/api\/admin\/buses\/([^/]+)\/stops\/(\d+)(\/move)?$/);
    if (stopMatch && ["PUT", "PATCH", "DELETE", "POST"].includes(req.method)) {
      const bus = findBus(decodeURIComponent(stopMatch[1]));
      if (!bus) return sendJson(res, 404, { ok: false, error: "Bus not found." });
      const i = Number(stopMatch[2]);
      if (i < 0 || i >= bus.stops.length) return sendJson(res, 404, { ok: false, error: "Stop not found." });
      if (stopMatch[3] === "/move" && req.method === "POST") {
        const dir = b.direction === -1 ? -1 : 1;
        const j = i + dir;
        if (j < 0 || j >= bus.stops.length) return sendJson(res, 400, { ok: false, error: "This stop cannot be moved further." });
        [bus.stops[i], bus.stops[j]] = [bus.stops[j], bus.stops[i]];
      } else if (req.method === "DELETE") {
        if (bus.stops.length <= 2) return sendJson(res, 400, { ok: false, error: "At least 2 stops are required." });
        bus.stops.splice(i, 1);
      } else if (req.method === "PUT" || req.method === "PATCH") {
        const name = String(b.name != null ? b.name : bus.stops[i].name).trim();
        const lat = b.lat != null ? Number(b.lat) : bus.stops[i].lat;
        const lng = b.lng != null ? Number(b.lng) : bus.stops[i].lng;
        if (!validStop(name, lat, lng)) {
          return sendJson(res, 400, { ok: false, error: "Please enter a valid stop name and latitude/longitude." });
        }
        bus.stops[i] = { name, lat, lng };
      } else {
        return sendJson(res, 405, { ok: false, error: "Method not allowed" });
      }
      return sendJson(res, 200, { ok: true, busId: bus.id, stops: bus.stops });
    }

    // Legacy single-bus admin paths, now admin-only, targeting Bus 131.
    if (req.method === "POST" && p === "/api/admin/count/reset") {
      buses[0].passengerCount = 0;
      return sendJson(res, 200, { ok: true, passengerCount: 0 });
    }
    if (req.method === "POST" && p === "/api/admin/stops") {
      const name = String(b.name || "").trim();
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!validStop(name, lat, lng)) {
        return sendJson(res, 400, { ok: false, error: "Please enter a valid stop name and latitude/longitude." });
      }
      let after = Number.isInteger(b.afterIndex) ? b.afterIndex : buses[0].stops.length - 1;
      after = Math.max(-1, Math.min(after, buses[0].stops.length - 1));
      buses[0].stops.splice(after + 1, 0, { name, lat, lng });
      return sendJson(res, 200, { ok: true, stops: buses[0].stops });
    }

    return sendJson(res, 404, { ok: false, error: "Admin API not found." });
  }

  if (req.method === "GET" && (p === "/privacy" || p === "/privacy.html")) {
    const file = path.join(__dirname, "public", "privacy.html");
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(500); return res.end("privacy.html missing"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
    return;
  }

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    const file = path.join(__dirname, "public", "index.html");
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(500); return res.end("index.html missing"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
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
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=86400" });
        return res.end(data);
      }
      const embedded = ICON_DATA[p] || ICON_DATA["/" + name];
      if (embedded) {
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=86400" });
        return res.end(Buffer.from(embedded, "base64"));
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`College Bus Live GPS Tracker running at http://localhost:${PORT}`);
});
