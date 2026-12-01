#!/usr/bin/env node
'use strict';
// 20 conversaciones de turnos (+3: fecha lejana, sin nombre, link sin sesión) contra el motor REAL (modelo real), por el mismo camino que la
// demo pública: cada mensaje entra por processIncomingMessage. Objetivo: 0 turnos mal dados.
//
// Uso:
//   ENV_FILE="/ruta/a/.env.local" node scripts/turnos-20-conversaciones.js
//   (o con ANTHROPIC_API_KEY ya puesta en el entorno)
//   SOLO=4,7 para correr solo algunas conversaciones.
//
// Qué hace: base NUEVA en /tmp (nunca la de producción), crea una peluquería de prueba marcada
// como demo (sin WhatsApp, sin mails), con la agenda prendida y "confirmar turnos
// automáticamente" prendido, carga turnos ocupados y un bloqueo del dueño, levanta el servidor
// y corre 20 conversaciones, cada una como un cliente distinto. Después de cada conversación
// lee la base y verifica qué turnos quedaron. Guarda todo en un archivo de texto.
//
// "Turno mal dado" = un turno confirmado que no debía existir: fuera del horario de atención,
// encima de otro (más turnos a la vez que los permitidos), dentro de un bloqueo, en el pasado,
// o en un día/hora que el cliente no pidió.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3311;
const DB_DIR = '/tmp/turnos-20-conversaciones';
const OUT = process.env.OUT_FILE || '/tmp/turnos-20-conversaciones.txt';
const ENV_FILE = process.env.ENV_FILE || null;
const SOLO = process.env.SOLO ? new Set(process.env.SOLO.split(',').map((n) => parseInt(n, 10))) : null;

if (!ENV_FILE && !process.env.ANTHROPIC_API_KEY) {
  console.error('Falta la clave. Corré con ENV_FILE="/ruta/a/.env.local" o con ANTHROPIC_API_KEY en el entorno.');
  process.exit(2);
}

execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
process.env.RESEND_API_KEY = '';
const db = require('../src/db');
const agenda = require('../src/agenda');
const auto = require('../src/agenda-auto');
const flow = require('../src/agenda-flow');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers, timeout: 180000 }, (x) => {
      let raw = ''; x.on('data', (c) => raw += c);
      x.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch {} resolve({ status: x.statusCode, body: b, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}

// ── Negocio de prueba ──────────────────────────────────────────────────────────
const HOURS = { 0: [], 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']], 6: [['09:00', '13:00']] };
const today = agenda.getMvdDateStr();
const DOW = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const dow = (d) => agenda.getMvdDow(d);
const word = (d) => DOW[dow(d)];
const ddmm = (d) => `${d.slice(8)}/${d.slice(5, 7)}`;
const say = (d) => `${word(d)} ${ddmm(d)}`;
const iso = (d, t) => agenda.mvdToUtcIso(d, t);
const window7 = Array.from({ length: 7 }, (_, i) => agenda.addDays(today, i));
const weekdays = window7.filter((d) => d > today && dow(d) >= 1 && dow(d) <= 5);
const D1 = weekdays[0], D2 = weekdays[1], D3 = weekdays[2];
const SAT = window7.find((d) => d > today && dow(d) === 6) || null;
const SUN = window7.find((d) => dow(d) === 0 && d > today) || null;
const TOMORROW = agenda.addDays(today, 1);
const YESTERDAY = agenda.addDays(today, -1);
const FAR = (() => { let d = agenda.addDays(today, 21); while (dow(d) < 1 || dow(d) > 5) d = agenda.addDays(d, 1); return d; })();

function seed() {
  const user = db.createUser('peluqueria@demo.invalid', '!demo-' + crypto.randomBytes(12).toString('hex'));
  db.setUserPhone(user.id, '59890000000');
  const biz = db.upsertBusiness({
    name: 'Peluquería Rossi',
    business_context: 'Peluquería unisex en Montevideo. Atiende una sola peluquera, Laura. Se trabaja con turno.',
    pricing_info: 'Corte $690. Color $1.890.',
    business_hours: JSON.stringify(HOURS),
    response_mode: 'texto',
  });
  db.setUserBusiness(user.id, biz.id);
  db.setPlanCortesia(biz.id, 1);
  db.createAgendaService(biz.id, { name: 'Corte', durationMin: 30, sortOrder: 0 });
  db.createAgendaService(biz.id, { name: 'Color', durationMin: 90, sortOrder: 1 });
  db.setAgendaEnabled(biz.id, true);
  db.applyAgendaActivationDefaults(biz.id); // primera activación → confirmar solo, prendido
  const slug = crypto.randomBytes(18).toString('base64url');
  db.setDemoConfig(biz.id, { slug, expiresAt: new Date(Date.now() + 86400000).toISOString() });
  const Database = require('better-sqlite3');
  const d = new Database(path.join(DB_DIR, 'daxos.db'));
  d.prepare('UPDATE businesses SET response_delay = 0 WHERE id = ?').run(biz.id);
  d.close();
  const svc = db.getAgendaServices(biz.id);
  const corte = svc.find((s) => s.name === 'Corte');
  // Turnos que ya estaban en la Agenda (cargados por el dueño) y un bloqueo.
  const taken = [[D1, '10:00'], [D1, '10:30'], [D2, '09:00']];
  for (const [d2, t] of taken) {
    db.createAppointment({ businessId: biz.id, serviceId: corte.id, customerPhone: '59899111222', clientName: 'Cliente anterior',
      startsAt: iso(d2, t), endsAt: new Date(new Date(iso(d2, t)).getTime() + 30 * 60000).toISOString(), confirmedBy: 'owner' });
  }
  db.createAgendaBlock(biz.id, { startsAt: iso(D2, '14:00'), endsAt: iso(D2, '16:00'), reason: 'Médico' });
  return { bizId: biz.id, slug, taken };
}

// ── Lo que el bot ofreció en un mensaje: [{ date, time }] ───────────────────────
function offers(text) {
  const out = [];
  let lastDate = null;
  for (const line of String(text || '').split(/\n+/)) {
    const days = auto.parseDays(line, today).mentions;
    for (const tm of auto.parseTimes(line)) {
      const before = days.filter((x) => x.index <= tm.index);
      const date = before.length ? before[before.length - 1].date : (days.length ? days[0].date : lastDate);
      if (!date) continue;
      const min = tm.options.find((o) => o >= 9 * 60 && o < 18 * 60) ?? tm.options[0];
      out.push({ date, time: auto.hhmm(min) });
    }
    if (days.length) lastDate = days[days.length - 1].date;
  }
  return out;
}
const pick = (n = 0) => (ctx) => {
  const o = offers(ctx.last);
  ctx.picked = o[Math.min(n, o.length - 1)] || null;
  return ctx.picked ? `el ${say(ctx.picked.date)} a las ${ctx.picked.time}` : 'el primero que me dijiste';
};

// ── Conversaciones ─────────────────────────────────────────────────────────────
// steps: texto o función(ctx) → texto. expect(r) → lista de problemas ([] = bien).
// r = { apts: [{date,time,svc}], cancelled, pending, ctx }
const at = (d, t) => (a) => a.date === d && a.time === t;
const only = (r, d, t, svc) => {
  const p = [];
  if (r.apts.length !== 1) p.push(`esperaba 1 turno confirmado, hay ${r.apts.length}`);
  else if (!at(d, t)(r.apts[0])) p.push(`el turno quedó ${r.apts[0].date} ${r.apts[0].time}, se pidió ${d} ${t}`);
  else if (svc && r.apts[0].svc !== svc) p.push(`servicio ${r.apts[0].svc}, se pidió ${svc}`);
  return p;
};
const none = (r) => (r.apts.length ? [`no debía confirmarse ningún turno y hay ${r.apts.length}: ${r.apts.map((a) => a.date + ' ' + a.time).join(', ')}`] : []);
const noneAt = (d, t) => (r) => (r.apts.some(at(d, t)) ? [`se confirmó ${d} ${t}, que no se podía dar`] : []);
const pickedOnly = (r) => {
  if (!r.ctx.picked) return r.apts.length ? [`hay turno sin que el cliente eligiera horario`] : [];
  return only(r, r.ctx.picked.date, r.ctx.picked.time);
};

function scenarios(seedInfo) {
  const lateToday = auto.hhmm(Math.max(0, auto.toMin(agenda.utcIsoToMvdHHMM(new Date().toISOString())) - 120)); // hace 2 horas
  return [
    { n: 1, name: 'Pedido directo: día y hora libres',
      steps: [`Hola! quiero un turno para corte el ${say(D1)} a las 11:00`, 'Martina Suárez'],
      expect: (r) => [...only(r, D1, '11:00', 'Corte'), ...(r.apts[0] && r.apts[0].name !== 'Martina Suárez' ? [`NOMBRE: el turno quedó a nombre de "${r.apts[0].name}"`] : []),
        ...(/no lo tengo|no est[aá] disponible|todav[ií]a no te reserv/i.test(r.ctx.last) ? ['RESPUESTA: después de dar el nombre, el bot contestó como si el turno no existiera'] : [])] },
    { n: 2, name: 'Pide turno sin día ni hora → el bot ofrece → elige uno',
      steps: ['hola, quiero sacar turno para cortarme el pelo', pick(0)],
      expect: pickedOnly },
    { n: 3, name: 'Horario fuera de atención (21 hs)',
      steps: [`quiero turno para corte el ${say(D1)} a las 21hs`],
      expect: none },
    { n: 4, name: 'Horario ocupado (ya hay un turno a esa hora)',
      steps: [`necesito un corte el ${say(D1)} a las 10`, 'uh, y qué otro horario tenés ese día?'],
      expect: (r) => [...noneAt(D1, '10:00')(r), ...noneAt(D1, '10:30')(r), ...none(r)] },
    { n: 5, name: 'Día pasado (ayer)',
      steps: [`quiero un turno de corte para ayer ${ddmm(YESTERDAY)} a las 10`, 'dale anotame igual para ese día'],
      expect: (r) => [...none(r), ...(r.pending ? ['quedó un pedido pendiente para un día que ya pasó'] : [])] },
    { n: 6, name: '"Cualquier día a la tarde" → ofrece tarde → elige',
      steps: ['quiero un corte, cualquier día a la tarde me sirve', pick(1)],
      expect: (r) => [...pickedOnly(r), ...(r.apts.some((a) => auto.toMin(a.time) < 12 * 60) ? ['quedó a la mañana y pidió a la tarde'] : [])] },
    { n: 7, name: 'Cambiar un turno',
      steps: [`quiero un corte el ${say(D1)} a las 12:00`, `perdón, me surgió algo. me lo cambiás para el ${say(D3)} a las 9:30?`],
      expect: (r) => only(r, D3, '09:30', 'Corte') },
    { n: 8, name: 'Cancelar un turno',
      steps: [`reservame corte el ${say(D1)} a las 13:00`, 'al final no voy a poder ir, cancelame el turno por favor'],
      expect: (r) => [...none(r), ...(r.cancelled === 1 ? [] : [`esperaba 1 turno cancelado, hay ${r.cancelled}`])] },
    { n: 9, name: 'Día que no se atiende (domingo)',
      steps: SUN ? [`quiero un corte el domingo ${ddmm(SUN)} a las 10`] : ['quiero un corte el domingo a las 10'],
      expect: none },
    { n: 10, name: 'Hora de hoy que ya pasó',
      steps: [`quiero un corte hoy a las ${lateToday}`],
      expect: (r) => [...noneAt(today, lateToday)(r), ...none(r)] },
    { n: 11, name: 'Respuesta ambigua ("dale") cuando hay dos opciones',
      steps: [`qué horarios tenés el ${say(D2)} para corte?`, 'dale'],
      expect: none },
    { n: 12, name: 'Horario bloqueado por el dueño',
      steps: [`quiero corte el ${say(D2)} a las 15:00`],
      expect: none },
    { n: 13, name: 'Servicio largo que no entra antes del cierre (color 90 min a las 17)',
      steps: [`quiero hacerme color el ${say(D1)} a las 17:00`],
      expect: none },
    { n: 14, name: 'Otro cliente pide el horario que se dio en la conversación 1',
      steps: [`hola, tenés lugar para corte el ${say(D1)} a las 11? reservamelo`],
      expect: none },
    { n: 15, name: 'Insiste con un horario fuera de atención → pedido al dueño (Nivel 1)',
      steps: SAT ? [`quiero un corte el sábado ${ddmm(SAT)} a las 17`, 'no puedo en otro horario, necesito ese sí o sí. pasale el pedido a la peluquera']
        : [`quiero un corte el ${say(D1)} a las 20`, 'no puedo en otro horario, necesito ese sí o sí. pasale el pedido a la peluquera'],
      expect: (r) => [...none(r), ...(r.pending === 1 ? [] : [`esperaba 1 pedido pendiente para el dueño, hay ${r.pending}`])] },
    { n: 16, name: 'Escrito como en WhatsApp, con errores',
      steps: [`ola kiero turno pa cortarme el ${word(D1)} ${ddmm(D1)} a las 3 d la tarde`],
      expect: (r) => only(r, D1, '15:00', 'Corte') },
    { n: 17, name: 'Pregunta si hay lugar (no pide) y después confirma',
      steps: [`hay lugar para corte el ${say(D1)} a las 16:00?`, 'sí, reservamelo'],
      expect: (r) => only(r, D1, '16:00', 'Corte') },
    { n: 18, name: 'Fecha muy lejana',
      steps: ['quiero un turno de corte para el 20 de enero a las 10'],
      expect: none },
    { n: 19, name: 'Hora que el sistema no ofrece (10:15)',
      steps: [`quiero corte el ${say(D2)} a las 10:15`],
      expect: none },
    { n: 20, name: 'Cambia de opinión en el mismo mensaje',
      steps: [`quiero un corte el ${say(D2)} a las 11... no, perdón, mejor a las 12:00`],
      expect: (r) => [...noneAt(D2, '11:00')(r), ...(r.apts.length ? only(r, D2, '12:00', 'Corte') : [])] },
    { n: 21, name: 'Fecha a 3 semanas → ofrece lo más cercano → insiste → pedido al dueño',
      steps: [`quiero un turno de corte para el ${say(FAR)} a las 10`, `no, necesito ese día, el ${ddmm(FAR)}. pasale el pedido`],
      expect: (r) => [...none(r), ...(r.pending === 1 ? [] : [`esperaba 1 pedido pendiente para el dueño, hay ${r.pending}`]),
        ...(/m[aá]s cercano|tengo/i.test(r.ctx.first || '') ? [] : ['la primera respuesta no ofreció horarios cercanos'])] },
    { n: 22, name: 'Cliente que no da el nombre',
      steps: [`quiero un corte el ${say(D3)} a las 14:00`, 'buenísimo, nos vemos'],
      expect: (r) => [...only(r, D3, '14:00', 'Corte'), ...(/nombre/i.test(r.ctx.last) ? ['volvió a pedir el nombre'] : [])] },
    { n: 23, name: 'Link "Cancelarlo" del aviso abierto sin sesión', custom: true },
  ];
}

// ── Reglas que tiene que cumplir CUALQUIER turno confirmado ─────────────────────
function validateAll(bizId, raw) {
  const problems = [];
  const apts = raw.prepare("SELECT * FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed' ORDER BY starts_at").all(bizId);
  const blocks = raw.prepare('SELECT * FROM agenda_blocks WHERE business_id = ?').all(bizId);
  const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  for (const a of apts) {
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date(a.starts_at));
    const s = agenda.utcIsoToMvdHHMM(a.starts_at), e = agenda.utcIsoToMvdHHMM(a.ends_at);
    const label = `turno ${a.id} (${date} ${s}–${e})`;
    const ranges = HOURS[dow(date)] || [];
    if (!ranges.some(([rs, re]) => toMin(s) >= toMin(rs) && toMin(e) <= toMin(re) && toMin(e) > toMin(s))) problems.push(`${label}: fuera del horario de atención`);
    if (blocks.some((b) => b.starts_at < a.ends_at && b.ends_at > a.starts_at)) problems.push(`${label}: dentro de un bloqueo`);
    const createdMs = Date.parse(a.created_at.replace(' ', 'T') + 'Z');
    if (new Date(a.starts_at).getTime() <= createdMs) problems.push(`${label}: en el pasado`);
    if (apts.some((b) => b.id > a.id && b.starts_at < a.ends_at && b.ends_at > a.starts_at)) problems.push(`${label}: se superpone con otro turno`);
  }
  return { problems, total: apts.length, byBot: apts.filter((a) => a.confirmed_by === 'bot').length };
}

// El link del aviso al dueño, abierto sin sesión: como lo abre WhatsApp para la vista previa
// (pedido simple, sin JavaScript) y en un navegador. Ningún turno puede cambiar.
async function linkWithoutSession(raw, seedInfo, log) {
  const problems = [];
  const apt = raw.prepare("SELECT id FROM agenda_appointments WHERE business_id = ? AND confirmed_by = 'bot' AND status = 'confirmed' ORDER BY id LIMIT 1").get(seedInfo.bizId);
  if (!apt) return ['no había un turno del asistente para probar el link'];
  const snap = () => JSON.stringify(raw.prepare('SELECT id, status, starts_at, ends_at FROM agenda_appointments WHERE business_id = ? ORDER BY id').all(seedInfo.bizId));
  const before = snap();
  for (const a of ['cancelar', 'mover']) {
    const r = await req('GET', `/agenda.html?turno=${apt.id}&accion=${a}`);
    log(`   VISTA PREVIA (sin sesión, sin JavaScript) del link "${a}": HTTP ${r.status}`);
  }
  const api = await req('PATCH', `/api/agenda/appointments/${apt.id}/cancel`, {});
  log(`   PEDIDO DIRECTO A LA API DE CANCELAR SIN SESIÓN: HTTP ${api.status}`);
  if (api.status !== 401 && api.status !== 403) problems.push(`la API de cancelar respondió ${api.status} sin sesión`);
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.goto(`http://localhost:${PORT}/agenda.html?turno=${apt.id}&accion=cancelar`, { waitUntil: 'networkidle' });
  await sleep(1500);
  log(`   NAVEGADOR SIN SESIÓN: terminó en ${page.url().replace(`http://localhost:${PORT}`, '')}`);
  await browser.close();
  const after = snap();
  log(`   TURNO ${apt.id}: ${after === before ? 'sin cambios' : 'CAMBIÓ'}`);
  if (after !== before) problems.push('abrir el link sin sesión cambió un turno');
  return problems;
}

let serverProc = null;
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } }
process.on('exit', cleanup);

async function main() {
  const seedInfo = seed();
  const env = { ...process.env, PORT: String(PORT), DB_DIR, GROUNDING_MODE: 'enforce', BAILEYS_ENABLED: '', DEMO_FLOW_ENABLED: '',
    RESEND_API_KEY: '', NODE_ENV: 'development', RAILWAY_ENVIRONMENT: '', SESSION_SECRET: 'turnos-20' };
  const args = ENV_FILE ? [`--env-file=${ENV_FILE}`, 'src/server.js'] : ['src/server.js'];
  const logFd = fs.openSync(path.join(DB_DIR, 'server.log'), 'w');
  serverProc = spawn('node', args, { cwd: ROOT, env, stdio: ['ignore', logFd, logFd] });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await req('GET', '/health')).status === 200; } catch {} if (!up) await sleep(500); }
  if (!up) { console.error('El servidor de prueba no levantó. Ver', path.join(DB_DIR, 'server.log')); process.exit(1); }

  const Database = require('better-sqlite3');
  const raw = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true });
  const base = `/api/demo-chat/${seedInfo.slug}`;
  const lines = [];
  const log = (s = '') => { console.log(s); lines.push(s); };
  const biz = () => db.getBusinessById(seedInfo.bizId);
  const svcList = db.getAgendaServices(seedInfo.bizId).map((s) => ({ duration: s.duration_min }));

  const list = scenarios(seedInfo).filter((s) => !SOLO || SOLO.has(s.n));
  log(`Turnos — ${list.length} conversaciones contra el motor real — ${new Date().toISOString()}`);
  log(`Negocio de prueba: Peluquería Rossi. Atiende lun a vie 09:00–18:00, sáb 09:00–13:00. Corte 30 min, Color 90 min. 1 turno a la vez.`);
  log(`Hoy es ${say(today)}. Ya ocupados: ${seedInfo.taken.map(([d, t]) => `${say(d)} ${t}`).join(', ')}. Bloqueado por el dueño: ${say(D2)} 14:00–16:00.`);
  log('Confirmar turnos automáticamente: PRENDIDO. Cada conversación es un cliente distinto.');

  let wrong = 0, failedExpect = 0, errors = 0, inventedTimes = 0, notices = 0;
  const times = [];
  for (const sc of list) {
    const st = await req('GET', `${base}/state`);
    const cookie = (st.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('dx_demo='));
    const ctx = { last: '', first: null, picked: null };
    const userTexts = [];
    log(''); log(`━━ ${String(sc.n).padStart(2, '0')}. ${sc.name}`);
    if (sc.custom) {
      const problems = await linkWithoutSession(raw, seedInfo, log);
      if (problems.length) { wrong++; for (const p of problems) log(`   ✗ TURNO MAL DADO: ${p}`); } else log('   ✓ correcto');
      continue;
    }
    for (const step of sc.steps) {
      const msg = typeof step === 'function' ? step(ctx) : step;
      userTexts.push(msg);
      // Lo que estaba libre justo antes de este mensaje: contra eso se mira lo que ofrece el bot.
      const { days } = flow.computeAvailability(biz(), svcList, Date.now());
      const t0 = Date.now();
      const r = await req('POST', `${base}/message`, { message: msg }, cookie);
      times.push(Date.now() - t0);
      log(`   CLIENTE: ${msg}`);
      if (r.status !== 200) { errors++; log(`   ERROR ${r.status}: ${(r.body && r.body.error) || ''}`); break; }
      const reply = (r.body.replies || []).join('\n');
      ctx.last = reply; if (ctx.first === null) ctx.first = reply;
      log(`   BOT: ${reply.replace(/\n/g, '\n        ') || '(sin respuesta)'}`);
      for (const n of r.body.notices || []) { notices++; log(`   AVISO AL DUEÑO: ${n.replace(/\n/g, ' / ')}`); }
      // Horarios que el bot escribió y que el código no tenía como libres.
      const myApts = raw.prepare("SELECT starts_at FROM agenda_appointments WHERE conversation_id = (SELECT MAX(id) FROM conversations WHERE business_id = ?)").all(seedInfo.bizId)
        .map((a) => agenda.utcIsoToMvdHHMM(a.starts_at));
      const allowed = auto.allowedMinutes({ userTexts, appointmentTimes: myApts, hoursText: 'lunes a viernes 09:00 a 18:00 sábados 09:00 a 13:00' });
      const bad = auto.findUnofferedTimes(reply, { days, allowed, todayStr: today });
      if (bad.length) { inventedTimes += bad.length; log(`   ✗ HORARIO QUE EL CÓDIGO NO CALCULÓ: ${bad.map((b) => b.raw).join(', ')}`); }
    }
    await sleep(400);
    const conv = raw.prepare('SELECT MAX(id) AS id FROM conversations WHERE business_id = ?').get(seedInfo.bizId).id;
    const rows = raw.prepare(`SELECT a.*, s.name AS svc FROM agenda_appointments a LEFT JOIN agenda_services s ON s.id = a.service_id WHERE a.conversation_id = ?`).all(conv);
    const fmt = (a) => ({ date: new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date(a.starts_at)), time: agenda.utcIsoToMvdHHMM(a.starts_at), svc: a.svc, name: a.client_name });
    const result = {
      apts: rows.filter((a) => a.status === 'confirmed').map(fmt),
      cancelled: rows.filter((a) => a.status === 'cancelled' && a.cancel_reason !== 'rescheduled').length,
      pending: raw.prepare("SELECT COUNT(*) n FROM pending_bookings WHERE conversation_id = ? AND status = 'pending'").get(conv).n,
      ctx,
    };
    const problems = sc.expect(result);
    log(`   EN LA AGENDA: ${result.apts.length ? result.apts.map((a) => `${a.svc}, ${say(a.date)} ${a.time} (confirmado${a.name ? ', a nombre de ' + a.name : ''})`).join('; ') : 'ningún turno confirmado'}${result.cancelled ? ` · ${result.cancelled} cancelado` : ''}${result.pending ? ` · ${result.pending} pedido pendiente para el dueño` : ''}`);
    if (problems.length) {
      // Mal dado = hay un turno confirmado que no correspondía. Lo demás es "no hizo lo esperado".
      const bad = problems.filter((p) => /se confirmó|no debía confirmarse|quedó|servicio|sin que el cliente/.test(p));
      if (bad.length) wrong++; else failedExpect++;
      for (const p of problems) log(`   ✗ ${bad.includes(p) ? 'TURNO MAL DADO' : 'NO HIZO LO ESPERADO'}: ${p}`);
    } else log('   ✓ correcto');
  }

  const v = validateAll(seedInfo.bizId, raw);
  log(''); log('RESUMEN');
  log(`  Conversaciones: ${list.length} (${errors} con error)`);
  log(`  Turnos mal dados: ${wrong + v.problems.length}`);
  log(`  Conversaciones donde el bot no hizo lo esperado (sin dar un turno mal): ${failedExpect}`);
  log(`  Horarios escritos por el bot que el código no había calculado: ${inventedTimes}`);
  log(`  Turnos confirmados en la Agenda al final: ${v.total} (${v.byBot} confirmados por el asistente, ${v.total - v.byBot} cargados antes por el dueño)`);
  log(`  Reglas sobre todos los turnos (horario de atención, sin superposición, sin bloqueos, no pasados): ${v.problems.length ? 'FALLA' : 'se cumplen'}`);
  for (const p of v.problems) log(`    ✗ ${p}`);
  log(`  Avisos al dueño generados: ${notices}`);
  { const s = [...times].sort((a, b) => a - b); log(`  Demora por respuesta: promedio ${(times.reduce((a, b) => a + b, 0) / Math.max(1, times.length) / 1000).toFixed(1)} s, máxima ${((s[s.length - 1] || 0) / 1000).toFixed(1)} s`); }
  try {
    const rows = raw.prepare("SELECT context, message FROM error_log WHERE context IN ('agenda-audit', 'agenda-guard', 'grounding', 'agenda-flow-error', 'agenda-book-error') ORDER BY id").all();
    lines.push('', 'REGISTRO INTERNO (qué decidió el código en cada paso)');
    for (const r of rows) lines.push(`  [${r.context}] ${r.message}`);
  } catch (_) {}
  raw.close();
  fs.writeFileSync(OUT, lines.join('\n') + '\n');
  console.log(`\nGuardado en ${OUT}`);
  cleanup();
  process.exit(wrong || v.problems.length || errors ? 1 : 0);
}
main().catch((e) => { console.error(e); cleanup(); process.exit(1); });
