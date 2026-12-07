// Mk 2 raw observations and site calculations. Ingestion never calls derive().
const FIELDS = [
  'device_id', 'fw', 'boot_id', 'seq', 'ts', 'uptime_s', 'range_mm',
  'range_raw_mm', 'dry_datum_mm', 'depth_raw_mm', 'depth_state',
  'velocity_board_mps', 'velocity_mps', 'velocity_look_deg', 'velocity_state',
  'csq', 'reset_reason', 'radar_ready',
];
const DEPTH_STATES = new Set(['ok', 'radar_not_ready', 'no_valid_range', 'stale_range', 'needs_datum', 'waiting_for_depth']);
const VELOCITY_STATES = new Set(['ok', 'stale', 'no_geometry', 'needs_range', 'outside_window']);
const DEFAULT_SETTINGS = Object.freeze({
  velocity_index: 0.85, crossing_width_m: null, depth_area_table: null,
  dry_threshold_mm: 20, hazard_velocity_basis: 'surface', expected_interval_min: 5,
});
const TELEMETRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS fluctor_devices (
  device_id text PRIMARY KEY,
  token_hash text UNIQUE,
  site_name text NOT NULL,
  settings jsonb NOT NULL DEFAULT '${JSON.stringify(DEFAULT_SETTINGS)}'::jsonb,
  settings_version integer NOT NULL DEFAULT 1,
  last_received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS fluctor_readings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id text NOT NULL REFERENCES fluctor_devices(device_id),
  fw text NOT NULL,
  boot_id text NOT NULL,
  seq bigint NOT NULL,
  ts text,
  uptime_s bigint NOT NULL,
  range_mm bigint,
  range_raw_mm bigint,
  dry_datum_mm bigint,
  depth_raw_mm bigint,
  depth_state text NOT NULL,
  velocity_board_mps double precision,
  velocity_mps double precision,
  velocity_look_deg double precision,
  velocity_state text NOT NULL,
  csq integer,
  reset_reason text NOT NULL,
  radar_ready boolean NOT NULL,
  received_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  time_basis text NOT NULL CHECK (time_basis IN ('device','server')),
  raw json NOT NULL,
  raw_body text NOT NULL,
  UNIQUE (device_id, boot_id, seq)
);
CREATE INDEX IF NOT EXISTS fluctor_readings_device_id_idx ON fluctor_readings(device_id, id DESC);
CREATE INDEX IF NOT EXISTS fluctor_readings_device_time_idx ON fluctor_readings(device_id, observed_at);
`;

function validDeviceId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

function validateReading(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Expected one JSON object';
  for (const field of FIELDS) {
    if (typeof body[field] === 'string' && /[\u0000\uD800-\uDFFF]/u.test(body[field])) return `Invalid ${field}`;
  }
  if (!validDeviceId(body.device_id)) return 'Invalid device_id';
  for (const field of ['fw', 'reset_reason']) {
    if (typeof body[field] !== 'string' || !body[field].trim() || body[field].length > 128) return `Invalid ${field}`;
  }
  if (typeof body.boot_id !== 'string' || !/^[a-fA-F0-9]{8}$/.test(body.boot_id)) return 'Invalid boot_id';
  if (!Number.isSafeInteger(body.seq) || body.seq < 1) return 'Invalid seq';
  if (!Number.isSafeInteger(body.uptime_s) || body.uptime_s < 0) return 'Invalid uptime_s';
  if (!DEPTH_STATES.has(body.depth_state)) return 'Invalid depth_state';
  if (!VELOCITY_STATES.has(body.velocity_state)) return 'Invalid velocity_state';
  if (typeof body.radar_ready !== 'boolean') return 'Invalid radar_ready';
  if (body.ts != null && typeof body.ts !== 'string') return 'Invalid ts';
  for (const field of ['range_mm', 'range_raw_mm', 'dry_datum_mm', 'depth_raw_mm', 'csq']) {
    if (body[field] != null && !Number.isSafeInteger(body[field])) return `Invalid ${field}`;
  }
  if (body.range_mm != null && (body.range_mm < 250 || body.range_mm > 3500)) return 'Invalid range_mm';
  if (body.csq != null && body.csq !== 99 && (body.csq < 0 || body.csq > 31)) return 'Invalid csq';
  for (const field of ['velocity_board_mps', 'velocity_mps', 'velocity_look_deg']) {
    if (body[field] != null && (typeof body[field] !== 'number' || !Number.isFinite(body[field]))) return `Invalid ${field}`;
  }
  return null;
}

function deviceTime(ts) {
  if (typeof ts !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/.test(ts)) return null;
  const time = new Date(ts);
  if (!Number.isFinite(time.getTime()) || time.getUTCFullYear() < 1) return null;
  // Date.parse normalizes impossible dates such as February 30.
  if (time.toISOString().slice(0, 19) !== ts.slice(0, 19)) return null;
  return time.toISOString();
}

function validateSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'Invalid settings';
  if (!Number.isFinite(settings.velocity_index) || settings.velocity_index <= 0) return 'Velocity index must be positive';
  if (settings.crossing_width_m !== null && (!Number.isFinite(settings.crossing_width_m) || settings.crossing_width_m <= 0)) return 'Crossing width must be positive or empty';
  if (!Number.isFinite(settings.dry_threshold_mm) || settings.dry_threshold_mm < 0) return 'Dry threshold must be zero or greater';
  if (!['surface', 'depth-averaged'].includes(settings.hazard_velocity_basis)) return 'Invalid hazard velocity basis';
  if (!Number.isInteger(settings.expected_interval_min) || settings.expected_interval_min < 1 || settings.expected_interval_min > 60) return 'Expected interval must be 1 to 60 whole minutes';
  const table = settings.depth_area_table;
  if (table !== null) {
    if (!Array.isArray(table) || table.length < 2 || table.length > 1000) return 'Provide 2 to 1000 depth-area points';
    let previousDepth = -1, previousArea = -1;
    for (const point of table) {
      if (!point || !Number.isFinite(point.depth_m) || !Number.isFinite(point.area_m2) ||
          point.depth_m < 0 || point.area_m2 < 0 || point.depth_m <= previousDepth || point.area_m2 < previousArea) {
        return 'Survey depths must increase and areas must be nondecreasing, with nonnegative finite values';
      }
      previousDepth = point.depth_m;
      previousArea = point.area_m2;
    }
    if (table[0].depth_m !== 0 || table[0].area_m2 !== 0) return 'Start the survey table at depth 0 and area 0';
  }
  return null;
}

// AIDR 2017 Guideline 7-3 Table 2. Compare unrounded values, all caps inclusive.
const HAZARDS = [
  { depth: 0.3, velocity: 2, product: 0.3 },
  { depth: 0.5, velocity: 2, product: 0.6 },
  { depth: 1.2, velocity: 2, product: 0.6 },
  { depth: 2, velocity: 2, product: 1 },
  { depth: 4, velocity: 4, product: 4 },
];
function hazardClass(depth, velocity) {
  // Permit only floating-point representation error at inclusive boundaries,
  // e.g. 0.4 * 1.5 produces 0.6000000000000001. No display rounding is used.
  const within = (value, limit) => value <= limit || value - limit <= Number.EPSILON * limit * 2;
  const index = HAZARDS.findIndex((limit) => within(depth, limit.depth) && within(velocity, limit.velocity) && within(depth * velocity, limit.product));
  return `H${index < 0 ? 6 : index + 1}`;
}

function wettedArea(depth, settings) {
  const table = settings.depth_area_table;
  if (!table) return settings.crossing_width_m === null ? null : settings.crossing_width_m * depth;
  if (depth > table[table.length - 1].depth_m) return null;
  const upper = table.findIndex((point) => point.depth_m >= depth);
  if (upper === 0) return table[0].area_m2;
  const a = table[upper - 1], b = table[upper];
  return a.area_m2 + (b.area_m2 - a.area_m2) * (depth - a.depth_m) / (b.depth_m - a.depth_m);
}

function derive(reading, settings) {
  const result = { depth_m: null, surface_speed_mps: null, mean_velocity_mps: null,
    q_m2s: null, Q_m3s: null, dv_m2s: null, hazard_class: null, hazard_lower_bound: null,
    dry: false, flow_reason: 'Depth unavailable' };
  if (reading.depth_state !== 'ok' || reading.depth_raw_mm == null) return result;
  const depth = Math.max(0, Number(reading.depth_raw_mm) / 1000);
  result.depth_m = depth;
  if (Math.max(0, Number(reading.depth_raw_mm)) < settings.dry_threshold_mm) {
    result.dry = true;
    result.flow_reason = 'Below dry threshold';
    return result;
  }
  if (reading.velocity_state !== 'ok' || reading.velocity_mps == null) {
    const index = HAZARDS.findIndex((limit) => depth <= limit.depth);
    result.hazard_lower_bound = `H${index < 0 ? 6 : index + 1}`;
    result.flow_reason = 'Velocity unavailable';
    return result;
  }
  const speed = Math.abs(reading.velocity_mps);
  const mean = settings.velocity_index * speed;
  const hazardVelocity = settings.hazard_velocity_basis === 'surface' ? speed : mean;
  const area = wettedArea(depth, settings);
  const unitFlow = mean * depth;
  const totalFlow = area === null ? null : mean * area;
  const product = depth * hazardVelocity;
  if (![mean, unitFlow, product].every(Number.isFinite) || (totalFlow !== null && !Number.isFinite(totalFlow))) {
    return { ...result, surface_speed_mps: speed, flow_reason: 'Calibration or measurement exceeds calculation range' };
  }
  return { ...result, surface_speed_mps: speed, mean_velocity_mps: mean,
    q_m2s: unitFlow, Q_m3s: totalFlow,
    dv_m2s: product, hazard_class: hazardClass(depth, hazardVelocity),
    flow_reason: area === null ? (settings.depth_area_table ? 'Depth exceeds surveyed geometry' : 'Crossing width required for total flow') : null };
}

function settingsFor(device) {
  return { ...DEFAULT_SETTINGS, ...device.settings, version: device.settings_version };
}

function presentReading(row, settings) {
  if (!row) return null;
  const reading = { ...row };
  delete reading.raw;
  delete reading.raw_body;
  for (const name of ['seq', 'uptime_s', 'range_mm', 'range_raw_mm', 'dry_datum_mm', 'depth_raw_mm']) {
    if (reading[name] !== null) reading[name] = Number(reading[name]);
  }
  reading.derived = derive(reading, settings);
  return reading;
}

function isQuiet(device, now = Date.now()) {
  return !device.last_received_at || now - new Date(device.last_received_at).getTime() >= settingsFor(device).expected_interval_min * 180_000;
}

module.exports = { TELEMETRY_SCHEMA, FIELDS, DEFAULT_SETTINGS, validDeviceId, validateReading,
  deviceTime, validateSettings, derive, hazardClass, settingsFor, presentReading, isQuiet };
