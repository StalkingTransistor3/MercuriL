// Routing proxy: Valhalla exclusion routing with OSRM for plain routes only.
// Community calls are serialized with a one-second gap.
const turf = require('@turf/turf');
const VALHALLA = 'https://valhalla1.openstreetmap.de/route';
const OSRM = 'https://router.project-osrm.org/route/v1/driving';
const UA = 'MercuriL-prototype/0.1 (UNSW student project; flood road-safety demo)';
const BUFFER_M = 300;
const HAZARD_M = 120;
// The deployed community endpoint limits the combined exclusion perimeter.
const MAX_POLYGON_PERIMETER_M = 10_000;
const MAX_DETOUR_ATTEMPTS = 4;
const CACHE_MAX = 200;
const CACHE_MS = 300_000;

function decodePolyline6(str) {
  if (typeof str !== 'string' || !str.length) throw new Error('Missing route geometry');
  let index = 0, lat = 0, lon = 0;
  const coords = [];
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, b;
      do {
        if (index >= str.length || shift > 30) throw new Error('Truncated route geometry');
        b = str.charCodeAt(index++) - 63;
        if (b < 0 || b > 63) throw new Error('Invalid route geometry');
        result += (b & 31) * 2 ** shift;
        shift += 5;
      } while (b >= 32);
      const delta = result % 2 ? -(result + 1) / 2 : result / 2;
      if (which === 0) lat += delta;
      else lon += delta;
    }
    coords.push([lon / 1e6, lat / 1e6]);
  }
  return coords;
}

function validPoint(p) {
  return Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
    && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
}
function validateRoute(result, from, to) {
  if (!Array.isArray(result.coords) || result.coords.length < 2 || !result.coords.every(validPoint)
      || !Number.isFinite(result.distanceKm) || result.distanceKm < 0
      || !Number.isFinite(result.durationMin) || result.durationMin < 0) throw new Error('Invalid route response');
  // A truncated route or a distant snapped endpoint is not an OD detour.
  for (const [actual, wanted] of [[result.coords[0], from], [result.coords.at(-1), to]]) {
    if (turf.distance(turf.point(actual), turf.point(wanted), { units: 'meters' }) > 1000) {
      throw new Error('Route does not reach the requested endpoints');
    }
  }
  return result;
}
function squareAround(s) {
  const dLat = BUFFER_M / 111_320;
  const dLon = dLat / Math.cos(s.lat * Math.PI / 180);
  return [[s.lon-dLon,s.lat-dLat],[s.lon+dLon,s.lat-dLat],
    [s.lon+dLon,s.lat+dLat],[s.lon-dLon,s.lat+dLat],[s.lon-dLon,s.lat-dLat]];
}
function hazardsOnRoute(coords, sensors) {
  const line = turf.lineString(coords);
  return sensors.filter((s) => turf.pointToLineDistance(turf.point([s.lon,s.lat]), line, { units:'meters' }) <= HAZARD_M);
}
function currentEvidence(result, sensors) {
  const byId = new Map(sensors.map((s) => [s.id,s]));
  const copy = { ...result };
  for (const key of ['hazards','avoided']) {
    if (copy[key]) copy[key] = copy[key].map((s) => byId.get(s.id)).filter(Boolean);
  }
  return copy;
}

function createRouter({ fetch: request = (...args) => fetch(...args),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve,ms)), now = () => Date.now() } = {}) {
  let chain = Promise.resolve();
  function throttled(fn) {
    const p = chain.then(fn,fn);
    chain = p.then(() => wait(1000),() => wait(1000));
    return p;
  }
  async function valhallaRoute(from, to, exclusions = {}) {
    const body = {locations:[{lon:from[0],lat:from[1]},{lon:to[0],lat:to[1]}],
      costing:'auto',units:'kilometers',...exclusions};
    const response = await throttled(() => request(VALHALLA,{method:'POST',
      headers:{'Content-Type':'application/json','User-Agent':UA},body:JSON.stringify(body),signal:AbortSignal.timeout(15_000)}));
    if (!response.ok) {
      const info = await response.json().catch(() => ({}));
      throw new Error(`Valhalla HTTP ${response.status}${info.error_code ? ` (code ${info.error_code})` : ''}`);
    }
    const data = await response.json();
    if (!Array.isArray(data.trip?.legs) || !data.trip.legs.length) throw new Error('Valhalla: no route');
    if (!Number.isFinite(data.trip.summary?.length) || !Number.isFinite(data.trip.summary?.time)) throw new Error('Invalid route summary');
    const coords = data.trip.legs.flatMap((leg,i) => {
      const points = decodePolyline6(leg.shape);
      return i ? points.slice(1) : points;
    });
    return validateRoute({engine:'valhalla',coords,distanceKm:data.trip.summary?.length,
      durationMin:data.trip.summary?.time / 60},from,to);
  }
  async function osrmRoute(from, to) {
    const url = `${OSRM}/${from[0]},${from[1]};${to[0]},${to[1]}?overview=full&geometries=geojson`;
    const response = await throttled(() => request(url,{headers:{'User-Agent':UA},signal:AbortSignal.timeout(15_000)}));
    if (!response.ok) throw new Error(`OSRM HTTP ${response.status}`);
    const data = await response.json(), r = data.routes?.[0];
    if (!r) throw new Error('OSRM: no route');
    if (!Number.isFinite(r.distance) || !Number.isFinite(r.duration)) throw new Error('Invalid route summary');
    return validateRoute({engine:'osrm',coords:r.geometry?.coordinates,distanceKm:r.distance/1000,
      durationMin:r.duration/60},from,to);
  }
  const baselines = new Map(), cache = new Map();
  const baselinePending = new Map(), routePending = new Map();
  function save(map,key,result) {
    if (map.size >= CACHE_MAX) map.delete(map.keys().next().value);
    map.set(key,{at:now(),result});
    return result;
  }
  async function baselineRoute(from,to) {
    const key = `${from}|${to}`, cached = baselines.get(key);
    if (cached && now()-cached.at < CACHE_MS) return cached.result;
    if (!baselinePending.has(key)) {
      const pending = (async () => {
        let baseline;
        try { baseline = await valhallaRoute(from,to); }
        catch (error) {
          console.error('valhalla failed, falling back to OSRM:',error.message);
          baseline = await osrmRoute(from,to);
        }
        return save(baselines,key,baseline);
      })().finally(() => baselinePending.delete(key));
      baselinePending.set(key,pending);
    }
    return baselinePending.get(key);
  }
  async function findDetour(from,to,baseline,hazards,allSensors) {
    const blocked = new Map(hazards.map((s) => [s.id,s]));
    let usePoints = false;
    for (let attempt=0; attempt<MAX_DETOUR_ATTEMPTS; attempt++) {
      const selected = [...blocked.values()];
      const points = usePoints || selected.length * 8 * BUFFER_M > MAX_POLYGON_PERIMETER_M;
      const exclusions = points ? {exclude_locations:selected.map(({lon,lat}) => ({lon,lat}))}
        : {exclude_polygons:selected.map(squareAround)};
      let candidate;
      try { candidate = await valhallaRoute(from,to,exclusions); }
      catch (error) {
        console.error('avoidance routing failed:',error.message);
        if (points) break;
        usePoints = true;
        continue;
      }
      // Start with the crossings on this route, then expand only when the
      // proposed alternate encounters another flood. Check every flooded pin.
      const remaining = hazardsOnRoute(candidate.coords,allSensors);
      if (!remaining.length && JSON.stringify(candidate.coords) !== JSON.stringify(baseline.coords)) return candidate;
      const added = remaining.filter((s) => !blocked.has(s.id));
      if (added.length) {
        for (const s of added) blocked.set(s.id,s);
      } else {
        if (points) break;
        usePoints = true;
      }
    }
    return null;
  }
  async function compute(from,to,mode,sensors) {
    const baseline = await baselineRoute(from,to);
    const hazards = hazardsOnRoute(baseline.coords,sensors);
    if (mode !== 'mercuril') return {mode,...baseline,hazards};
    if (!hazards.length) return {mode,...baseline,avoided:[]};
    const detour = await findDetour(from,to,baseline,hazards,sensors);
    return detour ? {mode,...detour,avoided:hazards,
      extraMin:Math.max(0,detour.durationMin-baseline.durationMin),
      baseline:{coords:baseline.coords,durationMin:baseline.durationMin,distanceKm:baseline.distanceKm}}
      : {mode,...baseline,avoided:[],hazards,avoidanceUnavailable:true};
  }
  async function route(from,to,mode,sensors) {
    if (!validPoint(from) || !validPoint(to)) throw new Error('Invalid route endpoints');
    const fp = sensors.map((s) => `${s.id}@${s.lon.toFixed(5)},${s.lat.toFixed(5)}`).sort().join(',');
    const key = `${from}|${to}|${mode}|${fp}`, cached = cache.get(key);
    if (cached && now()-cached.at < (cached.result.avoidanceUnavailable ? 60_000 : CACHE_MS)) return currentEvidence(cached.result,sensors);
    if (!routePending.has(key)) {
      routePending.set(key,compute(from,to,mode,sensors).then((r) => save(cache,key,r)).finally(() => routePending.delete(key)));
    }
    return currentEvidence(await routePending.get(key),sensors);
  }
  return {route};
}
module.exports = {...createRouter(),createRouter};
