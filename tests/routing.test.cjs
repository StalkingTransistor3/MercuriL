const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../lib/routing');

const FROM = [153.047, -28.86];
const TO = [153.43, -29.112];
// Current Northern Rivers demonstration coordinates (read-only live capture). These tests use mocked
// road geometry and never mutate a sensor or call a community routing service.
const PITCH_SENSORS = [
  { id: 1, lon: 152.575, lat: -28.885 },
  { id: 2, lon: 152.99, lat: -28.62 },
  { id: 3, lon: 153.285, lat: -28.995 },
  { id: 4, lon: 153.34, lat: -29.07 },
  { id: 5, lon: 153.16197, lat: -28.93154 },
  { id: 6, lon: 153.277, lat: -28.814 },
].map((s) => ({ ...s, simulated: true, provenance: 'simulated' }));
const BUNGAWALBIN = PITCH_SENSORS.find((s) => s.id === 5);
const WOODBURN = PITCH_SENSORS.find((s) => s.id === 4);
const BASELINE = [FROM, [BUNGAWALBIN.lon, BUNGAWALBIN.lat], TO];
const DETOUR = [FROM, [153.047, -29.25], [153.43, -29.25], TO];

function polyline6(coords) {
  let out = '', previous = [0, 0];
  for (const [lon, lat] of coords) {
    for (const [i, value] of [lat, lon].entries()) {
      const current = Math.round(value * 1e6), delta = current - previous[i];
      previous[i] = current;
      let n = delta < 0 ? ~(delta << 1) : delta << 1;
      while (n >= 32) { out += String.fromCharCode((32 | (n & 31)) + 63); n >>>= 5; }
      out += String.fromCharCode(n + 63);
    }
  }
  return out;
}

function valhalla(coords, { length = 60, time = 3600 } = {}) {
  return Response.json({ trip: { summary: { length, time }, legs: [{ shape: polyline6(coords) }] } });
}

function osrm(coords) {
  return Response.json({ code: 'Ok', routes: [{ geometry: { type: 'LineString', coordinates: coords }, distance: 60000, duration: 3600 }] });
}

const isExclusion = (body) => !!(body?.exclude_polygons?.length || body?.exclude_locations?.length);

function harness(respond, now = () => 1_000_000) {
  const requests = [];
  const router = createRouter({
    now,
    wait: async () => {},
    fetch: async (url, options = {}) => {
      const request = { url: String(url), body: options.body ? JSON.parse(options.body) : null };
      requests.push(request);
      return respond(request, requests);
    },
  });
  return { route: router.route, requests };
}

function unavailable(result) {
  assert.equal(result.avoidanceUnavailable, true);
  assert.deepEqual(result.avoided, []);
  assert.deepEqual(result.coords, BASELINE);
  assert.deepEqual(result.hazards.map((s) => s.id), [5]);
}

test('six pitch floods exclude only the one intersecting the baseline', async () => {
  const h = harness(({ body }) => {
    // Reproduce the public provider's polygon budget failure if all six
    // irrelevant sites are sent in the first avoidance request.
    if (body.exclude_polygons?.length > 4) return Response.json({ error_code: 167 }, { status: 400 });
    return valhalla(isExclusion(body) ? DETOUR : BASELINE);
  });
  const result = await h.route(FROM, TO, 'mercuril', PITCH_SENSORS);
  const avoiding = h.requests.filter((r) => isExclusion(r.body));
  assert.equal(avoiding.length, 1);
  assert.equal(avoiding[0].body.exclude_polygons.length, 1);
  assert.deepEqual(result.avoided.map((s) => s.id), [5]);
  assert.ok(!result.avoidanceUnavailable);
  assert.deepEqual(result.coords, DETOUR);
  assert.deepEqual(result.baseline.coords, BASELINE);
});

test('candidate crossing another flooded site expands exclusions before acceptance', async () => {
  const firstCandidate = [FROM, [153.047, -29.2], [WOODBURN.lon, WOODBURN.lat], TO];
  let attempts = 0;
  const h = harness(({ body }) => {
    if (!isExclusion(body)) return valhalla(BASELINE);
    attempts++;
    return valhalla(attempts === 1 ? firstCandidate : DETOUR);
  });
  const result = await h.route(FROM, TO, 'mercuril', [BUNGAWALBIN, WOODBURN]);
  assert.equal(attempts, 2);
  assert.deepEqual(h.requests.filter((r) => isExclusion(r.body)).map((r) => r.body.exclude_polygons.length), [1, 2]);
  assert.deepEqual(result.coords, DETOUR);
  assert.ok(!result.avoidanceUnavailable);
});

test('more than four intersecting floods use point exclusions', async () => {
  const sensors = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85].map((f, i) => ({
    id: `many-${i}`, lon: FROM[0] + (TO[0] - FROM[0]) * f,
    lat: FROM[1] + (TO[1] - FROM[1]) * f, simulated: true,
  }));
  const h = harness(({ body }) => valhalla(isExclusion(body) ? DETOUR : [FROM, TO]));
  const result = await h.route(FROM, TO, 'mercuril', sensors);
  const avoiding = h.requests.filter((r) => isExclusion(r.body));
  assert.equal(avoiding.length, 1);
  assert.equal(avoiding[0].body.exclude_locations.length, 6);
  assert.ok(!avoiding[0].body.exclude_polygons?.length);
  assert.equal(result.avoided.length, 6);
  assert.deepEqual(result.coords, DETOUR);
});

test('polygon budget rejection falls back to points and still verifies the result', async () => {
  const h = harness(({ body }) => {
    if (body.exclude_polygons?.length) return Response.json({ error_code: 167 }, { status: 400 });
    return valhalla(body.exclude_locations?.length ? DETOUR : BASELINE);
  });
  const result = await h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]);
  assert.ok(h.requests.some((r) => r.body.exclude_polygons?.length));
  assert.ok(h.requests.some((r) => r.body.exclude_locations?.length));
  assert.deepEqual(result.coords, DETOUR);
  assert.ok(!result.avoidanceUnavailable);
});

test('ignored polygons can recover through verified point exclusions', async () => {
  const h = harness(({ body }) => valhalla(body.exclude_locations?.length ? DETOUR : BASELINE));
  const result = await h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]);
  assert.ok(h.requests.some((r) => r.body.exclude_polygons?.length));
  assert.ok(h.requests.some((r) => r.body.exclude_locations?.length));
  assert.deepEqual(result.coords, DETOUR);
  assert.ok(!result.avoidanceUnavailable);
});

test('unchanged geometry never claims avoidance and attempts are bounded', async () => {
  const h = harness(() => valhalla(BASELINE));
  unavailable(await h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]));
  const attempts = h.requests.filter((r) => isExclusion(r.body));
  assert.ok(attempts.length > 0 && attempts.length <= 4);
});

test('empty, truncated, remote and invalid-summary detours cannot pass as clear', async (t) => {
  const invalid = {
    empty: () => valhalla([]),
    'single point': () => valhalla([FROM]),
    'truncated polyline': () => Response.json({ trip: { summary: { length: 10, time: 600 }, legs: [{ shape: '~' }] } }),
    'wrong endpoints': () => valhalla([[151.2, -33.8], [151.3, -33.9]]),
    'missing length': () => valhalla(DETOUR, { length: null }),
    'missing time': () => valhalla(DETOUR, { time: null }),
    'string time': () => valhalla(DETOUR, { time: '' }),
    'negative time': () => valhalla(DETOUR, { time: -1 }),
  };
  for (const [name, response] of Object.entries(invalid)) {
    await t.test(name, async () => {
      const h = harness(({ body }) => isExclusion(body) ? response() : valhalla(BASELINE));
      unavailable(await h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]));
      assert.ok(h.requests.filter((r) => isExclusion(r.body)).length <= 4);
    });
  }
});

test('Today and MercuriL share their baseline, including concurrent requests', async () => {
  const h = harness(({ body }) => valhalla(isExclusion(body) ? DETOUR : BASELINE));
  const [today, first, duplicate] = await Promise.all([
    h.route(FROM, TO, 'today', [BUNGAWALBIN]),
    h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]),
    h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]),
  ]);
  assert.equal(h.requests.filter((r) => !isExclusion(r.body)).length, 1);
  assert.equal(h.requests.filter((r) => isExclusion(r.body)).length, 1);
  assert.deepEqual(first.coords, DETOUR);
  assert.deepEqual(duplicate.coords, first.coords);
  assert.deepEqual(first.baseline.coords, today.coords);
});

test('cached routes refresh evidence and hazard changes reuse the baseline', async () => {
  const h = harness(({ body }) => valhalla(isExclusion(body) ? DETOUR : BASELINE));
  await h.route(FROM, TO, 'today', [{ ...BUNGAWALBIN, depth_m: 0.4 }]);
  await h.route(FROM, TO, 'mercuril', [{ ...BUNGAWALBIN, depth_m: 0.4 }]);
  const count = h.requests.length;
  const blind = { ...BUNGAWALBIN, depth_m: null, name: 'Latest evidence', closure: { telemetry_id: 99 } };
  const today = await h.route(FROM, TO, 'today', [blind]);
  const merc = await h.route(FROM, TO, 'mercuril', [blind]);
  assert.equal(h.requests.length, count);
  assert.equal(today.hazards[0].depth_m, null);
  assert.equal(merc.avoided[0].name, 'Latest evidence');
  assert.equal(merc.avoided[0].closure.telemetry_id, 99);
  const reopened = await h.route(FROM, TO, 'mercuril', []);
  assert.deepEqual(reopened.coords, BASELINE);
  assert.deepEqual(reopened.avoided, []);
  assert.equal(h.requests.length, count);
});

test('cached baseline expires', async () => {
  let time = 1_000_000;
  const h = harness(({ body }) => valhalla(isExclusion(body) ? DETOUR : BASELINE), () => time);
  await h.route(FROM, TO, 'today', []);
  time += 301_000;
  await h.route(FROM, TO, 'today', []);
  assert.equal(h.requests.length, 2);
});

test('transport failure may use OSRM baseline but never fabricates a detour', async () => {
  const h = harness(({ url }) => {
    if (url.includes('router.project-osrm.org')) return osrm(BASELINE);
    throw new Error('fixture transport failure');
  });
  const result = await h.route(FROM, TO, 'mercuril', [BUNGAWALBIN]);
  unavailable(result);
  assert.equal(result.engine, 'osrm');
  assert.equal(h.requests.filter((r) => r.url.includes('router.project-osrm.org')).length, 1);
});

test('failed baseline is not cached as a successful result', async () => {
  let failing = true;
  const h = harness(() => {
    if (failing) throw new Error('fixture transport failure');
    return valhalla(BASELINE);
  });
  await assert.rejects(h.route(FROM, TO, 'today', []));
  failing = false;
  const result = await h.route(FROM, TO, 'today', []);
  assert.deepEqual(result.coords, BASELINE);
});
