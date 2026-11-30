#!/usr/bin/env node
'use strict';
// Configurador para un usuario recién registrado, sin tocar nada.
// Antes: el negocio no existía hasta el primer "Guardar todo" → /api/config-chat/state
// devolvía 400 y el configurador no aparecía. Ahora el state crea un negocio vacío
// (flag on) y el configurador sale arriba de Configuración.
// (1) API: registro → state → negocio creado, flag 1, idempotente, "Guardar todo" no duplica.
// (2) Navegador: registro por /register.html → /dashboard.html → configurador visible arriba.
// Run: node scripts/test-config-chat-new-user.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');
const Database = require('better-sqlite3');

const TEST_PORT = 3286;
const BASE = `http://localhost:${TEST_PORT}`;
const DB_DIR = '/tmp/test-config-chat-new-user';
let serverProc = null, passed = 0, failed = 0;
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
process.on('exit', cleanup);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + x : ''}`); failed++; } }

function req(method, p, body, cookie) {
  return new Promise((res, rej) => {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: TEST_PORT, path: p, method, headers }, (x) => {
      let d = ''; x.on('data', c => d += c);
      x.on('end', () => { let b; try { b = JSON.parse(d); } catch { b = d; } res({ status: x.statusCode, body: b, sc: x.headers['set-cookie'] }); });
    });
    r.on('error', rej);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}
async function waitUp() { for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) return; } catch {} await sleep(500); } throw new Error('no server'); }

async function main() {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  serverProc = spawn('node', ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(TEST_PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', DAXOS_TEST_HARNESS: '1', RAILWAY_ENVIRONMENT: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProc.stderr.on('data', d => { const s = String(d); if (/Error|throw/.test(s)) process.stderr.write('[srv] ' + s); });
  await waitUp(); await sleep(300);
  const db = new Database(path.join(DB_DIR, 'daxos.db'));
  const userRow = email => db.prepare('SELECT * FROM users WHERE email = ?').get(email);

  // ── (1) API ──
  console.log('Suite (1): usuario nuevo, sin "Guardar todo"');
  const r = await req('POST', '/auth/register', { email: 'nuevo@t.com', password: 'Passw0rd!test' });
  const cookie = r.sc[0].split(';')[0];
  assert(userRow('nuevo@t.com').business_id == null, 'recién registrado: sin negocio todavía');
  assert((await req('GET', '/api/business', null, cookie)).body === null, '/api/business = null antes de abrir el configurador');

  const st = await req('GET', '/api/config-chat/state', null, cookie);
  assert(st.status === 200, 'state → 200 (antes 400 "Configurá tu negocio primero")', `${st.status} ${JSON.stringify(st.body)}`);
  assert(st.body.enabled === true, 'state.enabled = true');
  assert(st.body.configured === false, 'state.configured = false');
  assert(st.body.next_question && st.body.next_question.id === 'que_vende', 'primera pregunta = qué vende');
  const bizId = userRow('nuevo@t.com').business_id;
  const biz = db.prepare('SELECT * FROM businesses WHERE id = ?').get(bizId);
  assert(!!biz, 'negocio creado y vinculado al usuario');
  assert(biz && biz.config_chat_enabled === 1, 'negocio nuevo con config_chat_enabled = 1');
  assert(biz && biz.name === '' && biz.plan === 'arranque' && biz.trial_starts_at == null, 'negocio vacío: sin nombre, plan arranque, prueba sin arrancar');
  assert(db.prepare('SELECT COUNT(*) n FROM tags WHERE business_id = ?').get(bizId).n > 0, 'tags por defecto creados');

  await req('GET', '/api/config-chat/state', null, cookie);
  assert(userRow('nuevo@t.com').business_id === bizId, 'segundo state: mismo negocio (idempotente)');
  const nBiz = db.prepare('SELECT COUNT(*) n FROM businesses').get().n;

  const put = await req('PUT', '/api/business', { name: 'Mi Tienda' }, cookie);
  assert(put.status === 200 && put.body.id === bizId, '"Guardar todo" actualiza ese mismo negocio', JSON.stringify(put.body).slice(0, 200));
  assert(db.prepare('SELECT COUNT(*) n FROM businesses').get().n === nBiz, '"Guardar todo" no crea un negocio duplicado');
  assert(db.prepare('SELECT name FROM businesses WHERE id = ?').get(bizId).name === 'Mi Tienda', 'nombre guardado');

  // Admin lo apagó → el configurador no aparece (no se re-prende solo).
  db.prepare('UPDATE businesses SET config_chat_enabled = 0 WHERE id = ?').run(bizId);
  assert((await req('GET', '/api/config-chat/state', null, cookie)).body.enabled === false, 'flag apagado por admin → state.enabled = false');

  // Sin sesión → 401, no crea nada.
  const anon = await req('GET', '/api/config-chat/state');
  assert(anon.status === 401 || anon.status === 302, 'sin sesión → no autorizado', String(anon.status));

  // ── (2) Navegador: registrarse y ver el configurador sin tocar nada ──
  console.log('\nSuite (2): navegador — registro → Configuración');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }
  if (!chromium) {
    assert(false, 'playwright disponible para la prueba de navegador');
  } else {
    const browser = await chromium.launch({ headless: true });
    try {
      for (const vp of [{ name: '390', w: 390, h: 844 }, { name: '1440', w: 1440, h: 900 }]) {
        const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h } });
        const page = await ctx.newPage();
        const email = `ui-${vp.name}@t.com`;
        await page.goto(`${BASE}/register.html`, { waitUntil: 'domcontentloaded' });
        await page.fill('#email', email);
        await page.fill('#password', 'Passw0rd!test');
        await Promise.all([page.waitForURL(/inicio\.html/, { timeout: 8000 }).catch(() => {}), page.click('#btn')]);
        assert(userRow(email) && userRow(email).business_id == null, `${vp.name}: registrado, sin negocio`);
        await page.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });
        const visible = await page.waitForSelector('#config-chat', { state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
        assert(visible, `${vp.name}: configurador visible sin tocar nada`);
        const info = await page.evaluate(() => {
          const sec = document.getElementById('config-chat');
          const form = document.getElementById('form');
          const msgs = document.getElementById('cfg-chat-msgs');
          return {
            aboveForm: !!(sec && form && (sec.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING)),
            topAboveForm: sec && form ? sec.getBoundingClientRect().top < form.getBoundingClientRect().top : false,
            title: (document.getElementById('cfg-chat-title') || {}).textContent || '',
            hasInput: !!document.querySelector('#config-chat .cfg-ta, #config-chat textarea, #config-chat input'),
            msgs: msgs ? msgs.textContent.trim().length : 0,
          };
        });
        assert(info.aboveForm && info.topAboveForm, `${vp.name}: configurador arriba del formulario de Configuración`);
        assert(info.title.trim() === 'Armá tu asistente hablando', `${vp.name}: título del configurador`, info.title);
        assert(info.hasInput, `${vp.name}: caja para escribir lista`);
        assert(userRow(email).business_id != null, `${vp.name}: negocio creado al abrir el configurador`);
        await ctx.close();
      }
    } finally { await browser.close(); }
  }

  db.close();
  console.log(`\nConfig-chat usuario nuevo — ${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); cleanup(); process.exit(1); });
