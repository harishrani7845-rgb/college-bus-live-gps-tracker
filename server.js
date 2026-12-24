// College Bus Live GPS Tracker — dependency-free Node.js server.
// Only the driver (with the driver code) can share the bus GPS location.
// Students open the same link and see where Bus 131 is now, which stop it
// is near, and roughly when it will reach their stop.
const http = require("http");
const fs = require("fs");
const path = require("path");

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
// Driver code: only the bus driver should know this. Change it here (or set
// the DRIVER_CODE environment variable) before giving the link to students.
const DRIVER_CODE = process.env.DRIVER_CODE || "BUS131";

// Route stops in order, with map coordinates (Karimangalam -> college).
let STOPS = [
  { name: "Karimangalam", lat: 12.31243, lng: 78.20346 },
  { name: "Dharmapuri New Bus Stand", lat: 12.08456, lng: 78.12734 },
  { name: "Adhiyaman Kottai", lat: 12.07553, lng: 78.12128 },
  { name: "Gengalapuram", lat: 12.0313, lng: 78.10501 },
  { name: "Bagalahalli", lat: 12.03563, lng: 78.09311 },
  { name: "Palayampudur", lat: 12.02432, lng: 78.09845 },
  { name: "Thoppur", lat: 11.94178, lng: 78.05 },
  { name: "Mecheri", lat: 11.82498, lng: 77.906 },
  { name: "M. Kalipatti", lat: 11.83382, lng: 77.94302 },
  { name: "The Kavery Engineering College", lat: 11.82758, lng: 77.93571 },
];

// In-memory state (resets on restart — fine for a college project;
// swap for a database for production use).
const state = {
  latestPing: null, // {lat,lng,speedKmh,kind:'live'|'stopped',at}
  trail: [],
  crowdVotes: [], // {level:'empty'|'medium'|'full', at}
  passengerCount: 0, // students inside the bus (board/alight taps)
};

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
let stopDistanceKm = [0];
let routeLengthKm = 0;
// Recompute route distances whenever the Office adds/edits/removes a stop.
function recomputeRoute() {
  stopDistanceKm = [0];
  for (let i = 1; i < STOPS.length; i++) {
    stopDistanceKm.push(
      stopDistanceKm[i - 1] + haversineKm(STOPS[i - 1], STOPS[i]) * ROAD_FACTOR
    );
  }
  routeLengthKm = stopDistanceKm[stopDistanceKm.length - 1];
}
recomputeRoute();

// Project the bus position onto the route line to find how far along the
// route it is, which two stops it is between, and the nearest stop.
function locateOnRoute(ping) {
  let best = null;
  for (let i = 0; i < STOPS.length - 1; i++) {
    const a = STOPS[i];
    const b = STOPS[i + 1];
    // Local flat-earth approximation is accurate enough at this scale.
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
        alongKm:
          stopDistanceKm[i] +
          t * (stopDistanceKm[i + 1] - stopDistanceKm[i]),
      };
    }
  }
  let nearestIndex = 0;
  let nearestKm = Infinity;
  STOPS.forEach((s, i) => {
    const d = haversineKm(ping, s);
    if (d < nearestKm) { nearestKm = d; nearestIndex = i; }
  });
  return { ...best, nearestIndex, nearestKm };
}

// Build the student-facing tracking summary: where the bus is, next stop,
// and approximate ETA to every upcoming stop.
function trackingSummary() {
  const ping = state.latestPing;
  if (!ping || ping.lat == null) {
    return {
      status: "none",
      message: "Driver innum GPS start pannala",
      stops: STOPS.map((s, i) => ({ ...s, seq: i, status: "upcoming", distanceKm: null, etaMin: null })),
    };
  }
  const ageSec = Math.round((Date.now() - ping.at) / 1000);
  const status = ping.kind === "stopped" ? "stopped" : ageSec > 60 ? "stale" : "live";
  const loc = locateOnRoute(ping);
  // Use the bus's real speed when moving; otherwise a typical route speed.
  const speedKmh =
    ping.speedKmh != null && ping.speedKmh >= 10
      ? Math.min(ping.speedKmh, 65)
      : 35;
  const atStop = loc.nearestKm <= 0.4; // within 400 m of a stop
  const nextIndex = atStop
    ? Math.min(loc.nearestIndex + 1, STOPS.length - 1)
    : loc.segmentIndex + 1;

  const stops = STOPS.map((s, i) => {
    const remainingKm = stopDistanceKm[i] - loc.alongKm;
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
    nearestStop: STOPS[loc.nearestIndex].name,
    nearestStopKm: Math.round(loc.nearestKm * 10) / 10,
    atStop,
    between: atStop
      ? null
      : [STOPS[loc.segmentIndex].name, STOPS[loc.segmentIndex + 1].name],
    nextStop: STOPS[nextIndex].name,
    nextStopEtaMin: stops[nextIndex].etaMin,
    routeLengthKm: Math.round(routeLengthKm * 10) / 10,
    stops,
  };
}

function crowdSummary() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  const recent = state.crowdVotes.filter((v) => v.at >= cutoff);
  const votes = { empty: 0, medium: 0, full: 0 };
  for (const v of recent) votes[v.level]++;
  let level = null;
  for (const k of Object.keys(votes)) {
    if (votes[k] > 0 && (level === null || votes[k] > votes[level])) level = k;
  }
  return { level, votes, total: recent.length };
}

function publicState() {
  return {
    bus: {
      name: "Bus 131",
      routeLabel: "Karimangalam → The Kavery Engineering College",
      college:
        "The Kavery Engineering College, M. Kalipatti, Mecheri, Salem District, Tamil Nadu 636453",
    },
    stops: STOPS.map((s, i) => ({ ...s, seq: i })),
    latestPing: state.latestPing,
    trail: state.trail.slice(-50),
    tracking: trackingSummary(),
    crowd: crowdSummary(),
    passengerCount: state.passengerCount,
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/state") {
    return sendJson(res, 200, publicState());
  }

  // Driver-only: GPS pings are accepted only with the correct driver code
  // (sent as the x-driver-code header or a driverCode field in the body).
  if (req.method === "POST" && url.pathname === "/api/ping") {
    const b = await readBody(req);
    const code = req.headers["x-driver-code"] || b.driverCode;
    if (code !== DRIVER_CODE) {
      return sendJson(res, 401, { ok: false, error: "Driver code thappu. Driver mattum dhaan GPS start panna mudiyum." });
    }
    const kind = b.kind === "stopped" ? "stopped" : "live";
    const lat = Number(b.lat), lng = Number(b.lng);
    if (kind === "live" && (!isFinite(lat) || !isFinite(lng))) {
      return sendJson(res, 400, { ok: false, error: "lat/lng required" });
    }
    // A stopped ping keeps the last known position so students can still
    // see where the bus last was.
    const prev = state.latestPing;
    const ping = {
      lat: isFinite(lat) ? lat : prev ? prev.lat : null,
      lng: isFinite(lng) ? lng : prev ? prev.lng : null,
      speedKmh: isFinite(Number(b.speedKmh)) && b.speedKmh != null ? Number(b.speedKmh) : null,
      kind,
      at: Date.now(),
    };
    state.latestPing = ping;
    if (kind === "live") state.trail.push(ping);
    return sendJson(res, 200, { ok: true });
  }


  // Office / Admin stop management. Same code check as the driver ping:
  // only someone with the code can add, edit, delete or reorder stops.
  // Stops are kept in memory, so they reset when the server restarts;
  // a database would be needed for permanent storage.
  const isAdmin = (req, b) =>
    (req.headers["x-admin-code"] || req.headers["x-driver-code"] || (b && b.code)) === DRIVER_CODE;
  const validStop = (name, lat, lng) =>
    typeof name === "string" && name.trim().length > 0 && name.trim().length <= 80 &&
    isFinite(lat) && lat >= -90 && lat <= 90 && isFinite(lng) && lng >= -180 && lng <= 180;

  if (req.method === "POST" && url.pathname === "/api/admin/stops") {
    const b = await readBody(req);
    if (!isAdmin(req, b)) return sendJson(res, 401, { ok: false, error: "Office code thappu." });
    const name = String(b.name || "").trim();
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!validStop(name, lat, lng)) {
      return sendJson(res, 400, { ok: false, error: "Stop name + correct lat/lng venum." });
    }
    let after = Number.isInteger(b.afterIndex) ? b.afterIndex : STOPS.length - 1;
    after = Math.max(-1, Math.min(after, STOPS.length - 1));
    STOPS.splice(after + 1, 0, { name, lat, lng });
    recomputeRoute();
    return sendJson(res, 200, { ok: true, stops: STOPS });
  }

  const stopMatch = url.pathname.match(/^\/api\/admin\/stops\/(\d+)(\/move)?$/);
  if (stopMatch && ["PUT", "PATCH", "DELETE", "POST"].includes(req.method)) {
    const b = await readBody(req);
    if (!isAdmin(req, b)) return sendJson(res, 401, { ok: false, error: "Office code thappu." });
    const i = Number(stopMatch[1]);
    if (i < 0 || i >= STOPS.length) return sendJson(res, 404, { ok: false, error: "Stop illa." });
    if (stopMatch[2] === "/move" && req.method === "POST") {
      const dir = b.direction === -1 ? -1 : 1;
      const j = i + dir;
      if (j < 0 || j >= STOPS.length) return sendJson(res, 400, { ok: false, error: "Move panna mudiyaadhu." });
      [STOPS[i], STOPS[j]] = [STOPS[j], STOPS[i]];
    } else if (req.method === "DELETE") {
      if (STOPS.length <= 2) return sendJson(res, 400, { ok: false, error: "Kuraindhadhu 2 stops venum." });
      STOPS.splice(i, 1);
    } else if (req.method === "PUT" || req.method === "PATCH") {
      const name = String(b.name != null ? b.name : STOPS[i].name).trim();
      const lat = b.lat != null ? Number(b.lat) : STOPS[i].lat;
      const lng = b.lng != null ? Number(b.lng) : STOPS[i].lng;
      if (!validStop(name, lat, lng)) {
        return sendJson(res, 400, { ok: false, error: "Stop name + correct lat/lng venum." });
      }
      STOPS[i] = { name, lat, lng };
    } else {
      return sendJson(res, 405, { ok: false, error: "Method not allowed" });
    }
    recomputeRoute();
    return sendJson(res, 200, { ok: true, stops: STOPS });
  }


  // Passenger count: students inside the bus tap board/alight.
  // Secondary feature next to the seat-crowd vote; live map/ETA stays main.
  if (req.method === "POST" && url.pathname === "/api/board") {
    const b = await readBody(req);
    if (b.action === "board") state.passengerCount += 1;
    else if (b.action === "alight") state.passengerCount = Math.max(0, state.passengerCount - 1);
    else return sendJson(res, 400, { ok: false, error: "action must be board|alight" });
    return sendJson(res, 200, { ok: true, passengerCount: state.passengerCount });
  }

  // Reset the passenger count (trip start/end) — code protected.
  if (req.method === "POST" && url.pathname === "/api/admin/count/reset") {
    const b = await readBody(req);
    const code = req.headers["x-admin-code"] || req.headers["x-driver-code"] || b.code;
    if (code !== DRIVER_CODE) return sendJson(res, 401, { ok: false, error: "Code thappu." });
    state.passengerCount = 0;
    return sendJson(res, 200, { ok: true, passengerCount: 0 });
  }

  if (req.method === "POST" && url.pathname === "/api/crowd") {
    const b = await readBody(req);
    if (!["empty", "medium", "full"].includes(b.level)) {
      return sendJson(res, 400, { ok: false, error: "level must be empty|medium|full" });
    }
    state.crowdVotes.push({ level: b.level, at: Date.now() });
    return sendJson(res, 200, { ok: true, crowd: crowdSummary() });
  }

  if (req.method === "GET" && (url.pathname === "/privacy" || url.pathname === "/privacy.html")) {
    const file = path.join(__dirname, "public", "privacy.html");
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(500); return res.end("privacy.html missing"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const file = path.join(__dirname, "public", "index.html");
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(500); return res.end("index.html missing"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
    return;
  }

  // PWA manifest + app icons (iPhone Home Screen / Android install).
  if (req.method === "GET" && STATIC_FILES[url.pathname]) {
    const type = STATIC_FILES[url.pathname];
    const name = url.pathname === "/favicon.ico" ? "favicon.png" : url.pathname.slice(1);
    const file = path.join(__dirname, "public", name);
    fs.readFile(file, (err, data) => {
      if (!err) {
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=86400" });
        return res.end(data);
      }
      const embedded = ICON_DATA[url.pathname] || ICON_DATA["/" + name];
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
