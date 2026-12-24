# College Bus Live GPS Tracker — Bus 131

A smart college bus live tracking system with **no GPS hardware to buy** and
**no conductor needed**. A phone inside the bus (driver or student) shares its
browser GPS location; waiting students see the bus live on a map, when it was
last updated, seat crowd status, and a boarding headcount.

**Solo project by Harish** — The Kavery Engineering College, M. Kalipatti,
Mecheri, Salem District, Tamil Nadu 636453.
Project submission: 25/12/2026 (website + report + PPT).

## Route — Bus 131

Karimangalam → Dharmapuri New Bus Stand → Adhiyaman Kottai → Gengalapuram →
Bagalahalli → Palayampudur → Thoppur → Mecheri → M. Kalipatti →
The Kavery Engineering College

## How it works

1. A person inside the bus opens the website, goes to **GPS Share**, taps
   **Start** and allows location permission (Android phone browser GPS).
2. The phone sends its GPS position to the server every few seconds
   (`navigator.geolocation.watchPosition`).
3. Students open **Bus Paaru** and see College Bus 131 live on the map with
   last-updated time and speed. If the signal is weak, the page clearly says
   the location is old — it never shows stale data as live.
4. **Seat crowd without a conductor:** students inside the bus vote
   Empty / Medium / Full (majority of recent votes is shown) and tap
   "Naan eriten / Erangiten" for a boarding headcount.
5. **Office** tab shows bus status and the route stops for the college office.
6. Tapping **Stop** ends sharing and students see "Sharing stopped".

## Run locally

No dependencies — only Node.js is needed.

```bash
node server.js
# open http://localhost:3000
```

> Browser GPS (`geolocation`) needs HTTPS or `localhost`. On a phone, use the
> deployed HTTPS URL below, not a plain-HTTP LAN address.

## API

| Method | Path         | Body                                             | Purpose                    |
|--------|--------------|--------------------------------------------------|----------------------------|
| GET    | `/api/state` | —                                                | Bus, stops, latest GPS ping, crowd, headcount |
| POST   | `/api/ping`  | `{lat, lng, speedKmh, kind: "live"\|"stopped"}` | Driver phone GPS update    |
| POST   | `/api/crowd` | `{level: "empty"\|"medium"\|"full"}`             | Student seat-crowd vote    |
| POST   | `/api/board` | `{action: "boarded"\|"alighted"}`                | Boarding headcount         |

State is kept in memory (resets on restart) — enough for a college project;
swap in a database for production.

## Deploy (live link for driver + students)

GitHub Pages alone **cannot** run this live: Pages only serves static files,
but live GPS needs the Node.js server (`server.js`) to receive the driver's
location and serve it to students. Deploy the server on a free Node host, for
example:

- **Render:** New → Web Service → connect this repo → Build command: *(none)*,
  Start command: `node server.js`.
- **Railway:** New Project → Deploy from GitHub repo → start command
  `node server.js`.

The host gives an HTTPS URL — share that same link with the driver and all
students. Driver taps GPS Share → Start → Allow; students watch Bus Paaru.

## Tech

- Node.js (built-in `http`, zero npm dependencies)
- Leaflet + OpenStreetMap for the live map
- Browser Geolocation API for phone GPS
- Tanglish UI labels (Bus Paaru / GPS Share / Office / Epdi Work Aagum)

## Future work

- Door IR sensor to count boarding/alighting automatically
- More buses and routes
- Stop coordinates recorded from real phone GPS for accurate ETA per stop
- Database storage and trip history
