#!/usr/bin/env node
'use strict';
// Chat "Agendá escribiendo" de punta a punta: servidor real, modelo simulado (un servidor local
// que contesta como la API de Anthropic) y la pantalla de la Agenda en un Chromium real.
//  1. La ruta pide sesión y la agenda prendida; el pedido al modelo es chico (Haiku, temperatura
//     0, herramienta forzada, respuesta corta).
//  2. En la pantalla: explica para qué sirve, ayuda, agendar con tarjeta → "Sí, agendar" guarda
//     el turno (y si el aviso al cliente no sale, lo dice), ver el día, cancelar escribiendo "sí"
//     (sin gastar otra lectura), fuera de tema, y que si el modelo falla no se rompe.
// Run: node scripts/test-agenda-chat-e2e.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3351, MODEL_PORT = 3352;
const DB_DIR = '/tmp/test-agenda-chat-e2e';
const ADMIN_TOKEN = 'agenda-chat-e2e-token';
const SHOTS = process.env.SHOTS_DIR || '';
let passed = 0, failed = 0, srv = null;
const servers = [];
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 400) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} servers.forEach((s) => { try { s.close(); } catch (_) {} }); });

function req(method, p, body, cookie, bearer) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d);
    if (cookie) h.Cookie = cookie;
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => {
      let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}

async function launchChromium() {
  const c = ['playwright'];
  try { c.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  for (const m of c) { try { return await require(m).chromium.launch(); } catch (_) {} }
  return null;
}

// Fechas en Montevideo.
const mvd = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date(ms));
const TOMORROW = mvd(Date.now() + 86_400_000);
const [, TM, TD] = TOMORROW.split('-');
const DDMM = `${TD}/${TM}`;
const ALL_WEEK = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['09:00', '18:00']]])));

// ── Modelo simulado: según el último mensaje del dueño devuelve una lectura ─────
const READINGS = [
  [/qué podés hacer/i, { accion: 'ayuda' }],
  [/^Agendá a Pedro Martínez/i, { accion: 'agendar', nombre: 'Pedro Martínez', telefono: '099 444 555', servicio: 'corte', fecha: TOMORROW, hora: '11:00' }],
  [/^¿Qué tengo el/i, { accion: 'ver_turnos', fecha: TOMORROW }],
  [/^Cancelá el turno de Pedro/i, { accion: 'cancelar', turno_de: 'Pedro' }],
  [/atiendo de 9 a 20/i, { accion: 'horario_dia', fecha: TOMORROW, hora: '09:00', hora_hasta: '20:00' }],
  [/horario de siempre/i, { accion: 'horario_dia', fecha: TOMORROW, horario_normal: true }],
  [/^Agendá a Ana Sobre|como sobreturno/i, { accion: 'agendar', nombre: 'Ana Sobre', telefono: '099 777 888', servicio: 'corte', fecha: TOMORROW, hora: '15:00' }],
  [/poema/i, { accion: 'otra_cosa' }],
];
const modelCalls = [];
function startModel() {
  return http.createServer((q, s) => {
    let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
      let body = {}; try { body = JSON.parse(b); } catch (_) {}
      modelCalls.push(body);
      const user = String(body.messages?.[0]?.content || '');
      const last = (user.match(/<mensaje>\n([\s\S]*?)\n<\/mensaje>/) || [])[1] || '';
      if (/romper/.test(last)) { s.writeHead(400, { 'Content-Type': 'application/json' }); s.end('{"type":"error","error":{"type":"invalid_request_error","message":"x"}}'); return; }
      const hit = READINGS.find(([re]) => re.test(last));
      s.writeHead(200, { 'Content-Type': 'application/json' });
      s.end(JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'leer_pedido', input: hit ? hit[1] : { accion: 'otra_cosa' } }],
        stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 60 },
      }));
    });
  }).listen(MODEL_PORT);
}

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  servers.push(startModel());
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', ADMIN_SET_WA_TOKEN: ADMIN_TOKEN, APP_URL: `http://localhost:${PORT}`,
    ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: `http://localhost:${MODEL_PORT}`, BAILEYS_ENABLED: '', RESEND_API_KEY: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  console.log('\n--- Ruta ---');
  const noAuth = await req('POST', '/api/agenda/chat', { message: 'hola' });
  ok('sin sesión → no entra', noAuth.status === 401 || noAuth.status === 302, noAuth.status);

  const reg = await req('POST', '/auth/register', { email: 'dueno@test.com', password: 'Clave1234!', name: 'Dueño' });
  const cookie = (reg.headers['set-cookie'] || [])[0]?.split(';')[0];
  ok('cuenta creada', reg.status === 200 && !!cookie, JSON.stringify(reg.body));
  await req('PUT', '/api/business', { name: 'Peluquería Test', business_hours: ALL_WEEK }, cookie);
  await req('POST', '/api/agenda/services', { name: 'Corte de pelo', duration_min: 30 }, cookie);
  await req('POST', '/admin/set-plan', { email: 'dueno@test.com', plan: 'crecimiento' }, null, ADMIN_TOKEN);

  const off = await req('POST', '/api/agenda/chat', { message: '¿Qué podés hacer?' }, cookie);
  ok('con la agenda apagada → no anda', off.status === 403, JSON.stringify(off.body));
  const en = await req('PATCH', '/api/business/agenda-enabled', { enabled: true }, cookie);
  ok('agenda prendida', en.status === 200, JSON.stringify(en.body));

  const empty = await req('POST', '/api/agenda/chat', { message: '   ' }, cookie);
  ok('mensaje vacío → pide que escriba', empty.status === 400, JSON.stringify(empty.body));

  const n0 = modelCalls.length;
  const help = await req('POST', '/api/agenda/chat', { message: '¿Qué podés hacer?' }, cookie);
  ok('ayuda por la ruta (sin gastar lectura)', help.status === 200 && /Soy el chat de tu agenda/.test(help.body.reply?.text || '') && modelCalls.length === n0, JSON.stringify(help.body));
  const book = await req('POST', '/api/agenda/chat', { message: `Agendá a Pedro Martínez 099 444 555 el ${DDMM} a las 11 para corte` }, cookie);
  ok('agendar por la ruta → tarjeta, sin guardar', book.status === 200 && book.body.reply?.card?.kind === 'create', JSON.stringify(book.body));
  const call = modelCalls[n0] || {};
  ok('una sola lectura por mensaje', modelCalls.length === n0 + 1, modelCalls.length - n0);
  ok('modelo chico (Haiku 5.5), sin "pensar", esfuerzo bajo, respuesta corta', call.model === 'claude-haiku-5-5' && call.thinking?.type === 'disabled' && call.output_config?.effort === 'low' && !('temperature' in call) && call.max_tokens <= 300, JSON.stringify({ m: call.model, t: call.temperature, mt: call.max_tokens }));
  ok('herramienta forzada (no escribe texto libre)', call.tool_choice?.type === 'tool' && call.tool_choice?.name === 'leer_pedido');
  ok('lo que lee el modelo es corto', JSON.stringify(call).length < 9000, JSON.stringify(call).length);

  const long = await req('POST', '/api/agenda/chat', { message: 'x'.repeat(3000), history: Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'bot' : 'owner', text: 'y'.repeat(1500) })) }, cookie);
  const lc = modelCalls[modelCalls.length - 1] || {};
  ok('mensaje e historia larguísimos → se recortan', long.status === 200 && JSON.stringify(lc.messages).length < 4500, `${long.status} ${JSON.stringify(lc.messages || '').length}`);

  console.log('\n--- Pantalla ---');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${PORT}/agenda.html`);
  await page.waitForSelector('#achat:not([hidden])', { timeout: 10000 });
  const sub = await page.textContent('.achat-sub');
  ok('el chat dice para qué sirve', /lo cargo yo/.test(sub) && /Sirve solo para tu agenda/.test(sub), sub);
  ok('muestra ejemplos para tocar, también el de cambiar el horario de un día', (await page.$$('.achat-chip:visible')).length === 5 && !!(await page.$('.achat-chip[data-fill="Cambiá el horario del "]')));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'chat-vacio.png') });

  const lastBot = async () => page.evaluate(() => { const b = [...document.querySelectorAll('.achat-msg.bot:not(.wait)')]; return b.length ? b[b.length - 1].textContent : ''; });
  const waitBot = async (re) => { for (let i = 0; i < 40; i++) { const t = await lastBot(); if (re.test(t)) return t; await sleep(150); } return lastBot(); };

  await page.click('.achat-chip[data-send="¿Qué podés hacer?"]');
  ok('tocar "¿Qué más podés hacer?" → explica con ejemplos', /Agendá a Juan Pérez/.test(await waitBot(/Soy el chat/)));

  await page.fill('#achat-input', `Agendá a Pedro Martínez 099 444 555 el ${DDMM} a las 11 para corte`);
  await page.press('#achat-input', 'Enter');
  await page.waitForSelector('.achat-card:not(.closed)', { timeout: 10000 });
  const card = await page.textContent('.achat-card:not(.closed)');
  ok('tarjeta para confirmar con los datos', /¿Agendo este turno\?/.test(card) && /Pedro Martínez · 099 444 555/.test(card) && new RegExp(`${DDMM} a las 11:00`).test(card), card);
  const before = await req('GET', `/api/agenda/appointments?date=${TOMORROW}`, null, cookie);
  ok('todavía no se guardó nada', Array.isArray(before.body) && before.body.length === 0, JSON.stringify(before.body));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'chat-tarjeta.png') });

  ok('con mensajes, los ejemplos se esconden', (await page.$$('.achat-chip:visible')).length === 0);
  await page.click('.achat-card:not(.closed) .achat-yes');
  const done = await waitBot(/Listo, quedó agendado/);
  ok('"Sí, agendar" → guardado', /Listo, quedó agendado/.test(done), done);
  ok('el aviso al cliente no salió (sin WhatsApp) y lo dice', /El aviso no le llegó/.test(done), done);
  await page.waitForSelector('#notice-failed-overlay', { timeout: 5000 }).catch(() => {});
  ok('muestra el mensaje para mandárselo a mano', !!(await page.$('#notice-failed-overlay')));
  await page.click('#notice-failed-overlay [data-n="later"]').catch(() => {});
  const after = await req('GET', `/api/agenda/appointments?date=${TOMORROW}`, null, cookie);
  const apt = Array.isArray(after.body) ? after.body[0] : null;
  ok('turno guardado con nombre, celular, servicio y hora', apt && apt.client_name === 'Pedro Martínez' && apt.customer_phone === '59899444555' && apt.service_name === 'Corte de pelo' && apt.status === 'confirmed', JSON.stringify(after.body));
  ok('la tarjeta queda marcada con palabras', /Agendado ✓/.test(await page.textContent('.achat-card.closed')));
  ok('la agenda se movió a ese día y muestra el turno', /Pedro Martínez/.test(await page.textContent('#view-agenda')));

  await page.fill('#achat-input', `¿Qué tengo el ${DDMM}?`);
  await page.press('#achat-input', 'Enter');
  ok('ver el día → lista el turno nuevo', /11:00 · Pedro Martínez · Corte de pelo/.test(await waitBot(/tenés 1 turno/)));

  await page.fill('#achat-input', 'Cancelá el turno de Pedro');
  await page.press('#achat-input', 'Enter');
  await page.waitForSelector('.achat-card:not(.closed)', { timeout: 10000 });
  ok('cancelar → tarjeta', /¿Cancelo este turno\?/.test(await page.textContent('.achat-card:not(.closed)')));
  const calls = modelCalls.length;
  await page.fill('#achat-input', 'sí');
  await page.press('#achat-input', 'Enter');
  const canc = await waitBot(/turno cancelado/);
  ok('escribir "sí" confirma, sin otra lectura del modelo', /Listo, turno cancelado/.test(canc) && modelCalls.length === calls, `${canc} / ${modelCalls.length - calls}`);
  await page.click('#notice-failed-overlay [data-n="later"]').catch(() => {});
  const after2 = await req('GET', `/api/agenda/appointments?date=${TOMORROW}`, null, cookie);
  ok('el turno quedó cancelado', after2.body[0] && after2.body[0].status === 'cancelled', JSON.stringify(after2.body));

  // ── Cambiar el horario de un día (caso real: "habilitame el 31 hasta las 17") ──
  const slotTimes = async () => { const r = await req('GET', `/api/agenda/slots?date=${TOMORROW}&dur=30`, null, cookie); return (r.body.slots || []).map((x) => x.time); };
  const noSession = await req('POST', '/api/agenda/day-hours', { date: TOMORROW, intervals: [['09:00', '20:00']] });
  ok('guardar el horario de un día sin sesión → no entra', noSession.status === 401 || noSession.status === 302, noSession.status);
  const badBody = await req('POST', '/api/agenda/day-hours', { date: TOMORROW, intervals: [['20:00', '09:00']] }, cookie);
  const pastDay = await req('POST', '/api/agenda/day-hours', { date: '2020-01-01', intervals: [['09:00', '20:00']] }, cookie);
  ok('horas al revés o día pasado → no guarda y explica', badBody.status === 400 && /después/.test(badBody.body.error || '') && pastDay.status === 400 && /ya pasó/.test(pastDay.body.error || ''), JSON.stringify([badBody.body, pastDay.body]));
  ok('antes del cambio ese día se atiende hasta las 18', (await slotTimes()).includes('17:30') && !(await slotTimes()).includes('19:30'), (await slotTimes()).slice(-4).join(','));

  // Página vieja: la que quedó abierta desde antes de la actualización no manda `caps`.
  const oldPage = await req('POST', '/api/agenda/chat', { message: `El ${TOMORROW.slice(8)}/${TOMORROW.slice(5, 7)} atiendo de 9 a 20`, history: [] }, cookie);
  ok('una página vieja pide cambiar el horario → no recibe tarjeta, se le pide recargar', oldPage.status === 200 && !oldPage.body.reply.card && /recargá esta página \(tecla F5/.test(oldPage.body.reply.text), JSON.stringify(oldPage.body).slice(0, 300));
  const newPage = await req('POST', '/api/agenda/chat', { message: `El ${TOMORROW.slice(8)}/${TOMORROW.slice(5, 7)} atiendo de 9 a 20`, history: [], caps: ['hours'] }, cookie);
  ok('la página al día recibe la tarjeta de horario', newPage.status === 200 && !!newPage.body.reply.card && newPage.body.reply.card.kind === 'hours', JSON.stringify(newPage.body).slice(0, 300));
  ok('todavía no se guardó nada (las dos fueron solo lecturas)', (await slotTimes()).includes('17:30') && !(await slotTimes()).includes('19:30'));

  await page.click('#achat-clear');
  await page.click('.achat-chip[data-fill="Cambiá el horario del "]');
  ok('el ejemplo deja escrito el comienzo del pedido', (await page.inputValue('#achat-input')) === 'Cambiá el horario del ');
  await page.fill('#achat-input', `El ${DDMM} atiendo de 9 a 20`);
  await page.press('#achat-input', 'Enter');
  await page.waitForSelector('.achat-card:not(.closed)', { timeout: 10000 });
  const hcard = await page.textContent('.achat-card:not(.closed)');
  ok('tarjeta con el antes y el después', /¿Cambio el horario de este día\?/.test(hcard) && /Antes: de 09:00 a 18:00/.test(hcard) && /Ahora: de 09:00 a 20:00/.test(hcard) && /Vale solo para ese día/.test(hcard) && /Sí, cambiar/.test(hcard), hcard);
  ok('todavía no cambió nada', !(await slotTimes()).includes('19:30'));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'chat-horario.png') });
  await page.click('.achat-card:not(.closed) .achat-yes');
  const hdone = await waitBot(/cambié el horario/);
  ok('"Sí, cambiar" → guardado', /Listo, cambié el horario de ese día\./.test(hdone), hdone);
  ok('la tarjeta queda marcada con palabras', /Horario cambiado ✓/.test(await page.evaluate(() => { const c = [...document.querySelectorAll('.achat-card.closed')]; return c[c.length - 1].textContent; })));
  ok('ese día ahora se pueden dar turnos hasta las 20', (await slotTimes()).includes('19:30'), (await slotTimes()).slice(-4).join(','));
  const outside = await req('POST', '/api/agenda/appointments', { customerPhone: '099 444 556', clientName: 'Ana Tarde', date: TOMORROW, time: '19:00', durationMin: 30 }, cookie);
  ok('y se puede agendar a mano en la hora nueva', outside.status === 200, JSON.stringify(outside.body).slice(0, 200));
  await page.click('#notice-failed-overlay [data-n="later"]').catch(() => {});

  await page.fill('#achat-input', `El ${DDMM} dejalo con el horario de siempre`);
  await page.press('#achat-input', 'Enter');
  await page.waitForSelector('.achat-card:not(.closed)', { timeout: 10000 });
  const rcard = await page.textContent('.achat-card:not(.closed)');
  ok('volver al de siempre → tarjeta, y avisa del turno que queda afuera', /Ahora: el horario de siempre \(de 09:00 a 18:00\)/.test(rcard) && /ya tenés 1 turno fuera de ese horario/.test(rcard), rcard);
  const calls2 = modelCalls.length;
  await page.fill('#achat-input', 'sí, cambialo');
  await page.press('#achat-input', 'Enter');
  ok('escribir "sí, cambialo" confirma, sin otra lectura', /cambié el horario/.test(await waitBot(/cambié el horario/)) && modelCalls.length === calls2, modelCalls.length - calls2);
  ok('ese día volvió a terminar a las 18', !(await slotTimes()).includes('19:30') && (await slotTimes()).includes('17:30'), (await slotTimes()).slice(-4).join(','));

  await page.fill('#achat-input', 'Escribime un poema para mis clientes');
  await page.press('#achat-input', 'Enter');
  ok('fuera de tema → no lo hace y dice para qué sirve', /solo para tu agenda/.test(await waitBot(/solo para tu agenda/)));

  await page.fill('#achat-input', 'esto va a romper');
  await page.press('#achat-input', 'Enter');
  ok('si el modelo falla → mensaje claro', /no pude leer tu mensaje/.test(await waitBot(/no pude leer/)));
  ok('sin errores de JavaScript en la página', errors.length === 0, errors.join(' | '));

  await page.reload();
  await page.waitForSelector('#achat:not([hidden])');
  ok('al recargar sigue la conversación', /no pude leer tu mensaje/.test(await lastBot()));
  await page.click('#achat-toggle');
  ok('"Ocultar" lo achica', await page.$eval('#achat', (e) => e.classList.contains('collapsed')));
  await page.click('#achat-toggle');
  await page.click('#achat-clear');
  ok('"Empezar de nuevo" borra la conversación', (await page.$$('.achat-msg')).length === 0);

  // ── Sobreturno (caso real del 28/12: "pero agendalo igual que va a pasar a cortarle un alambre") ──
  console.log('\n--- Sobreturno ---');
  const svcList = (await req('GET', '/api/agenda/services', null, cookie)).body;
  const corteId = ((Array.isArray(svcList) ? svcList : svcList.services) || []).find((x) => /Corte/.test(x.name)).id;
  const baseApt = await req('POST', '/api/agenda/appointments', { customerPhone: '099 111 000', clientName: 'Laura Base', date: TOMORROW, time: '15:00', serviceId: corteId }, cookie);
  ok('hay un turno cargado mañana a las 15', baseApt.status === 200 || baseApt.status === 201, `${baseApt.status} ${JSON.stringify(baseApt.body).slice(0, 200)}`);
  const clash = await req('POST', '/api/agenda/appointments', { customerPhone: '099 777 888', clientName: 'Ana Sobre', date: TOMORROW, time: '15:00', serviceId: corteId }, cookie);
  const clashStr = await req('POST', '/api/agenda/appointments', { customerPhone: '099 777 888', clientName: 'Ana Sobre', date: TOMORROW, time: '15:00', serviceId: corteId, overlap: 'true' }, cookie);
  const noSess = await req('POST', '/api/agenda/appointments', { customerPhone: '099 777 888', clientName: 'Ana Sobre', date: TOMORROW, time: '15:00', serviceId: corteId, overlap: true });
  ok('sin pedir sobreturno, la ruta sigue rechazando un turno encima de otro', clash.status === 409 && /se pisa con el turno de Laura Base/.test(clash.body.error || ''), `${clash.status} ${JSON.stringify(clash.body)}`);
  ok('la marca tiene que ser exacta (true), y con sesión', clashStr.status === 409 && (noSess.status === 401 || noSess.status === 302), `${clashStr.status} ${noSess.status}`);
  await page.fill('#achat-input', `Agendá a Ana Sobre 099 777 888 el ${DDMM} a las 15 para corte`);
  await page.press('#achat-input', 'Enter');
  const takenMsg = await waitBot(/ya tenés a Laura Base/);
  ok('hora ocupada → dice con quién se pisa y ofrece horas libres', /a las 15:00 ya tenés a Laura Base \(15:00 a 15:30\)\. Libres ese día:/.test(takenMsg), takenMsg);
  const optLabels = await page.$$eval('.achat-opt', (els) => els.filter((e) => e.offsetParent).map((e) => e.textContent.trim()));
  ok('y el último botón es "Agendarlo igual (sobreturno)"', optLabels.length >= 2 && optLabels[optLabels.length - 1] === 'Agendarlo igual (sobreturno)' && optLabels.includes('15:30'), optLabels.join(' | '));
  ok('todavía no hay tarjeta ni turno nuevo', !(await page.$('.achat-card:not(.closed)')) && (await req('GET', `/api/agenda/appointments?date=${TOMORROW}`, null, cookie)).body.filter((a) => a.status === 'confirmed' && a.client_name === 'Ana Sobre').length === 0);
  await page.click('.achat-opt:has-text("Agendarlo igual (sobreturno)")');
  await page.waitForSelector('.achat-card:not(.closed)', { timeout: 10000 });
  const ocard = await page.textContent('.achat-card:not(.closed)');
  ok('tocarlo → tarjeta que avisa que va encima de otro', /¿Agendo este turno encima de otro\?/.test(ocard) && /Ana Sobre · 099 777 888/.test(ocard) && /A esa hora ya tenés a Laura Base \(15:00 a 15:30\)/.test(ocard) && /Queda como sobreturno/.test(ocard) && /Sí, agendar igual/.test(ocard), ocard);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'chat-sobreturno.png') });
  await page.click('.achat-card:not(.closed) .achat-yes');
  const odone = await waitBot(/Listo, quedó agendado/);
  ok('"Sí, agendar igual" → guardado', /Listo, quedó agendado/.test(odone), odone);
  await page.click('#notice-failed-overlay [data-n="later"]').catch(() => {});
  const both = (await req('GET', `/api/agenda/appointments?date=${TOMORROW}`, null, cookie)).body.filter((a) => a.status === 'confirmed' && a.starts_at === baseApt.body.starts_at);
  const ana = both.find((a) => a.client_name === 'Ana Sobre'), laura = both.find((a) => a.client_name === 'Laura Base');
  ok('quedan los dos turnos a la misma hora; solo el nuevo va marcado como sobreturno', both.length === 2 && ana && laura && ana.over_capacity === 1 && laura.over_capacity === 0 && ana.customer_phone === '59899777888' && ana.confirmed_by === 'owner', JSON.stringify(both.map((a) => [a.client_name, a.over_capacity])));
  const slotsNow = ((await req('GET', `/api/agenda/slots?date=${TOMORROW}&dur=30`, null, cookie)).body.slots || []).filter((x) => x.available).map((x) => x.time);
  ok('esa hora no se le ofrece a nadie más', !slotsNow.includes('15:00') && !slotsNow.includes('15:15') && !slotsNow.includes('14:45') && slotsNow.includes('15:30') && slotsNow.includes('14:30'), slotsNow.join(','));
  const third = await req('POST', '/api/agenda/appointments', { customerPhone: '099 222 333', clientName: 'Otro Más', date: TOMORROW, time: '15:00', serviceId: corteId }, cookie);
  ok('un tercero sin permiso sigue rechazado', third.status === 409, third.status);
  await page.waitForFunction(() => [...document.querySelectorAll('#timeline .apt-block')].filter((b) => /Ana Sobre|Laura Base/.test(b.textContent)).length === 2, null, { timeout: 8000 }).catch(() => {});
  const boxes = await page.$$eval('#timeline .apt-block', (els) => els.filter((b) => /Ana Sobre|Laura Base/.test(b.textContent)).map((b) => { const r = b.getBoundingClientRect(); return { who: /Ana Sobre/.test(b.textContent) ? 'ana' : 'laura', left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), w: Math.round(r.width), tag: !!b.querySelector('.ab-over'), text: b.textContent.replace(/\s+/g, ' ').trim() }; }));
  const bx = Object.fromEntries(boxes.map((b) => [b.who, b]));
  ok('en la agenda se ven lado a lado, sin taparse', boxes.length === 2 && bx.ana && bx.laura && Math.abs(bx.ana.top - bx.laura.top) <= 1 && (bx.laura.right <= bx.ana.left + 1 || bx.ana.right <= bx.laura.left + 1) && bx.ana.w > 60 && bx.laura.w > 60, JSON.stringify(boxes));
  ok('y el nuevo dice "Sobreturno"', bx.ana && bx.ana.tag && /Sobreturno/.test(bx.ana.text) && bx.laura && !bx.laura.tag, JSON.stringify(boxes));
  if (SHOTS) { await page.locator('#timeline .apt-block', { hasText: 'Ana Sobre' }).scrollIntoViewIfNeeded().catch(() => {}); await page.screenshot({ path: path.join(SHOTS, 'agenda-sobreturno.png') }); }
  await page.click('#achat-clear');

  // Celular: entra en pantalla y el texto no se sale.
  const mob = await ctx.newPage();
  await mob.setViewportSize({ width: 390, height: 844 });
  await mob.goto(`http://localhost:${PORT}/agenda.html`);
  await mob.waitForSelector('#achat:not([hidden])');
  await mob.fill('#achat-input', `Agendá a Pedro Martínez 099 444 555 el ${DDMM} a las 11 para corte`);
  await mob.press('#achat-input', 'Enter');
  await mob.waitForSelector('.achat-card:not(.closed)', { timeout: 10000 });
  const overflow = await mob.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  ok('en el celular no se sale de la pantalla', !overflow);
  if (SHOTS) await mob.screenshot({ path: path.join(SHOTS, 'chat-celular.png'), fullPage: false });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
