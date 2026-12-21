#!/usr/bin/env node
'use strict';
// Pago de Mercado Pago con un mail que no es el de la cuenta (caso real: Dental Center pagó con
// otro mail y quedó retenido).
//  (1) El admin lo asigna al negocio: pago anotado con su id de Mercado Pago, plan activo 30
//      días desde el pago, sin acortar un vencimiento posterior. No se puede asignar dos veces.
//  (2) Con "recordar el mail", el pago del mes siguiente con ese mail se asigna solo.
//  (3) Monto que no es de ningún plan → no se asigna. Solo el admin puede. Tarjeta del admin.
// Run: node scripts/test-mp-asignar.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3381, DB_DIR = '/tmp/test-mp-asignar';
let passed = 0, failed = 0, srv = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 400) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} });
function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null; const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d); if (cookie) h.Cookie = cookie;
    const q = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => { let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); }); });
    q.on('error', reject); if (d) q.write(d); q.end();
  });
}
const ck = (r) => ((r.headers['set-cookie'] || [])[0] || '').split(';')[0];
const DAY = 86_400_000;
const days = (iso) => (new Date(String(iso).includes('T') ? iso : String(iso).replace(' ', 'T') + 'Z').getTime() - Date.now()) / DAY;

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', BAILEYS_ENABLED: '', RESEND_API_KEY: '',
    ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '', MERCADOPAGO_ACCESS_TOKEN: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }
  const owner = ck(await req('POST', '/auth/register', { email: 'clinica@test.com', password: 'Clave1234!', name: 'C' }));
  await req('PUT', '/api/business', { name: 'Clínica' }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = ck(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));

  // Como Dental Center: plan activado a mano hasta dentro de 27 días, y dos pagos retenidos.
  const Database = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new Database(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan='crecimiento', subscription_status='active', plan_paid_at=datetime('now','-3 days'), plan_expires_at=datetime('now','+27 days') WHERE id=?`).run(id);
  const paidAt = new Date(Date.now() - 2 * 3600e3).toISOString();
  const ins = w.prepare(`INSERT INTO pending_payments (mp_payment_id, payer_email, amount, currency, paid_at, raw_json) VALUES (?,?,?,?,?,?)`);
  ins.run('196677076334', 'otra.persona@gmail.com', 5990, 'UYU', paidAt, '{"id":196677076334}');
  ins.run('555', 'raro@gmail.com', 1234, 'UYU', paidAt, '{}');

  console.log('\n--- Asignar a mano ---');
  let r = await req('GET', '/admin/api/mp-pending', null, owner);
  ok('el dueño no ve los pagos retenidos', r.status !== 200, r.status);
  r = await req('GET', '/admin/api/mp-pending', null, admin);
  ok('el admin ve los dos retenidos, con el plan por monto', r.status === 200 && r.body.payments.length === 2 && r.body.payments.find((p) => p.mp_payment_id === '196677076334').plan === 'Crecimiento', JSON.stringify(r.body));
  r = await req('POST', `/admin/api/mp-assign/${id}`, { mp_payment_id: '555' }, admin);
  ok('monto que no es de ningún plan → no se asigna', r.status === 400 && /no corresponde/.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', `/admin/api/mp-assign/${id}`, { mp_payment_id: '196677076334', remember_email: true }, owner);
  ok('el dueño no puede asignar', r.status !== 200);
  r = await req('POST', `/admin/api/mp-assign/${id}`, { mp_payment_id: '196677076334', remember_email: true }, admin);
  ok('asignado: Crecimiento y recuerda el mail', r.status === 200 && r.body.plan === 'Crecimiento' && r.body.mp_payer_emails === 'otra.persona@gmail.com', JSON.stringify(r.body));
  ok('vence a los 30 días del pago (más que los 27 que tenía)', Math.abs(days(r.body.plan_expires_at) - (30 - 2 / 24)) < 0.05, r.body.plan_expires_at);
  const pay = w.prepare('SELECT business_id, mp_payment_id, amount FROM payments').all();
  ok('el pago queda anotado con su id de Mercado Pago', pay.length === 1 && pay[0].business_id === id && pay[0].mp_payment_id === '196677076334' && pay[0].amount === 5990, JSON.stringify(pay));
  r = await req('POST', `/admin/api/mp-assign/${id}`, { mp_payment_id: '196677076334' }, admin);
  ok('no se puede asignar dos veces', r.status === 404 && w.prepare('SELECT COUNT(*) n FROM payments').get().n === 1, JSON.stringify(r.body));
  r = await req('GET', '/admin/api/mp-pending', null, admin);
  ok('ya no figura como sin asignar', r.body.payments.length === 1 && r.body.payments[0].mp_payment_id === '555');
  const list = (await req('GET', '/admin/api/businesses', null, admin)).body;
  const row = (Array.isArray(list) ? list : list.businesses || []).find((b) => b.id === id);
  ok('el negocio figura como pagando', row && row.has_recent_payment === 1, JSON.stringify(row).slice(0, 200));

  console.log('\n--- Vencimiento posterior ---');
  w.prepare(`UPDATE businesses SET plan_expires_at=datetime('now','+60 days') WHERE id=?`).run(id);
  ins.run('777', 'otra.persona@gmail.com', 5990, 'UYU', new Date().toISOString(), '{}');
  r = await req('POST', `/admin/api/mp-assign/${id}`, { mp_payment_id: '777' }, admin);
  ok('no acorta un vencimiento que ya era posterior', r.status === 200 && Math.abs(days(r.body.plan_expires_at) - 60) < 0.05, r.body.plan_expires_at);
  w.close();

  console.log('\n--- El mes siguiente se asigna solo ---');
  process.env.DB_DIR = DB_DIR;
  const db = require('../src/db');
  const { createMpPayments } = require('../src/mp-payments');
  const mp = createMpPayments({ getUserByEmail: db.getUserByEmail, getBusinessById: db.getBusinessById, upgradePlan: db.upgradePlan, savePayment: db.savePayment,
    savePendingPayment: db.savePendingPayment, isPaymentKnown: db.isPaymentKnown, getBusinessIdByPayerEmail: db.getBusinessIdByPayerEmail,
    getRuntimeConfig: db.getRuntimeConfig, setRuntimeConfig: db.setRuntimeConfig, logError: () => {}, notifyAdmin: async () => {}, token: () => 'T' });
  const out = await mp.processPayment({ id: 888, status: 'approved', transaction_amount: 5990, currency_id: 'UYU', date_approved: new Date().toISOString(), payer: { email: 'Otra.Persona@gmail.com ' } }, 'webhook');
  ok('pago con el mail recordado (mayúsculas y espacios) → se asigna solo', out.outcome === 'upgraded' && out.businessId === id, JSON.stringify(out));
  const out2 = await mp.processPayment({ id: 889, status: 'approved', transaction_amount: 5990, currency_id: 'UYU', date_approved: new Date().toISOString(), payer: { email: 'nadie@gmail.com' } }, 'webhook');
  ok('un mail desconocido sigue quedando retenido', out2.outcome === 'pending_no_business_for_email', JSON.stringify(out2));
  ok('un mail parecido no se confunde', db.getBusinessIdByPayerEmail('persona@gmail.com') === null && db.getBusinessIdByPayerEmail('otra.persona@gmail.co') === null);

  console.log('\n--- Tarjeta del admin ---');
  const c = ['playwright']; try { c.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  let browser = null; for (const m of c) { try { browser = await require(m).chromium.launch(); break; } catch (_) {} }
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const ctx = await browser.newContext();
  await ctx.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  let dialogs = 0; page.on('dialog', (d) => { dialogs++; d.dismiss(); });
  await page.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
  await page.waitForSelector('#mp-pending-card:not([style*="none"])', { timeout: 8000 });
  const txt = await page.textContent('#mp-pending-list');
  ok('la tarjeta muestra los retenidos (mail, monto, plan)', /nadie@gmail\.com · \$5990 UYU/.test(txt) && /Crecimiento/.test(txt), txt);
  const row889 = page.locator('#mp-pending-list .action-row', { hasText: 'nadie@gmail.com' });
  await row889.locator('button').click();
  ok('primer toque pide confirmar', /Sí, asignar/.test(await page.textContent('#mp-pending-status')));
  await row889.locator('button').click();
  await page.waitForFunction(() => /Asignado/.test(document.getElementById('mp-pending-status').textContent));
  ok('segundo toque asigna y muestra hasta cuándo', /Asignado: Crecimiento hasta el/.test(await page.textContent('#mp-pending-status')));
  ok('sin ventanas del navegador ni errores', dialogs === 0 && errors.length === 0, errors.join(' | '));
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
