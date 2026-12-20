#!/usr/bin/env node
'use strict';
// Planilla de turnos, base de clientes y recordatorios del día anterior, de punta a punta:
// servidor real, Meta simulado (plantillas y mensajes) y Chromium.
//  1. Cargar planilla (admin): "Revisar" no guarda; cargar guarda; repetir no duplica; grupos en
//     consultas seguidas; fila sin teléfono → bloqueo; NO manda ningún WhatsApp.
//  2. Clientes: una fila por celular, con sus turnos; pantalla con buscador.
//  3. Recordatorios: no se prenden sin plantilla aprobada; salen solo entre las 10 y las 20 del
//     día anterior; uno por celular y nombre; con el nombre sin notas internas; nunca dos veces;
//     un error queda anotado y no se reintenta.
// Run: node scripts/test-agenda-planilla-recordatorios.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3366, META_PORT = 3367;
const DB_DIR = '/tmp/test-agenda-planilla';
let passed = 0, failed = 0, srv = null, meta = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 500) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} if (meta) try { meta.close(); } catch (_) {} });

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

// ── Meta simulado ─────────────────────────────────────────────────────────────
const sent = [];              // mensajes que "salieron" por WhatsApp
let templateStatus = null;    // null = no existe · 'PENDING' · 'APPROVED'
let templateCreated = null;
let failPhone = null;
meta = http.createServer((q, s) => {
  let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
    const json = (code, o) => { s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (q.url.includes('/message_templates')) {
      if (q.method === 'POST') { templateCreated = JSON.parse(b); templateStatus = 'PENDING'; return json(200, { id: '1', status: 'PENDING', category: 'UTILITY' }); }
      return json(200, { data: templateStatus ? [{ name: 'recordatorio_de_turno_v2', status: templateStatus, category: 'UTILITY', language: 'es' }] : [] });
    }
    if (q.url.endsWith('/messages')) {
      const m = JSON.parse(b);
      if (m.to === failPhone) return json(400, { error: { code: 131026, message: 'Message undeliverable' } });
      sent.push(m);
      return json(200, { messages: [{ id: 'wamid.' + sent.length }] });
    }
    json(200, {});
  });
}).listen(META_PORT);

// ── Fechas: "ahora" de mentira = mañana a las 15:00 de Uruguay; los turnos son del día siguiente ──
const mvd = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date(ms));
const D1 = mvd(Date.now() + 86_400_000);                 // el día del recordatorio
const D2 = mvd(Date.now() + 2 * 86_400_000);             // el día de los turnos
const D3 = mvd(Date.now() + 3 * 86_400_000);
const at = (date, hhmm) => new Date(`${date}T${hhmm}:00-03:00`).getTime();
const [, MM2, DD2] = D2.split('-');
const TSV = [
  'Fecha\tHora\tNombre\tTrabajo\tTelefono\tNota\tPersonas',
  `${D2}\t10:00\tFederico\tImpresión\t99426013\t\t1`,
  `${D2}\t10:15\tLilian (pelu)\tPuntos\t099276909\t\t1`,
  `${D2}\t10:30\tMaia Maria y Rudi\t\t93499619\tSon 3 personas\t3`,
  `${D2}\t11:30\tMaria Ferreria\tAjuste\t\t\t1`,
  `${D2}\t11:45\tShirley y esposo\tResina\t99395293\t\t2`,
  `${D2}\t12:00\tJulia Sulivan\tAjuste\t94626926\tdebe $500\t1`,
  `${D2}\t16:00\tSantiago\tAjuste\t95016431\thijo de viviana\t1`,
  `${D2}\t17:00\tViviana Gonzalez\tAjuste\t95016431\t\t1`,
  `${D3}\t10:00\tFederico\tAjuste\t98111222\totro Federico\t1`,
].join('\n');

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`,
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  const owner = cookieOf(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' }));
  await req('PUT', '/api/business', { name: 'Dental Test', business_hours: JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['09:00', '20:00']]]))) }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1, phone_number_id = '111', waba_id = '222', wa_access_token = 'tok', wa_provider = 'meta' WHERE id = ?`).run(id);
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  ok('negocio y admin listos', !!id && !!admin);

  console.log('\n--- Cargar planilla ---');
  let r = await req('POST', `/admin/api/agenda-import/${id}`, { text: TSV, apply: false }, owner);
  ok('solo el admin puede cargar', r.status !== 200, r.status);
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: 'hola\tque\ttal', apply: true }, admin);
  ok('filas que no se entienden → no carga nada', r.status === 400, JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: TSV, apply: false }, admin);
  ok('revisar: 9 filas → 11 turnos y 1 bloqueo, entran todos', r.status === 200 && r.body.applied === false && r.body.filas === 9 && r.body.turnos === 11 && r.body.bloqueos === 1 && r.body.no_entraron.length === 0, JSON.stringify(r.body));
  ok('revisar avisa de la fila sin teléfono', r.body.notas.some((n) => /Maria Ferreria: no tiene teléfono/.test(n)), JSON.stringify(r.body.notas));
  ok('revisar no guardó nada', w.prepare('SELECT COUNT(*) n FROM agenda_appointments').get().n === 0 && w.prepare('SELECT COUNT(*) n FROM agenda_blocks').get().n === 0);
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: TSV, apply: true }, admin);
  ok('cargar: 11 turnos y 1 bloqueo', r.status === 200 && r.body.applied === true && r.body.turnos === 11 && r.body.bloqueos === 1, JSON.stringify(r.body));
  const apts = w.prepare(`SELECT client_name, customer_phone, notes, starts_at, ends_at, confirmed_by FROM agenda_appointments ORDER BY starts_at`).all();
  const hm = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Montevideo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
  const grp = apts.filter((a) => a.client_name === 'Maia Maria y Rudi');
  ok('grupo de 3 → tres consultas seguidas de 10 minutos', grp.length === 3 && grp.map((a) => `${hm(a.starts_at)}-${hm(a.ends_at)}`).join(' ') === '10:30-10:40 10:40-10:50 10:50-11:00' && /Consulta 2 de 3/.test(grp[1].notes), JSON.stringify(grp));
  const sh = apts.filter((a) => a.client_name === 'Shirley y esposo');
  ok('grupo que no entra de a 10 → consultas de 5', sh.length === 2 && sh.map((a) => hm(a.starts_at)).join(' ') === '11:45 11:50', JSON.stringify(sh));
  const fed = apts.find((a) => a.customer_phone === '59899426013');
  ok('teléfono normalizado, duración hasta el turno siguiente, trabajo en la nota', fed && hm(fed.ends_at) === '10:15' && /Trabajo: Impresión/.test(fed.notes) && fed.confirmed_by === 'owner', JSON.stringify(fed));
  ok('el último del día dura 30 minutos', hm(apts.find((a) => a.client_name === 'Viviana Gonzalez').ends_at) === '17:30');
  const blk = w.prepare('SELECT reason, starts_at, ends_at FROM agenda_blocks').all();
  ok('fila sin teléfono → horario bloqueado con su nombre', blk.length === 1 && /Maria Ferreria · Ajuste \(falta el teléfono\)/.test(blk[0].reason) && hm(blk[0].starts_at) === '11:30' && hm(blk[0].ends_at) === '11:45', JSON.stringify(blk));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: TSV, apply: true }, admin);
  ok('cargar de nuevo no duplica', r.body.turnos === 0 && r.body.ya_estaban === 11 && r.body.bloqueos === 0 && w.prepare('SELECT COUNT(*) n FROM agenda_appointments').get().n === 11, JSON.stringify(r.body));
  ok('cargar la planilla no manda ningún WhatsApp', sent.length === 0, sent.length);
  const day = (await req('GET', `/api/agenda/appointments?date=${D2}`, null, owner)).body;
  ok('el negocio ve los turnos en su agenda', Array.isArray(day) && day.length === 10, JSON.stringify(day).slice(0, 200));

  console.log('\n--- Clientes ---');
  r = await req('GET', '/api/agenda/clients', null, owner);
  const cl = r.body.clients || [];
  ok('una fila por celular (7)', r.status === 200 && cl.length === 7, cl.length);
  ok('dos "Federico" son dos clientes distintos', cl.filter((c) => c.name === 'Federico').length === 2);
  const viv = cl.find((c) => c.phone === '59895016431');
  ok('un celular con dos nombres los muestra a los dos', viv && /Santiago/.test(viv.names) && /Viviana Gonzalez/.test(viv.names) && viv.total === 2, JSON.stringify(viv));
  r = await req('GET', '/api/agenda/clients/59893499619', null, owner);
  ok('turnos de un cliente', r.status === 200 && r.body.appointments.length === 3);
  ok('sin sesión no se ve la base', (await req('GET', '/api/agenda/clients')).status !== 200);

  console.log('\n--- Recordatorios ---');
  const NOW = at(D1, '15:00');
  const run = (now) => req('POST', '/admin/api/agenda-reminders-run', { now }, admin);
  await run(NOW);
  ok('apagados por defecto: no sale nada', sent.length === 0);
  r = await req('POST', `/admin/api/agenda-reminders/${id}/enable`, { enabled: true }, admin);
  ok('sin plantilla no se pueden prender', r.status === 400 && /Meta no aprobó/.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-reminders/${id}/template`, {}, admin);
  ok('pedir plantilla a Meta: utilidad, dice "mensaje automático de recordatorio"', r.status === 200 && r.body.meta?.status === 'PENDING' && templateCreated.category === 'UTILITY'
    && /mensaje automático de recordatorio/.test(templateCreated.components[0].text) && templateCreated.components[0].example.body_text[0].length === 4, JSON.stringify(templateCreated));
  r = await req('POST', `/admin/api/agenda-reminders/${id}/enable`, { enabled: true }, admin);
  ok('con la plantilla en revisión tampoco', r.status === 400);
  templateStatus = 'APPROVED';
  r = await req('POST', `/admin/api/agenda-reminders/${id}/enable`, { enabled: true }, admin);
  ok('aprobada → se prenden', r.status === 200 && r.body.enabled === true && r.body.tomorrow, JSON.stringify(r.body));

  await run(at(D1, '08:30'));
  ok('a las 8:30 no sale nada', sent.length === 0, sent.length);
  await run(at(D1, '20:30'));
  ok('a las 20:30 tampoco', sent.length === 0, sent.length);
  await run(NOW - 86_400_000);
  ok('dos días antes del turno no sale nada', sent.length === 0, sent.length);

  failPhone = '59894626926';
  await run(NOW);
  const to = sent.map((m) => m.to).sort();
  ok('el día anterior a las 15:00: 6 recordatorios (uno por celular y nombre)', sent.length === 6, to.join(','));
  ok('el grupo de 3 recibe uno solo, con la hora de la primera consulta', sent.filter((m) => m.to === '59893499619').length === 1
    && sent.find((m) => m.to === '59893499619').template.components[0].parameters[3].text === '10:30');
  const lil = sent.find((m) => m.to === '59899276909');
  const lp = lil.template.components[0].parameters.map((p) => p.text);
  ok('va con plantilla, con negocio, nombre, día y hora', lil.type === 'template' && lil.template.name === 'recordatorio_de_turno_v2' && lp[0] === 'Dental Test' && lp[3] === '10:15' && new RegExp(`^mañana \\S+ ${DD2}/${MM2}$`).test(lp[2]), JSON.stringify(lp));
  ok('el nombre va sin la nota interna entre paréntesis', lp[1] === 'Lilian', lp[1]);
  ok('mismo celular con dos nombres → un recordatorio para cada uno', sent.filter((m) => m.to === '59895016431').length === 2);
  ok('el turno de otro día no recibe nada todavía', !sent.some((m) => m.to === '59898111222'));
  const rows = w.prepare('SELECT customer_phone, reminder_sent_at, reminder_error FROM agenda_appointments').all();
  ok('cada turno queda marcado como enviado', rows.filter((x) => x.reminder_sent_at).length === 9, rows.filter((x) => x.reminder_sent_at).length);
  const bad = rows.find((x) => x.customer_phone === '59894626926');
  ok('el que WhatsApp rechazó queda anotado con el motivo', bad && !bad.reminder_sent_at && /131026|undeliverable/i.test(bad.reminder_error || ''), JSON.stringify(bad));
  const conv = w.prepare(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.customer_id = '59899276909' AND m.role = 'assistant'`).all();
  ok('el recordatorio queda en la conversación del cliente', conv.length === 1 && /Te escribimos de Dental Test para recordarte el turno a nombre de Lilian: mañana/.test(conv[0].content) && /Este es un mensaje automático de recordatorio\.$/.test(conv[0].content), JSON.stringify(conv));

  failPhone = null;
  const n = sent.length;
  await run(NOW + 10 * 60_000);
  await run(NOW + 60 * 60_000);
  ok('las pasadas siguientes no repiten ninguno ni reintentan el fallido', sent.length === n, sent.length - n);
  r = await req('GET', `/admin/api/agenda-reminders/${id}`, null, admin);
  ok('el admin ve el estado', r.status === 200 && r.body.enabled && r.body.meta.status === 'APPROVED');
  r = await req('POST', `/admin/api/agenda-reminders/${id}/enable`, { enabled: false }, admin);
  await run(at(D2, '15:00'));
  ok('apagados → no sale el del día siguiente', r.body.enabled === false && sent.length === n, sent.length - n);
  w.close();

  console.log('\n--- Pantallas ---');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const errors = [];
  const ctxA = await browser.newContext();
  await ctxA.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const pa = await ctxA.newPage();
  pa.on('pageerror', (e) => errors.push(e.message));
  await pa.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
  await pa.waitForFunction(() => /Recordatorios: apagados/.test(document.getElementById('reminders-status').textContent));
  ok('admin: tarjeta de recordatorios con estado y texto', /aprobada por Meta ✓/.test(await pa.textContent('#reminders-status')) && /mensaje automático/.test(await pa.textContent('#reminders-status')));
  await pa.fill('#agenda-import-text', `${D3}\t11:00\tNueva Paciente\tAjuste\t99000111\t\t1`);
  await pa.click('#agenda-import-check');
  await pa.waitForFunction(() => /Revisión/.test(document.getElementById('agenda-import-status').textContent));
  ok('admin: "Revisar" muestra qué se cargaría', /1 filas → 1 turnos/.test(await pa.textContent('#agenda-import-status')) && /Sí, cargar 1 turnos/.test(await pa.textContent('#agenda-import-apply')));
  await pa.click('#agenda-import-apply');
  await pa.waitForFunction(() => /Cargado: 1 turnos/.test(document.getElementById('agenda-import-status').textContent));
  ok('admin: "Sí, cargar" lo carga', true);

  const ctxO = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctxO.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const po = await ctxO.newPage();
  po.on('pageerror', (e) => errors.push(e.message));
  await po.goto(`http://localhost:${PORT}/agenda.html`);
  await po.waitForSelector('#btn-clients:not([hidden])', { timeout: 10000 });
  await po.click('#btn-clients');
  await po.waitForSelector('.clients-row');
  ok('agenda: "Clientes" lista 8 con celular y próximo turno', /Clientes \(8\)/.test(await po.textContent('#clients-title')) && /099 426 013 · Próximo turno/.test(await po.textContent('#clients-list')), await po.textContent('#clients-title'));
  await po.fill('#clients-search', '099276');
  ok('agenda: busca por celular', (await po.$$('.clients-row')).length === 1 && /Lilian/.test(await po.textContent('.clients-row')));
  await po.fill('#clients-search', 'federico');
  ok('agenda: busca por nombre (2 Federico)', (await po.$$('.clients-row')).length === 2);
  await po.fill('#clients-search', 'viviana');
  await po.click('.clients-row');
  await po.waitForSelector('.clients-apt small');
  const det = await po.textContent('#clients-list');
  ok('agenda: ficha del cliente con sus turnos y nombres', /Nombres usados con este celular/.test(det) && /Recordatorio enviado ✓/.test(det) && /Confirmado ✓/.test(det), det.slice(0, 300));
  if (process.env.SHOTS_DIR) await po.screenshot({ path: path.join(process.env.SHOTS_DIR, 'clientes.png') });
  ok('sin errores de JavaScript', errors.length === 0, errors.join(' | '));
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
