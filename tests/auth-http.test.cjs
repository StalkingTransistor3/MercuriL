const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { installAuth, COOKIE, hashPassword, hashToken } = require('../lib/auth');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const path = require('node:path');

function sessionPool(passwordHash, { insertError, rollbackError } = {}) {
  const account = { username: 'admin', password_hash: passwordHash, disabled: false, access_status: 'approved', is_admin: true };
  const state = { statements: [], insertedSession: null, releases: 0, releaseError: undefined };
  const client = {
    async query(sql, values) {
      state.statements.push(sql);
      if (sql.startsWith('SELECT ')) return { rows: [account] };
      if (sql.startsWith('INSERT INTO app_sessions')) {
        state.insertedSession = values;
        if (insertError) throw insertError;
      }
      if (sql === 'ROLLBACK' && rollbackError) throw rollbackError;
      return { rows: [], rowCount: 1 };
    },
    release(error) { state.releases++; state.releaseError = error; },
  };
  const pool = {
    async query(sql, values) {
      assert.match(sql, /FROM app_users WHERE username=\$1$/);
      assert.deepEqual(values, ['admin']);
      return { rows: [account] };
    },
    async connect() { return client; },
  };
  return { pool, state };
}

async function withLoginServer(pool, run) {
  const app = express();
  app.set('trust proxy', 1);
  installAuth(app, () => pool);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('successful admin sign-in commits a hashed session and sets a secure cookie', async (t) => {
  const password = 'isolated-admin-regression-passphrase';
  const passwordHash = await hashPassword(password);
  for (const route of ['/auth/login', '/auth/admin/login']) {
    await t.test(route, async () => {
      const { pool, state } = sessionPool(passwordHash);
      await withLoginServer(pool, async (base) => {
        const startedAt = Date.now();
        const response = await fetch(base + route, {
          method: 'POST',
          headers: { Origin: base.replace('http:', 'https:'), 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password, next: '/devices' }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ok: true, next: '/devices' });
        const cookie = response.headers.get('set-cookie');
        assert.match(cookie, /^mercuril_session=[a-f0-9]{64};/);
        assert.match(cookie, /Max-Age=43200/);
        assert.match(cookie, /Path=\//);
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /Secure/);
        assert.match(cookie, /SameSite=Lax/);
        const token = cookie.split(';')[0].slice(COOKIE.length + 1);
        assert.equal(state.insertedSession[0], hashToken(token));
        assert.notEqual(state.insertedSession[0], token);
        assert.equal(state.insertedSession[1], 'admin');
        const expiresAt = state.insertedSession[2].getTime();
        const adminLifetime = 12 * 60 * 60 * 1000;
        assert.ok(expiresAt >= startedAt + adminLifetime);
        assert.ok(expiresAt <= Date.now() + adminLifetime);
        assert.equal(state.statements.length, 5);
        assert.equal(state.statements[0], 'BEGIN');
        assert.match(state.statements[1], /FROM app_users WHERE username=\$1 FOR UPDATE$/);
        assert.match(state.statements[2], /^DELETE FROM app_sessions /);
        assert.match(state.statements[3], /^INSERT INTO app_sessions/);
        assert.equal(state.statements[4], 'COMMIT');
        assert.equal(state.releases, 1);
        assert.equal(state.releaseError, undefined);
      });
    });
  }
});

test('session insertion failures roll back, release and log only safe diagnostics', async (t) => {
  const password = 'isolated-failure-regression-passphrase';
  const passwordHash = await hashPassword(password);
  const cases = [
    { name: 'invalid error code is suppressed', code: `invalid code ${password}`, expectedCode: 'UNKNOWN', rollbackFails: false },
    { name: 'non-string error code is suppressed', code: { toString: () => '23505', credential: password }, expectedCode: 'UNKNOWN', rollbackFails: false },
    { name: 'rollback failure preserves the insertion exception', code: '23505', expectedCode: '23505', rollbackFails: true },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (context) => {
      const insertError = new Error(`Database rejected credentials ${password} at postgres://synthetic:private@fixture.invalid/database`);
      insertError.code = scenario.code;
      const rollbackError = new Error('Synthetic rollback failure');
      rollbackError.code = 'ROLLBACK_FAILED';
      const { pool, state } = sessionPool(passwordHash, {
        insertError, rollbackError: scenario.rollbackFails ? rollbackError : null,
      });
      const diagnostics = [];
      context.mock.method(console, 'error', (...args) => { diagnostics.push(args); });
      await withLoginServer(pool, async (base) => {
        const response = await fetch(base + '/auth/admin/login', {
          method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
          body: JSON.stringify({ password, next: '/devices' }),
        });
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { ok: false, error: 'Sign-in is temporarily unavailable. Please try again.' });
        assert.equal(response.headers.get('set-cookie'), null);
        assert.equal(state.statements.length, 5);
        assert.match(state.statements[3], /^INSERT INTO app_sessions/);
        assert.equal(state.statements[4], 'ROLLBACK');
        assert.equal(state.statements.includes('COMMIT'), false);
        assert.equal(state.releases, 1);
        assert.equal(state.releaseError, scenario.rollbackFails ? rollbackError : undefined);
        assert.equal(diagnostics.length, 1);
        const [message, details] = diagnostics[0];
        assert.equal(message, 'Sign-in failed');
        assert.deepEqual(Object.keys(details).sort(), ['code', 'elapsed_ms', 'stage']);
        assert.equal(details.stage, 'session_insert');
        assert.equal(details.code, scenario.expectedCode);
        assert.ok(Number.isFinite(details.elapsed_ms) && details.elapsed_ms >= 0);
        const logged = JSON.stringify(diagnostics);
        assert.equal(logged.includes(password), false);
        assert.equal(logged.includes(passwordHash), false);
        assert.equal(logged.includes('postgres://'), false);
        assert.equal(logged.includes(state.insertedSession[0]), false);
        assert.equal(logged.includes(insertError.message), false);
      });
    });
  }
});

test('browser admin keys do not bypass login, and database outages fail closed', async () => {
  const previous = process.env.ADMIN_KEY;
  process.env.ADMIN_KEY = crypto.randomBytes(20).toString('hex');
  const app = express();
  installAuth(app, () => ({ query: async () => { throw new Error('Database unavailable'); } }));
  app.get('/api/sensors', (_req, res) => res.json({ allowed: true }));
  app.get('/private.html', (_req, res) => res.send('private content'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const headers = { 'x-admin-key': process.env.ADMIN_KEY };
    assert.equal((await fetch(base + '/api/sensors', { headers })).status, 200);
    assert.equal((await fetch(base + '/api/sensors', { headers: { ...headers, 'sec-fetch-site': 'same-origin' } })).status, 401);
    assert.equal((await fetch(base + '/api/sensors', { headers: { ...headers, Origin: base } })).status, 401);
    const cookie = `${COOKIE}=${crypto.randomBytes(32).toString('hex')}`;
    for (const url of ['/api/sensors', '/private.html']) {
      const response = await fetch(base + url, { headers: { Cookie: cookie } });
      assert.equal(response.status, 503);
      assert.equal((await response.text()).includes('private content'), false);
    }
    const missingOrigin = await fetch(base + '/auth/login', { method: 'POST' });
    assert.equal(missingOrigin.status, 403);
    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(login.status, 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = previous;
  }
});

test('the hardware probe authenticates gated readback without logging credentials', async () => {
  const previous = process.env.ADMIN_KEY;
  const deviceToken = crypto.randomBytes(24).toString('hex');
  process.env.ADMIN_KEY = crypto.randomBytes(24).toString('hex');
  const app = express();
  let reports = 0;
  installAuth(app, () => ({ query: async () => { throw new Error('No browser database in probe fixture'); } }));
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.post('/api/ingest', (req, res) => {
    if (req.get('authorization') !== `Bearer ${deviceToken}`) return res.status(401).json({ ok: false });
    reports++; res.json({ ok: true, id: 1 });
  });
  app.get('/api/series', (_req, res) => res.json([{ class: 'OPEN' }]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = (extra) => execFile(process.execPath, [path.join(__dirname, '../hardware/probe.js')], {
    env: { ...process.env, BASE: base, TOKEN: deviceToken, ...extra }, timeout: 10_000,
  });
  try {
    const result = await run();
    assert.match(result.stdout, /PIPELINE GREEN/);
    assert.equal(result.stdout.includes(deviceToken), false);
    assert.equal(result.stdout.includes(process.env.ADMIN_KEY), false);
    assert.equal(reports, 1);
    await assert.rejects(run({ ADMIN_KEY: '' }), (error) => error.code === 1 && /before probing/.test(error.stdout));
    assert.equal(reports, 1);
    const wrong = crypto.randomBytes(20).toString('hex');
    await assert.rejects(run({ TOKEN: wrong }), (error) => error.code === 1 && /rejected the device token/.test(error.stdout) && !error.stdout.includes(wrong));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = previous;
  }
});
