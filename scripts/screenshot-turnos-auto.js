'use strict';
/**
 * Capturas en celular (390×844) de "Confirmar turnos automáticamente":
 *   1. Configuración: la opción nueva, turnos a la vez y duración.
 *   2. Agenda: el día con un turno confirmado por el asistente, un bloqueo y un pedido pendiente.
 *   3. Agenda: el detalle de ese turno (abierto desde el link del aviso al dueño).
 * También comprueba que la pantalla funciona de verdad (guardar la opción, bloquear, link del aviso).
 * Base temporal en /tmp, servidor propio, sin WhatsApp ni mails. Capturas → SHOTS_DIR.
 *
 * Run: node scripts/screenshot-turnos-auto.js
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execSync } = require('child_process');
const { chromium } = require('playwright');
const Database = require('better-sqlite3');

const PORT = 3312;
const DB_DIR = '/tmp/shots-turnos-auto';
const BASE = `http://localhost:${PORT}`;
const SHOTS_DIR = process.env.SHOTS_DIR || '/tmp/turnos-auto-shots';
const ROOT = path.join(__dirname, '..');
const EMAIL = `dueno-${Date.now()}@test.dev`;
const PASS = 'Turnos1234!';

try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
fs.mkdirSync(SHOTS_DIR, { recursive: true });

let passed = 0, failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers }, (x) => {
      let raw = ''; x.on('data', (c) => raw += c);
      x.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch {} resolve({ status: x.statusCode, body: b, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}

let server = null;
process.on('exit', () => { if (server) try { server.kill(); } catch (_) {} });

(async () => {
  const env = { ...process.env, PORT: String(PORT), DB_DIR, NODE_ENV: 'development', RAILWAY_ENVIRONMENT: '', SESSION_SECRET: 'shots',
    RESEND_API_KEY: '', BAILEYS_ENABLED: '', KAPSO_API_KEY: '', META_SYSTEM_TOKEN: '', ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || 'sk-test-not-used' };
  server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await req('GET', '/health')).status === 200; } catch {} if (!up) await sleep(400); }
  if (!up) { console.error('El servidor no levantó.'); process.exit(1); }

  // ── Negocio de ejemplo ───────────────────────────────────────────────────────
  const reg = await req('POST', '/auth/register', { email: EMAIL, password: PASS });
  const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
  await req('PUT', '/api/business', {
    name: 'Peluquería Rossi',
    business_context: 'Peluquería unisex en Montevideo.',
    business_hours: JSON.stringify({ 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']], 6: [['09:00', '13:00']] }),
  }, cookie);
  const raw = new Database(path.join(DB_DIR, 'daxos.db'));
  raw.prepare("UPDATE businesses SET plan='crecimiento', plan_paid_at=datetime('now') WHERE name='Peluquería Rossi'").run();
  const bizId = raw.prepare("SELECT id FROM businesses WHERE name='Peluquería Rossi'").get().id;
  await req('POST', '/api/agenda/services', { name: 'Corte', duration_min: 30 }, cookie);
  await req('POST', '/api/agenda/services', { name: 'Color', duration_min: 90 }, cookie);
  const act = await req('PATCH', '/api/business/agenda-enabled', { enabled: true }, cookie);
  ok('activar la agenda por primera vez deja "confirmar automáticamente" prendido', act.status === 200 && act.body.agenda_auto_confirm === 1, JSON.stringify(act.body));

  const fmt = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(d);
  let day = null;
  for (let i = 1; i < 7 && !day; i++) { const d = new Date(Date.now() + i * 86400000); const s = fmt(d); const dow = new Date(`${s}T12:00:00-03:00`).getUTCDay(); if (dow >= 1 && dow <= 5) day = s; }
  const iso = (t) => new Date(`${day}T${t}:00-03:00`).toISOString();
  const plus = (t, m) => new Date(new Date(iso(t)).getTime() + m * 60000).toISOString();
  const svc = raw.prepare('SELECT id, name FROM agenda_services WHERE business_id = ? ORDER BY sort_order, id').all(bizId);
  const ins = raw.prepare('INSERT INTO agenda_appointments (business_id, service_id, customer_phone, client_name, starts_at, ends_at, confirmed_by, wa_notify_status, owner_notified_at) VALUES (?,?,?,?,?,?,?,?,?)');
  ins.run(bizId, svc[0].id, '59891234567', 'María González', iso('09:00'), plus('09:00', 30), 'owner', null, null);
  const botApt = ins.run(bizId, svc[0].id, '59898765432', 'Martina Suárez', iso('11:00'), plus('11:00', 30), 'bot', 'ok', new Date().toISOString()).lastInsertRowid;
  ins.run(bizId, svc[1].id, '59892345678', 'Carlos López', iso('12:00'), plus('12:00', 90), 'owner', null, null);
  const convId = raw.prepare("INSERT INTO conversations (business_id, customer_id) VALUES (?, '59893334444')").run(bizId).lastInsertRowid;
  raw.prepare("INSERT INTO pending_bookings (business_id, conversation_id, customer_phone, client_name, reason, slots, slot_code, agenda_meta) VALUES (?,?,?,?,?,?,?,?)")
    .run(bizId, convId, '59893334444', 'Lucía Pérez', 'Corte', JSON.stringify(['Sáb a las 17:00']), 'HD', JSON.stringify({ kind: 'free', serviceId: svc[0].id }));
  raw.close();

  // ── Navegador en celular ─────────────────────────────────────────────────────
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(`${BASE}/login.html`, { waitUntil: 'domcontentloaded' });
  await page.fill('#email', EMAIL); await page.fill('#password', PASS);
  await page.click('button[type=submit]');
  await page.waitForNavigation({ timeout: 8000 }).catch(() => {});

  // 1. Configuración
  await page.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });
  await sleep(900);
  const field = page.locator('#agenda-auto-field');
  // La opción puede estar dentro de una sección plegada: abrir lo que haga falta.
  await page.evaluate(() => {
    let el = document.getElementById('agenda-auto-field');
    while (el) {
      if (el.tagName === 'DETAILS') el.open = true;
      if (el.classList && (el.classList.contains('collapsed') || el.classList.contains('closed'))) el.classList.remove('collapsed', 'closed');
      if (el.style && el.style.display === 'none' && el.id !== 'agenda-auto-field') el.style.display = '';
      el = el.parentElement;
    }
  });
  let visible = await field.isVisible().catch(() => false);
  if (!visible) {
    // Secciones tipo acordeón: tocar el encabezado de la que contiene el campo.
    await page.evaluate(() => {
      const f = document.getElementById('agenda-auto-field');
      let el = f.parentElement;
      while (el && el !== document.body) {
        const head = el.previousElementSibling;
        if (getComputedStyle(el).display === 'none' && head) head.click();
        const own = el.querySelector(':scope > [role=button], :scope > button, :scope > .step-head, :scope > header');
        if (own && f.offsetParent === null) own.click();
        el = el.parentElement;
      }
    });
    await sleep(500);
    visible = await field.isVisible().catch(() => false);
  }
  ok('Configuración: se ve "Confirmar turnos automáticamente"', visible);
  ok('Configuración: la opción aparece prendida', await page.isChecked('#agenda_auto_confirm'));
  ok('Configuración: turnos a la vez = 1 por defecto', (await page.inputValue('#agenda_capacity')) === '1');
  ok('Configuración: una duración por servicio', (await page.locator('#agenda-durations select').count()) === 2);
  await field.scrollIntoViewIfNeeded().catch(() => {});
  await page.evaluate(() => { const f = document.getElementById('agenda-auto-field'); window.scrollTo(0, f.getBoundingClientRect().top + window.scrollY - 70); });
  await sleep(300);
  await page.screenshot({ path: path.join(SHOTS_DIR, '1-configuracion-turnos-390.png') });
  ok('Configuración: sin desborde horizontal', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

  // la opción se guarda de verdad
  await page.selectOption('#agenda_capacity', '2'); await sleep(500);
  let b = (await req('GET', '/api/business', null, cookie)).body;
  ok('Configuración: cambiar "turnos a la vez" se guarda', b.agenda_capacity === 2, String(b.agenda_capacity));
  await page.locator('#agenda_auto_confirm + .toggle-switch').click(); await sleep(500);
  b = (await req('GET', '/api/business', null, cookie)).body;
  ok('Configuración: apagar la opción se guarda', b.agenda_auto_confirm === 0, String(b.agenda_auto_confirm));
  await page.locator('#agenda_auto_confirm + .toggle-switch').click(); await sleep(500);
  await page.selectOption('#agenda_capacity', '1'); await sleep(500);
  b = (await req('GET', '/api/business', null, cookie)).body;
  ok('Configuración: volver a prenderla se guarda', b.agenda_auto_confirm === 1 && b.agenda_capacity === 1);

  // 2. Agenda: el día
  await page.evaluate(() => { try { localStorage.setItem('daxos-agenda-view', 'day'); } catch (_) {} });
  await page.goto(`${BASE}/agenda.html`, { waitUntil: 'networkidle' });
  await sleep(700);
  // bloquear un horario desde la pantalla
  await page.evaluate((d) => { /* ir al día de los turnos */ window.__d = d; }, day);
  await page.goto(`${BASE}/agenda.html?turno=${botApt}`, { waitUntil: 'networkidle' });
  await sleep(900);
  ok('Link del aviso al dueño: abre el turno', await page.locator('#apt-sheet.open').count() === 1);
  const detail = await page.locator('#sheet-body').innerText().catch(() => '');
  ok('Detalle: dice que lo confirmó el asistente', /lo confirmó/i.test(detail) && /El asistente, solo/i.test(detail), detail.replace(/\n/g, ' | '));
  ok('Detalle: botones Cancelar turno y Mover', /Cancelar turno/.test(detail) && /Mover/.test(detail));
  await page.screenshot({ path: path.join(SHOTS_DIR, '3-agenda-detalle-turno-asistente-390.png') });
  await page.click('#sheet-close'); await sleep(400);

  await page.click('#btn-block-add'); await sleep(300);
  await page.fill('#b-from', '15:00'); await page.fill('#b-to', '17:00'); await page.fill('#b-reason', 'Médico');
  await page.click('#block-save'); await page.waitForSelector('.day-block-chip', { timeout: 5000 }).catch(() => {}); await sleep(300);
  const chips = await page.locator('.day-block-chip').allInnerTexts();
  if (!chips.length) console.log('    debug:', JSON.stringify(await page.evaluate(() => ({ err: document.getElementById('block-error').textContent, open: document.getElementById('block-modal').className, html: document.getElementById('day-blocks').innerHTML.slice(0, 200), from: document.getElementById('b-from').value, to: document.getElementById('b-to').value, date: document.getElementById('b-date').value }))));
  ok('Agenda: bloquear horario desde la pantalla', chips.some((c) => /15:00–17:00/.test(c)), chips.join(' | '));
  const slots = (await req('GET', `/api/agenda/slots?date=${day}`, null, cookie)).body.slots || [];
  ok('Agenda: lo bloqueado deja de estar disponible', slots.filter((s) => s.time >= '15:00' && s.time < '17:00').every((s) => !s.available) && slots.find((s) => s.time === '17:00').available);
  const manual = await req('POST', '/api/agenda/appointments', { customerPhone: '59891112223', clientName: 'Prueba', date: day, time: '15:30' }, cookie);
  ok('Agenda: cargar un turno a mano dentro del bloqueo avisa que está bloqueado', manual.status === 409 && /bloqueado/.test(manual.body.error || ''), JSON.stringify(manual.body));
  const manualOk = await req('POST', '/api/agenda/appointments', { customerPhone: '59891112223', clientName: 'Pedro Ramírez', date: day, time: '17:00' }, cookie);
  ok('Agenda: cargar un turno a mano en un horario libre funciona', manualOk.status === 200, JSON.stringify(manualOk.body).slice(0, 120));
  ok('Agenda: pedido pendiente visible', /Lucía Pérez/.test(await page.locator('#agenda-requests').innerText().catch(() => '')));
  ok('Agenda: marca del asistente en el turno', await page.locator('.apt-block.by-bot').count() === 1);
  await page.goto(`${BASE}/agenda.html`, { waitUntil: 'networkidle' }); await sleep(500);
  await page.goto(`${BASE}/agenda.html?turno=${botApt}`, { waitUntil: 'networkidle' }); await sleep(900);
  await page.click('#sheet-close').catch(() => {}); await sleep(400);
  await page.evaluate(() => { const w = document.getElementById('timeline-wrap'); if (w) w.scrollTop = 0; window.scrollTo(0, 0); });
  await sleep(300);
  await page.screenshot({ path: path.join(SHOTS_DIR, '2-agenda-turno-confirmado-solo-390.png') });
  ok('Agenda: sin desborde horizontal', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

  // link "mover" del aviso
  // ── Links del aviso: abrirlos nunca cambia nada; hace falta sesión y un toque ──
  const aptState = () => { const d = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true }); const r = d.prepare('SELECT status, starts_at FROM agenda_appointments WHERE id = ?').get(botApt); d.close(); return r; };
  const before = aptState();
  // 1) como lo abre WhatsApp para la vista previa: GET sin sesión, sin JavaScript
  for (const a of ['cancelar', 'mover']) {
    const g = await req('GET', `/agenda.html?turno=${botApt}&accion=${a}`);
    ok(`Link "${a}" sin sesión (vista previa): responde la página y no cambia el turno`, g.status === 200 && JSON.stringify(aptState()) === JSON.stringify(before));
  }
  // 2) en un navegador sin sesión: va al login y vuelve al turno; nada cambia
  const anon = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const ap = await anon.newPage();
  ap.on('dialog', (d) => d.accept().catch(() => {})); // aunque alguien aceptara un diálogo, no debe haber ninguno
  await ap.goto(`${BASE}/agenda.html?turno=${botApt}&accion=cancelar`, { waitUntil: 'networkidle' }); await sleep(1500);
  ok('Link "Cancelarlo" sin sesión: manda al login', /\/login\.html/.test(ap.url()), ap.url());
  ok('Link "Cancelarlo" sin sesión: el turno sigue igual', JSON.stringify(aptState()) === JSON.stringify(before));
  ok('Login guarda a dónde volver', decodeURIComponent(ap.url()).includes(`/agenda.html?turno=${botApt}&accion=cancelar`), ap.url());
  await ap.fill('#email', EMAIL); await ap.fill('#password', PASS); await ap.click('button[type=submit]');
  await ap.waitForURL(/agenda\.html/, { timeout: 8000 }).catch(() => {}); await sleep(1500);
  ok('Después del login vuelve al turno del link', /agenda\.html/.test(ap.url()) && await ap.locator('#apt-sheet.open').count() === 1, ap.url());
  ok('Después del login, sin tocar nada: el turno sigue igual', JSON.stringify(aptState()) === JSON.stringify(before));
  await anon.close();
  // 3) con sesión, sin tocar el botón: nada cambia; con el toque, sí
  await page.goto(`${BASE}/agenda.html?turno=${botApt}&accion=cancelar`, { waitUntil: 'networkidle' }); await sleep(2000);
  ok('Link "Cancelarlo" con sesión, sin tocar: el turno sigue confirmado', JSON.stringify(aptState()) === JSON.stringify(before));
  ok('Link "Cancelarlo": muestra el turno y pide tocar el botón', /Tocá "Cancelar turno"/.test(await page.locator('#sheet-body').innerText()));
  await page.screenshot({ path: path.join(SHOTS_DIR, '4-link-cancelar-pide-toque-390.png') });
  await page.goto(`${BASE}/agenda.html?turno=${botApt}&accion=mover`, { waitUntil: 'networkidle' }); await sleep(1500);
  ok('Link "Moverlo" con sesión, sin tocar: no abre nada solo y el turno sigue igual', await page.locator('#apt-modal.open').count() === 0 && JSON.stringify(aptState()) === JSON.stringify(before));
  await page.click('#btn-detail-move'); await sleep(500);
  ok('Tocar "Mover" abre los horarios', await page.locator('#apt-modal.open').count() === 1 && /Mover turno/.test(await page.locator('#modal-title').innerText()));
  await page.waitForSelector('#m-slots button', { timeout: 5000 }).catch(() => {});
  ok('Se cargan los horarios del día', await page.locator('#m-slots button').count() > 0);
  ok('Abrir los horarios sin guardar no mueve el turno', JSON.stringify(aptState()) === JSON.stringify(before));
  await page.goto(`${BASE}/agenda.html?turno=${botApt}&accion=cancelar`, { waitUntil: 'networkidle' }); await sleep(1200);
  page.removeAllListeners('dialog'); page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.click('#btn-detail-cancel'); await sleep(1500);
  ok('Tocar "Cancelar turno" y confirmar: recién ahí se cancela', aptState().status === 'cancelled');
  ok('Sin errores de JavaScript en las pantallas', pageErrors.length === 0, pageErrors.join(' | '));

  await browser.close();
  console.log(`\nCapturas en ${SHOTS_DIR}`);
  console.log(`tests — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
