const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SETTINGS, validateReading, validateSettings, deviceTime, derive, hazardClass, isQuiet } = require('../lib/device-telemetry');
const example = {
  device_id: 'fluctor-01', fw: '3.10.0', boot_id: '9c41e07a', seq: 42,
  ts: '2026-12-07T01:15:00Z', uptime_s: 12630, range_mm: 1012, range_raw_mm: 1010,
  dry_datum_mm: 1195, depth_raw_mm: 183, depth_state: 'ok', velocity_board_mps: 0.61,
  velocity_mps: 0.60, velocity_look_deg: 46.2, velocity_state: 'ok', csq: 26,
  reset_reason: 'power_on', radar_ready: true,
};

test('Mk 2 proposal, missing nullable fields and future fields are accepted', () => {
  assert.equal(validateReading(example), null);
  assert.equal(validateReading({ ...example, ts: null, depth_raw_mm: null, velocity_mps: null, future: { value: 1 } }), null);
  const minimal = { ...example };
  for (const name of ['ts', 'range_mm', 'range_raw_mm', 'dry_datum_mm', 'depth_raw_mm', 'velocity_board_mps', 'velocity_mps', 'velocity_look_deg', 'csq']) delete minimal[name];
  assert.equal(validateReading(minimal), null);
  for (const patch of [{ seq: 0 }, { seq: 1.5 }, { radar_ready: 'true' }, { boot_id: 'invalid' },
    { depth_state: 'unknown' }, { velocity_state: 'unknown' }, { range_mm: 249 }, { range_mm: 3501 },
    { csq: 32 }, { velocity_mps: Infinity }, { uptime_s: -1 }, { depth_raw_mm: '183' }]) {
    assert.ok(validateReading({ ...example, ...patch }), JSON.stringify(patch));
  }
  assert.equal(validateReading({ ...example, depth_raw_mm: -3, csq: 99, range_mm: 250 }), null);
});

test('Device time accepts UTC and falls back for malformed or impossible times', () => {
  assert.equal(deviceTime(example.ts), '2026-12-07T01:15:00.000Z');
  for (const input of [null, '', 'bad time', '2026-02-30T00:00:00Z', '2026-12-07T12:00:00+11:00']) assert.equal(deviceTime(input), null);
});

test('Example flow, hazard, signed velocity, geometry and settings recomputation', () => {
  const value = derive(example, DEFAULT_SETTINGS);
  assert.ok(Math.abs(value.q_m2s - 0.09333) < 1e-12);
  assert.equal(value.dv_m2s, 0.1098);
  assert.equal(value.hazard_class, 'H1');
  assert.equal(value.Q_m3s, null);
  const reversed = derive({ ...example, velocity_mps: -0.6 }, { ...DEFAULT_SETTINGS, crossing_width_m: 10 });
  assert.equal(reversed.q_m2s, value.q_m2s);
  assert.ok(Math.abs(reversed.Q_m3s - 0.9333) < 1e-12);
  const surveyed = derive(example, { ...DEFAULT_SETTINGS, crossing_width_m: 10,
    depth_area_table: [{ depth_m: 0, area_m2: 0 }, { depth_m: 1, area_m2: 5 }] });
  assert.ok(Math.abs(surveyed.Q_m3s - 0.46665) < 1e-12);
  const beyond = derive({ ...example, depth_raw_mm: 2000 }, { ...DEFAULT_SETTINGS,
    depth_area_table: [{ depth_m: 0, area_m2: 0 }, { depth_m: 1, area_m2: 5 }] });
  assert.equal(beyond.Q_m3s, null);
  assert.ok(beyond.q_m2s > 0);
  assert.equal(derive(example, { ...DEFAULT_SETTINGS, velocity_index: 1 }).q_m2s, 0.1098);
  const overflow = derive({ ...example, velocity_mps: 2 }, { ...DEFAULT_SETTINGS, velocity_index: 1e308, hazard_velocity_basis: 'depth-averaged' });
  assert.equal(overflow.q_m2s, null); assert.equal(overflow.hazard_class, null);
  assert.match(overflow.flow_reason, /calculation range/);
});

test('Nulls, invalid states and dry readings never invent measured zero velocity', () => {
  for (const reading of [{ ...example, depth_raw_mm: null }, { ...example, depth_state: 'stale_range' }]) {
    const value = derive(reading, DEFAULT_SETTINGS);
    assert.equal(value.depth_m, null); assert.equal(value.hazard_class, null); assert.equal(value.q_m2s, null);
  }
  for (const reading of [{ ...example, velocity_mps: null }, { ...example, velocity_state: 'stale' }]) {
    const value = derive(reading, DEFAULT_SETTINGS);
    assert.equal(value.hazard_class, null); assert.equal(value.hazard_lower_bound, 'H1');
    assert.equal(value.q_m2s, null); assert.equal(value.dv_m2s, null);
  }
  for (const depth_raw_mm of [-3, 0, 19]) {
    const value = derive({ ...example, depth_raw_mm }, DEFAULT_SETTINGS);
    assert.equal(value.dry, true); assert.equal(value.q_m2s, null); assert.equal(value.hazard_class, null);
  }
  assert.equal(derive({ ...example, depth_raw_mm: 20 }, DEFAULT_SETTINGS).dry, false);
  assert.equal(derive({ ...example, depth_raw_mm: 1001 }, { ...DEFAULT_SETTINGS, dry_threshold_mm: 1001 }).dry, false);
  assert.equal(derive({ ...example, velocity_mps: 0 }, DEFAULT_SETTINGS).q_m2s, 0);
});

test('All AIDR caps are inclusive and H6 catches depth or speed excess alone', () => {
  for (const [depth, velocity, expected] of [
    [.3, 1, 'H1'], [.2, 1.5, 'H1'], [.4, 1.5, 'H2'], [.4, 1.500000001, 'H4'],
    [.3, 1.000001, 'H2'], [.15, 2, 'H1'], [.15, 2.000001, 'H5'],
    [.5, 1.2, 'H2'], [.500001, 1, 'H3'], [1.2, .5, 'H3'], [1.200001, .5, 'H4'],
    [2, .5, 'H4'], [2.000001, .5, 'H5'], [4, 1, 'H5'], [4.000001, 0, 'H6'],
    [1, 4, 'H5'], [.1, 4.000001, 'H6'], [2, 2.000001, 'H6'],
  ]) assert.equal(hazardClass(depth, velocity), expected, `${depth}m ${velocity}m/s`);
  const surface = derive({ ...example, depth_raw_mm: 300, velocity_mps: 1.1 }, DEFAULT_SETTINGS);
  const mean = derive({ ...example, depth_raw_mm: 300, velocity_mps: 1.1 }, { ...DEFAULT_SETTINGS, hazard_velocity_basis: 'depth-averaged' });
  assert.equal(surface.hazard_class, 'H2'); assert.equal(mean.hazard_class, 'H1');
});

test('Settings and three-interval silence boundary', () => {
  assert.equal(validateSettings(DEFAULT_SETTINGS), null);
  assert.ok(validateSettings({ ...DEFAULT_SETTINGS, velocity_index: 0 }));
  assert.ok(validateSettings({ ...DEFAULT_SETTINGS, expected_interval_min: 61 }));
  assert.ok(validateSettings({ ...DEFAULT_SETTINGS, depth_area_table: [{ depth_m: 1, area_m2: 2 }, { depth_m: 0, area_m2: 0 }] }));
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, velocity_index: 1.4 }), null);
  const now = Date.now();
  assert.equal(isQuiet({ settings: {}, last_received_at: new Date(now - 899999) }, now), false);
  assert.equal(isQuiet({ settings: {}, last_received_at: new Date(now - 900000) }, now), true);
  assert.equal(isQuiet({ settings: {}, last_received_at: null }, now), true);
});

module.exports = { example };

test('Charts break on nulls, sequence gaps, reboots and missed intervals', () => {
  const charts = require('../public/device-charts');
  const start = Date.now();
  const row = (seq, minutes, extra = {}) => ({ ...example, id: String(seq), seq,
    observed_at: new Date(start + minutes * 60000).toISOString(), ...extra });
  const rows = [row(1, 0), row(2, 5), row(4, 10), row(5, 15, { depth_raw_mm: null }),
    row(6, 20), row(7, 35), row(1, 40, { boot_id: 'aabbccdd' })];
  assert.deepEqual(charts.segments(rows, charts.depthValue, 300000).map((part) => part.length), [2, 1, 1, 1, 1]);
  assert.equal(charts.velocityValue({ ...example, velocity_mps: null }), null);
  assert.equal(charts.velocityValue({ ...example, velocity_mps: -0.6 }), -0.6);
  assert.equal(charts.compareIds('9007199254740993', '9007199254740992'), 1);
});

test('An ingestion persistence failure returns a short 503 without computing derived values', async () => {
  const express = require('express');
  const { installDeviceTelemetry } = require('../lib/device-telemetry-http');
  const app = express();
  let queries = 0;
  let interactiveQueries = 0;
  installDeviceTelemetry(app, () => ({ query: async () => {
    interactiveQueries++;
    return { rows: [] };
  } }), () => ({ query: async (query) => {
    queries++;
    assert.equal(query.query_timeout, 6000);
    throw new Error('Simulated persistence outage');
  } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/readings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'a'.repeat(43)}` },
      body: JSON.stringify(example),
    });
    assert.equal(response.status, 503);
    assert.equal(await response.text(), '');
    assert.equal(queries, 1);
    assert.equal(interactiveQueries, 0);
    const devices = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/devices`);
    assert.equal(devices.status, 200);
    assert.equal(interactiveQueries, 1);
    assert.equal(queries, 1);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
