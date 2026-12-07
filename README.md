# MercuriL — the map that sees the flood

Live prototype for the MercuriL flood road-safety network (UNSW Peter Farrell Cup 2026).

A Google-Maps-style web app (desktop + mobile) with one switch:

- **Today** — a comparison route on the real road network with sensor avoidance disabled. Government records remain visible; this does not reproduce another navigation app.
- **With MercuriL** — instrument closures and labelled demonstration floods trigger avoidance routing. Satellite latency follows the unit’s configured report cadence.

## What's real vs simulated

| Layer | Status |
|---|---|
| Government closures (grey dots) | **Real** — the federal [Roadworks and Road Closures](https://catalogue.data.infrastructure.gov.au/dataset/harmonised-national-roadworks-and-road-closures) dataset (Dept of Infrastructure, CC-BY 4.0), NSW slice (~103k records), synced daily into Postgres |
| Road network + routing | **Real** — OSM road graph via FOSSGIS Valhalla (`exclude_polygons` for flood avoidance), OSRM fallback |
| Search | **Real** — Photon geocoding, AU-biased |
| Installed device pins / red double-ring closures | **Real instrument reports** — provisioned `device_id`, `deployment=installed`, confirmed location note. Separate `sensor_closures` table and `/api/sensor-closures`; never mixed into government records |
| Bench device pins | **Real hardware, bench only** — labelled display position, no road closure or routing effect; install coordinates remain unconfirmed |
| Brass-outline pins / `bench-*` devices | **Simulated** — `/admin` drives unprovisioned pins; simulated telemetry devices stay labelled. Their floods affect demonstration routing and route warnings say so |
| Telemetry console | Raw device class and measurements, with explicit real/bench/simulated/unverified identity and a separate server-derived closure flag |
| Closure provenance (dot shading, feed counter, About panel figures) | **Real** — computed live from date fields in the same government records |

## Stack

Express + Neon Postgres · MapLibre GL + OpenFreeMap tiles (restyled toward the Google palette in `public/map-style.js`) · no build step, no frontend framework.

## Login and access

The app requires a username and password. `/login` is the entry point; the map,
telemetry, admin/net pages, static app files and read APIs are protected on the
server. Links such as `/?device=mercuril-01` resume after login. Each page has a
Sign out control (on the map, open the About menu). An expired or revoked session
returns the browser to login.

### Sign-up and approval

People register at `/signup` with their email and a password of at least 16
characters. Their account stays **pending**, with no login session, until an
admin approves it. Sign-in with the correct password explains pending, rejected
or disabled status. Duplicate sign-ups never overwrite an account's password.
Email addresses are submitted by applicants; this flow does not send verification
or approval emails. People return to `/login` to check their access and sign in.

The password-only admin sign-in is `/admin/login`. The separate `admin` account
opens `/admin/access`, where pending requests can be approved or rejected, approved
accounts disabled, and rejected/disabled accounts approved again. Decisions record
the reviewing admin and time in `app_access_events`. Stale decisions return a
conflict instead of silently overwriting another review. Reject/disable revokes
the user's existing sessions. Applicants cannot set their own role or approval.

An admin session also opens mission control (`/admin`) and raw reports (`/net`),
including their protected actions, without entering the machine API key. Member
accounts cannot open those pages or the approval API. Admin sessions expire after
12 hours; member sessions after seven days. Existing operator-created accounts
(including the shared team account) remain approved and keep their passwords.

Provision the admin password or recover access from this repository with the
existing `DATABASE_URL`:

```bash
node bin/access.cjs create team --out /private/new-credentials.json
node bin/access.cjs create-admin admin --out /private/admin-credentials.json
node bin/access.cjs list
node bin/access.cjs reset admin --out /private/new-admin-credentials.json
node bin/access.cjs reset team --out /private/replacement-credentials.json
node bin/access.cjs disable team
```

The output directory must already exist. Creation and reset commands generate a random
password into a new file with mode 0600 outside this public repository. They never
print it. `reset` re-enables a disabled account but preserves its approval status;
resetting a pending or rejected applicant does not approve them. The CLI's explicit
`create` command provisions approved operator accounts. Resetting or disabling an
account revokes its existing sessions. The CLI only creates the authentication
tables; it does not seed devices, run ETL or insert telemetry.

Passwords use salted scrypt hashes (N=32768, r=8, p=3). A random 256-bit session
token is stored in an HttpOnly, SameSite=Lax cookie; only its SHA-256 hash is kept
in Postgres. Sessions survive app restarts. HTTPS
cookies are Secure (always in production). Browser writes check the request's
Origin, login and sign-up attempts are limited, and password hashing concurrency is
capped at two. Authentication request bodies never enter the raw telemetry net. Pages and
APIs are private/no-store and cannot be embedded in another site.

There is no switch that silently opens the app if accounts or the database are
missing. Provision an account before deploying the gate. Railway's existing
single trusted reverse proxy and HTTPS endpoint remain the deployment model.
The login rate limits are per process; scaling to multiple replicas should also
move the attempt limiter to a shared store.

### Machine endpoints

These retain their existing contracts and do not require a browser cookie:

- `GET /healthz`: minimal public uptime response for Railway.
- `POST /api/ingest`: existing device-token authentication.
- `POST /api/rock7`: existing optional `ROCK7_SECRET` and device mapping.
- `POST /api/raw`: existing write-only catch-all, retaining unauthenticated
  submissions with provenance. The login gate does not authenticate this feed.
- `POST /api/devices`: existing `x-admin-key` provisioning authentication.

An existing valid `x-admin-key` can also authenticate server-side API requests.
Member login grants viewing access. Browser administration requires the admin
session; machine administration can still use the existing API key. That API key
does not authorize the account approval API, which requires an admin session.
Device tokens do not grant read access. Securing or rotating satellite/device
credentials is separate from this browser gate and must be coordinated with the
hardware to avoid interrupting reports.

Design references: [Express security guidance](https://expressjs.com/en/advanced/best-practice-security/),
[OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
and [session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

```
lib/db.js       schema + pool + demo-sensor seed (closures/sensors/readings/inquiries/etl_runs)
lib/etl.js      ArcGIS -> Postgres sync (boot-if-stale + daily)
lib/routing.js  Valhalla/OSRM proxy, flood buffers, verified avoidance geometry
lib/sensor-state.js ordered projection, closure decisions and provenance
server.js       API: /api/closures /api/closures/stats /api/sensor-closures /api/sensors /api/devices
                     /api/ingest /api/series /api/telemetry/devices /api/rock7
                     /api/route /api/geocode /api/etl/* /api/inquire
public/         the app (index.html) + mission control (admin.html)
                + the telemetry console (telemetry.html)
hardware/       sensor design brief + the device wire contract (INGEST.md)
```

## Hardware ingest

Real units post the v0.5 firmware payload to `POST /api/ingest` with a shared
Bearer token (`DEVICE_TOKEN` env); satellite reports arrive via the Rock7
webhook on `/api/rock7` and land in the same table. `GET /api/series` reads it
back, and `/telemetry` plots it — depth/velocity/d×v against receive time with
the device's class as a coloured band, battery below, reboots marked. See
[`hardware/INGEST.md`](hardware/INGEST.md) for both wire contracts, and
`node hardware/fake-telemetry.js` to drive a full flood cycle without hardware.

Only a fresh, newer positive OPEN (`dry` on the legacy contract), with complete
measurements below all three WRL closure limits, can reopen a closure.
Depth ≥ 0.30 m, speed ≥ 3.0 m/s, or D×V ≥ 0.30 m²/s overrides OPEN. UNCAL, NO_TARGET and low-D×V UNCLASSED
reports hold the closure. Raw telemetry remains append-only. Projection completes
before ingest acknowledges success; failure returns 500 so delivery can retry.
Per-device row locks and observation/decision timestamps handle concurrent and
late reports. An old OPEN cannot erase newer evidence, and a blind report does
not suppress a delayed hazard after the last positive decision.

Missing channels are NULL in the latest sample. Closure-trigger time, report ID,
class, depth, velocity, D×V and the versioned assessment persist in `sensor_closures` until
positive reopening; historical readings and the instrument record remain intact.
The latest sample is never padded with old values presented as current readings.

Provisioning defaults to **bench**. Field provisioning requires
`deployment: "installed"` and a `location_note` describing confirmed coordinates.
Use `report_interval_s` for expected transmission cadence (M2 `dt_s` is sample
spacing, not proof of transmission cadence), and `rock7_imei` for explicit device
mapping. Reprovisioning preserves the existing credential. Installed units cannot
silently become bench units through an omitted field. Device-controlled pins cannot
be flooded, cleared, dragged or deleted by the simulation controls.

`stale` remains true once sample age exceeds 15 minutes. An hourly satellite sample
58 minutes old is presented as awaiting its configured report, with age visible.
A stale flooded unit stays excluded from routes; a stale clear unit is neutral and
reports unknown present conditions. Bench hardware never excludes a public road.

A successful HTTP routing response is checked against every flooded sensor within
120 m before claiming avoidance. If avoidance fails, the baseline keeps its hazard
warning. Cached geometry receives current sensor evidence without extra community
routing calls. The UI shows an explicit warning if a new route request fails.

## The closure-provenance layer

`/api/closures` tags every government record `dated` / `open_ended` /
`abandoned`, derived **from date fields only**, and `/api/closures/stats`
returns the statewide counts shown in the About panel and the map counter.

Do not add a bucket based on the source's `status` column. Its two values
('Open'/'Closed') do not describe whether the road is trafficable — the set
contains 'Closed' records that are single-lane crash reports and 'Open' records
that are scheduled roadworks ending in 2029. It appears to track the source
system's own record lifecycle, it is undocumented in the payload, and a claim
built on it would not survive one informed question. Dates are unambiguous;
build the argument on those.

## WRL road-closure assessment

The public map and telemetry console lead with a closure decision and its reason.
Raw measurements remain available under an evidence disclosure. `/api/sensors`
returns `assessment`: a road-state decision, an assessment of the latest sample,
three limit checks, and the paper citation. The instrument class remains unchanged
in telemetry; server-derived decisions are labelled separately. Existing stored
observations are checked against newly introduced closure limits at boot, without
creating telemetry or reopening roads.

The default is the small-passenger-vehicle envelope: **close at depth ≥ 0.30 m,
water speed ≥ 3.0 m/s, or depth × speed ≥ 0.30 m²/s**. This is a conservative
application of [WRL TR 2017/07, Table 7-2 (p48) and Figure 7-3 (p45)](https://www.unsw.edu.au/content/dam/pdfs/engineering/civil-environmental/water-research-laboratory/publications/WRL-TR2017-07-Vehicle-Stability-Testing-for-Flood-Flows.pdf).
Closure at equality is MercuriL's operating policy. A below-limit sample means
no measured closure trigger; it is not permission to enter floodwater or an
automatic OPEN. Missing/invalid measurements cannot authorize recovery. Device
warnings and existing closures remain authoritative even below these limits.

For example, 0.40 m of still water now closes despite D×V being zero. A sample
with 0.24 m depth and zero velocity is below the screening limits, but a stale
bench reading cannot determine the condition of an installed road. See
[the closure policy](hardware/CLOSURE-POLICY.md) for assumptions, source discrepancy,
recovery rules and audit fields. The paper is a vehicle-stability study; road
integrity, debris and instrument calibration remain separate evidence requirements.

## Verification

`npm test` runs offline decision and display checks. `npm run test:integration`
explicitly creates a temporary schema on the configured Neon database, runs the
real Express handlers and SQL, then drops only that schema. It never writes test
reports to public tables or `mercuril-01`. External routing responses are fixtures,
so these tests verify avoidance requests, route geometry checks and UI behavior;
they do not prove a particular crossing has a viable live detour.

`node tests/integration.cjs --isolated-neon --browser` also checks desktop/mobile
WebGL rendering and admin controls using the droplet’s existing Playwright install.
It covers unauthenticated pages/APIs, login, cookie flags, deep links, session
revocation/expiry, login rate limiting and the complete browser login/logout flow.
`node tests/access.cjs --isolated-neon` verifies the real account CLI in its own
temporary schema, including password resets and private credential-file permissions.
Add `--browser` to verify email sign-up, pending denial, admin approval, member
sign-in, disabling and session revocation through the actual desktop/mobile UI.
Screenshots are saved outside this repository in `/tmp`. `node tests/live-routing.cjs`
checks the real routing service with an in-memory obstacle and no database writes.
The opt-in production check is `node tests/login-live.cjs --credentials
/private/credentials.json --browser`; it only reads the app and creates/revokes its
own login sessions. Add `--admin-credentials /private/admin-credentials.json` to
check the deployed approval console and admin session. It does not approve real
applicants or send test device reports.

## Run

```bash
npm install
cp .env.example .env   # fill DATABASE_URL (Neon pooled connection) + ADMIN_KEY
node server.js         # first boot ingests ~103k NSW records (~40 s)
```

- App: `http://localhost:3000` — pitch scenario: `http://localhost:3000/?scenario=pitch`
- Mission control: `http://localhost:3000/admin` (asks for `ADMIN_KEY`; flood/clear sensors live — the public app reacts within 5 s)

## Deploy (Railway)

Fluctor Mk 2 devices use the authenticated `/devices` dashboard and the separate
`POST /api/v1/readings` ingest contract. Provisioning, settings, storage and modem
transport requirements are documented in [Mk 2 telemetry](hardware/MK2-INGEST.md).

1. Push to `main` — Railway auto-deploys (nixpacks, `npm start`).
2. Variables: `DATABASE_URL` (Neon pooled connection string), `ADMIN_KEY`.
3. `postinstall` vendors MapLibre into `public/vendor/`. Schema auto-creates on boot.
4. Health probe: `GET /healthz`.

## Copy doctrine

Interface copy has no subtitles or taglines and uses no em dashes (Andrew,
15 September 2026). Keep functional labels, status messages and evidence visible.

Site copy stays impersonal and factual. Katya's personal story lives in the
stage pitch only — never on the website (decided 2026-07-06: putting it in
marketing copy cheapens it). Keep her bio to credentials. The About panel's
integrity note (real vs simulated) stays — judges will click this site.

## Compliance guardrails (Peter Farrell Cup rubric — David Burt)

Do not add to the site pre-finals:

- Pricing / "Buy" / "Get started" CTAs
- Revenue framing (ARR, MRR, "customers")
- ABN or company registration details
- Press releases, "launch" language, funding announcements

The current framing — "we're building this, prototype phase, talk to us" — is the ceiling. See `dashboards/data/reports/2026-06-29-pfc-evidence-ladder-v2.md` for the full rubric note.

## Attribution

Road-closure data © Commonwealth of Australia (DITRDCA), CC-BY 4.0 · Map data © OpenStreetMap contributors via OpenFreeMap · Routing by Valhalla (FOSSGIS) / OSRM demo — community services, be gentle.
