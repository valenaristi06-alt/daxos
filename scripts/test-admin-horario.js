#!/usr/bin/env node
'use strict';
// Admin: cambiar el horario de todas las semanas de un negocio y corregir un pedazo de sus textos
// (caso real: un consultorio pidió que la mañana vaya hasta las 13:00 todas las semanas; el
// horario también estaba escrito a mano en la descripción y en el mensaje de fuera de horario).
//  1. Horario: se escribe solo el día que cambia; primero muestra qué cambia, después guarda.
//  2. Textos: se cambia un pedazo que aparezca una sola vez; primero muestra cómo queda.
//  3. La agenda y el asistente usan el horario nuevo enseguida.
// Run: node scripts/test-admin-horario.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3396;
const DB_DIR = '/tmp/test-admin-horario';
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
// El próximo lunes, martes y jueves (de mañana en adelante).
const nextDow = (dow) => { for (let i = 1; i <= 8; i++) { const d = mvd(Date.now() + i * 86_400_000); if (new Date(`${d}T12:00:00Z`).getUTCDay() === dow) return d; } };

(async () => {
  // ── Las funciones solas ───────────────────────────────────────────────────
  console.log('Texto del horario');
  const hours = require(path.join(ROOT, 'src/hours.js'));
  const CUR = JSON.stringify({ 1: [['10:00', '12:30'], ['15:00', '20:30']], 2: [['10:00', '12:30'], ['15:00', '20:30']], 3: [['10:00', '12:30'], ['15:00', '20:30']], 4: [['10:00', '12:15'], ['14:30', '19:15']], 5: [['14:30', '20:30']] });
  ok('el horario se muestra un día por línea, de lunes a domingo, con los cerrados', hours.weeklyHoursToText(CUR) === 'lunes: 10:00 a 12:30 y 15:00 a 20:30\nmartes: 10:00 a 12:30 y 15:00 a 20:30\nmiércoles: 10:00 a 12:30 y 15:00 a 20:30\njueves: 10:00 a 12:15 y 14:30 a 19:15\nviernes: 14:30 a 20:30\nsábado: cerrado\ndomingo: cerrado', hours.weeklyHoursToText(CUR));
  let a = hours.applyWeeklyHoursText(CUR, 'lunes: 10:00 a 13:00 y 15:00 a 20:30');
  ok('cambiar un día deja los demás como estaban', !a.errors.length && a.changed.length === 1 && a.changed[0].day === 'lunes' && a.changed[0].before === '10:00 a 12:30 y 15:00 a 20:30' && a.changed[0].after === '10:00 a 13:00 y 15:00 a 20:30'
    && JSON.parse(a.value)[1][0][1] === '13:00' && JSON.stringify(JSON.parse(a.value)[2]) === JSON.stringify(JSON.parse(CUR)[2]) && JSON.stringify(JSON.parse(a.value)[4]) === JSON.stringify(JSON.parse(CUR)[4]), JSON.stringify(a));
  a = hours.applyWeeklyHoursText(CUR, 'Lunes 10 a 13, 15 a 20.30\nMIÉRCOLES: cerrado\nsabado: 9 a 12');
  ok('entiende mayúsculas, sin tilde, sin dos puntos y horas cortas; cierra y abre días', !a.errors.length && a.changed.map((c) => c.day).join() === 'lunes,miércoles,sábado' && !JSON.parse(a.value)[3] && JSON.stringify(JSON.parse(a.value)[6]) === '[["09:00","12:00"]]', JSON.stringify(a));
  a = hours.applyWeeklyHoursText(CUR, 'lunes: 13 a 10\nferiado: 1 a 2\nmartes: 10 a 12 y 11 a 13\nlunes: 9 a 10\njueves:');
  ok('líneas mal escritas: no cambia nada y dice cuál y por qué', a.value === null && a.errors.length === 5 && /Línea 1: horario raro/.test(a.errors[0]) && /Línea 2: empezá con el día/.test(a.errors[1]) && /Línea 3: los tramos se pisan/.test(a.errors[2])
    && /Línea 4: lunes está dos veces/.test(a.errors[3]) && /Línea 5: poné "cerrado" o el horario/.test(a.errors[4]), JSON.stringify(a.errors));
  ok('escribir lo mismo que ya está: sin cambios', hours.applyWeeklyHoursText(CUR, 'viernes: 14:30 a 20:30').changed.length === 0);
  ok('sin horario cargado: arranca todo cerrado y se puede abrir un día', hours.weeklyHoursToText(null).split('\n').every((l) => /: cerrado$/.test(l)) && JSON.parse(hours.applyWeeklyHoursText(null, 'lunes: 9 a 18').value)[1][0][0] === '09:00');

  // ── Servidor ──────────────────────────────────────────────────────────────
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  const CONTEXT = 'Consultorio de prueba con dos sedes.\nSedes: Norte — Calle 1 — Horario: lunes a miércoles de 10 a 12:30 y de 15 a 20:30 hs | Sur — Calle 2 — Horario: jueves de 10 a 12:15 y de 14:30 a 19:15 hs; viernes de 14:30 a 20:30 hs.\nWhatsApp: sí';
  const AFTER = 'Fuera de nuestro horario de atención (Norte: lun a mié 10:00–12:30 y 15:00–20:30 · Sur: jue 10:00–12:15) te respondemos apenas reabrimos.';
  const owner = cookieOf(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' }));
  await req('PUT', '/api/business', { name: 'Dental Test', business_hours: CUR, business_context: CONTEXT, after_hours_instructions: AFTER, pricing_info: 'Limpieza $1.800. Pago de 10 a 12:30 en caja.' }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const other = cookieOf(await req('POST', '/auth/register', { email: 'otro@test.com', password: 'Clave1234!', name: 'Otro' }));
  await req('PUT', '/api/business', { name: 'Otro', business_hours: CUR, business_context: CONTEXT }, other);
  const otherId = (await req('GET', '/api/business', null, other)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1, agenda_capacity = 1, agenda_slot_min = 30 WHERE id IN (?, ?)`).run(id, otherId);
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  const biz = (bid = id) => w.prepare('SELECT business_hours, business_context, after_hours_instructions, pricing_info FROM businesses WHERE id = ?').get(bid);
  ok('negocio y admin listos', !!id && !!admin && biz().business_context === CONTEXT, JSON.stringify(biz()).slice(0, 200));

  console.log('\nHorario de todas las semanas');
  let r = await req('GET', `/admin/api/hours/${id}`, null, admin);
  ok('el admin lee el horario como texto', r.status === 200 && r.body.text === hours.weeklyHoursToText(CUR), JSON.stringify(r.body).slice(0, 300));
  ok('y avisa dónde más se nombran horarios a mano (descripción y mensaje de fuera de horario)', r.body.mentions.length === 2 && r.body.mentions[0].where === 'Qué hace el negocio' && /lunes a miércoles de 10 a 12:30/.test(r.body.mentions[0].text)
    && r.body.mentions[1].where === 'Mensaje de fuera de horario' && /10:00–12:30/.test(r.body.mentions[1].text), JSON.stringify(r.body.mentions));
  const LINE = 'lunes: 10:00 a 13:00 y 15:00 a 20:30\nmartes: 10:00 a 13:00 y 15:00 a 20:30\nmiércoles: 10:00 a 13:00 y 15:00 a 20:30';
  r = await req('POST', `/admin/api/hours/${id}`, { text: LINE, dry: true }, admin);
  ok('primero muestra qué cambia, sin guardar', r.status === 200 && r.body.dry === true && r.body.changed.length === 3 && r.body.changed[0] === 'lunes: 10:00 a 12:30 y 15:00 a 20:30 → 10:00 a 13:00 y 15:00 a 20:30' && biz().business_hours === hours.canonicalHours(CUR), JSON.stringify(r.body));
  const MON = nextDow(1), THU = nextDow(4);
  const slotsOf = async (d) => (await req('GET', `/api/agenda/slots?date=${d}&dur=15`, null, owner)).body.slots.map((s) => s.time);
  ok('antes: el lunes la agenda no ofrece 12:30', !(await slotsOf(MON)).includes('12:30') && (await slotsOf(MON)).includes('12:15'));
  r = await req('POST', `/admin/api/hours/${id}`, { text: LINE }, admin);
  const after = JSON.parse(biz().business_hours);
  ok('al confirmar se guarda: lunes a miércoles hasta las 13:00', r.status === 200 && r.body.changed.length === 3 && [1, 2, 3].every((d) => after[d][0][1] === '13:00' && after[d][1][0] === '15:00'), biz().business_hours);
  ok('jueves y viernes quedan igual, sábado y domingo siguen cerrados', JSON.stringify(after[4]) === JSON.stringify(JSON.parse(CUR)[4]) && JSON.stringify(after[5]) === JSON.stringify(JSON.parse(CUR)[5]) && !after[6] && !after[0]);
  ok('la respuesta trae el horario nuevo como texto', /^lunes: 10:00 a 13:00 y 15:00 a 20:30\nmartes: 10:00 a 13:00/.test(r.body.text) && /jueves: 10:00 a 12:15 y 14:30 a 19:15/.test(r.body.text), r.body.text);
  ok('la agenda del dueño ya ofrece 12:30 y 12:45 los lunes', ['12:30', '12:45'].every((t) => (async () => (await slotsOf(MON)).includes(t))()) && (await slotsOf(MON)).includes('12:45') && !(await slotsOf(MON)).includes('13:00'), (await slotsOf(MON)).join(' '));
  ok('y los jueves sigue hasta 12:00 (cierra 12:15)', (await slotsOf(THU)).includes('12:00') && !(await slotsOf(THU)).includes('12:15'), (await slotsOf(THU)).join(' '));
  {
    const agenda = require(path.join(ROOT, 'src/agenda.js'));
    process.env.DB_DIR = DB_DIR;
    const full = w.prepare('SELECT * FROM businesses WHERE id = ?').get(id);
    const inWindow = MON <= mvd(Date.now() + 6 * 86_400_000);
    ok('el asistente también puede dar 12:30 ese lunes (y no las 13:00)', !inWindow || (agenda.checkSlot(full, MON, '12:30', 30).ok === true && agenda.checkSlot(full, MON, '13:00', 30).reason === 'outside_hours'), JSON.stringify([inWindow, agenda.checkSlot(full, MON, '12:30', 30)]));
  }
  ok('el otro negocio no cambió', biz(otherId).business_hours === hours.canonicalHours(CUR));
  r = await req('POST', `/admin/api/hours/${id}`, { text: LINE }, admin);
  ok('guardar lo mismo otra vez → avisa que no cambia nada', r.status === 400 && /no cambia nada/.test(r.body.error));
  r = await req('POST', `/admin/api/hours/${id}`, { text: 'lunes: 25 a 30\nmartess: 10 a 12' }, admin);
  ok('línea mal escrita → no guarda y explica', r.status === 400 && /Línea 1: horario raro/.test(r.body.error) && /Línea 2: empezá con el día/.test(r.body.error) && JSON.parse(biz().business_hours)[1][0][1] === '13:00', JSON.stringify(r.body));
  r = await req('POST', `/admin/api/hours/${id}`, { text: 'lunes: cerrado\nmartes: cerrado\nmiércoles: cerrado\njueves: cerrado\nviernes: cerrado' }, admin);
  ok('no deja todos los días cerrados', r.status === 400 && /al menos un día abierto/.test(r.body.error) && !!JSON.parse(biz().business_hours)[1]);
  ok('sin admin no se lee ni se cambia', (await req('GET', `/admin/api/hours/${id}`, null, owner)).status !== 200 && (await req('POST', `/admin/api/hours/${id}`, { text: 'sábado: 9 a 12' }, owner)).status !== 200 && !JSON.parse(biz().business_hours)[6]);
  ok('negocio que no existe → 404', (await req('GET', '/admin/api/hours/99999', null, admin)).status === 404 && (await req('POST', '/admin/api/hours/99999', { text: 'lunes: 9 a 12' }, admin)).status === 404);

  console.log('\nCorregir un texto del negocio');
  const fix = (b, c = admin) => req('POST', `/admin/api/business-text/${id}`, b, c);
  r = await fix({ find: 'lunes a miércoles de 10 a 12:30 y de 15', replace: 'lunes a miércoles de 10 a 13 y de 15', dry: true });
  ok('primero muestra cómo quedaría, sin guardar', r.status === 200 && r.body.dry === true && r.body.where === 'Qué hace el negocio' && /de 10 a 12:30 y de 15/.test(r.body.before) && /de 10 a 13 y de 15/.test(r.body.after) && biz().business_context === CONTEXT, JSON.stringify(r.body));
  r = await fix({ find: 'lunes a miércoles de 10 a 12:30 y de 15', replace: 'lunes a miércoles de 10 a 13 y de 15' });
  ok('al confirmar cambia solo ese pedazo de la descripción', r.status === 200 && biz().business_context === CONTEXT.replace('lunes a miércoles de 10 a 12:30 y de 15', 'lunes a miércoles de 10 a 13 y de 15') && biz().after_hours_instructions === AFTER, biz().business_context);
  r = await fix({ find: 'lun a mié 10:00–12:30', replace: 'lun a mié 10:00–13:00' });
  ok('encuentra solo en qué texto está (mensaje de fuera de horario)', r.status === 200 && r.body.where === 'Mensaje de fuera de horario' && biz().after_hours_instructions === AFTER.replace('10:00–12:30', '10:00–13:00'), JSON.stringify(r.body));
  r = await fix({ find: 'Pago de 10 a 12:30 en caja', replace: 'Pago de 10 a 13 en caja' });
  ok('y en los precios', r.status === 200 && r.body.where === 'Precios' && /Pago de 10 a 13 en caja/.test(biz().pricing_info));
  r = await req('GET', `/admin/api/hours/${id}`, null, admin);
  ok('después de corregir, el aviso muestra los textos ya con el horario nuevo', /de 10 a 13 y de 15/.test(r.body.mentions[0].text) && /10:00–13:00/.test(r.body.mentions[1].text), JSON.stringify(r.body.mentions));
  r = await fix({ find: '14:30', replace: '14:00' });
  ok('un pedazo que aparece varias veces → no cambia nada y pide uno más largo', r.status === 400 && /aparece \d+ veces/.test(r.body.error) && /14:30 a 19:15/.test(biz().business_context), JSON.stringify(r.body));
  r = await fix({ find: 'esto no está en ningún lado', replace: 'x y z' });
  ok('un pedazo que no está → avisa', r.status === 400 && /no aparece en los textos/.test(r.body.error));
  ok('pedazo muy corto, texto nuevo vacío o igual → no', (await fix({ find: 'de', replace: 'del' })).status === 400 && (await fix({ find: 'Calle 1', replace: '  ' })).status === 400 && (await fix({ find: 'Calle 1', replace: 'Calle 1' })).status === 400 && /Calle 1/.test(biz().business_context));
  ok('sin admin no se puede', (await fix({ find: 'Calle 1', replace: 'Calle 9' }, owner)).status !== 200 && /Calle 1/.test(biz().business_context));
  ok('el otro negocio no se tocó', biz(otherId).business_context === CONTEXT);
  ok('el dueño ve los textos corregidos en su panel', await req('GET', '/api/business', null, owner).then((x) => /de 10 a 13 y de 15/.test(x.body.business_context) && /10:00–13:00/.test(x.body.after_hours_instructions) && JSON.parse(x.body.business_hours)[1][0][1] === '13:00'));

  // ── Pantalla del admin ────────────────────────────────────────────────────
  console.log('\nPantalla del admin');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  let dialogs = 0; page.on('dialog', (d) => { dialogs++; d.dismiss().catch(() => {}); });
  await page.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
  await page.waitForFunction(() => /Horario de hoy:/.test(document.getElementById('hours-status')?.textContent || ''), null, { timeout: 10000 });
  let st = await page.textContent('#hours-status');
  ok('la tarjeta muestra el horario de hoy, cómo cambiarlo y dónde más se nombran horarios', /lunes: 10:00 a 13:00 y 15:00 a 20:30/.test(st) && /viernes: 14:30 a 20:30/.test(st) && /domingo: cerrado/.test(st) && /escribí solo ese día/.test(st)
    && /Ojo: el asistente también lee estos textos/.test(st) && /Qué hace el negocio: Sedes: Norte/.test(st), st);
  ok('la caja para escribir arranca vacía', (await page.inputValue('#hours-text')) === '');
  await page.fill('#hours-text', 'jueves: 10:00 a 13:00 y 14:30 a 19:15');
  await page.click('#hours-save');
  await page.waitForFunction(() => document.getElementById('hours-save').textContent === 'Sí, guardar', null, { timeout: 6000 });
  st = await page.textContent('#hours-status');
  ok('primer toque: muestra qué va a cambiar y no guarda', /Va a cambiar esto, para todas las semanas/.test(st) && /jueves: 10:00 a 12:15 y 14:30 a 19:15 → 10:00 a 13:00 y 14:30 a 19:15/.test(st) && JSON.parse(biz().business_hours)[4][0][1] === '12:15', st);
  await page.fill('#hours-text', 'jueves: 10:00 a 12:45 y 14:30 a 19:15');
  ok('si se cambia lo escrito, hay que revisar de nuevo', (await page.textContent('#hours-save')) === 'Guardar horario');
  await page.click('#hours-save');
  await page.waitForFunction(() => document.getElementById('hours-save').textContent === 'Sí, guardar', null, { timeout: 6000 });
  await page.click('#hours-save');
  await page.waitForFunction(() => /Guardado\. Cambió:/.test(document.getElementById('hours-status').textContent), null, { timeout: 6000 });
  st = await page.textContent('#hours-status');
  ok('segundo toque: guarda y muestra el horario nuevo', /Guardado\. Cambió: jueves: 10:00 a 12:15 y 14:30 a 19:15 → 10:00 a 12:45 y 14:30 a 19:15/.test(st) && /jueves: 10:00 a 12:45 y 14:30 a 19:15/.test(st) && JSON.parse(biz().business_hours)[4][0][1] === '12:45'
    && (await page.inputValue('#hours-text')) === '' && (await page.textContent('#hours-save')) === 'Guardar horario', st);
  await page.fill('#hours-text', 'jueves 99');
  await page.click('#hours-save');
  await page.waitForFunction(() => /Línea 1/.test(document.getElementById('hours-status').textContent), null, { timeout: 6000 });
  ok('algo mal escrito: lo dice y el botón no queda armado', /Línea 1: poné "cerrado" o el horario/.test(await page.textContent('#hours-status')) && (await page.textContent('#hours-save')) === 'Guardar horario' && JSON.parse(biz().business_hours)[4][0][1] === '12:45');

  await page.fill('#btx-find', 'jueves de 10 a 12:15');
  await page.fill('#btx-replace', 'jueves de 10 a 12:45');
  await page.click('#btx-save');
  await page.waitForFunction(() => document.getElementById('btx-save').textContent === 'Sí, cambiar', null, { timeout: 6000 });
  st = await page.textContent('#btx-status');
  ok('corregir texto, primer toque: muestra antes y después y no guarda', /En "Qué hace el negocio" va a quedar así/.test(st) && /Antes: ….*jueves de 10 a 12:15/.test(st) && /Después: ….*jueves de 10 a 12:45/.test(st) && /jueves de 10 a 12:15/.test(biz().business_context), st);
  await page.click('#btx-save');
  await page.waitForFunction(() => /^Cambiado en/.test(document.getElementById('btx-status').textContent), null, { timeout: 6000 });
  ok('segundo toque: cambia el texto y limpia las cajas', /jueves de 10 a 12:45/.test(biz().business_context) && !/jueves de 10 a 12:15/.test(biz().business_context) && (await page.inputValue('#btx-find')) === '' && (await page.inputValue('#btx-replace')) === '');
  await page.waitForFunction(() => /jueves de 10 a 12:45/.test(document.getElementById('hours-status').textContent), null, { timeout: 6000 }).catch(() => {});
  ok('y el aviso de la tarjeta de horario se actualiza solo', /Qué hace el negocio: Sedes: Norte.*jueves de 10 a 12:45/.test(await page.textContent('#hours-status')));
  await page.fill('#btx-find', 'no existe este pedazo'); await page.fill('#btx-replace', 'algo');
  await page.click('#btx-save');
  await page.waitForFunction(() => /no aparece/.test(document.getElementById('btx-status').textContent), null, { timeout: 6000 });
  ok('pedazo que no está: lo dice y no queda armado', (await page.textContent('#btx-save')) === 'Cambiar texto');
  ok('las otras tarjetas siguen cargando (días especiales, servicios)', /Servicios de hoy:/.test(await page.textContent('#svc-status')) && (await page.$('#special-save')) !== null);
  ok('sin errores ni ventanas del navegador', errors.length === 0 && dialogs === 0, errors.join(' | '));
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
