// College Bus Live GPS Tracker — dependency-free Node.js server.
// A phone inside the bus shares browser GPS; students see the live bus,
// seat crowd (student vote, no conductor) and boarding headcount.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;

const STOPS = [
  "Karimangalam",
  "Dharmapuri New Bus Stand",
  "Adhiyaman Kottai",
  "Gengalapuram",
  "Bagalahalli",
  "Palayampudur",
  "Thoppur",
  "Mecheri",
  "M. Kalipatti",
  "The Kavery Engineering College",
];

// In-memory state (resets on restart — fine for a college project demo;
// swap for a database for production use).
const state = {
  bus: {
    name: "Bus 131",
    routeLabel: "Karimangalam → The Kavery Engineering College",
    college:
      "The Kavery Engineering College, M. Kalipatti, Mecheri, Salem District, Tamil Nadu 636453",
    stops: STOPS.map((name, seq) => ({ name, seq })),
  },
  latestPing: null, // {lat,lng,speedKmh,kind:'live'|'stopped',at}
  trail: [],
  crowdVotes: [], // {level:'empty'|'medium'|'full', at}
  boardingCount: 0,
};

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
    bus: state.bus,
    latestPing: state.latestPing,
    trail: state.trail.slice(-50),
    crowd: crowdSummary(),
    boardingCount: state.boardingCount,
    serverNow: new Date().toISOString(),
  };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(body);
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

  if (req.method === "POST" && url.pathname === "/api/ping") {
    const b = await readBody(req);
    const kind = b.kind === "stopped" ? "stopped" : "live";
    const lat = Number(b.lat), lng = Number(b.lng);
    if (kind === "live" && (!isFinite(lat) || !isFinite(lng))) {
      return sendJson(res, 400, { ok: false, error: "lat/lng required" });
    }
    const ping = {
      lat: isFinite(lat) ? lat : null,
      lng: isFinite(lng) ? lng : null,
      speedKmh: isFinite(Number(b.speedKmh)) ? Number(b.speedKmh) : null,
      kind,
      at: Date.now(),
    };
    state.latestPing = ping;
    if (kind === "live") state.trail.push(ping);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/crowd") {
    const b = await readBody(req);
    if (!["empty", "medium", "full"].includes(b.level)) {
      return sendJson(res, 400, { ok: false, error: "level must be empty|medium|full" });
    }
    state.crowdVotes.push({ level: b.level, at: Date.now() });
    return sendJson(res, 200, { ok: true, crowd: crowdSummary() });
  }

  if (req.method === "POST" && url.pathname === "/api/board") {
    const b = await readBody(req);
    if (b.action === "boarded") state.boardingCount++;
    else if (b.action === "alighted") {
      state.boardingCount = Math.max(0, state.boardingCount - 1);
    } else return sendJson(res, 400, { ok: false, error: "action must be boarded|alighted" });
    return sendJson(res, 200, { ok: true, boardingCount: state.boardingCount });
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

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`College Bus Live GPS Tracker running at http://localhost:${PORT}`);
});
