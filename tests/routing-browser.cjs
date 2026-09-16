// Browser verification of the rendered route, not just the toggle state.
// Local: --fixtures /tmp/mercuril-route-local.json --sensors /tmp/mercuril-route-before.json
// Live (read-only routes + login/logout): --live --credentials /private/team-login.json
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { chromium } = require('/root/1000-projects-landing-page/node_modules/playwright-core');
const arg = (key) => process.argv[process.argv.indexOf(key) + 1];
const live = process.argv.includes('--live');
const root = path.resolve(__dirname, '../public');
const base = live ? 'https://mercuril-production.up.railway.app' : 'https://routing.test';
const fixtures = live ? null : JSON.parse(fs.readFileSync(arg('--fixtures'), 'utf8'));
const sensors = live ? null : JSON.parse(fs.readFileSync(arg('--sensors'), 'utf8')).sensors;
const digest = (b) => crypto.createHash('sha256').update(b).digest('hex');
(async () => {
  const browser = await chromium.launch({ headless:true, args:['--no-sandbox','--enable-unsafe-swiftshader','--use-angle=swiftshader'] });
  let page;
  try {
    page = await browser.newPage({viewport:{width:1365,height:900}});
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    // A plain basemap keeps the test independent of tile services. Route data
    // still comes from the actual API in live mode. Instrument the map only in
    // this browser to inspect the geometry actually drawn by app.js.
    await page.route('**/map-style.js', (r) => r.fulfill({contentType:'application/javascript',body:'async function googleishStyle(){return {version:8,sources:{},layers:[{id:"background",type:"background",paint:{"background-color":"#212c3b"}}]}}'}));
    await page.route('**/vendor/maplibre-gl.js', (r) => r.fulfill({contentType:'application/javascript',body:
      fs.readFileSync(path.join(root,'vendor/maplibre-gl.js'),'utf8')+'\n{const RealMap=maplibregl.Map;maplibregl.Map=class extends RealMap{constructor(...a){super(...a);window.testMap=this}};}'}));
    if (!live) await page.route('https://routing.test/**', async (r) => {
      const u = new URL(r.request().url());
      if (['/map-style.js','/vendor/maplibre-gl.js'].includes(u.pathname)) return r.fallback();
      if (u.pathname === '/api/route') {
        await new Promise((resolve) => setTimeout(resolve,350));
        return r.fulfill({json:{ok:true,...fixtures[u.searchParams.get('mode')]}});
      }
      if (u.pathname === '/api/sensors') return r.fulfill({json:sensors});
      if (u.pathname === '/api/closures/stats') return r.fulfill({json:{listed:11476,dated:115}});
      if (u.pathname === '/auth/session') return r.fulfill({json:{username:'Browser fixture',is_admin:false}});
      if (u.pathname.startsWith('/api/')) return r.fulfill({json:{type:'FeatureCollection',features:[]}});
      const file = path.join(root,u.pathname === '/' ? 'index.html' : u.pathname);
      if (!file.startsWith(root+'/') || !fs.existsSync(file)) return r.fulfill({status:404,body:''});
      return r.fulfill({body:fs.readFileSync(file),contentType:file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'});
    });
    if (live) {
      const c = JSON.parse(fs.readFileSync(arg('--credentials'),'utf8'));
      await page.goto(base+'/login'); await page.locator('#username').fill(c.username); await page.locator('#password').fill(c.password);
      await page.locator('#submit').click(); await page.waitForURL(base+'/');
      for (let i=0;i<36;i++) {
        const r = await page.request.get(base+'/app.js');
        if (digest(await r.body()) === digest(fs.readFileSync(path.join(root,'app.js')))) break;
        await page.waitForTimeout(5000);
      }
      for (const file of ['app.js','ui.css']) {
        const r = await page.request.get(base+'/'+file); assert.equal(r.status(),200);
        assert.equal(digest(await r.body()),digest(fs.readFileSync(path.join(root,file))),'Deployed '+file);
      }
    }
    const responseFor = (mode) => page.waitForResponse((r) => {
      const u = new URL(r.url()); return u.pathname==='/api/route' && u.searchParams.get('mode')===mode;
    },{timeout:65000});
    const ready = () => page.waitForFunction(() => document.getElementById('routecard').getAttribute('aria-busy')==='false');
    const geometry = () => page.evaluate(async () => {
      const route = await window.testMap.getSource('route').getData();
      const baseline = await window.testMap.getSource('baseline').getData();
      return {route:route.features[0]?.geometry.coordinates || [],baseline:baseline.features[0]?.geometry.coordinates || []};
    });
    for (const [width,height] of [[1365,900],[390,844]]) {
      await page.setViewportSize({width,height});
      const initial = responseFor('today'); await page.goto(base+'/?scenario=pitch');
      const today = await (await initial).json(); await ready();
      assert.equal(today.ok,true); assert.ok(today.hazards.length);
      assert.deepEqual((await geometry()).route,today.coords);
      const alternate = responseFor('mercuril'); await page.locator('#btnMerc').click();
      if (!live) assert.match(await page.locator('#rcTime').innerText(),/Calculating/);
      const merc = await (await alternate).json(); await ready();
      assert.equal(merc.ok,true); assert.ok(merc.avoided.length); assert.ok(!merc.avoidanceUnavailable);
      assert.notDeepEqual(merc.coords,today.coords);
      const shown = await geometry(); assert.deepEqual(shown.route,merc.coords); assert.deepEqual(shown.baseline,today.coords);
      assert.match(await page.locator('#rcNote').innerText(),/Rerouted around/);
      await page.waitForTimeout(1100);
      assert.ok(await page.evaluate(async () => {
        const m=window.testMap,b=m.getBounds();
        const data=await Promise.all(['route','baseline'].map(id=>m.getSource(id).getData()));
        return data.every(d=>d.features[0].geometry.coordinates.every(p=>b.contains(p)));
      }),'Both routes fit in view');
      if (width===390) {
        for (const selector of ['.scenarios','.sensor-legend','#feedstat']) assert.equal(await page.locator(selector).isVisible(),false);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      }
      await page.screenshot({path:`/tmp/mercuril-reroute-${live?'live':'local'}-${width}.png`});
      if (width===390) {
        await page.setViewportSize({width:844,height:390}); await page.waitForTimeout(1100);
        assert.deepEqual((await geometry()).route,merc.coords); assert.equal(await page.locator('#feedstat').isVisible(),false);
      }
      const reset = responseFor('today'); await page.locator('#btnToday').click(); await reset; await ready();
      assert.deepEqual((await geometry()).route,today.coords); assert.deepEqual((await geometry()).baseline,[]);
      console.log(`PASS ${live?'live':'local'} ${width}x${height}: ${today.distanceKm.toFixed(1)}km to ${merc.distanceKm.toFixed(1)}km alternate, rendered geometry differs, dashed baseline, reset${width===390?', rotation and mobile layout':''}`);
    }
    assert.deepEqual(errors,[]);
  } finally {
    if (live && page) await page.request.post(base+'/auth/logout',{headers:{Origin:base}}).catch(()=>{});
    await browser.close();
  }
})().catch((e) => { console.error(e.message); process.exitCode=1; });
