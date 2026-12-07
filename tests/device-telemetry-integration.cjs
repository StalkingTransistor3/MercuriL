const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { hashToken } = require('../lib/auth');
const { DEFAULT_SETTINGS } = require('../lib/device-telemetry');

async function verifyDeviceTelemetry({ db, base, check }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const secondToken = crypto.randomBytes(32).toString('base64url');
  const reading = { device_id: 'fluctor-01', fw: '3.10.0', boot_id: '9c41e07a', seq: 42,
    ts: new Date().toISOString(), uptime_s: 12630, range_mm: 1012, range_raw_mm: 1010,
    dry_datum_mm: 1195, depth_raw_mm: 183, depth_state: 'ok', velocity_board_mps: 0.61,
    velocity_mps: 0.60, velocity_look_deg: 46.2, velocity_state: 'ok', csq: 26,
    reset_reason: 'power_on', radar_ready: true };
  await db.query(`INSERT INTO fluctor_devices(device_id,token_hash,site_name) VALUES
    ('fluctor-01',$1,'ISOLATED TEST crossing'),('fixture-second',$2,'Second test unit'),
    ('fixture-pages',NULL,'Pagination fixture')`, [hashToken(token), hashToken(secondToken)]);
  async function post(body = reading, credential = token, suffix = '', headers = {}) {
    return fetch(base + '/api/v1/readings' + suffix, { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}`, ...headers },
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  }
  async function get(path) {
    const result = await fetch(base + path, { headers: { 'x-admin-key': process.env.ADMIN_KEY } });
    assert.equal(result.status, 200, path);
    return result.json();
  }
  const historyPath = '/api/v1/devices/fluctor-01/readings?window=all';
  await check('Mk 2 stores exact original body and all fields with server receive time', async () => {
    const raw = JSON.stringify({ ...reading, future_health: 'retained' }, null, 1);
    const start = Date.now();
    const result = await post(raw);
    assert.equal(result.status, 204); assert.equal(result.headers.get('location'), null);
    assert.equal(await result.text(), ''); assert.ok(Date.now() - start < 10000);
    const { rows } = await db.query("SELECT * FROM fluctor_readings WHERE device_id='fluctor-01'");
    assert.equal(rows.length, 1); assert.equal(rows[0].raw_body, raw);
    assert.equal(rows[0].raw.future_health, 'retained');
    assert.ok(rows[0].received_at instanceof Date); assert.equal(rows[0].time_basis, 'device');
    assert.equal(rows[0].depth_raw_mm, '183'); assert.equal(rows[0].velocity_mps, 0.6);
    const latest = (await get('/api/v1/devices')).devices.find((device) => device.device_id === 'fluctor-01').latest;
    assert.ok(Math.abs(latest.derived.q_m2s - .09333) < 1e-12);
    assert.equal(latest.derived.dv_m2s, .1098); assert.equal(latest.derived.hazard_class, 'H1');
  });
  await check('Mk 2 simultaneous retries deduplicate and preserve the first received body', async () => {
    const first = (await db.query("SELECT received_at,raw_body FROM fluctor_readings WHERE device_id='fluctor-01'")).rows[0];
    const results = await Promise.all([post(), post(), post(reading, token, '/')]);
    assert.deepEqual(results.map((result) => result.status), [204, 204, 204]);
    const { rows } = await db.query("SELECT received_at,raw_body FROM fluctor_readings WHERE device_id='fluctor-01'");
    assert.equal(rows.length, 1); assert.deepEqual(rows[0], first);
  });
  await check('Mk 2 tokens are scoped and malformed payloads return short 400 responses', async () => {
    assert.equal((await post(reading, crypto.randomBytes(32).toString('base64url'))).status, 401);
    assert.equal((await post({ ...reading, device_id: 'fixture-second' })).status, 401);
    const before = (await db.query('SELECT count(*) FROM raw_hooks')).rows[0].count;
    for (const body of ['not JSON', 'null', '[]', '{}', JSON.stringify({ ...reading, seq: 1.5 }),
      JSON.stringify({ ...reading, extra: 'x'.repeat(1000) }), Buffer.from([123, 0xff, 125])]) {
      const response = await post(body);
      assert.equal(response.status, 400); assert.equal(await response.text(), '');
    }
    assert.equal((await post(reading, token, '', { 'Content-Type': 'text/plain' })).status, 400);
    assert.equal((await db.query('SELECT count(*) FROM raw_hooks')).rows[0].count, before);
    assert.equal((await fetch(base + '/api/v1/devices')).status, 401);
    assert.equal((await fetch(base + historyPath, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
    assert.equal((await fetch(base + '/devices', { redirect: 'manual' })).status, 302);
  });
  await check('Mk 2 nullable fields, invalid device time, signed values and reboot sequence are retained', async () => {
    assert.equal((await post({ ...reading, seq: 44, ts: null, depth_raw_mm: null, velocity_mps: null })).status, 204);
    assert.equal((await post({ ...reading, seq: 45, ts: 'bad clock', velocity_mps: -.6 })).status, 204);
    assert.equal((await post({ ...reading, seq: 46, ts: '2000-01-01T00:00:00Z', velocity_mps: null, velocity_state: 'stale' })).status, 204);
    assert.equal((await post({ ...reading, boot_id: 'aabbccdd', seq: 1, ts: null, uptime_s: 1, reset_reason: 'watchdog' })).status, 204);
    const history = await get(historyPath);
    assert.equal(history.readings.length, 5);
    assert.equal(history.readings[1].derived.depth_m, null);
    assert.equal(history.readings[2].velocity_mps, -.6);
    assert.equal(history.readings[2].derived.hazard_class, 'H1');
    assert.equal(history.readings[3].derived.hazard_lower_bound, 'H1');
    assert.equal(history.readings[3].derived.hazard_class, null);
    for (const row of history.readings.slice(1)) {
      assert.equal(row.time_basis, 'server'); assert.equal(row.observed_at, row.received_at);
    }
  });
  await check('Mk 2 settings recompute stored history and reject concurrent stale edits', async () => {
    const raw = (await db.query("SELECT raw_body FROM fluctor_readings WHERE device_id='fluctor-01' ORDER BY id")).rows;
    const settings = { ...DEFAULT_SETTINGS, crossing_width_m: 10, velocity_index: 1, version: 1 };
    const patch = () => fetch(base + '/api/v1/devices/fluctor-01/settings', {
      method: 'PATCH', headers: { 'x-admin-key': process.env.ADMIN_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(settings),
    });
    assert.equal((await patch()).status, 200); assert.equal((await patch()).status, 409);
    const history = await get(historyPath);
    assert.equal(history.settings_version, 2);
    assert.equal(history.readings[0].derived.q_m2s, .1098);
    assert.ok(Math.abs(history.readings[0].derived.Q_m3s - 1.098) < 1e-12);
    assert.deepEqual((await db.query("SELECT raw_body FROM fluctor_readings WHERE device_id='fluctor-01' ORDER BY id")).rows, raw);
    await db.query("UPDATE fluctor_devices SET settings=$1,settings_version=3 WHERE device_id='fluctor-01'", [JSON.stringify(DEFAULT_SETTINGS)]);
  });
  await check('Mk 2 history paginates without losing rows or admitting newer rows into a snapshot', async () => {
    await db.query(`INSERT INTO fluctor_readings(device_id,fw,boot_id,seq,uptime_s,depth_state,velocity_state,
      reset_reason,radar_ready,received_at,observed_at,time_basis,raw,raw_body)
      SELECT 'fixture-pages','fixture','11111111',n,n,'no_valid_range','stale','power_on',false,
        now(),now(),'server','{}','{}' FROM generate_series(1,2001) n`);
    const page = await get('/api/v1/devices/fixture-pages/readings?window=all');
    assert.equal(page.readings.length, 2000); assert.equal(page.has_more, true);
    const next = await get(`/api/v1/devices/fixture-pages/readings?window=all&after=${page.next_after}&through=${page.through}`);
    assert.equal(next.readings.length, 1); assert.equal(next.has_more, false);
    const empty = await get(`/api/v1/devices/fixture-pages/readings?window=all&after=${next.next_after}`);
    assert.equal(empty.readings.length, 0);
  });
  await check('Mk 2 quiet state and independent token revocation', async () => {
    await db.query("UPDATE fluctor_devices SET last_received_at=now()-interval '16 minutes' WHERE device_id='fluctor-01'");
    const device = (await get('/api/v1/devices')).devices.find((row) => row.device_id === 'fluctor-01');
    assert.equal(device.quiet, true); assert.ok(device.latest.derived.depth_m > 0);
    await db.query("UPDATE fluctor_devices SET token_hash=NULL WHERE device_id='fluctor-01'");
    assert.equal((await post()).status, 401);
    assert.equal((await post({ ...reading, device_id: 'fixture-second' }, secondToken)).status, 204);
    await db.query("UPDATE fluctor_devices SET token_hash=$1 WHERE device_id='fluctor-01'", [hashToken(token)]);
  });
  return { post, reading };
}

async function verifyDeviceBrowser({ browser, base, loginPassword, fixtures }) {
  const page = await browser.newPage({ viewport: { width: 1365, height: 1000 } });
  await page.setExtraHTTPHeaders({ 'X-Forwarded-For': '192.0.2.44' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.clock.install();
  await page.goto(base + '/devices?device=fluctor-01');
  await page.waitForURL('**/login?next=**');
  await page.locator('#username').fill('fixture-user');
  await page.locator('#password').fill(loginPassword);
  await page.locator('#submit').click();
  await page.waitForURL('**/devices?device=fluctor-01');
  await page.waitForFunction(() => document.getElementById('history-count').textContent === '5 readings');
  assert.match(await page.locator('#latest-q').innerText(), /0.0933/);
  assert.match(await page.locator('#latest-dv').innerText(), /0.1098/);
  assert.equal(await page.locator('#latest-hazard').innerText(), 'H1');
  assert.equal(await page.locator('#contact-state').innerText(), 'Quiet');
  assert.equal(await page.locator('#settings-form').isVisible(), false);
  assert.equal(await page.locator('#depth-chart .chart-line').count(), 1);
  assert.equal(await page.locator('#depth-chart .chart-dot').count(), 2);
  assert.match(await page.locator('#sequence-summary').innerText(), /1 skipped sequence numbers/);
  assert.match(await page.locator('#sequence-summary').innerText(), /1 observed boot changes/);
  const denied = await page.evaluate(async () => (await fetch('/api/v1/devices/fluctor-01/settings', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })).status);
  assert.equal(denied, 403);
  await page.screenshot({ path: '/tmp/fluctor-devices-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.runFor(300);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/fluctor-devices-mobile.png', fullPage: true });

  // A real endpoint POST becomes visible on the scheduled poll.
  assert.equal((await fixtures.post({ ...fixtures.reading, boot_id: 'aabbccdd', seq: 2,
    ts: null, depth_raw_mm: 250, velocity_mps: null, velocity_state: 'stale', csq: 99 })).status, 204);
  await page.clock.fastForward(60001);
  await page.waitForFunction(() => document.getElementById('latest-depth').textContent.includes('0.25'));
  assert.equal(await page.locator('#latest-q').innerText(), 'Unavailable');
  assert.equal(await page.locator('#latest-hazard').innerText(), 'At least H1');
  assert.match(await page.locator('#hazard-note').innerText(), /Depth-only lower bound/);
  assert.equal(await page.locator('#contact-state').innerText(), 'Reporting');
  assert.match(await page.locator('#health-values').innerText(), /Unknown \(CSQ 99\)/);
  await page.route('**/api/v1/devices', (route) => route.fulfill({ status: 503, json: { error: 'Fixture outage' } }));
  await page.clock.fastForward(900001);
  await page.waitForFunction(() => document.getElementById('contact-state').textContent === 'Quiet');
  await page.waitForFunction(() => !document.getElementById('request-error').hidden);
  await page.unroute('**/api/v1/devices');
  await page.close();

  const admin = await browser.newPage({ viewport: { width: 1365, height: 1000 } });
  await admin.setExtraHTTPHeaders({ 'X-Forwarded-For': '192.0.2.45' });
  admin.on('pageerror', (error) => errors.push(error.message));
  await admin.goto(base + '/admin/login?next=%2Fdevices%3Fdevice%3Dfluctor-01');
  await admin.locator('#password').fill(loginPassword);
  await admin.locator('#submit').click();
  await admin.waitForURL('**/devices?device=fluctor-01');
  await admin.locator('#settings-form').waitFor({ state: 'visible' });
  await admin.locator('#crossing-width').fill('10');
  await admin.locator('#save-settings').click();
  await admin.waitForFunction(() => document.getElementById('settings-message').textContent === 'Calibration saved and readings recalculated.');
  assert.equal(await admin.locator('#flow-series').inputValue(), 'Q');
  await admin.getByRole('button', { name: 'All', exact: true }).click();
  await admin.waitForFunction(() => document.getElementById('history-count').textContent === '6 readings');
  await admin.locator('#device-select').selectOption('fixture-pages');
  await admin.waitForFunction(() => document.getElementById('history-count').textContent === '2,001 readings');
  assert.equal(await admin.locator('#contact-state').innerText(), 'Awaiting first reading');
  assert.deepEqual(errors, []);
  await admin.close();
}

module.exports = { verifyDeviceTelemetry, verifyDeviceBrowser };
