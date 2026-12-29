#!/usr/bin/env node
'use strict';
// Admin → plan de cortesía (POST /admin/api/plan-cortesia/:id).
//  - Solo el admin, con su sesión. Hay que decir si se activa o se quita.
//  - Con la prueba vencida el asistente no contesta ("En este momento no puedo responder…").
//    Con cortesía vuelve a contestar, y las conversaciones frenadas por la prueba se reanudan.
//  - Quitarla deja al negocio como estaba.
// Run: node scripts/test-plan-cortesia.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3392;
const DB_DIR = '/tmp/test-plan-cortesia';
let passed = 0, failed = 0, srv = null, token = '';
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 300) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} });

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json', 'X-Test-Token': token };
    if (d) h['Content-Length'] = Buffer.byteLength(d);
    if (cookie) h.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => {
      let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}
const cookieOf = (r) => ((r.headers['set-cookie'] || [])[0] || '').split(';')[0] || null;

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    DAXOS_TEST_HARNESS: '1', RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, BAILEYS_ENABLED: '', RESEND_API_KEY: '', GROUNDING_MODE: '',
    ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  let out = '';
  const onData = (d) => { out += String(d); const m = out.match(/\[test-harness\] token=([0-9a-f]{64})/); if (m) token = m[1]; };
  srv.stdout.on('data', onData); srv.stderr.on('data', onData);
  for (let i = 0; i < 60; i++) { try { if (token && (await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }
  ok('servidor de prueba arriba', !!token);

  const owner = cookieOf(await req('POST', '/auth/register', { email: 'perfumes@test.com', password: 'Clave1234!' }));
  await req('PUT', '/api/business', { name: 'Perfumes Test', pricing_info: 'Decant 5 ml: $390' }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const DBW = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const sql = new DBW(path.join(DB_DIR, 'daxos.db'));
  // Prueba de Arranque vencida hace 5 días, respuesta sin demora.
  sql.prepare(`UPDATE businesses SET plan = 'arranque', response_delay = 0, trial_starts_at = datetime('now', '-19 days'), trial_ends_at = datetime('now', '-5 days') WHERE id = ?`).run(id);
  sql.pragma('wal_checkpoint(FULL)');
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  ok('admin entra', !!admin);

  const conv = (phone) => sql.prepare('SELECT id, needs_attention, paused_reason FROM conversations WHERE business_id = ? AND customer_id = ?').get(id, phone);
  const bot = (phone) => sql.prepare("SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id").all(conv(phone).id).map((m) => m.content);
  const send = async (phone, text, reply) => {
    await req('POST', '/test/mock-reply', { reply });
    await req('POST', '/test/inject-message', { businessId: id, customerPhone: phone, text });
    await sleep(350);
  };
  const A = '59891880001', B = '59891880002';

  console.log('\n--- Antes: la prueba venció ---');
  // (sin respuesta del modelo preparada: con la prueba vencida ni se lo consulta)
  await req('POST', '/test/inject-message', { businessId: id, customerPhone: A, text: 'hola, tienen decants de 5 ml?' });
  await sleep(350);
  ok('el asistente no contesta la consulta', bot(A).length === 1 && /no puedo responder/.test(bot(A)[0]), JSON.stringify(bot(A)));
  ok('la conversación queda frenada por la prueba', conv(A).needs_attention === 1 && conv(A).paused_reason === 'trial', JSON.stringify(conv(A)));

  console.log('\n--- Permisos y datos ---');
  let r = await req('POST', `/admin/api/plan-cortesia/${id}`, { on: true }, owner);
  ok('el dueño no puede darse cortesía', [401, 403, 302].includes(r.status), r.status);
  r = await req('POST', `/admin/api/plan-cortesia/${id}`, { on: true });
  ok('sin sesión → no', [401, 403, 302].includes(r.status), r.status);
  r = await req('POST', `/admin/api/plan-cortesia/${id}`, {}, admin);
  ok('sin decir si se activa o se quita → 400', r.status === 400, JSON.stringify(r.body));
  r = await req('POST', `/admin/api/plan-cortesia/${id}`, { on: 'si' }, admin);
  ok('valor que no es sí/no → 400', r.status === 400, JSON.stringify(r.body));
  r = await req('POST', '/admin/api/plan-cortesia/99999', { on: true }, admin);
  ok('negocio que no existe → 404', r.status === 404);
  ok('nada cambió', (await req('GET', `/admin/api/business/${id}`, null, admin)).body.plan_cortesia === 0 && conv(A).needs_attention === 1);

  console.log('\n--- Activar ---');
  r = await req('POST', `/admin/api/plan-cortesia/${id}`, { on: true }, admin);
  ok('cortesía activada', r.status === 200 && r.body.plan_cortesia === 1 && r.body.plan === 'arranque', JSON.stringify(r.body));
  ok('la conversación frenada por la prueba se reanuda', r.body.resumed === 1 && conv(A).needs_attention === 0 && conv(A).paused_reason === null, JSON.stringify(conv(A)));
  ok('el dueño lo ve en su cuenta', (await req('GET', '/api/business', null, owner)).body.plan_cortesia === 1);
  await send(A, 'y el de 10 ml?', 'El de 10 ml no lo tengo cargado.');
  ok('el asistente vuelve a contestarle a ese cliente', bot(A).length === 2 && bot(A)[1] === 'El de 10 ml no lo tengo cargado.', JSON.stringify(bot(A)));
  await send(B, 'hola, precio del decant de 5 ml?', 'El decant de 5 ml sale $390.');
  ok('y a un cliente nuevo', bot(B).length === 1 && bot(B)[0] === 'El decant de 5 ml sale $390.', JSON.stringify(bot(B)));
  r = await req('POST', `/admin/api/plan-cortesia/${id}`, { on: true }, admin);
  ok('activarla dos veces no rompe nada', r.status === 200 && r.body.plan_cortesia === 1 && r.body.resumed === 0);

  console.log('\n--- Quitar ---');
  r = await req('POST', `/admin/api/plan-cortesia/${id}`, { on: false }, admin);
  ok('cortesía quitada', r.status === 200 && r.body.plan_cortesia === 0, JSON.stringify(r.body));
  await send(B, 'gracias, y envíos?', 'Hacemos envíos a todo el país.');
  ok('sin cortesía y con la prueba vencida, el asistente vuelve a frenarse', bot(B).length === 2 && /no puedo responder/.test(bot(B)[1]), JSON.stringify(bot(B)));

  sql.close();
  try { srv.kill(); } catch (_) {}
  await sleep(200);
  console.log(`\ntests — ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
