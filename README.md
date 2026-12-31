# College Bus Live GPS Tracker — Kavery

A smart college bus live tracking system with **no GPS hardware to buy** and
**no conductor needed**. Students select their bus and clearly see **where
the bus is now, which stop it is at or between, the next stop, and roughly
when it will reach their stop** (approximate ETA per stop).

**Solo project by Harish** — The Kavery Engineering College, M. Kalipatti,
Mecheri, Salem District, Tamil Nadu 636453.
Project submission: 25/12/2026 (website + report + PPT).

**Live site:** https://college-bus-live-gps-tracker.onrender.com/

## Roles — who can do what

| Role | Can do | Code |
|------|--------|------|
| **Admin — Harish only** | Add / edit / delete buses, add / edit / delete / reorder stops, change a bus's driver code, reset passenger count | `ADMIN_CODE` environment variable (no default) |
| **Driver — one per bus** | Start / stop GPS sharing for their own bus only | Bus 131: `DRIVER_CODE` environment variable; later buses: code set by admin when adding the bus |
| **Students** | View live bus + ETA, vote seat crowd, tap board/alight count | No code — cannot add or change anything |

There are **no default codes in the code**. If `ADMIN_CODE` is not set on
the server, every admin API returns 503 and nobody can make admin changes.
If `DRIVER_CODE` is not set, Bus 131 GPS sharing returns 503 until Harish
sets it. Driver codes are stored server-side only as hashes and are never sent in
`/api/state` or shown in any list.

## Route — Bus 131 (seeded bus)

Karimangalam → Dharmapuri New Bus Stand → Adhiyaman Kottai → Gengalapuram →
Bagalahalli → Palayampudur → Thoppur → Mecheri → M. Kalipatti →
The Kavery Engineering College

More buses (for example Bus 132) can be added by the admin,
optionally copying Bus 131's stops, then adjust stops per bus.

## How it works

1. **Students** open **Track Bus**, select their bus, and see it live on the
   map with route line, current position ("Where is the bus now?"), next
   stop, speed, last-updated time (live / signal weak / stopped), and
   **"When will it reach my stop?"** ETA for their stop. ETA uses live speed
   when moving (typical route speed otherwise) and is labelled approximate.
2. **Driver only:** the driver selects their bus in the **Driver Only**
   tab, enters that bus's driver code, taps **Start GPS** and allows
   location. The server rejects GPS updates with a wrong code, another
   bus's code, or the admin code. No GPS device to buy — driver phone GPS.
3. **Seat crowd without a conductor:** students vote Empty / Medium / Full
   per bus (one vote per phone, votes expire after 20 minutes, shown with
   a confidence level), and tap "I Boarded / I Got Down" for a live
   passenger count (one phone = one count, double taps are ignored).
   Crowd and count reset automatically for a new day / new trip.
4. **Admin (Harish only):** after unlocking with the admin code: total
   bus count, add a new bus (name/number, route, its driver code, optional
   copy of Bus 131 stops), edit/delete buses, change driver codes, and
   manage stops per bus (add after any stop with GPS "use my current
   location" or manual lat/lng, edit, delete, reorder). Changes appear
   immediately for all students.
5. Driver taps **Stop** at trip end; students see "Sharing stopped" with
   the last known location — stale data is never shown as live.
6. Tab deep-links: `#bus`, `#driver`, `#how`. Privacy policy at
   `/privacy`. iPhone Home Screen / PWA support with the Kavery icon.

> **Persistence:** connect the free database below and buses, stops,
> driver codes (stored only as hashes), crowd and counts survive server
> restarts. Without it the app still runs, but data is kept in server
> memory and resets when the free server restarts.

## Setup — codes (Harish only)

Set these in Render → your service → **Environment** (values are secrets —
choose your own, never share the admin code with anyone, and give the
driver code only to that bus's driver):

| Variable | Purpose |
|----------|---------|
| `ADMIN_CODE` | Harish's admin code — unlocks adding buses/stops |
| `DRIVER_CODE` | Bus 131 driver code — give only to the Bus 131 driver |
| `UPSTASH_REDIS_REST_URL` | Free database REST URL (Upstash) — permanent storage |
| `UPSTASH_REDIS_REST_TOKEN` | Free database REST token — keep secret |

Free database setup (one time, about 5 minutes): create a free account at
upstash.com, create a free Redis database, copy its **REST URL** and
**REST TOKEN**, and add them in Render → Environment with the two names
above. Never share the token with anyone. After saving, Render redeploys
and the data is saved permanently from then on.

After saving, Render redeploys automatically. Until both are set, admin
changes and Bus 131 GPS sharing stay locked (503) by design.

## Run locally

No dependencies — only Node.js is needed.

```bash
ADMIN_CODE=choose-a-secret DRIVER_CODE=choose-a-driver-code node server.js
# open http://localhost:3000
```

> Browser GPS (`geolocation`) needs HTTPS or `localhost`. On a phone, use the
> deployed HTTPS URL, not a plain-HTTP LAN address.

## API

| Method | Path | Body / header | Purpose |
|--------|------|---------------|---------|
| GET | `/api/state` | — | `busCount`, `buses[]` (tracking, crowd, count per bus; no codes), `adminSetupPending` |
| POST | `/api/ping` | `{busId, lat, lng, speedKmh, kind}` + `x-driver-code` | Driver GPS update for that bus (401 wrong code, 503 code not set) |
| POST | `/api/crowd` | `{busId, level: "empty"\|"medium"\|"full"}` | Student seat-crowd vote |
| POST | `/api/board` | `{busId, action: "board"\|"alight"}` | Passenger count +1 / -1 |
| POST | `/api/admin/verify` | + `x-admin-code` | Check admin code (401 wrong, 503 not set) |
| POST | `/api/admin/buses` | `{name, routeLabel, driverCode, copyStopsFromBusId}` + `x-admin-code` | Add a bus (admin only) |
| PUT/DELETE | `/api/admin/buses/:id` | `{name, routeLabel, driverCode}` + `x-admin-code` | Edit / delete a bus |
| POST | `/api/admin/buses/:id/count/reset` | + `x-admin-code` | Reset that bus's passenger count |
| POST | `/api/admin/buses/:id/stops` | `{name, afterIndex, lat, lng}` + `x-admin-code` | Add a stop to that bus |
| PUT/DELETE | `/api/admin/buses/:id/stops/:i` | + `x-admin-code` | Edit / delete a stop |
| POST | `/api/admin/buses/:id/stops/:i/move` | `{direction: -1\|1}` + `x-admin-code` | Reorder a stop |
| GET | `/privacy` | — | Privacy policy page |

## Deploy (live link for driver + students)

GitHub Pages alone **cannot** run this live: Pages only serves static files,
but live GPS needs the Node.js server (`server.js`). This repo is deployed
on Render (Build: `npm install`, Start: `npm start`, auto-deploy on commit):

https://college-bus-live-gps-tracker.onrender.com/

Share that same link with drivers and students. Driver: Driver Only tab →
select bus → code → Start GPS → Allow. Students: Track Bus → select bus.

## Tech

- Node.js (built-in `http`, zero npm dependencies)
- Leaflet with Esri satellite imagery, road and place-name labels, and OpenStreetMap for the normal map
- Browser Geolocation API for driver phone GPS
- Route projection + haversine distance for nearest stop and ETA
- Clear English UI labels (Track Bus / Driver Only / How It Works)

## Future work

- Door IR sensor to count boarding/alighting automatically
- Trip history and delay alerts
