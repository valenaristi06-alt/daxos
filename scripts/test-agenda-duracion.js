#!/usr/bin/env node
'use strict';
// Al cargar un turno a mano se elige cuánto dura (caso real de un consultorio: había un turno a
// las 17:00 y otro a las 17:30, y no había forma de cargar uno a las 17:15: sin servicio el turno
// nuevo duraba media hora, las horas se ofrecían solo en punto y y media, y el error no decía
// con qué se pisaba).
//  1. Las horas del formulario van cada 15 minutos (o menos si el turno es más corto).
//  2. La duración se ve y se cambia en el formulario; el turno se guarda con esa duración.
//  3. Si se pisa con otro turno, el mensaje dice con cuál y de qué hora a qué hora iría.
//  4. Al mover un turno, su propio lugar no figura como ocupado y conserva su duración.
// Run: node scripts/test-agenda-duracion.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3395;
const DB_DIR = '/tmp/test-agenda-duracion';
const SHOTS = process.env.SHOTS_DIR || '';
let passed = 0, failed = 0, srv = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 700) : '')); failed++; } };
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

  // Mismo horario que el caso real: de 15:00 a 20:30 (y de mañana de 10:00 a 12:30).
  const HOURS = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['10:00', '12:30'], ['15:00', '20:30']]])));
  const owner = cookieOf(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' }));
  await req('PUT', '/api/business', { name: 'Dental Test', business_hours: HOURS }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const other = cookieOf(await req('POST', '/auth/register', { email: 'otro@test.com', password: 'Clave1234!', name: 'Otro' }));
  await req('PUT', '/api/business', { name: 'Otro', business_hours: HOURS }, other);
  const otherId = (await req('GET', '/api/business', null, other)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1, agenda_capacity = 1, agenda_slot_min = 30 WHERE id IN (?, ?)`).run(id, otherId);
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste: 15\nAtención: 30\nControl largo: 45' }, admin);
  const svcId = (n) => w.prepare('SELECT id FROM agenda_services WHERE business_id = ? AND active = 1 AND name = ?').get(id, n)?.id;
  const row = (name) => w.prepare("SELECT id, starts_at, ends_at, service_id, status FROM agenda_appointments WHERE business_id = ? AND client_name = ? AND status = 'confirmed'").get(id, name);
  const slots = async (qs, c = owner) => (await req('GET', `/api/agenda/slots?${qs}`, null, c));
  const times = (r) => r.body.slots.map((s) => s.time);
  const free = (r, t) => r.body.slots.find((s) => s.time === t)?.available;
  const add = (b, c = owner) => req('POST', '/api/agenda/appointments', b, c);
  ok('negocio listo', !!id && !!svcId('Ajuste'));

  // ── Horas del formulario ──────────────────────────────────────────────────
  console.log('\nHoras que ofrece el formulario');
  let r = await slots(`date=${D1}`);
  ok('sin servicio: la duración es la del negocio (30) y viene en la respuesta', r.status === 200 && r.body.duration_min === 30 && r.body.default_min === 30, JSON.stringify(r.body).slice(0, 200));
  ok('sin servicio: ahora también se puede empezar a y cuarto y a menos cuarto', ['15:00', '15:15', '15:30', '15:45', '17:15'].every((t) => times(r).includes(t)), times(r).join(' '));
  ok('la última hora es la que todavía entra antes de cerrar (20:00 para media hora, no 20:15)', times(r).includes('20:00') && !times(r).includes('20:15') && times(r).includes('12:00') && !times(r).includes('12:15'), times(r).join(' '));
  r = await slots(`date=${D1}&serviceId=${svcId('Ajuste')}`);
  ok('servicio de 15 minutos: cada 15, hasta 20:15', r.body.duration_min === 15 && times(r).includes('17:15') && times(r).includes('20:15') && !times(r).includes('17:10'), times(r).join(' '));
  r = await slots(`date=${D1}&serviceId=${svcId('Control largo')}`);
  ok('servicio de 45 minutos: también cada 15 (antes saltaba de a 45)', r.body.duration_min === 45 && ['15:00', '15:15', '15:30'].every((t) => times(r).includes(t)) && times(r).includes('19:45') && !times(r).includes('20:00'), times(r).join(' '));
  r = await slots(`date=${D1}&dur=10`);
  ok('duración elegida de 10 minutos: cada 10', r.body.duration_min === 10 && ['17:00', '17:10', '17:20'].every((t) => times(r).includes(t)) && !times(r).includes('17:15'), times(r).join(' '));
  r = await slots(`date=${D1}&dur=5`);
  ok('duración elegida de 5 minutos: cada 5', r.body.duration_min === 5 && ['17:00', '17:05', '17:10', '20:25'].every((t) => times(r).includes(t)));
  r = await slots(`date=${D1}&serviceId=${svcId('Atención')}&dur=15`);
  ok('la duración elegida le gana a la del servicio (y se informa cuál era la del servicio)', r.body.duration_min === 15 && r.body.default_min === 30 && times(r).includes('20:15'));
  for (const bad of ['3', '500', 'x', '12.5', '0', '-15'])
    ok(`duración "${bad}" → no, con mensaje claro`, await slots(`date=${D1}&dur=${bad}`).then((x) => x.status === 400 && /de 5 a 240 minutos/.test(x.body.error)));

  // ── El caso real: 17:00 (5 min), 17:30 (30 min) y hay que cargar uno a las 17:15 ──
  console.log('\nCargar un turno entre dos');
  r = await add({ customerPhone: '099 500 001', clientName: 'Emma Corta', date: D1, time: '17:00', durationMin: 5, serviceId: svcId('Ajuste') });
  ok('turno de 5 minutos con un servicio de 15: vale la duración elegida', r.status === 200 && row('Emma Corta')?.ends_at === utc(D1, '17:05') && row('Emma Corta').service_id === svcId('Ajuste'), JSON.stringify(r.body).slice(0, 200));
  r = await add({ customerPhone: '099 500 002', clientName: 'Gloria Media', date: D1, time: '17:30' });
  ok('sin elegir duración ni servicio: media hora, como siempre', r.status === 200 && row('Gloria Media')?.ends_at === utc(D1, '18:00'));
  r = await slots(`date=${D1}`);
  ok('con media hora, 17:15 figura ocupado (se pisa con el de 17:30)', free(r, '17:00') === false && free(r, '17:15') === false && free(r, '17:30') === false && free(r, '18:00') === true, JSON.stringify(r.body.slots.filter((s) => s.time >= '16:45' && s.time <= '18:15')));
  r = await add({ customerPhone: '099 500 003', clientName: 'Nueva Paciente', date: D1, time: '17:15' });
  ok('cargarlo de media hora → no entra', r.status === 409 && !row('Nueva Paciente'));
  ok('y el mensaje dice cuánto dura, de qué hora a qué hora iría y con qué turno se pisa', /dura 30 minutos/.test(r.body.error) && /de 17:15 a 17:45/.test(r.body.error)
    && /se pisa con el turno de Gloria Media \(17:30 a 18:00\)/.test(r.body.error) && /duración más corta/.test(r.body.error), r.body.error);
  ok('el mensaje no muestra nada técnico', !/SLOT|undefined|null|NaN|T\d\d:\d\d:\d\d/.test(r.body.error), r.body.error);
  r = await slots(`date=${D1}&dur=15`);
  ok('con 15 minutos, 17:15 está libre', free(r, '17:15') === true && free(r, '17:00') === false && free(r, '17:30') === false, JSON.stringify(r.body.slots.filter((s) => s.time >= '16:45' && s.time <= '18:15')));
  r = await add({ customerPhone: '099 500 003', clientName: 'Nueva Paciente', date: D1, time: '17:15', durationMin: 15 });
  ok('cargarlo de 15 minutos → entra justo entre los dos', r.status === 200 && row('Nueva Paciente')?.starts_at === utc(D1, '17:15') && row('Nueva Paciente').ends_at === utc(D1, '17:30'), JSON.stringify(r.body).slice(0, 200));
  r = await add({ customerPhone: '099 500 004', clientName: 'Pisa Dos', date: D1, time: '17:05', durationMin: 20 });
  ok('si se pisa con más de uno, nombra el primero', r.status === 409 && /se pisa con el turno de Nueva Paciente \(17:15 a 17:30\)/.test(r.body.error) && /de 17:05 a 17:25/.test(r.body.error), r.body.error);
  r = await add({ customerPhone: '099 500 004', clientName: 'Justo Diez', date: D1, time: '17:05', durationMin: 10 });
  ok('10 minutos de 17:05 a 17:15 → entra (no se pisa con el que termina ni con el que empieza)', r.status === 200 && row('Justo Diez')?.ends_at === utc(D1, '17:15'));
  for (const bad of [3, 500, 'x', 12.5, 0])
    ok(`cargar con duración ${JSON.stringify(bad)} → no, con mensaje claro`, await add({ customerPhone: '099 500 009', clientName: 'Mala', date: D2, time: '16:00', durationMin: bad }).then((x) => x.status === 400 && /de 5 a 240 minutos/.test(x.body.error)) && !row('Mala'));
  r = await add({ customerPhone: '099 500 005', clientName: 'Fuera', date: D1, time: '20:15', durationMin: 30 });
  ok('un turno que terminaría después de cerrar sigue sin entrar', r.status === 400 && /fuera del horario/.test(r.body.error));
  r = await add({ customerPhone: '099 500 005', clientName: 'Al Cierre', date: D1, time: '20:15', durationMin: 15 });
  ok('pero con 15 minutos a las 20:15 sí', r.status === 200 && row('Al Cierre')?.ends_at === utc(D1, '20:30'));

  // ── Mover un turno ────────────────────────────────────────────────────────
  console.log('\nMover un turno');
  const glo = row('Gloria Media');
  r = await slots(`date=${D1}&apt=${glo.id}`);
  ok('al mover: se usa la duración real del turno y su propio lugar figura libre', r.body.duration_min === 30 && free(r, '17:30') === true && free(r, '17:15') === false && free(r, '18:00') === true, JSON.stringify(r.body.slots.filter((s) => s.time >= '17:00' && s.time <= '18:15')));
  const emma = row('Emma Corta');
  r = await slots(`date=${D2}&apt=${emma.id}`);
  ok('al mover un turno de 5 minutos: horas cada 5', r.body.duration_min === 5 && times(r).includes('17:05'));
  ok('un turno de otro negocio no cambia nada', await slots(`date=${D1}&apt=${glo.id}`, other).then((x) => x.status === 200 && x.body.duration_min === 30 && x.body.slots.every((s) => s.available)));
  r = await req('PATCH', `/api/agenda/appointments/${glo.id}/reschedule`, { date: D1, time: '17:00' }, owner);
  ok('mover encima de otro → no, y dice con cuál se pisa', r.status === 409 && /dura 30 minutos/.test(r.body.error) && /de 17:00 a 17:30/.test(r.body.error) && /se pisa con el turno de Emma Corta \(17:00 a 17:05\)/.test(r.body.error), r.body.error);
  r = await req('PATCH', `/api/agenda/appointments/${glo.id}/reschedule`, { date: D1, time: '17:45' }, owner);
  ok('mover 15 minutos más tarde (se pisa solo con su lugar viejo) → sí', r.status === 200 && row('Gloria Media')?.starts_at === utc(D1, '17:45') && row('Gloria Media').ends_at === utc(D1, '18:15'), JSON.stringify(r.body).slice(0, 200));

  // ── El asistente sigue ofreciendo como antes ──────────────────────────────
  {
    const agenda = require(path.join(ROOT, 'src/agenda.js'));
    process.env.DB_DIR = DB_DIR;
    const biz = { id: otherId, business_hours: HOURS, agenda_capacity: 1, special_days: null };
    const all = agenda.getAllSlotsForDate(biz, D2, 30).map((s) => s.time);
    ok('la lista sin "cada 15" (la que usa el resto del sistema) no cambió: media hora de a media hora', all.includes('15:00') && all.includes('15:30') && !all.includes('15:15'), all.slice(0, 8).join(' '));
  }

  // ── Panel ─────────────────────────────────────────────────────────────────
  console.log('\nPanel');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  for (const vp of [{ width: 1366, height: 800, name: 'escritorio' }, { width: 390, height: 800, name: 'celular' }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    let dialogs = 0; page.on('dialog', (d) => { dialogs++; d.dismiss().catch(() => {}); });
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await page.evaluate(() => { try { localStorage.setItem('daxos-agenda-view', 'day'); localStorage.setItem('daxos-agenda-big', '0'); } catch (_) {} });
    await page.reload();
    await page.waitForSelector('#timeline .timeline-hour', { timeout: 10000 });
    await page.click('#btn-next'); await page.click('#btn-next');          // D2: día sin turnos
    await page.waitForFunction((d) => document.getElementById('agenda-date-label') && true, D2);
    await sleep(300);
    await page.click(vp.width >= 1024 ? '#btn-add-apt-header' : '#btn-add-apt-fab');
    await page.waitForSelector('#m-slots .slot-btn', { timeout: 8000 });
    const slotTimes = () => page.$$eval('#m-slots .slot-btn', (els) => els.map((e) => e.dataset.time + (e.disabled ? '×' : '')));
    // ¿La hora está en la lista? (libre u ocupada: en la pasada de celular ya existe el turno que cargó la de escritorio)
    const listed = async (...ts) => { const all = (await slotTimes()).map((t) => t.replace('×', '')); return ts.every((t) => all.includes(t)); };
    const durState = () => page.evaluate(() => { const s = document.getElementById('m-dur'); return { value: s.value, label: s.options[s.selectedIndex]?.textContent, n: s.options.length,
      shown: getComputedStyle(document.getElementById('m-dur-field')).display !== 'none', lbl: document.querySelector('label[for="m-dur"]').textContent }; });
    let ds = await durState();
    ok(`${vp.name}: el formulario muestra "Duración" con la del negocio (media hora)`, ds.shown && ds.lbl === 'Duración' && ds.value === '30' && ds.label === '30 minutos (media hora)' && ds.n === 9, JSON.stringify(ds));
    ok(`${vp.name}: las horas ya incluyen y cuarto`, await listed('17:15', '17:30', '15:45'), (await slotTimes()).join(' '));
    await page.selectOption('#m-svc', String(svcId('Ajuste')));
    await page.waitForFunction(() => document.getElementById('m-dur').value === '15', null, { timeout: 5000 }).catch(() => {});
    ds = await durState();
    ok(`${vp.name}: al elegir un servicio, la duración pasa a la de ese servicio`, ds.value === '15' && ds.label === '15 minutos', JSON.stringify(ds));
    await page.selectOption('#m-dur', '10');
    await page.waitForFunction(() => [...document.querySelectorAll('#m-slots .slot-btn')].some((b) => b.dataset.time === '17:10'), null, { timeout: 5000 }).catch(() => {});
    ok(`${vp.name}: al cambiar la duración a 10 minutos, las horas se arman de nuevo (17:10, 17:20)`, await listed('17:10', '17:20') && !(await listed('17:15')) && (await durState()).value === '10', (await slotTimes()).slice(0, 40).join(' '));
    await page.fill('#m-date', D2); await page.dispatchEvent('#m-date', 'change');
    await page.waitForSelector('#m-slots .slot-btn', { timeout: 5000 });
    ok(`${vp.name}: al cambiar la fecha se mantiene la duración elegida`, (await durState()).value === '10' && await listed('17:10'));
    const who = `Panel ${vp.name}`;
    await page.fill('#m-phone', vp.width >= 1024 ? '099 600 001' : '099 600 002');
    await page.fill('#m-name', who);
    await page.click(vp.width >= 1024 ? '#m-slots .slot-btn[data-time="17:10"]' : '#m-slots .slot-btn[data-time="18:20"]');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `duracion-${vp.name}.png`) });
    await page.click('#modal-save');
    await page.waitForFunction(() => !document.getElementById('apt-modal').classList.contains('open'), null, { timeout: 8000 }).catch(() => {});
    const saved = row(who);
    const t0 = vp.width >= 1024 ? '17:10' : '18:20', t1 = vp.width >= 1024 ? '17:20' : '18:30';
    ok(`${vp.name}: el turno queda guardado con la duración elegida (10 minutos) y su servicio`, saved?.starts_at === utc(D2, t0) && saved.ends_at === utc(D2, t1) && saved.service_id === svcId('Ajuste'), JSON.stringify(saved));
    await page.waitForFunction((n) => [...document.querySelectorAll('#timeline .apt-block')].some((b) => b.textContent.includes(n)), who, { timeout: 8000 }).catch(() => {});
    ok(`${vp.name}: y aparece en la agenda`, await page.$$eval('#timeline .apt-block', (els, n) => els.some((b) => b.textContent.includes(n)), who));
    // En la prueba no hay WhatsApp conectado: el panel avisa que no pudo avisarle al cliente. Se cierra ese aviso.
    await page.waitForSelector('#notice-failed-overlay', { timeout: 4000 }).catch(() => {});
    await page.evaluate(() => document.getElementById('notice-failed-overlay')?.remove());

    // Escribir una hora que se pisa: el mensaje explica con cuál.
    await page.click(vp.width >= 1024 ? '#btn-add-apt-header' : '#btn-add-apt-fab');
    await page.waitForSelector('#m-slots .slot-btn', { timeout: 8000 });
    ok(`${vp.name}: un formulario nuevo vuelve a empezar con la duración del negocio`, (await durState()).value === '30');
    await page.fill('#m-phone', '099 600 009'); await page.fill('#m-name', 'Se Pisa');
    await page.click('#m-other-btn');
    await page.fill('#m-time-manual', vp.width >= 1024 ? '17:00' : '18:00');
    await page.click('#modal-save');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('modal-error')).display !== 'none' && document.getElementById('modal-error').textContent.length > 5, null, { timeout: 6000 }).catch(() => {});
    const errTxt = await page.textContent('#modal-error');
    ok(`${vp.name}: si se pisa, el formulario dice con qué turno y sigue abierto`, new RegExp(`se pisa con el turno de ${who} \\(${t0} a ${t1}\\)`).test(errTxt) && /dura 30 minutos/.test(errTxt)
      && await page.evaluate(() => document.getElementById('apt-modal').classList.contains('open')) && !row('Se Pisa'), errTxt);
    const fits = await page.evaluate(() => { const e = document.getElementById('modal-error').getBoundingClientRect(), m = document.getElementById('apt-modal').getBoundingClientRect();
      return e.left >= m.left - 1 && e.right <= m.right + 1 && document.documentElement.scrollWidth <= innerWidth + 1; });
    ok(`${vp.name}: el mensaje entra en el formulario sin desbordar`, fits);
    await sleep(250);
    // A la vista = dentro de la pantalla y sin nada encima (ni los botones fijos del formulario).
    const reach = await page.evaluate(() => { const vis = (el) => { const b = el.getBoundingClientRect(); if (!(b.top >= 0 && b.bottom <= innerHeight + 1 && b.height > 12)) return false;
        return [[b.left + 6, b.top + 3], [b.left + 6, b.bottom - 3]].every(([x, y]) => { const t = document.elementFromPoint(x, y); return t === el || el.contains(t); }); };
      const m = document.getElementById('apt-modal').getBoundingClientRect();
      return { save: vis(document.getElementById('modal-save')), cancel: vis(document.getElementById('modal-cancel')), err: vis(document.getElementById('modal-error')), top: m.top, bottom: m.bottom, h: innerHeight }; });
    ok(`${vp.name}: aunque el formulario sea alto, entra en la pantalla y "Guardar turno", "Cancelar" y el mensaje quedan a la vista`, reach.save && reach.cancel && reach.err && reach.top >= 0 && reach.bottom <= reach.h + 1, JSON.stringify(reach));
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `se-pisa-${vp.name}.png`) });
    await page.click('#modal-cancel');

    // Mover: no se elige duración y el lugar propio aparece libre.
    await page.evaluate((n) => [...document.querySelectorAll('#timeline .apt-block')].find((b) => b.textContent.includes(n)).click(), who);
    await page.waitForSelector('#btn-detail-move', { timeout: 5000 }).catch(() => {});
    const moveBtn = await page.$('#btn-detail-move');
    if (moveBtn) {
      await moveBtn.click();
      await page.waitForSelector('#m-slots .slot-btn', { timeout: 8000 });
      const mv = await page.evaluate(() => ({ durShown: getComputedStyle(document.getElementById('m-dur-field')).display !== 'none', title: document.getElementById('modal-title').textContent,
        own: [...document.querySelectorAll('#m-slots .slot-btn')].map((b) => b.dataset.time + (b.disabled ? '×' : '') + (b.classList.contains('selected') ? '*' : '')) }));
      ok(`${vp.name}: al mover no se pregunta la duración y la hora actual aparece libre y marcada`, mv.title === 'Mover turno' && !mv.durShown && mv.own.includes(`${t0}*`), JSON.stringify(mv).slice(0, 400));
      await page.click('#modal-cancel');
    } else ok(`${vp.name}: encuentra el botón de mover`, false, await page.evaluate(() => (document.getElementById('detail-panel-body')?.innerHTML || document.getElementById('sheet-body')?.innerHTML || '').slice(0, 400)));
    ok(`${vp.name}: sin errores ni ventanas del navegador`, errors.length === 0 && dialogs === 0, errors.join(' | '));
    await ctx.close();
  }
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
