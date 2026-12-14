const express = require('express');
const { TextDecoder } = require('node:util');
const { hashToken } = require('./auth');
const { FIELDS, DEFAULT_SETTINGS, validateReading, deviceTime, validateSettings,
  settingsFor, presentReading, isQuiet } = require('./device-telemetry');

const READING_COLUMNS = ['id', ...FIELDS, 'received_at', 'observed_at', 'time_basis'].join(',');
const WINDOWS = { '6h': 6, '24h': 24, '7d': 168, all: null };
const PAGE_SIZE = 2000;

function installDeviceTelemetry(app, getPool, getIngestPool = getPool) {
  // Mount before the shared JSON parser. Preserve the exact UTF-8 body and keep
  // failures out of the legacy raw-hook capture, which has a separate contract.
  const ingest = express.Router();
  ingest.post('/', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!/^Bearer [A-Za-z0-9_-]{32,256}$/.test(req.get('authorization') || '')) return res.status(401).end();
    if (!req.is('application/json') || (req.get('content-encoding') || 'identity') !== 'identity') return res.status(400).end();
    req.setTimeout(8000, () => { if (!res.headersSent) res.status(400).end(); req.destroy(); });
    next();
  }, express.raw({ type: 'application/json', limit: 999, inflate: false }), async (req, res) => {
    req.setTimeout(0);
    let rawBody, reading;
    try {
      rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(req.body);
      reading = JSON.parse(rawBody);
      if (validateReading(reading)) return res.status(400).end();
    } catch { return res.status(400).end(); }
    const values = FIELDS.map((field) => reading[field] ?? null);
    const rawIndex = values.push(rawBody);
    const timeIndex = values.push(deviceTime(reading.ts));
    const tokenIndex = values.push(hashToken(req.get('authorization').slice(7)));
    const placeholders = FIELDS.map((_, index) => `$${index + 1}`).join(',');
    try {
      // One atomic statement authenticates, inserts once and records contact.
      // Device row locking also serializes token revocation with in-flight posts.
      const result = await getIngestPool().query({
        text: `WITH authorized AS MATERIALIZED (
          SELECT device_id FROM fluctor_devices WHERE device_id=$1 AND token_hash=$${tokenIndex} FOR UPDATE
        ), stamp AS MATERIALIZED (SELECT clock_timestamp() AS received_at), inserted AS (
          INSERT INTO fluctor_readings (${FIELDS.join(',')}, raw, raw_body, received_at, observed_at, time_basis)
          SELECT ${placeholders}, $${rawIndex}::text::json, $${rawIndex}::text, received_at,
            CASE WHEN abs(extract(epoch FROM ($${timeIndex}::timestamptz-received_at))) <= 300
              THEN $${timeIndex}::timestamptz ELSE received_at END,
            CASE WHEN abs(extract(epoch FROM ($${timeIndex}::timestamptz-received_at))) <= 300
              THEN 'device' ELSE 'server' END
          FROM authorized CROSS JOIN stamp
          ON CONFLICT (device_id,boot_id,seq) DO NOTHING RETURNING id
        ), contact AS (
          UPDATE fluctor_devices SET last_received_at=stamp.received_at
          FROM authorized CROSS JOIN stamp WHERE fluctor_devices.device_id=authorized.device_id
          RETURNING fluctor_devices.device_id
        ) SELECT (SELECT count(*) FROM contact)::int AS authenticated`,
        values, query_timeout: 6000,
      });
      return res.status(result.rows[0].authenticated ? 204 : 401).end();
    } catch {
      // Never log a connection string, token, body or parameterized SQL error.
      console.error('Mk 2 reading persistence failed');
      return res.status(503).end();
    }
  });
  ingest.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(400).end();
  });
  app.use('/api/v1/readings', ingest);

  app.get('/api/v1/devices', async (_req, res) => {
    try {
      const { rows } = await getPool().query(`SELECT d.device_id,d.site_name,d.settings,d.settings_version,
        d.last_received_at,(d.token_hash IS NOT NULL) AS token_active,
        (SELECT row_to_json(latest) FROM (SELECT ${READING_COLUMNS} FROM fluctor_readings r
          WHERE r.device_id=d.device_id ORDER BY id DESC LIMIT 1) latest) AS latest
        FROM fluctor_devices d ORDER BY d.site_name,d.device_id`);
      const now = Date.now();
      res.json({ server_time: new Date(now).toISOString(), devices: rows.map((device) => ({
        device_id: device.device_id, site_name: device.site_name, last_received_at: device.last_received_at,
        token_active: device.token_active, settings: settingsFor(device), quiet: isQuiet(device, now),
        latest: presentReading(device.latest, settingsFor(device)),
      })) });
    } catch { res.status(503).json({ error: 'Device data is temporarily unavailable' }); }
  });

  app.get('/api/v1/devices/:id/readings', async (req, res) => {
    const window = req.query.window || '24h';
    const after = req.query.after || '0';
    const through = req.query.through;
    if (typeof window !== 'string' || !Object.hasOwn(WINDOWS, window) || typeof after !== 'string' || !/^\d{1,18}$/.test(after) ||
        (through !== undefined && (typeof through !== 'string' || !/^\d{1,18}$/.test(through)))) return res.status(400).json({ error: 'Invalid reading window or cursor' });
    let since = null;
    if (req.query.since) {
      since = deviceTime(req.query.since);
      if (!since) return res.status(400).json({ error: 'Invalid start time' });
    } else if (WINDOWS[window] !== null) {
      since = new Date(Date.now() - WINDOWS[window] * 3_600_000).toISOString();
    }
    try {
      const { rows: devices } = await getPool().query(`SELECT settings,settings_version,
        (SELECT coalesce(max(id),0)::text FROM fluctor_readings WHERE device_id=$1) AS through
        FROM fluctor_devices WHERE device_id=$1`, [req.params.id]);
      if (!devices[0]) return res.status(404).json({ error: 'Device not found' });
      const upper = through || devices[0].through;
      const { rows } = await getPool().query(`SELECT ${READING_COLUMNS} FROM fluctor_readings
        WHERE device_id=$1 AND id>$2 AND id<=$3 AND ($4::timestamptz IS NULL OR observed_at >= $4)
        ORDER BY id LIMIT $5`, [req.params.id, after, upper, since, PAGE_SIZE + 1]);
      const hasMore = rows.length > PAGE_SIZE;
      const page = rows.slice(0, PAGE_SIZE);
      const settings = settingsFor(devices[0]);
      res.json({ readings: page.map((row) => presentReading(row, settings)), has_more: hasMore,
        next_after: hasMore ? page[page.length - 1].id : upper, through: upper, since,
        settings_version: settings.version, server_time: new Date().toISOString() });
    } catch { res.status(503).json({ error: 'Reading history is temporarily unavailable' }); }
  });

  app.patch('/api/v1/devices/:id/settings', express.json({ limit: '64kb' }), async (req, res) => {
    // The outer access gate validates server admin keys and browser origins.
    if (!req.user?.is_admin && !(process.env.ADMIN_KEY && !req.user && req.get('x-admin-key') === process.env.ADMIN_KEY)) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    const settings = Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((key) => [key, req.body?.[key]]));
    const error = validateSettings(settings);
    if (error || !Number.isInteger(req.body?.version) || req.body.version < 1) return res.status(400).json({ error: error || 'Settings version required' });
    try {
      const { rows } = await getPool().query(`UPDATE fluctor_devices SET settings=$2,
        settings_version=settings_version+1,updated_at=now() WHERE device_id=$1 AND settings_version=$3
        RETURNING settings,settings_version`, [req.params.id, JSON.stringify(settings), req.body.version]);
      if (!rows[0]) return res.status(409).json({ error: 'Settings changed or device unavailable. Reload before saving.' });
      res.json({ settings: settingsFor(rows[0]) });
    } catch { res.status(503).json({ error: 'Settings could not be saved' }); }
  });
}

module.exports = { installDeviceTelemetry };
