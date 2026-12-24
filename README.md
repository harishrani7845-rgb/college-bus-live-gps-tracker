# College Bus Live GPS Tracker — Bus 131

A smart college bus live tracking system with **no GPS hardware to buy** and
**no conductor needed**. Only the **bus driver** can turn GPS sharing on
(protected by a driver code); students open the same link and clearly see
**where the bus is now, which stop it is at or between, the next stop, and
roughly when it will reach their stop** (approximate ETA per stop).

**Solo project by Harish** — The Kavery Engineering College, M. Kalipatti,
Mecheri, Salem District, Tamil Nadu 636453.
Project submission: 25/12/2026 (website + report + PPT).

**Live site:** https://college-bus-live-gps-tracker.onrender.com/

## Route — Bus 131

Karimangalam → Dharmapuri New Bus Stand → Adhiyaman Kottai → Gengalapuram →
Bagalahalli → Palayampudur → Thoppur → Mecheri → M. Kalipatti →
The Kavery Engineering College

Each stop has map coordinates in `server.js`; the route line, stop markers
and ETAs are calculated from them.

## How it works

1. **Driver only:** the driver opens the **Driver Only** tab, enters the
   driver code, taps **Start GPS** and allows location permission. Students
   cannot start GPS — the server rejects location updates without the code.
2. The driver phone sends its GPS position to the server every few seconds
   (`navigator.geolocation.watchPosition`).
3. Students open **Bus Paaru** (the home page) and see Bus 131 live on the
   map with the full route line, a clear bus marker, current position
   ("Bus ippo enga irukku" — at a stop, or between two stops), next stop,
   speed and last-updated time (live / signal weak / stopped).
4. **"En stop-ku eppo varum?"** — a student selects their stop and sees the
   distance and approximate ETA. The route list marks every stop as passed,
   current or upcoming with ETA minutes. ETA uses the bus's live speed when
   moving (typical route speed otherwise) and is labelled approximate.
5. **Seat crowd without a conductor:** students inside the bus vote
   Empty / Medium / Full (majority of recent votes is shown), and tap
   "Naan eriten / Erangiten" for a live passenger count inside the bus
   (one phone = one count; driver/office can reset it to 0 with the code).
6. **Office / Admin stops:** with the code, the college office can add a new
   stop after any existing stop (name + GPS "use my current location" or
   manual lat/lng), edit, delete and reorder stops from the **Office** tab.
   Changes appear immediately for all students. Stops are kept in server
   memory, so they reset to the original 10 stops if the free server
   restarts — a database is future work for permanent storage.
7. Tab deep-links: `#bus`, `#driver`, `#office`, `#epdi`. Privacy policy at
   `/privacy`.
8. Driver taps **Stop** at the end of the trip; students then see
   "Sharing stopped" with the last known location — stale data is never
   shown as live.

## Run locally

No dependencies — only Node.js is needed.

```bash
node server.js
# open http://localhost:3000
```

> Browser GPS (`geolocation`) needs HTTPS or `localhost`. On a phone, use the
> deployed HTTPS URL, not a plain-HTTP LAN address.

## Driver code

GPS updates require the driver code, sent as the `x-driver-code` header.
Default code is set in `server.js` (override with the `DRIVER_CODE`
environment variable). Give the code only to the bus driver.

## API

| Method | Path         | Body / header                                            | Purpose |
|--------|--------------|----------------------------------------------------------|---------|
| GET    | `/api/state` | —                                                        | Bus, latest ping, tracking (position, next stop, per-stop ETA), crowd |
| POST   | `/api/ping`  | `{lat, lng, speedKmh, kind}` + `x-driver-code` header    | Driver GPS update (401 without correct code) |
| POST   | `/api/crowd` | `{level: "empty"\|"medium"\|"full"}`                     | Student seat-crowd vote |
| POST   | `/api/board` | `{action: "board"\|"alight"}`                            | Passenger count +1 / -1 |
| POST   | `/api/admin/stops` | `{name, afterIndex, lat, lng}` + `x-admin-code`    | Add a stop (401 without code) |
| PUT/DELETE | `/api/admin/stops/:i` | + `x-admin-code`                              | Edit / delete a stop |
| POST   | `/api/admin/stops/:i/move` | `{direction: -1\|1}` + `x-admin-code`       | Reorder a stop |
| POST   | `/api/admin/count/reset` | + `x-admin-code`                               | Reset passenger count to 0 |
| GET    | `/privacy`   | —                                                        | Privacy policy page |

State is kept in memory (resets on restart) — enough for a college project;
swap in a database for production.

## Deploy (live link for driver + students)

GitHub Pages alone **cannot** run this live: Pages only serves static files,
but live GPS needs the Node.js server (`server.js`) to receive the driver's
location and serve it to students. This repo is deployed on Render
(Build: `npm install`, Start: `npm start`, auto-deploy on commit):

https://college-bus-live-gps-tracker.onrender.com/

Share that same link with the driver and all students. Driver: Driver Only
tab → code → Start GPS → Allow. Students: Bus Paaru.

## Tech

- Node.js (built-in `http`, zero npm dependencies)
- Leaflet + OpenStreetMap for the live map, route line and stop markers
- Browser Geolocation API for driver phone GPS
- Route projection + haversine distance for nearest stop and ETA
- Tanglish UI labels (Bus Paaru / Driver Only / Epdi Work Aagum)

## Future work

- Door IR sensor to count boarding/alighting automatically
- More buses and routes
- Road-network routing for even more accurate ETA
- Database storage and trip history
