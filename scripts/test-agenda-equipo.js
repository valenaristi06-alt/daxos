#!/usr/bin/env node
'use strict';
// Tratamientos que agenda el equipo (businesses.agenda_team_only), por ejemplo extracciones en
// Dental Center. Sin modelo: la respuesta del modelo se da a mano y se prueba lo que hace el código.
//  - Pedido de turno para una extracción → no se anota nada, se avisa al equipo (handoff).
//  - Precio de una extracción → respuesta normal.
//  - Turno para otra cosa → sigue el flujo de siempre.
//  - Sin la lista cargada → nada cambia.
//  - Admin: editar reglas y la lista (solo admin, con límites), tarjeta con confirmación.
// Run: node scripts/test-agenda-equipo.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const DB_DIR = '/tmp/test-agenda-equipo';
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
process.env.RESEND_API_KEY = '';

const db = require('../src/db');
const agenda = require('../src/agenda');
const flow = require('../src/agenda-flow');
const { buildSystemPrompt } = require('../src/claude');
const Database = require('better-sqlite3');
const raw = new Database(`${DB_DIR}/daxos.db`);

let passed = 0, failed = 0;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 300) : '')); failed++; } };

const HOURS = JSON.stringify({ 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']] });
let seq = 0;
function makeBusiness(teamOnly) {
  seq++;
  const user = db.createUser(`owner${seq}@test.dev`, 'x');
  const biz = db.upsertBusiness({ name: `Dental ${seq}`, business_hours: HOURS });
  db.setUserBusiness(user.id, biz.id);
  raw.prepare('UPDATE businesses SET agenda_enabled = 1, agenda_auto_confirm = 1, agenda_capacity = 1, agenda_legacy = 0 WHERE id = ?').run(biz.id);
  db.createAgendaService(biz.id, { name: 'Consulta', durationMin: 30, sortOrder: 0 });
  db.createAgendaService(biz.id, { name: 'Limpieza', durationMin: 30, sortOrder: 1 });
  if (teamOnly) db.setAgendaTeamOnly(biz.id, teamOnly);
  return db.getBusinessById(biz.id);
}
const today = agenda.getMvdDateStr();
const D1 = (() => { for (let i = 2; i < 9; i++) { const d = agenda.addDays(today, i); const w = agenda.getMvdDow(d); if (w >= 1 && w <= 5) return d; } })();
const count = (id) => raw.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed'").get(id).n;
const pend = (id) => raw.prepare("SELECT COUNT(*) n FROM pending_bookings WHERE business_id = ? AND status = 'pending'").get(id).n;
let cs = 0;
const conv = (biz) => { cs++; const phone = `5989200${String(cs).padStart(4, '0')}`; return { phone, conv: db.getOrCreateConversation(biz.id, phone), history: [], state: null }; };
async function turn(biz, c, userText, modelReply) {
  const fresh = db.getBusinessById(biz.id);
  const built = flow.buildContext({ business: fresh, customerPhone: c.phone, state: c.state, userText });
  const r = await flow.handleReply({ business: fresh, conversation: c.conv, customerPhone: c.phone, userText, reply: modelReply,
    ctx: built.ctx, state: built.state, history: c.history, waCredentials: null, businessTexts: [] });
  c.history.push({ role: 'user', content: userText }, { role: 'assistant', content: r.reply });
  c.state = r.state;
  return r;
}
const sv = (biz, name) => { const built = flow.buildContext({ business: db.getBusinessById(biz.id), customerPhone: 'x', state: null, userText: '' }); return built.ctx.services.find((s) => s.name === name).code; };

(async () => {
  console.log('\n--- Flujo ---');
  {
    const biz = makeBusiness('extracción, sacar una muela, sacarme una muela');
    let c = conv(biz);
    let r = await turn(biz, c, `Quiero turno para una extracción el ${D1.slice(8)}/${D1.slice(5, 7)} a las 10`, `¡Dale! [TURNO_RESERVAR:${sv(biz, 'Consulta')}|${D1}|10:00]`);
    ok('extracción con día y hora → no se anota y se avisa al equipo', r.handoff === true && r.reply === flow.TEAM_ONLY_REPLY && count(biz.id) === 0 && pend(biz.id) === 0, JSON.stringify(r));
    c = conv(biz);
    r = await turn(biz, c, 'Hola, ¿tienen turno para sacarme una muela mañana?', 'Sí, mañana tengo 10:00, 11:00 y 15:00. ¿Cuál te sirve?');
    ok('el modelo ofreció horarios para sacar una muela → se reemplaza por el aviso al equipo', r.handoff === true && !/10:00/.test(r.reply), r.reply);
    c = conv(biz);
    r = await turn(biz, c, '¿Cuánto sale una extracción?', 'La extracción sale $3.000 😊 ¿Querés coordinar una consulta?');
    ok('precio de una extracción → respuesta normal', !r.handoff && /\$3\.000/.test(r.reply), JSON.stringify(r));
    r = await turn(biz, c, '¿Y qué días tienen?', 'Tengo lunes y martes de 9 a 18.');
    ok('después pregunta días (la extracción venía del mensaje anterior) → aviso al equipo', r.handoff === true, JSON.stringify(r));
    c = conv(biz);
    await turn(biz, c, 'Hola, me tienen que hacer una extracción', 'Te cuento que eso lo ve la doctora.');
    r = await turn(biz, c, `Pero ahora quiero turno para limpieza el ${D1.slice(8)}/${D1.slice(5, 7)} a las 11`, `[TURNO_RESERVAR:${sv(biz, 'Limpieza')}|${D1}|11:00]`);
    ok('turno para otro servicio nombrado → se agenda normal', !r.handoff && count(biz.id) === 1, JSON.stringify(r));
    c = conv(biz);
    r = await turn(biz, c, `Quiero turno de consulta el ${D1.slice(8)}/${D1.slice(5, 7)} a las 15`, `[TURNO_RESERVAR:${sv(biz, 'Consulta')}|${D1}|15:00]`);
    ok('turno común → se agenda como siempre', !r.handoff && count(biz.id) === 2, JSON.stringify(r));
  }
  {
    // Caso real: después del aviso, la persona agradece y suma un dato para el equipo. El asistente
    // repitió el mismo texto entero dos veces seguidas.
    const biz = makeBusiness('extracción, sacar una muela, sacarme una muela');
    const c = conv(biz);
    let r = await turn(biz, c, 'Buenas, podrás tener hora para verme? necesito sacarme una muela además de otras cosas', 'Claro, te cuento.');
    ok('primer pedido → el aviso completo', r.reply === flow.TEAM_ONLY_REPLY && r.handoff === true, r.reply);
    r = await turn(biz, c, 'Ok muchas gracias', '¡Gracias por escribirnos! Cuando el equipo te confirme, seguimos por acá 😊');
    ok('"gracias" → sigue la respuesta normal del asistente', !r.handoff && /Gracias por escribirnos/.test(r.reply), r.reply);
    r = await turn(biz, c, 'Te comento que tomo anticoagulante y el dr me dijo que 5 días antes tengo que dejar de tomar para sacarme la muela', 'Gracias por avisar.');
    ok('suma un dato sobre lo mismo → respuesta corta, no el mismo texto otra vez', r.reply === flow.TEAM_ONLY_FOLLOWUPS[0] && r.reply !== flow.TEAM_ONLY_REPLY && r.handoff === true, r.reply);
    ok('y sigue sin ofrecer día ni hora ni anotar nada', !/\d{1,2}:\d{2}|lunes|martes|mañana/.test(r.reply) && count(biz.id) === 0 && pend(biz.id) === 0, r.reply);
    r = await turn(biz, c, '¿Y qué día sería para sacarme una muela?', 'Tengo el martes a las 10:00.');
    ok('insiste enseguida → otra respuesta corta, distinta de la anterior', r.reply === flow.TEAM_ONLY_FOLLOWUPS[1] && r.handoff === true && !/10:00/.test(r.reply), r.reply);
    r = await turn(biz, c, 'Dale, pero qué horario para la extracción?', 'A las 10.');
    ok('y otra vez → nunca dos iguales seguidas', r.reply === flow.TEAM_ONLY_FOLLOWUPS[0], r.reply);
    const replies = c.history.filter((m) => m.role === 'assistant').map((m) => m.content);
    ok('en toda la charla el aviso completo salió una sola vez', replies.filter((t) => t === flow.TEAM_ONLY_REPLY).length === 1 && replies.every((t, i) => i === 0 || t !== replies[i - 1]), JSON.stringify(replies));
    // Más adelante, con otra charla en el medio, vuelve a pedir: ahí sí va el aviso completo.
    for (let i = 0; i < 3; i++) c.history.push({ role: 'user', content: 'Hola, ¿a qué hora abren?' }, { role: 'assistant', content: 'Abrimos de 9 a 18.' });
    r = await turn(biz, c, 'Quiero turno para una extracción', 'Dale.');
    ok('pedido nuevo más adelante → el aviso completo de nuevo', r.reply === flow.TEAM_ONLY_REPLY && r.handoff === true, r.reply);
  }
  {
    const biz = makeBusiness(null);
    const c = conv(biz);
    const r = await turn(biz, c, `Quiero turno para una extracción el ${D1.slice(8)}/${D1.slice(5, 7)} a las 10`, `[TURNO_RESERVAR:${sv(biz, 'Consulta')}|${D1}|10:00]`);
    ok('negocio sin la lista → nada cambia (se agenda)', !r.handoff && count(biz.id) === 1, JSON.stringify(r));
  }
  {
    const p1 = buildSystemPrompt({ id: 1, name: 'X', agenda_team_only: 'extracción' }, null, null, null);
    const p2 = buildSystemPrompt({ id: 1, name: 'X' }, null, null, null);
    const t1 = JSON.stringify(p1), t2 = JSON.stringify(p2);
    ok('el prompt avisa qué agenda el equipo (solo si hay lista)', /TURNOS QUE AGENDA EL EQUIPO: extracción/.test(t1) && !/TURNOS QUE AGENDA EL EQUIPO/.test(t2));
  }

  console.log('\n--- Admin ---');
  const PORT = 3371, ADB = '/tmp/test-agenda-equipo-srv';
  execSync(`rm -rf ${ADB}`); fs.mkdirSync(ADB, { recursive: true });
  const srv = spawn('node', ['src/server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR: ADB, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  process.on('exit', () => { try { srv.kill(); } catch (_) {} });
  const req = (method, p, body, cookie) => new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null; const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d); if (cookie) h.Cookie = cookie;
    const q = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => { let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); }); });
    q.on('error', reject); if (d) q.write(d); q.end();
  });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await new Promise((r) => setTimeout(r, 400)); }
  const ck = (r) => ((r.headers['set-cookie'] || [])[0] || '').split(';')[0];
  const owner = ck(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'D' }));
  await req('PUT', '/api/business', { name: 'Dental Admin', owner_rules: 'Regla vieja: no ofrezcas días ni horas.' }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = ck(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  let r = await req('POST', `/admin/api/owner-rules/${id}`, { owner_rules: 'x', agenda_team_only: '' }, owner);
  ok('el dueño no puede usar la ruta del admin', r.status !== 200, r.status);
  r = await req('POST', `/admin/api/owner-rules/${id}`, { owner_rules: 'x'.repeat(6001), agenda_team_only: '' }, admin);
  ok('reglas de más de 6.000 caracteres → no', r.status === 400);
  r = await req('POST', `/admin/api/owner-rules/${id}`, { owner_rules: 'Regla nueva: ofrecé horarios.\r\n', agenda_team_only: ' extracción ,sacar una muela\n raíz ' }, admin);
  ok('admin guarda reglas y lista (limpia espacios y comas)', r.status === 200 && r.body.owner_rules === 'Regla nueva: ofrecé horarios.' && r.body.agenda_team_only === 'extracción, sacar una muela, raíz', JSON.stringify(r.body));
  const own = (await req('GET', '/api/business', null, owner)).body;
  ok('el dueño ve las reglas nuevas en su panel', own.owner_rules === 'Regla nueva: ofrecé horarios.', own.owner_rules);
  const ad = (await req('GET', `/admin/api/business/${id}`, null, admin)).body;
  ok('el admin lee la lista', ad.agenda_team_only === 'extracción, sacar una muela, raíz');

  const c = ['playwright']; try { c.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  let browser = null; for (const m of c) { try { browser = await require(m).chromium.launch(); break; } catch (_) {} }
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const ctx = await browser.newContext();
  await ctx.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  let dialogs = 0; page.on('dialog', (d) => { dialogs++; d.dismiss(); });
  await page.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
  await page.waitForFunction(() => document.getElementById('rules-text').value.length > 0);
  ok('la tarjeta muestra las reglas y la lista', (await page.inputValue('#rules-text')) === 'Regla nueva: ofrecé horarios.' && (await page.inputValue('#rules-team')) === 'extracción, sacar una muela, raíz');
  await page.fill('#rules-text', 'Reglas editadas desde el admin.');
  await page.click('#rules-save');
  ok('primer toque pide confirmar', (await page.textContent('#rules-save')) === 'Sí, guardar' && /Sí, guardar/.test(await page.textContent('#rules-status')));
  await page.click('#rules-save');
  await page.waitForFunction(() => /Guardado/.test(document.getElementById('rules-status').textContent));
  ok('segundo toque guarda', (await req('GET', '/api/business', null, owner)).body.owner_rules === 'Reglas editadas desde el admin.');
  ok('sin ventanas del navegador ni errores', dialogs === 0 && errors.length === 0, errors.join(' | '));
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
