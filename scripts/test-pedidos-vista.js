#!/usr/bin/env node
'use strict';
// Pedidos de turno sin confirmar a la vista, "Ver en grande" y nombre de servicios (caso real de
// un consultorio: el asistente anotó un pedido para el miércoles a las 10, el equipo miró la
// agenda en ese horario y no vio nada).
//  1. El pedido se dibuja en su día y hora con "Por confirmar". Al confirmarlo pasa a ser un turno.
//  2. "Ver en grande" agranda la agenda, saca el menú y se recuerda.
//  3. Admin: cambiarle el nombre a un servicio sin perder sus turnos; ver pedidos y turnos de un día.
// Run: node scripts/test-pedidos-vista.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3393;
const DB_DIR = '/tmp/test-pedidos-vista';
const SHOTS = process.env.SHOTS_DIR || '';
let passed = 0, failed = 0, srv = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 600) : '')); failed++; } };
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
const mvd = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date(ms));
const D = (n) => mvd(Date.now() + n * 86_400_000);
const D1 = D(1), D2 = D(2);
const utc = (d, hhmm) => new Date(`${d}T${hhmm}:00-03:00`).toISOString();

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  const HOURS = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['09:00', '20:00']]])));
  const owner = cookieOf(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' }));
  await req('PUT', '/api/business', { name: 'Dental Test', business_hours: HOURS }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const other = cookieOf(await req('POST', '/auth/register', { email: 'otro@test.com', password: 'Clave1234!', name: 'Otro' }));
  await req('PUT', '/api/business', { name: 'Otro', business_hours: HOURS }, other);
  const otherId = (await req('GET', '/api/business', null, other)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1, agenda_auto_confirm = 0 WHERE id IN (?, ?)`).run(id, otherId);
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  ok('negocio y admin listos', !!id && !!admin);

  // ── Servicios: cambiar el nombre ──────────────────────────────────────────
  console.log('\nServicios: cambiar el nombre');
  let r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Consulta diagnóstica (sin costo): 15\nAjuste: 15\nDiagnóstico control: 15\nBlanqueamiento: 30' }, admin);
  ok('carga los servicios', r.status === 200 && r.body.services.length === 4, JSON.stringify(r.body));
  const svcId = (n) => w.prepare('SELECT id FROM agenda_services WHERE business_id = ? AND active = 1 AND name = ?').get(id, n)?.id;
  const controlId = svcId('Diagnóstico control');
  // Un turno con ese servicio: tiene que seguirlo después del cambio de nombre.
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: `${D1}\t15:00\tPaciente Control\tDiagnóstico control\t099300001\t\t1\t15`, apply: true }, admin);
  w.prepare('UPDATE agenda_appointments SET service_id = ? WHERE business_id = ? AND client_name = ?').run(controlId, id, 'Paciente Control');
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Diagnóstico control -> Consulta: 15' }, admin);
  ok('"Viejo -> Nuevo: minutos" cambia el nombre', r.status === 200 && r.body.renombrados?.[0] === 'Diagnóstico control → Consulta'
    && r.body.services.some((s) => s.name === 'Consulta' && s.duration_min === 15) && !r.body.services.some((s) => s.name === 'Diagnóstico control'), JSON.stringify(r.body));
  ok('es el mismo servicio (mismo id), no uno nuevo', svcId('Consulta') === controlId && r.body.services.length === 4 && (r.body.nuevos || []).length === 0);
  const apts1 = (await req('GET', `/api/agenda/appointments?date=${D1}`, null, owner)).body;
  ok('el turno que tenía ese servicio ahora dice el nombre nuevo', apts1.find((a) => a.client_name === 'Paciente Control')?.service_name === 'Consulta', JSON.stringify(apts1.map((a) => [a.client_name, a.service_name])));
  ok('el otro servicio parecido queda igual', !!svcId('Consulta diagnóstica (sin costo)'));
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste -> Consulta: 15' }, admin);
  ok('no deja dos servicios con el mismo nombre', r.status === 400 && /ya hay un servicio llamado "Consulta"/i.test(r.body.error) && !!svcId('Ajuste'), JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'No Existe -> Otro: 15' }, admin);
  ok('avisa si el servicio a cambiar no existe', r.status === 400 && /no hay un servicio llamado "No Existe"/i.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Consulta => Consulta: 20\nPrótesis: 15' }, admin);
  ok('en la misma tanda: corrige una duración y agrega otro', r.status === 200 && r.body.services.find((s) => s.name === 'Consulta').duration_min === 20 && r.body.nuevos.join() === 'Prótesis', JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Consulta: 15' }, admin);
  ok('la forma de siempre ("Nombre: minutos") sigue andando', r.status === 200 && r.body.services.find((s) => s.name === 'Consulta').duration_min === 15 && r.body.services.length === 5);
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'A -> B' }, admin);
  ok('una línea mal escrita no guarda nada y explica cómo va', r.status === 400 && /Nombre viejo -> Nombre nuevo: minutos/.test(r.body.error), JSON.stringify(r.body));
  ok('sin admin no se puede', (await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste -> X: 15' }, owner)).status !== 200 && !!svcId('Ajuste'));

  // ── Un pedido que el asistente dejó para confirmar ────────────────────────
  console.log('\nPedido sin confirmar');
  const conv = w.prepare('INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)').run(id, '59899400001').lastInsertRowid;
  const diagId = svcId('Consulta diagnóstica (sin costo)');
  const mkReq = (code, name, d, from, to, biz = id, c = conv) => w.prepare(`INSERT INTO pending_bookings (business_id, conversation_id, customer_phone, client_name, reason, slots, slot_code, agenda_meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(biz, c, '59899400001', name, 'Consulta diagnóstica (sin costo)', JSON.stringify([`${d} a las ${from}`]), code,
    JSON.stringify({ kind: 'slot', serviceId: biz === id ? diagId : null, startsAt: utc(d, from), endsAt: utc(d, to), oldId: null })).lastInsertRowid;
  const reqId = mkReq('AB', 'Paula Pedido', D1, '10:00', '10:15');
  mkReq('AC', 'Pedido Encimado', D1, '15:00', '15:15');           // mismo horario que un turno que ya está
  const conv2 = w.prepare('INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)').run(otherId, '59899400009').lastInsertRowid;
  mkReq('ZZ', 'De Otro Negocio', D1, '11:00', '11:15', otherId, conv2);

  r = await req('GET', '/api/agenda/requests', null, owner);
  const mine = r.body.find((q) => q.id === reqId);
  ok('el panel recibe el pedido con hora de inicio y de fin', r.status === 200 && r.body.length === 2 && mine?.starts_at === utc(D1, '10:00') && mine?.ends_at === utc(D1, '10:15'), JSON.stringify(r.body));
  ok('y no ve pedidos de otro negocio', !r.body.some((q) => q.client_name === 'De Otro Negocio'));
  r = await req('GET', `/admin/api/agenda-requests/${id}`, null, admin);
  ok('admin: ve los pedidos sin confirmar, con el celular tapado', r.status === 200 && r.body.requests.length === 2 && r.body.requests[0].phone === '…0001'
    && !JSON.stringify(r.body).includes('59899400001'), JSON.stringify(r.body));
  r = await req('GET', `/admin/api/agenda-turnos/${id}?date=${D1}`, null, admin);
  ok('admin: ve los turnos de un día, con el celular tapado', r.status === 200 && r.body.turnos.length === 1 && r.body.turnos[0].client_name === 'Paciente Control'
    && r.body.turnos[0].service === 'Consulta' && r.body.turnos[0].phone === '…0001' && !JSON.stringify(r.body).includes('099300001'), JSON.stringify(r.body));
  const aptId = r.body.turnos[0].id;
  r = await req('GET', `/admin/api/agenda-turnos/${id}?apt=${aptId}`, null, admin);
  ok('admin: busca un turno por su número', r.status === 200 && r.body.turnos[0].id === aptId);
  ok('admin: un turno de otro negocio no aparece', (await req('GET', `/admin/api/agenda-turnos/${otherId}?apt=${aptId}`, null, admin)).status === 404);
  ok('admin: pide la fecha bien escrita', (await req('GET', `/admin/api/agenda-turnos/${id}?date=mañana`, null, admin)).status === 400);
  ok('sin admin no se ven', (await req('GET', `/admin/api/agenda-requests/${id}`, null, owner)).status !== 200
    && (await req('GET', `/admin/api/agenda-turnos/${id}?date=${D1}`, null, owner)).status !== 200);

  // ── Panel ─────────────────────────────────────────────────────────────────
  console.log('\nPanel');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const login = async (ctx) => ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const goDay = async (page, d) => {
    await page.evaluate((dd) => { try { localStorage.setItem('daxos-agenda-view', 'day'); } catch (_) {} }, d);
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await page.waitForSelector('#timeline .timeline-hour', { timeout: 10000 });
    await page.click('#btn-next');
    await page.waitForFunction(() => document.querySelectorAll('#timeline .apt-block').length >= 1, null, { timeout: 8000 });
  };

  for (const vp of [{ width: 1366, height: 800, name: 'escritorio' }, { width: 390, height: 800, name: 'celular' }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await login(ctx);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    let dialogs = 0; page.on('dialog', (d) => { dialogs++; d.dismiss().catch(() => {}); });
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await goDay(page, D1);
    await page.waitForSelector('#timeline .apt-block.pending', { timeout: 8000 });
    const pend = await page.$$eval('#timeline .apt-block.pending', (els) => els.map((e) => { const b = e.getBoundingClientRect(); const p = e.parentElement.getBoundingClientRect();
      return { text: e.textContent.trim().replace(/\s+/g, ' '), hour: e.parentElement.dataset.hour, half: e.classList.contains('half'), left: Math.round(b.left - p.left), w: Math.round(b.width), pw: Math.round(p.width),
        dashed: getComputedStyle(e).borderTopStyle, clipped: [...e.querySelectorAll('.ab-name')].some((n) => n.scrollWidth > n.clientWidth + 1) }; }));
    const paula = pend.find((p) => /Paula Pedido/.test(p.text));
    ok(`${vp.name}: el pedido se ve en su horario (10:00) y dice "Por confirmar"`, !!paula && paula.hour === '10' && /^10:00/.test(paula.text) && /Por confirmar/.test(paula.text) && paula.dashed === 'dashed', JSON.stringify(pend));
    ok(`${vp.name}: se lee el nombre entero`, !!paula && !paula.clipped, JSON.stringify(paula));
    const enc = pend.find((p) => /Pedido Encimado/.test(p.text));
    ok(`${vp.name}: si ya hay un turno a esa hora, el pedido va al costado y no lo tapa`, !!enc && enc.half && enc.left >= enc.pw / 2 - 2 && !paula.half, JSON.stringify(enc));
    const box = (await page.textContent('#agenda-requests')).replace(/\s+/g, ' ');
    ok(`${vp.name}: el cuadro de pedidos explica que todavía no están en la agenda`, /Pedidos de turno por confirmar \(2\)/.test(box) && /Todavía no están en la agenda: tocá Confirmar/.test(box), box.slice(0, 300));
    await page.click('#timeline .apt-block.pending:not(.half)');
    await page.waitForSelector(`.agenda-req-row.flash[data-req-row="${reqId}"]`, { timeout: 3000 }).catch(() => {});
    ok(`${vp.name}: tocar el pedido en la grilla lleva a su renglón para confirmarlo`, await page.$(`.agenda-req-row.flash[data-req-row="${reqId}"]`) !== null
      && await page.$eval(`.agenda-req-row[data-req-row="${reqId}"]`, (e) => { const b = e.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; }));
    ok(`${vp.name}: tocar un pedido no abre la ficha de un turno`, await page.$('#detail-work') === null);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pedido-${vp.name}.png`), fullPage: vp.width < 1024 });

    // ── Ver en grande ──
    const sizes = () => page.evaluate(() => { const b = document.querySelector('#timeline .apt-block:not(.pending)'); const n = b.querySelector('.ab-name');
      const sb = document.querySelector('.app-sidebar'); const ch = document.getElementById('achat');
      return { name: parseFloat(getComputedStyle(n).fontSize), h: b.getBoundingClientRect().height, w: document.getElementById('timeline').getBoundingClientRect().width,
        sidebar: !!sb && getComputedStyle(sb).display !== 'none', chat: !!ch && !ch.hidden && getComputedStyle(ch).display !== 'none', mini: getComputedStyle(document.querySelector('.agenda-left-sidebar')).display !== 'none',
        big: document.body.classList.contains('agenda-big'), btn: document.getElementById('btn-big').textContent.trim(), pressed: document.getElementById('btn-big').getAttribute('aria-pressed'),
        overflowX: document.documentElement.scrollWidth > innerWidth + 1,
        btnVisible: (() => { const r = document.getElementById('btn-big').getBoundingClientRect(); return r.width > 40 && r.left >= 0 && r.right <= innerWidth + 1; })() }; });
    const before = await sizes();
    ok(`${vp.name}: el botón "Ver en grande" está a la vista y la página no se desborda`, before.btn === 'Ver en grande' && before.pressed === 'false' && before.btnVisible && !before.overflowX && !before.big, JSON.stringify(before));
    await page.click('#btn-big');
    await page.waitForFunction(() => document.body.classList.contains('agenda-big') && document.querySelectorAll('#timeline .apt-block').length >= 1);
    await sleep(250);
    const big = await sizes();
    ok(`${vp.name}: en grande las letras y los turnos son más grandes`, big.big && big.name >= 16 && big.name > before.name && big.h > before.h * 1.25, JSON.stringify({ before, big }));
    ok(`${vp.name}: en grande queda solo la agenda (sin calendario chico${vp.width >= 1024 ? ', sin menú' : ''})`, !big.mini && !big.chat && (vp.width < 1024 || (!big.sidebar && big.w > before.w * 1.4)), JSON.stringify({ before, big }));
    ok(`${vp.name}: el botón pasa a "Vista normal", sigue a la vista y nada se desborda`, big.btn === 'Vista normal' && big.pressed === 'true' && big.btnVisible && !big.overflowX, JSON.stringify(big));
    // Los dos que comparten horario (turno + pedido) van mitad y mitad: ahí el texto puede terminar en "…".
    const bigBoxes = await page.$$eval('#timeline .apt-block', (els) => els.map((e) => { const b = e.getBoundingClientRect(); return {
      shared: e.classList.contains('half') || e.classList.contains('beside-pending'), left: b.left, right: b.right, top: b.top, bottom: b.bottom,
      clipped: [...e.querySelectorAll('.ab-name')].some((n) => n.scrollWidth > n.clientWidth + 1), cut: e.scrollHeight > e.clientHeight + 2 }; }));
    ok(`${vp.name}: en grande ningún turno queda cortado`, bigBoxes.length >= 3 && bigBoxes.every((b) => !b.cut && (b.shared || !b.clipped)), JSON.stringify(bigBoxes));
    const sh = bigBoxes.filter((b) => b.shared).sort((a, b) => a.left - b.left);
    ok(`${vp.name}: el turno y el pedido de la misma hora quedan lado a lado, sin taparse`, sh.length === 2 && sh[0].right <= sh[1].left + 1 && Math.abs(sh[0].top - sh[1].top) < 1, JSON.stringify(sh));
    ok(`${vp.name}: el pedido sigue a la vista en grande`, await page.$('#timeline .apt-block.pending') !== null && await page.$('#agenda-requests .agenda-req-row') !== null);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `grande-${vp.name}.png`), fullPage: vp.width < 1024 });
    if (vp.width >= 1024) {
      await page.click('#btn-view-week');
      await page.waitForSelector('#week-day-cols .apt-block.pending', { timeout: 8000 });
      const wk = await page.evaluate(() => { const row = document.querySelector('.week-hour-row'), tick = document.querySelector('.week-axis-tick');
        const p = [...document.querySelectorAll('#week-day-cols .apt-block.pending')].find((e) => /Paula/.test(e.textContent));
        const layer = p.parentElement.getBoundingClientRect(), b = p.getBoundingClientRect();
        const firstTick = parseInt(tick.textContent, 10);
        return { rowH: row.getBoundingClientRect().height, tickH: tick.getBoundingClientRect().height, top: Math.round(b.top - layer.top), firstTick, text: p.textContent.trim().replace(/\s+/g, ' ') }; });
      ok('semana en grande: el pedido está y cae en su hora', wk.rowH === 108 && wk.tickH === 108 && wk.top === Math.round((10 - wk.firstTick) * 108) && /Por confirmar/.test(wk.text), JSON.stringify(wk));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'grande-semana.png'), fullPage: false });
      await page.click('#btn-view-day');
      await page.waitForSelector('#timeline .apt-block', { timeout: 8000 });
    }
    await page.reload();
    await page.waitForSelector('#timeline .timeline-hour', { timeout: 10000 });
    ok(`${vp.name}: al volver a entrar sigue en grande`, await page.evaluate(() => document.body.classList.contains('agenda-big') && document.getElementById('btn-big').textContent.trim() === 'Vista normal'));
    await page.click('#btn-big');
    await page.waitForFunction(() => !document.body.classList.contains('agenda-big'));
    await page.click('#btn-next');
    await page.waitForFunction(() => document.querySelectorAll('#timeline .apt-block').length >= 1, null, { timeout: 8000 });
    await sleep(250);
    const back = await sizes();
    ok(`${vp.name}: "Vista normal" deja todo como estaba`, !back.big && back.name === before.name && Math.abs(back.h - before.h) < 1 && back.sidebar === before.sidebar && back.mini === before.mini && Math.abs(back.w - before.w) < 2, JSON.stringify({ before, back }));
    if (vp.width >= 1024) {
      await page.click('#btn-view-week');
      await page.waitForSelector('#week-day-cols .apt-block.pending', { timeout: 8000 });
      const wk = await page.evaluate(() => ({ rowH: document.querySelector('.week-hour-row').getBoundingClientRect().height, n: document.querySelectorAll('#week-day-cols .apt-block.pending').length }));
      ok('semana normal: los pedidos también se ven y la grilla mide lo de siempre', wk.rowH === 72 && wk.n === 2, JSON.stringify(wk));
      await page.click('#btn-view-day');
      await page.waitForSelector('#timeline .apt-block.pending', { timeout: 8000 });
    }
    ok(`${vp.name}: sin errores ni ventanas del navegador`, errors.length === 0 && dialogs === 0, errors.join(' | '));
    await ctx.close();
  }

  // ── Confirmar desde el cuadro: pasa a ser un turno ──
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
    await login(ctx);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await goDay(page, D1);
    await page.waitForSelector('#timeline .apt-block.pending', { timeout: 8000 });
    await page.click(`.agenda-req-row[data-req-row="${reqId}"] [data-act="confirm"]`);
    await page.waitForFunction(() => ![...document.querySelectorAll('#timeline .apt-block.pending')].some((e) => /Paula/.test(e.textContent))
      && [...document.querySelectorAll('#timeline .apt-block:not(.pending)')].some((e) => /Paula/.test(e.textContent)), null, { timeout: 8000 }).catch(() => {});
    const after = await page.$$eval('#timeline .apt-block', (els) => els.map((e) => ({ pending: e.classList.contains('pending'), text: e.textContent.trim().replace(/\s+/g, ' ') })));
    ok('al confirmar, el pedido pasa a ser un turno en ese mismo horario', after.some((b) => !b.pending && /^10:00.*Paula Pedido/.test(b.text)) && !after.some((b) => b.pending && /Paula/.test(b.text)), JSON.stringify(after));
    const row = w.prepare("SELECT starts_at, ends_at, status, service_id FROM agenda_appointments WHERE business_id = ? AND client_name = 'Paula Pedido'").get(id);
    ok('el turno quedó guardado con su hora y su servicio', row?.status === 'confirmed' && row.starts_at === utc(D1, '10:00') && row.ends_at === utc(D1, '10:15') && row.service_id === diagId, JSON.stringify(row));
    ok('queda un solo pedido por confirmar', /por confirmar \(1\)/.test(await page.textContent('#agenda-requests')));
    // El pedido encimado no entra: el horario ya tiene un turno.
    await page.click('.agenda-req-row [data-act="confirm"]');
    await sleep(700);
    ok('un pedido en un horario ya ocupado no se agenda encima', w.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND client_name = 'Pedido Encimado'").get(id).n === 0
      && w.prepare("SELECT status FROM pending_bookings WHERE slot_code = 'AC'").get().status === 'pending');
    // Un día sin turnos pero con un pedido no dice "Sin turnos este día".
    mkReq('AD', 'Solo Pedido', D2, '11:00', '11:30');
    await page.click('#btn-next');
    // Se espera el pedido de ESE día: el del día anterior sigue dibujado un instante.
    await page.waitForFunction(() => [...document.querySelectorAll('#timeline .apt-block.pending')].some((b) => /Solo Pedido/.test(b.textContent)), null, { timeout: 8000 }).catch(() => {});
    ok('un día con solo un pedido lo muestra y no dice "Sin turnos este día"', await page.$eval('#view-no-apts', (e) => getComputedStyle(e).display === 'none')
      && /11:00 Solo Pedido · Por confirmar/.test((await page.textContent('#timeline .apt-block.pending')).replace(/\s+/g, ' ')),
      (await page.textContent('#timeline .apt-block.pending')).replace(/\s+/g, ' '));
    ok('sin errores en la página', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // ── El equipo ya cargó a mano ese mismo turno: confirmar no lo duplica ni da "horario completo" ──
  {
    const soloId = w.prepare("SELECT id FROM pending_bookings WHERE slot_code = 'AD'").get().id;
    const made = await req('POST', '/api/agenda/appointments', { serviceId: diagId, customerPhone: '099 400 001', clientName: 'Solo Pedido', date: D2, time: '11:00' }, owner);
    ok('el equipo carga a mano el turno del mismo paciente a la misma hora', made.status === 200 || made.status === 201, JSON.stringify(made.body));
    const conf = await req('POST', `/api/agenda/requests/${soloId}/confirm`, {}, owner);
    const n = w.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed' AND starts_at = ?").get(id, utc(D2, '11:00')).n;
    ok('confirmar ese pedido lo da por resuelto con el turno que ya estaba, sin duplicarlo', conf.status === 200 && n === 1
      && w.prepare("SELECT status FROM pending_bookings WHERE id = ?").get(soloId).status === 'confirmed', JSON.stringify(conf.body) + ' n=' + n);
    // Otro paciente a esa misma hora sigue sin poder entrar (capacidad 1).
    const otroId = mkReq('AE', 'Otro Paciente', D2, '11:00', '11:30');
    w.prepare("UPDATE pending_bookings SET customer_phone = '59899400777' WHERE id = ?").run(otroId);
    const conf2 = await req('POST', `/api/agenda/requests/${otroId}/confirm`, {}, owner);
    ok('un pedido de otro paciente a esa hora sigue avisando que está completo', conf2.status === 409 && /completo/.test(conf2.body.error || ''), JSON.stringify(conf2.body));
  }

  // ── Fuera de la agenda, "en grande" no esconde el menú ──
  {
    w.prepare('UPDATE businesses SET agenda_enabled = 0 WHERE id = ?').run(otherId);
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
    await ctx.addCookies([{ name: other.split('=')[0], value: other.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await page.evaluate(() => localStorage.setItem('daxos-agenda-big', '1'));
    await page.reload();
    await page.waitForSelector('#view-disabled', { state: 'visible', timeout: 10000 });
    ok('con la agenda apagada el menú sigue a la vista aunque haya quedado "en grande"', await page.evaluate(() => !document.body.classList.contains('agenda-big')
      && getComputedStyle(document.querySelector('.app-sidebar')).display !== 'none'));
    await ctx.close();
  }

  // ── El formulario no deja que el navegador complete solo el celular ──
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
    await login(ctx);
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await page.waitForSelector('#timeline .timeline-hour', { timeout: 10000 });
    ok('nombre y celular del turno: el navegador no los completa solo', await page.evaluate(() => ['m-phone', 'm-name'].every((i) => document.getElementById(i).getAttribute('autocomplete') === 'off')));
    await ctx.close();
  }

  // ── Admin: la tarjeta de servicios explica cómo cambiar un nombre ──
  {
    const actx = await browser.newContext();
    await actx.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const pa = await actx.newPage();
    const aerr = []; pa.on('pageerror', (e) => aerr.push(e.message));
    await pa.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
    await pa.waitForFunction(() => /Servicios de hoy/.test(document.getElementById('svc-status')?.textContent || ''), null, { timeout: 10000 });
    ok('admin: la tarjeta dice cómo cambiar el nombre', /Nombre viejo -> Nombre nuevo: 15/.test(await pa.textContent('#svc-status')));
    await pa.fill('#svc-text', 'Blanqueamiento -> Blanqueamiento dental: 30');
    await pa.click('#svc-save'); await pa.click('#svc-save');
    await pa.waitForFunction(() => /Guardado/.test(document.getElementById('svc-status').textContent), null, { timeout: 8000 });
    ok('admin: cambia el nombre desde la tarjeta y lo confirma', /Con nombre nuevo: Blanqueamiento → Blanqueamiento dental/.test(await pa.textContent('#svc-status')) && !!svcId('Blanqueamiento dental') && !svcId('Blanqueamiento'),
      await pa.textContent('#svc-status'));
    ok('admin: sin errores en la página', aerr.length === 0, aerr.join(' | '));
    await actx.close();
  }
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
