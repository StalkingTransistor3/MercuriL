# Fluctor Mk 2 telemetry

## Firmware handoff

The endpoint is `https://mercuril-production.up.railway.app/api/v1/readings`, with no trailing slash. Send `POST`, `Content-Type: application/json` and `Authorization: Bearer <device token>`. A committed reading or duplicate receives an empty `204`. Invalid credentials receive `401`, malformed input receives `400`, and persistence failures receive `503`.

The proposed firmware 3.10 field names are accepted without changes. Bodies must contain one UTF-8 JSON object smaller than 1,000 bytes. Nullable fields may be omitted. Additional fields are retained. Firmware should continue to send the signed `velocity_mps`, the validity states, and a new eight-character hexadecimal `boot_id` at every restart.

Railway accepts TLS 1.2 and requires SNI. The host uses an ECDSA certificate, so the modem must support the certificate and negotiated cipher as well as TLS 1.2. Test the complete handshake on the SIM7080G. Plain HTTP currently receives a platform `301` redirect. This fails the brief's plain-HTTP acceptance check, and the application cannot change that edge response. Use the exact HTTPS URL. An alternative ingress configuration is required if rejecting plain HTTP without a redirect remains mandatory. [Railway networking specifications](https://docs.railway.com/networking/public-networking/specs-and-limits)

The existing Railway hostname is used until a permanent custom hostname is selected. Configure the final hostname on the unit before field installation. Deliver the individual device token through a private channel.

## Device administration

Run these commands from the application checkout with its existing `DATABASE_URL`. Creation and rotation write a generated 43-character token to a new mode-0600 file outside the repository. Only its SHA-256 hash is stored in PostgreSQL. Each device can be rotated or revoked independently. Rotation requires updating that unit's stored credential.

```sh
node bin/devices.cjs create fluctor-01 --site "Fluctor Mk 2 bench unit" --out /private/fluctor-01.json
node bin/devices.cjs rotate fluctor-01 --out /private/fluctor-01-rotated.json
node bin/devices.cjs revoke fluctor-01
node bin/devices.cjs list
```

If a database result is uncertain, the CLI retains the private credential file so a committed rotation remains recoverable. Check the result before repeating an administrative operation.

For a separate deployment, set `FLUCTOR_INGEST_URL` to its exact HTTPS ingest URL before provisioning against that deployment's database. The default is the existing Railway endpoint.

## Storage and timing

`fluctor_devices` stores site settings, token hashes and the most recent authenticated contact time. `fluctor_readings` stores every named firmware field, server `received_at`, selected `observed_at`, `time_basis`, the complete JSON body and exact UTF-8 body text. Unknown fields survive in the original body. A database uniqueness constraint on `(device_id, boot_id, seq)` ensures retries retain the first accepted record. Duplicate contact updates the device's last-heard time without modifying the reading.

The device timestamp is used only when it parses as UTC and differs from the server receive time by at most five minutes. Otherwise the graph uses receive time and the original `ts` remains stored. This includes null, malformed and implausible device times.

Authentication, insertion and contact update run in one atomic database statement. The dedicated ingestion pool allows two connections, bounds the connection wait at two seconds and bounds the ingestion query at six seconds. Account and dashboard requests use a separate five-connection pool with a ten-second connection allowance. No flow or hazard computation runs in the ingest request. A lost success response can be retried safely with the same identity tuple.

## Device dashboard

Approved application accounts can open `/devices`. The page polls every minute and shows latest measurements, aligned depth, signed surface velocity and flow charts, signal strength, reboot events and sequence gaps. Views cover six hours, 24 hours, seven days or all retained readings. History is paginated without downsampling. Chart lines break across unavailable values, missing sequences, restarts and intervals longer than 1.5 times the expected reporting interval. Display times use Australia/Sydney.

A device becomes quiet after three expected reporting intervals. The browser updates the silence indicator between polls, and displays refresh failures. A device with no observations is shown as awaiting its first reading.

Admins can update site settings on the page. Concurrent edits are checked against a settings version. Stored raw observations remain intact and all derived history is recalculated using the current settings on retrieval.

## Calculations and geometry

Depth is `max(0, depth_raw_mm / 1000)` when `depth_state` is `ok`. Surface speed is `abs(velocity_mps)` when `velocity_state` is `ok`. Missing values remain unavailable. Depth below the configured dry threshold suppresses flow and hazard. Missing velocity produces a visibly labelled depth-only hazard lower bound and unavailable flow and D×V.

Estimated depth-average velocity is `k × surface speed`, with initial `k = 0.85`. Flow per metre is `q = k × speed × depth` in m²/s. Total flow is `Q = k × speed × area(depth)` in m³/s. Rectangular area uses the configured crossing width. Without a width or surveyed area, q remains available.

An optional surveyed area table uses objects such as `[{"depth_m":0,"area_m2":0},{"depth_m":1,"area_m2":5}]`. Include the zero-depth origin, increasing depths and nondecreasing nonnegative areas. Linear interpolation applies within the surveyed range. Above that range total flow is unavailable and q remains available.

The velocity index is an uncalibrated initial estimate. BoM discusses theoretical surface-to-mean velocity coefficients and site-specific determination. Surface velocity is the default hazard basis requested by the brief. A setting enables estimated depth-average velocity. Local conditions can affect the relation between surface and mean speed. [BoM NI GL100.11–2021](https://www.bom.gov.au/water/standards/documents/NI_GL_100.11-2021.pdf)

Hazard uses the first class satisfying all three inclusive limits on unrounded values. H6 includes every exceedance of the H5 envelope. [AIDR Guideline 7-3, Table 2](https://knowledge.aidr.org.au/media/3518/adr-guideline-7-3.pdf#page=19)

| Class | Maximum D×V, m²/s | Maximum depth, m | Maximum velocity, m/s |
| --- | --- | --- | --- |
| H1 | 0.3 | 0.3 | 2 |
| H2 | 0.6 | 0.5 | 2 |
| H3 | 0.6 | 1.2 | 2 |
| H4 | 1 | 2 | 2 |
| H5 | 4 | 4 | 4 |
| H6 | Any exceedance of H5 | Any exceedance of H5 | Any exceedance of H5 |

The brief's illustrative 183 mm and 0.60 m/s reading gives q = 0.09333 m²/s, D×V = 0.1098 m²/s and H1 with the default settings.

## Verification

`npm test` includes the Mk 2 validation and calculation checks. `npm run test:integration` creates an isolated temporary database schema and verifies storage, duplicates, bad tokens, malformed input, nullable fields, future fields, time fallback, pagination, settings recomputation, independent revocation and quiet detection. Existing authentication and routing regressions run in the same suite.

For a TLS 1.2 bring-up check, load a private token into a curl configuration file with restricted permissions, and put the JSON payload in a separate file. Keep credentials out of command-line arguments, terminal transcripts and the repository.

```sh
curl --config /private/device-curl.conf --tlsv1.2 --tls-max 1.2 \
  --max-redirs 0 --max-time 10 --request POST \
  --header 'Content-Type: application/json' \
  --data-binary @/private/reading.json \
  --include https://mercuril-production.up.railway.app/api/v1/readings
```

The private curl configuration supplies the `Authorization` header. A device HTTP success confirms server receipt. Modem HTTPS compatibility must also be demonstrated on the physical unit.
