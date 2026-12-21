#!/usr/bin/env node
'use strict';
// Pantalla clara / oscura del panel (public/js/theme.js + variables de dashboard.css).
//  - Por defecto la pantalla es la oscura de siempre.
//  - El interruptor está arriba en las cuatro pantallas del panel (menú en la compu, al lado de
//    "Salir" en el celular), cambia los colores al instante y queda guardado: al recargar o pasar
//    de pantalla sigue como se eligió.
//  - En claro, fondo claro y texto oscuro con contraste suficiente; el naranja de la marca sigue.
//  - Ningún color de texto o fondo queda fijo en oscuro cuando la pantalla es clara.
// Run: node scripts/test-tema.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3393;
const DB_DIR = '/tmp/test-tema';
let passed = 0, failed = 0, srv = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 500) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} });
function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null; const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d); if (cookie) h.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => { let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); }); });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}
const cookieOf = (r) => ((r.headers['set-cookie'] || [])[0] || '').split(';')[0] || null;
async function launchChromium() {
  const c = ['playwright'];
  try { c.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  for (const m of c) { try { return await require(m).chromium.launch(); } catch (_) {} }
  return null;
}
// Contraste WCAG entre dos colores "rgb(r, g, b)".
// Acepta "rgb(r, g, b)" y "color(srgb r g b)" (lo que devuelve color-mix).
const lum = (c) => { const k = /^color\(srgb/.test(c) ? 1 : 255; const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { v = Number(v) / k; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }
  const HOURS = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['09:00', '20:00']]])));
  const owner = cookieOf(await req('POST', '/auth/register', { email: 'tema@test.com', password: 'Clave1234!', name: 'Tema' }));
  await req('PUT', '/api/business', { name: 'Negocio de prueba', business_hours: HOURS }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1 WHERE id = ?`).run(id);
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date());
  w.prepare(`INSERT INTO agenda_appointments (business_id, customer_phone, client_name, notes, starts_at, ends_at, confirmed_by) VALUES (?, '59899111222', 'Ana Prueba', 'Trabajo: Ajuste', ?, ?, 'owner')`)
    .run(id, new Date(`${today}T23:00:00-03:00`).toISOString(), new Date(`${today}T23:30:00-03:00`).toISOString());
  const cid = w.prepare(`INSERT INTO conversations (business_id, customer_id) VALUES (?, '59899333444')`).run(id).lastInsertRowid;
  w.prepare(`INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', 'Hola'), (?, 'assistant', '¡Hola! ¿En qué te ayudo?')`).run(cid, cid);
  w.close();

  // Los archivos: cada pantalla del panel carga el tema antes que los estilos.
  const PAGES = ['inicio.html', 'dashboard.html', 'conversations.html', 'agenda.html'];
  for (const p of PAGES) {
    const html = fs.readFileSync(path.join(ROOT, 'public', p), 'utf8');
    ok(`${p} carga el tema en el <head>, antes de los estilos`, html.indexOf('<script src="/js/theme.js"></script>') > 0 && html.indexOf('<script src="/js/theme.js"></script>') < html.indexOf('href="/dashboard.css"'));
  }
  const css = fs.readFileSync(path.join(ROOT, 'public/dashboard.css'), 'utf8');
  const darkVars = [...css.slice(css.indexOf(':root {'), css.indexOf(':root[data-theme="light"]')).matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]).filter((v) => !/^--(serif|sans|mono)$/.test(v));
  const lightBlock = css.slice(css.indexOf(':root[data-theme="light"]'), css.indexOf('}', css.indexOf(':root[data-theme="light"]')));
  const missing = darkVars.filter((v) => !new RegExp(`${v}:`).test(lightBlock));
  ok('cada color de la pantalla oscura tiene su valor para la pantalla clara', darkVars.length > 25 && missing.length === 0, 'faltan: ' + missing.join(', '));

  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const probe = () => {
    const cs = (el) => getComputedStyle(el);
    const b = cs(document.body);
    const main = document.querySelector('.app-main') || document.body;
    // Textos visibles con poco contraste contra su fondo real (el primer fondo opaco hacia arriba).
    const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = cs(e).backgroundColor; const m = c.match(/[\d.]+/g); if (m && (m.length < 4 || Number(m[3]) > 0.9)) return c; } return b.backgroundColor; };
    const shown = (el) => { const r = el.getBoundingClientRect(); const c = cs(el); return r.width > 0 && r.height > 0 && c.display !== 'none' && c.visibility !== 'hidden'; };
    return {
      theme: document.documentElement.getAttribute('data-theme') || 'dark',
      bodyBg: b.backgroundColor, bodyText: b.color,
      accent: cs(document.documentElement).getPropertyValue('--accent').trim(),
      switches: [...document.querySelectorAll('.theme-switch')].map((s) => ({ visible: shown(s), top: Math.round(s.getBoundingClientRect().top), checked: s.getAttribute('aria-checked'), role: s.getAttribute('role'), label: s.getAttribute('aria-label') })),
      texts: [...main.querySelectorAll('h1, h2, h3, p, span, a, button, label, td, th, li, div')].filter((el) => el.offsetParent !== null && el.childNodes.length && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 2) && Number(cs(el).opacity) > 0.6)
        .slice(0, 400).map((el) => ({ t: el.textContent.trim().slice(0, 30), color: cs(el).color, bg: bgOf(el) })),
    };
  };

  for (const vp of [{ name: 'compu', width: 1366, height: 850 }, { name: 'celular', width: 390, height: 800 }]) {
    console.log(`\n--- ${vp.name} ---`);
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    const open = async (p) => { await page.goto(`http://localhost:${PORT}/${p}`); await page.waitForSelector('.theme-switch', { state: 'attached', timeout: 10000 }); await sleep(700); };

    await open('inicio.html');
    let s = await page.evaluate(probe);
    ok('por defecto es la pantalla oscura de siempre', s.theme === 'dark' && lum(s.bodyBg) < 0.02 && lum(s.bodyText) > 0.7, JSON.stringify([s.bodyBg, s.bodyText]));
    const vis = s.switches.filter((x) => x.visible);
    ok('hay un solo interruptor a la vista, arriba, y dice para qué es', vis.length === 1 && vis[0].top < 60 && vis[0].role === 'switch' && vis[0].label === 'Pantalla clara' && vis[0].checked === 'false', JSON.stringify(s.switches));

    await page.click('.theme-switch:visible');
    await sleep(400);
    s = await page.evaluate(probe);
    ok('al tocarlo pasa a pantalla clara: fondo claro, texto oscuro', s.theme === 'light' && lum(s.bodyBg) > 0.8 && lum(s.bodyText) < 0.05 && s.switches.find((x) => x.visible).checked === 'true', JSON.stringify([s.bodyBg, s.bodyText]));
    ok('el naranja de Daxos sigue siendo el acento', /^#b5531a$/i.test(s.accent), s.accent);
    ok('queda guardado en el navegador', await page.evaluate(() => localStorage.getItem('daxos-theme')) === 'light');

    for (const p of PAGES) {
      await open(p);
      if (p === 'agenda.html') await page.waitForSelector('#timeline .apt-block', { timeout: 8000 }).catch(() => {});
      if (p === 'conversations.html') { const it = await page.$('.conv-item, [data-conv-id]'); if (it) { await it.click().catch(() => {}); await sleep(500); } }
      s = await page.evaluate(probe);
      const low = s.texts.filter((t) => contrast(t.color, t.bg) < 3);
      ok(`${p}: sigue en claro al entrar, con el interruptor a la vista`, s.theme === 'light' && lum(s.bodyBg) > 0.8 && s.switches.filter((x) => x.visible).length === 1, JSON.stringify(s.switches));
      ok(`${p}: ningún texto queda ilegible en claro (${s.texts.length} textos revisados)`, s.texts.length > 5 && low.length === 0, JSON.stringify(low.slice(0, 6)));
    }

    await page.click('.theme-switch:visible');
    await sleep(400);
    s = await page.evaluate(probe);
    ok('otro toque vuelve a la pantalla oscura', s.theme === 'dark' && lum(s.bodyBg) < 0.02 && await page.evaluate(() => localStorage.getItem('daxos-theme')) === 'dark');
    for (const p of ['agenda.html', 'conversations.html']) {
      await open(p);
      if (p === 'agenda.html') await page.waitForSelector('#timeline .apt-block', { timeout: 8000 }).catch(() => {});
      s = await page.evaluate(probe);
      const low = s.texts.filter((t) => contrast(t.color, t.bg) < 3);
      ok(`${p}: en oscuro tampoco hay textos ilegibles`, s.theme === 'dark' && low.length === 0, JSON.stringify(low.slice(0, 6)));
    }
    ok('sin errores de la página', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
