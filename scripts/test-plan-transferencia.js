#!/usr/bin/env node
'use strict';
// Admin → "Plan pagado por transferencia" (POST /admin/api/plan-transfer/:id).
//  - Solo el admin. Valida plan, meses y monto.
//  - Deja el plan pago y activo 30 días; si todavía no venció, suma al vencimiento.
//  - Con monto, anota el pago (el negocio aparece como "Pagando"); sin monto, no anota nada.
//  - El negocio deja de estar en prueba (el bot ya no se frena por fin de prueba).
//  - La tarjeta del admin pide confirmar en la misma tarjeta y muestra el resultado.
// Run: node scripts/test-plan-transferencia.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3361;
const DB_DIR = '/tmp/test-plan-transferencia';
let passed = 0, failed = 0, srv = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 300) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} });

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d);
    if (cookie) h.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => {
      let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); });
    });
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
const DAY = 86_400_000;
const daysFromNow = (iso) => (new Date(iso.includes('T') ? iso : iso + 'Z').getTime() - Date.now()) / DAY;

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  // Un negocio en prueba de Crecimiento.
  const ro = await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' });
  const owner = cookieOf(ro);
  await req('PUT', '/api/business', { name: 'Dental Test' }, owner);
  const biz = (await req('GET', '/api/business', null, owner)).body;
  const id = biz && biz.id;
  // Como Dental Center: prueba de Crecimiento vencida hace 3 días.
  const DBW = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBW(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', trial_starts_at = datetime('now', '-17 days'), trial_ends_at = datetime('now', '-3 days') WHERE id = ?`).run(id);
  w.close();
  const before = (await req('GET', '/api/business', null, owner)).body;
  ok('negocio creado, con la prueba vencida', !!id && 'trial_conv_limit' in before, JSON.stringify(before).slice(0, 200));

  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  ok('admin entra', !!admin);

  console.log('\n--- Permisos y datos ---');
  let r = await req('POST', `/admin/api/plan-transfer/${id}`, { plan: 'crecimiento' }, owner);
  ok('el dueño no puede activarse un plan', r.status === 401 || r.status === 403 || r.status === 302, r.status);
  r = await req('POST', `/admin/api/plan-transfer/${id}`, { plan: 'gratis' }, admin);
  ok('plan inválido → 400', r.status === 400 && /Elegí un plan/.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', `/admin/api/plan-transfer/${id}`, { plan: 'crecimiento', months: 13 }, admin);
  ok('meses fuera de rango → 400', r.status === 400, JSON.stringify(r.body));
  r = await req('POST', `/admin/api/plan-transfer/${id}`, { plan: 'crecimiento', amount: 'mucho' }, admin);
  ok('monto inválido → 400', r.status === 400 && /monto/.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', '/admin/api/plan-transfer/99999', { plan: 'crecimiento' }, admin);
  ok('negocio que no existe → 404', r.status === 404);
  const still = (await req('GET', `/admin/api/business/${id}`, null, admin)).body;
  ok('nada cambió con los pedidos inválidos', !still.plan_paid_at, JSON.stringify({ p: still.plan, paid: still.plan_paid_at }));

  console.log('\n--- Activar sin monto ---');
  r = await req('POST', `/admin/api/plan-transfer/${id}`, { plan: 'crecimiento', months: 1 }, admin);
  ok('activado', r.status === 200 && r.body.plan === 'crecimiento' && r.body.subscription_status === 'active', JSON.stringify(r.body));
  ok('vence en 30 días', Math.abs(daysFromNow(r.body.plan_expires_at) - 30) < 0.1, r.body.plan_expires_at);
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const ro_db = new DBX(path.join(DB_DIR, 'daxos.db'), { readonly: true });
  ok('sin monto no anota pago', ro_db.prepare('SELECT COUNT(*) n FROM payments WHERE business_id = ?').get(id).n === 0);
  const own = (await req('GET', '/api/business', null, owner)).body;
  ok('el negocio ya no está en prueba', !('trial_conv_limit' in own), Object.keys(own).filter((k) => /trial/.test(k)).join(','));

  console.log('\n--- Renovar con monto ---');
  const firstExp = r.body.plan_expires_at;
  r = await req('POST', `/admin/api/plan-transfer/${id}`, { plan: 'crecimiento', months: 1, amount: '5.990' }, admin);
  ok('se suma al vencimiento (60 días)', r.status === 200 && Math.abs(daysFromNow(r.body.plan_expires_at) - 60) < 0.1 && r.body.plan_expires_at > firstExp, r.body.plan_expires_at);
  const pay = ro_db.prepare('SELECT amount, currency, mp_payment_id, raw_json FROM payments WHERE business_id = ?').all(id);
  ok('pago anotado: 5990 UYU por transferencia', pay.length === 1 && pay[0].amount === 5990 && pay[0].currency === 'UYU' && /^transferencia-/.test(pay[0].mp_payment_id) && /"via":"transferencia"/.test(pay[0].raw_json), JSON.stringify(pay));
  const list = (await req('GET', '/admin/api/businesses', null, admin)).body;
  const row = (Array.isArray(list) ? list : list.businesses || []).find((b) => b.id === id);
  ok('aparece como pagando en el panel del admin', row && row.has_recent_payment === 1, JSON.stringify(row || list).slice(0, 200));
  ro_db.close();

  console.log('\n--- Tarjeta del admin ---');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const ctx = await browser.newContext();
  await ctx.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let dialogs = 0;
  page.on('dialog', (d) => { dialogs++; d.dismiss(); });
  await page.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
  await page.waitForFunction(() => /crecimiento/.test(document.getElementById('config-plan')?.textContent || ''));
  ok('la tarjeta arranca con el plan del negocio', await page.$eval('#plan-transfer-plan', (e) => e.value) === 'crecimiento');
  await page.fill('#plan-transfer-amount', '5900');
  await page.click('#plan-transfer-save');
  const ask = await page.textContent('#plan-transfer-status');
  ok('primer toque: explica y pide confirmar en la tarjeta', /Crecimiento, pago, por un mes más/.test(ask) && /\$5900/.test(ask) && (await page.textContent('#plan-transfer-save')) === 'Sí, activar', ask);
  await page.click('#plan-transfer-save');
  await page.waitForFunction(() => /Activado/.test(document.getElementById('plan-transfer-status').textContent));
  const done = await page.textContent('#plan-transfer-status');
  ok('segundo toque: activa y muestra hasta cuándo', /Activado: Crecimiento hasta el/.test(done) && /Pago anotado: \$5900/.test(done), done);
  ok('sin ventanas del navegador ni errores', dialogs === 0 && errors.length === 0, errors.join(' | '));
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
