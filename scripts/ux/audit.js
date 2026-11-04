// UX audit: measures the running app. Usage: node scripts/ux/audit.js <baseUrl> <outJson>
// Requires a server on TEST DB seeded with the validation scenario (see UX_REVIEW.md).
const { chromium } = require('playwright');
const fs = require('fs');
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const base = process.argv[2] || 'http://127.0.0.1:3100';
const ROUTES = ['', 'inbox', 'inbox?tab=proposals', 'tasks', 'projects', 'notes', 'decisions', 'briefing', 'radar', 'graph', 'activity', 'search?q=matching'];
(async () => {
  const b = await chromium.launch();
  const out = { a11y: {}, crawl: {}, mobile: {}, search: {} };
  // ---- 1. Accessibility (axe) per route, desktop dark + light
  for (const scheme of ['dark', 'light']) {
    const p = await b.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: scheme, bypassCSP: true });
    for (const r of ROUTES) {
      await p.goto(`${base}/#/${r}`); await p.waitForTimeout(500);
      await p.addScriptTag({ content: AXE });
      const res = await p.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] })).violations.map(v => ({ id: v.id, impact: v.impact, n: v.nodes.length, sample: v.nodes[0]?.target?.join(' ') })));
      out.a11y[`${scheme}:${r || 'home'}`] = res;
    }
    await p.close();
  }
  // ---- 2. Button crawler: every visible button on every route; record page errors + failed API responses + dead buttons
  const p = await b.newPage({ viewport: { width: 1360, height: 900 } });
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  const bad = []; p.on('response', r => { if (r.url().includes('/api/') && r.status() >= 500) bad.push(`${r.status()} ${r.url()}`); });
  p.on('dialog', d => d.dismiss());
  for (const r of ROUTES) {
    await p.goto(`${base}/#/${r}`); await p.waitForTimeout(400);
    const n = await p.locator('main button:visible, .card button:visible').count();
    let dead = 0, clicked = 0;
    for (let i = 0; i < Math.min(n, 25); i++) {
      await p.goto(`${base}/#/${r}`); await p.waitForTimeout(250);
      const btn = p.locator('main button:visible, .card button:visible').nth(i);
      if (!(await btn.count())) continue;
      const label = (await btn.innerText().catch(() => '')).trim().slice(0, 30);
      if (/delete|dismiss|reject/i.test(label)) continue; // destructive: covered by API tests
      const before = await p.evaluate(() => document.body.innerHTML.length + location.hash);
      await btn.click({ timeout: 2000 }).catch(() => {});
      await p.waitForTimeout(250); clicked++;
      const after = await p.evaluate(() => document.body.innerHTML.length + location.hash);
      if (before === after) dead++;
      await p.keyboard.press('Escape');
    }
    out.crawl[r || 'home'] = { buttons: n, clicked, no_visible_effect: dead };
  }
  out.crawl._page_errors = errs; out.crawl._api_5xx = bad;
  // ---- 3. Search latency through the API (warm)
  const qs = ['matching', 'property matching', 'price history', 'crawl', 'decision', 'xyzzy', 'bigquery', 'meeting'];
  const times = [];
  for (let k = 0; k < 3; k++) for (const q of qs) { const t = Date.now(); await p.evaluate(u => fetch(u).then(r => r.json()), `${base}/api/search?q=${encodeURIComponent(q)}`); times.push(Date.now() - t); }
  times.sort((a, c) => a - c);
  out.search = { n: times.length, p50_ms: times[Math.floor(times.length * .5)], p95_ms: times[Math.floor(times.length * .95)] };
  // ---- 4. Mobile: horizontal overflow + small tap targets per route
  const m = await b.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  for (const r of ROUTES) {
    await m.goto(`${base}/#/${r}`); await m.waitForTimeout(400);
    out.mobile[r || 'home'] = await m.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > innerWidth + 1 || [...document.querySelectorAll('.view')].some(v => v.scrollWidth > v.clientWidth + 1);
      const small = [...document.querySelectorAll('button, a[href], select, input')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.height && (r.height < 32 || r.width < 32) && getComputedStyle(e).visibility !== 'hidden'; }).length;
      return { overflow, small_targets: small };
    });
  }
  fs.writeFileSync(process.argv[3] || 'ux-audit.json', JSON.stringify(out, null, 1));
  const a11yTotal = Object.values(out.a11y).flat().reduce((s, v) => s + v.n, 0);
  const ids = {}; Object.values(out.a11y).flat().forEach(v => ids[v.id] = (ids[v.id] || 0) + v.n);
  console.log(JSON.stringify({ a11y_nodes: a11yTotal, a11y_by_rule: ids, crawl: out.crawl, search: out.search, mobile: out.mobile }, null, 1));
  await b.close();
})();
