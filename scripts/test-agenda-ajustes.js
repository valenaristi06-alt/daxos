#!/usr/bin/env node
'use strict';
// Ajustes de la agenda pedidos por un consultorio (caso real):
//  1. Días especiales: un feriado o cierre pisa al horario semanal. Ese día no hay turnos para
//     ofrecer ni se puede agendar; un día con otro horario solo ofrece dentro de ese horario; el
//     calendario que lee el asistente lo dice.
//  2. Planilla: columna "minutos" y "acortar el que ya estaba" para intercalar un paciente en la
//     segunda mitad de un turno largo.
//  3. Editar un turno sin moverlo (duración, servicio, trabajo, nota). Mover conserva la duración.
//  4. Servicios con su duración desde el admin.
//  5. Admin: ver qué contestó el asistente.
//  6. Panel: turnos de 5, 10 y 15 minutos no se enciman; se ve el trabajo; se puede editar.
// Run: node scripts/test-agenda-ajustes.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3384;
const DB_DIR = '/tmp/test-agenda-ajustes';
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
const D1 = D(1), D2 = D(2), D3 = D(3), D4 = D(4);
const dmy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const hm = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Montevideo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));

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
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1 WHERE id IN (?, ?)`).run(id, otherId);
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  ok('negocio y admin listos', !!id && !!admin);

  // ── 1. Días especiales ───────────────────────────────────────────────────────
  console.log('\n--- Días especiales ---');
  const hoursLib = require('../src/hours');
  let p = hoursLib.parseSpecialDaysText(`25/12/2026: cerrado\n2026-12-31: 10:00 a 12:15\n24/12/2026 9 a 13 y 15:30-17\n1/1/2027: Cerrado (feriado)`);
  ok('texto → días: cerrado, un tramo, dos tramos', !p.errors.length && JSON.stringify(p.days) === JSON.stringify({ '2026-12-25': [], '2026-12-31': [['10:00', '12:15']], '2026-12-24': [['09:00', '13:00'], ['15:30', '17:00']], '2027-01-01': [] }), JSON.stringify(p));
  p = hoursLib.parseSpecialDaysText('hola\n31/02/2026: cerrado\n01/01/2027: abierto\n02/01/2027: 18 a 10');
  ok('líneas raras → error por línea y nada para guardar', p.errors.length === 4, JSON.stringify(p));
  ok('JSON roto o con horas inválidas se ignora', JSON.stringify(hoursLib.parseSpecialDays('{"2026-12-25":[["25:00","26:00"]],"x":[],"2026-12-26":[]}')) === '{"2026-12-26":[]}' && JSON.stringify(hoursLib.parseSpecialDays('{{')) === '{}');

  let r = await req('POST', `/admin/api/special-days/${id}`, { text: `${dmy(D2)}: cerrado` }, owner);
  ok('solo el admin carga días especiales', r.status !== 200, r.status);
  r = await req('POST', `/admin/api/special-days/${id}`, { text: `${dmy(D2)}: cerrado\ncualquier cosa` }, admin);
  ok('con una línea mal no guarda nada', r.status === 400 && !w.prepare('SELECT special_days s FROM businesses WHERE id = ?').get(id).s, JSON.stringify(r.body));
  r = await req('POST', `/admin/api/special-days/${id}`, { text: `${dmy(D2)}: cerrado\n${dmy(D3)}: 10:00 a 12:00` }, admin);
  ok('guarda: un día cerrado y uno con otro horario', r.status === 200 && r.body.days[D2].length === 0 && JSON.stringify(r.body.days[D3]) === '[["10:00","12:00"]]', JSON.stringify(r.body));
  r = await req('GET', `/admin/api/special-days/${id}`, null, admin);
  ok('se leen de vuelta como texto', r.body.text === `${dmy(D2)}: cerrado\n${dmy(D3)}: 10:00 a 12:00`, r.body.text);

  r = await req('GET', `/api/agenda/slots?date=${D2}`, null, owner);
  ok('día cerrado: el panel no tiene horarios para ese día', r.status === 200 && r.body.slots.length === 0, JSON.stringify(r.body).slice(0, 200));
  r = await req('GET', `/api/agenda/slots?date=${D3}`, null, owner);
  // El formulario ofrece las horas cada 15 minutos (antes de a media hora): cambia la cantidad,
  // no el horario. La primera y la última siguen siendo las de ese día (turno de media hora).
  ok('día con otro horario: solo horarios dentro de ese horario', r.body.slots.length === 7 && r.body.slots[0].time === '10:00' && r.body.slots[6].time === '11:30'
    && r.body.slots.every((x) => x.time >= '10:00' && x.time <= '11:30'), JSON.stringify(r.body.slots.map((s) => s.time)));
  r = await req('GET', `/api/agenda/slots?date=${D1}`, null, owner);
  ok('día común: horario de siempre', r.body.slots.length === 43 && r.body.slots[0].time === '09:00' && r.body.slots[42].time === '19:30', JSON.stringify([r.body.slots.length, r.body.slots[0]?.time, r.body.slots[r.body.slots.length - 1]?.time]));
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111222', clientName: 'Ana', date: D2, time: '10:00' }, owner);
  ok('no se puede agendar a mano en el día cerrado', r.status === 400 && /no atiende ese día/.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111222', clientName: 'Ana', date: D3, time: '15:00' }, owner);
  ok('ni fuera del horario especial', r.status === 400 && /fuera del horario/.test(r.body.error), JSON.stringify(r.body));

  // Lo que usa el asistente: disponibilidad, validación final y calendario del prompt.
  process.env.DB_DIR = DB_DIR;
  const _log = console.log; console.log = (...a) => { if (!String(a[0]).startsWith('[migration')) _log(...a); };
  const db = require('../src/db');
  const agenda = require('../src/agenda');
  const dateFacts = require('../src/date-facts');
  const biz = db.getBusinessById(id);
  const av = agenda.getAvailability(biz, 30);
  ok('el asistente no tiene horarios para ofrecer el día cerrado', av.find((d) => d.date === D2).times.length === 0 && av.find((d) => d.date === D1).times.length === 22, JSON.stringify(av.find((d) => d.date === D2)));
  ok('y el día con otro horario ofrece solo dentro de ese horario', av.find((d) => d.date === D3).times.join(',') === '10:00,10:30,11:00,11:30', av.find((d) => d.date === D3).times.join(','));
  ok('validación final: día cerrado y fuera del horario especial se rechazan', agenda.checkSlot(biz, D2, '10:00', 30).reason === 'closed_day' && agenda.checkSlot(biz, D3, '15:00', 30).reason === 'outside_hours' && agenda.checkSlot(biz, D3, '10:30', 30).ok === true);
  const cal = dateFacts.calendarLines(biz.business_hours, Date.now(), 14, biz.special_days);
  ok('calendario del asistente: el día cerrado dice cerrado', /: cerrado \(ese día no se atiende\)$/.test(cal[2]) && /: 09:00–20:00$/.test(cal[1]), cal.slice(0, 4).join(' | '));
  ok('calendario del asistente: el otro día dice su horario especial', /: 10:00–12:00 \(ese día el horario es distinto al habitual\)$/.test(cal[3]), cal[3]);
  const { buildSystemPrompt } = require('../src/claude');
  const prompt = JSON.stringify(buildSystemPrompt(biz, null, null, { now: new Date(Date.now() - 3 * 3600000), isOpenResult: { open: true, closesAt: '20:00', nextOpen: null } }));
  ok('el prompt del asistente trae el día cerrado y la orden de no ofrecerlo', prompt.includes(`${cal[2]}`) && /no ofrezcas turnos ni horarios para ese día/.test(prompt), cal[2]);
  const far = mvd(Date.now() + 30 * 86_400_000);
  ok('días especiales más adelante también se le avisan', dateFacts.specialDayLines(JSON.stringify({ [far]: [] }), Date.now()).length === 1 && dateFacts.specialDayLines(biz.special_days, Date.now()).length === 0);
  ok('sin días especiales todo sigue igual', dateFacts.calendarLines(biz.business_hours, Date.now(), 3).every((l) => /: 09:00–20:00$/.test(l)) && agenda.getBizHoursForDate({ business_hours: biz.business_hours }, D2).length === 1);

  // ── 2. Planilla: minutos y acortar ───────────────────────────────────────────
  console.log('\n--- Planilla: intercalar un paciente ---');
  const BASE = [`${D1}\t17:00\tBiancriz (Luci)\tAjuste\t099000001\t\t1`, `${D1}\t17:30\tJosefina Pietra (melina)\tajuste\t099000002\tHija de Melina\t1`, `${D1}\t18:00\tLucia Arias\tLimpieza\t099000003\t\t1`].join('\n');
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: BASE, apply: true }, admin);
  ok('carga base: 3 turnos', r.body.turnos === 3, JSON.stringify(r.body));
  const row = (name) => w.prepare(`SELECT id, client_name, starts_at, ends_at, notes, service_id FROM agenda_appointments WHERE business_id = ? AND client_name = ? AND status = 'confirmed'`).get(id, name);
  ok('Josefina quedó de 17:30 a 18:00', hm(row('Josefina Pietra (melina)').starts_at) === '17:30' && hm(row('Josefina Pietra (melina)').ends_at) === '18:00');
  const NEW = `${D1}\t17:45\tLeandro de Armas\t\t094397472\t\t1\t15`;
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: `${D1}\t17:45\tLeandro\t\t094397472\t\t1\t3`, apply: false }, admin);
  ok('minutos fuera de rango → no se entiende', r.status === 400, JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: NEW, apply: true }, admin);
  ok('sin "acortar": no entra y no toca nada', r.body.turnos === 0 && r.body.no_entraron.length === 1 && hm(row('Josefina Pietra (melina)').ends_at) === '18:00', JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: NEW, apply: false, shorten: true }, admin);
  ok('revisar con "acortar": avisa a quién acorta y no guarda', r.body.turnos === 1 && r.body.acortados.length === 1 && r.body.acortados[0].nombre === 'Josefina Pietra (melina)' && hm(r.body.acortados[0].termina) === '17:45' && hm(row('Josefina Pietra (melina)').ends_at) === '18:00' && !row('Leandro de Armas'), JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: NEW, apply: true, shorten: true }, admin);
  const leo = row('Leandro de Armas');
  ok('cargar con "acortar": Josefina 17:30–17:45 y Leandro 17:45–18:00', r.body.turnos === 1 && hm(row('Josefina Pietra (melina)').ends_at) === '17:45' && leo && hm(leo.starts_at) === '17:45' && hm(leo.ends_at) === '18:00', JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: `${D1}\t17:50\tOtra Persona\t\t099000009\t\t1\t15`, apply: true, shorten: true }, admin);
  ok('si el nuevo igual no entra, lo acortado vuelve a como estaba', r.body.turnos === 0 && r.body.no_entraron.length === 1 && r.body.acortados.length === 0 && hm(row('Leandro de Armas').ends_at) === '18:00', JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: NEW, apply: true, shorten: true }, admin);
  ok('repetir no duplica ni acorta de nuevo', r.body.turnos === 0 && r.body.ya_estaban === 1 && r.body.acortados.length === 0, JSON.stringify(r.body));

  // ── 3. Editar un turno ───────────────────────────────────────────────────────
  console.log('\n--- Editar un turno ---');
  const bian = row('Biancriz (Luci)');
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { durationMin: 15 }, other);
  ok('otro negocio no puede tocar el turno', r.status === 404, r.status);
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { durationMin: 15 }, owner);
  ok('acortar a 15 minutos', r.status === 200 && hm(r.body.ends_at) === '17:15' && hm(r.body.starts_at) === '17:00', JSON.stringify(r.body).slice(0, 200));
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { durationMin: 45 }, owner);
  ok('alargar pisando al siguiente → no deja', r.status === 409 && /se pisa/.test(r.body.error) && hm(row('Biancriz (Luci)').ends_at) === '17:15', JSON.stringify(r.body));
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { durationMin: 30 }, owner);
  ok('alargar hasta donde entra → sí', r.status === 200 && hm(r.body.ends_at) === '17:30');
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { durationMin: 2 }, owner);
  ok('duración absurda → error claro', r.status === 400, JSON.stringify(r.body));
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { serviceId: 99999 }, owner);
  ok('servicio que no existe → error', r.status === 400, JSON.stringify(r.body));

  // Teléfono o nombre mal cargados (caso real: el recordatorio le llegó a otra persona).
  w.prepare(`UPDATE businesses SET agenda_reminders_enabled = 1 WHERE id = ?`).run(id);
  w.prepare(`UPDATE agenda_appointments SET reminder_sent_at = datetime('now'), conversation_id = NULL WHERE id = ?`).run(bian.id);
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { customerPhone: '12' }, owner);
  ok('teléfono inválido → error claro y no cambia', r.status === 400 && /Teléfono inválido/.test(r.body.error) && row('Biancriz (Luci)').id === bian.id, JSON.stringify(r.body));
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { clientName: '   ' }, owner);
  ok('nombre vacío → error', r.status === 400, JSON.stringify(r.body));
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { clientName: 'Biancriz Lucía' }, owner);
  let fix = w.prepare('SELECT client_name, customer_phone, reminder_sent_at FROM agenda_appointments WHERE id = ?').get(bian.id);
  ok('cambiar solo el nombre no toca el recordatorio', r.status === 200 && fix.client_name === 'Biancriz Lucía' && !!fix.reminder_sent_at && r.body.reminder_again === false, JSON.stringify(fix));
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { customerPhone: '098 765 432' }, owner);
  fix = w.prepare('SELECT client_name, customer_phone, reminder_sent_at, reminder_error, starts_at, ends_at FROM agenda_appointments WHERE id = ?').get(bian.id);
  ok('cambiar el teléfono: queda el número nuevo y el turno no se mueve', r.status === 200 && fix.customer_phone === '59898765432' && hm(fix.starts_at) === '17:00' && hm(fix.ends_at) === '17:30', JSON.stringify(fix));
  // El aviso "va a salir de nuevo" solo vale si todavía es antes de las 20 h del día anterior al turno
  // (este turno es de mañana: después de las 20 de hoy ya no sale). Así la prueba da igual a cualquier hora.
  const aTiempo = Date.now() < new Date(`${D(0)}T20:00:00-03:00`).getTime();
  ok('y el recordatorio que había salido al número viejo vuelve a quedar pendiente', fix.reminder_sent_at === null && fix.reminder_error === null && r.body.reminder_again === aTiempo, JSON.stringify([fix, r.body.reminder_again, aTiempo]));
  {
    // Un turno más lejano (siempre a tiempo): ahí el aviso tiene que salir sí o sí.
    const far = await req('POST', '/api/agenda/appointments', { customerPhone: '099 555 001', clientName: 'Turno Lejano', date: D4, time: '19:30' }, owner);
    const farId = far.body?.id || w.prepare("SELECT id FROM agenda_appointments WHERE business_id = ? AND client_name = 'Turno Lejano'").get(id)?.id;
    w.prepare(`UPDATE agenda_appointments SET reminder_sent_at = datetime('now'), conversation_id = NULL WHERE id = ?`).run(farId);
    const rf = await req('PATCH', `/api/agenda/appointments/${farId}/details`, { customerPhone: '099 555 002' }, owner);
    ok('con tiempo de sobra, cambiar el teléfono avisa que el recordatorio sale de nuevo', rf.status === 200 && rf.body.reminder_again === true
      && w.prepare('SELECT reminder_sent_at FROM agenda_appointments WHERE id = ?').get(farId).reminder_sent_at === null, JSON.stringify([far.status, rf.body]));
    w.prepare('DELETE FROM agenda_appointments WHERE id = ?').run(farId);
  }
  w.prepare('UPDATE agenda_appointments SET client_name = ? WHERE id = ?').run('Biancriz (Luci)', bian.id);

  // ── 4. Servicios desde el admin ──────────────────────────────────────────────
  console.log('\n--- Servicios ---');
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste: 15' }, owner);
  ok('solo el admin', r.status !== 200);
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste: 15’\nDiagnóstico control:15’\nPrótesis: 15\'\nBlanqueamiento: 30 min' }, admin);
  ok('carga los cuatro con su duración', r.status === 200 && r.body.services.map((s) => `${s.name}=${s.duration_min}`).join(',') === 'Ajuste=15,Diagnóstico control=15,Prótesis=15,Blanqueamiento=30' && r.body.nuevos.length === 4, JSON.stringify(r.body));
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'ajuste: 20' }, admin);
  ok('nombrar uno que ya está le cambia la duración, sin duplicar', r.body.services.length === 4 && r.body.services[0].duration_min === 20 && r.body.nuevos.length === 0, JSON.stringify(r.body));
  await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste: 15' }, admin);
  r = await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste' }, admin);
  ok('línea sin minutos → error y no cambia nada', r.status === 400 && w.prepare('SELECT COUNT(*) n FROM agenda_services WHERE business_id = ?').get(id).n === 4, JSON.stringify(r.body));
  r = await req('GET', `/admin/api/agenda-services/${id}`, null, admin);
  const ajuste = r.body.services.find((s) => s.name === 'Ajuste');
  r = await req('PATCH', `/api/agenda/appointments/${bian.id}/details`, { serviceId: ajuste.id, notes: 'Trabajo: ajuste · trae placa' }, owner);
  ok('ponerle servicio y nota al turno', r.status === 200 && r.body.service_name === 'Ajuste' && r.body.notes === 'Trabajo: ajuste · trae placa' && hm(r.body.ends_at) === '17:30', JSON.stringify(r.body).slice(0, 300));
  const av15 = agenda.getAvailability(db.getBusinessById(id), 15).find((d) => d.date === D1).times;
  ok('con servicios de 15 minutos el asistente ofrece de a 15 y no pisa lo ocupado', av15.includes('09:15') && !av15.includes('17:45') && !av15.includes('17:30') && av15.includes('18:30'), av15.slice(-12).join(','));

  // Mover conserva la duración real del turno.
  await req('PATCH', `/api/agenda/appointments/${leo.id}/details`, { durationMin: 10 }, owner);
  r = await req('PATCH', `/api/agenda/appointments/${leo.id}/reschedule`, { date: D1, time: '12:00' }, owner);
  ok('mover un turno conserva su duración (10 min), no la del servicio ni 30', r.status === 200 && hm(r.body.starts_at) === '12:00' && hm(r.body.ends_at) === '12:10', JSON.stringify(r.body).slice(0, 200));

  // Fechas mal elegidas al cargar a mano (caso real: quedó un turno en diciembre del año siguiente).
  console.log('\n--- Fecha del turno cargado a mano ---');
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111333', clientName: 'Ayer', date: D(-1), time: '10:00' }, owner);
  ok('fecha que ya pasó → no se carga', r.status === 400 && /ya pasó/.test(r.body.error), JSON.stringify(r.body));
  // Tope: se cargan turnos hasta dos meses para adelante (pedido del dueño de Daxos, 28/12/2026).
  const MAXD = require(path.join(ROOT, 'src/agenda')).getOwnerMaxDate(D(0));
  const [MY, MM, MD] = MAXD.split('-');
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111333', clientName: 'Lejos', date: D(372), time: '10:00' }, owner);
  ok('un año para adelante → no se carga y dice hasta qué día se puede', r.status === 400 && r.body.error === `Se pueden cargar turnos hasta dos meses para adelante (hasta el ${MD}/${MM}/${MY}). Revisá la fecha.`, JSON.stringify(r.body));
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111333', clientName: 'Lejos', date: D(64), time: '10:00' }, owner);
  ok('un poco más de dos meses → tampoco', r.status === 400 && /dos meses para adelante/.test(r.body.error), JSON.stringify(r.body));
  r = await req('GET', `/api/agenda/slots?date=${D(372)}`, null, owner);
  ok('para un día pasado del tope no se ofrecen horas y se dice hasta cuándo', r.status === 200 && r.body.slots.length === 0 && r.body.too_far === true && r.body.max_date === MAXD && /hasta el/.test(r.body.message), JSON.stringify(r.body).slice(0, 200));
  r = await req('GET', `/api/agenda/slots?date=${D1}`, null, owner);
  ok('un día cercano sí ofrece horas, e informa el tope', r.status === 200 && r.body.slots.length > 0 && r.body.max_date === MAXD && !r.body.too_far, JSON.stringify(r.body).slice(0, 120));
  const NEAR = D(50);
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111333', clientName: 'Control', date: NEAR, time: '10:00' }, owner);
  ok('dentro de los dos meses se puede', r.status === 200 && r.body.client_notice && new RegExp(`${NEAR.slice(8, 10)}/${NEAR.slice(5, 7)} a las 10:00`).test(r.body.client_notice.text), JSON.stringify(r.body).slice(0, 200));
  const farId = r.body.id;
  r = await req('PATCH', `/api/agenda/appointments/${farId}/reschedule`, { date: D(372), time: '10:00' }, owner);
  ok('mover a más de dos meses → no deja', r.status === 400 && /dos meses para adelante/.test(r.body.error), JSON.stringify(r.body));
  r = await req('POST', '/api/agenda/appointments', { customerPhone: '099111444', clientName: 'Cerca', date: D1, time: '09:00' }, owner);
  ok('un turno cercano no lleva el año en el aviso', r.status === 200 && new RegExp(`${D1.slice(8, 10)}/${D1.slice(5, 7)} a las 09:00`).test(r.body.client_notice.text), JSON.stringify(r.body.client_notice));
  r = await req('PATCH', `/api/agenda/appointments/${farId}/reschedule`, { date: D(-2), time: '10:00' }, owner);
  ok('mover a una fecha que ya pasó → no deja', r.status === 400 && /ya pasó/.test(r.body.error), JSON.stringify(r.body));

  // ── 5. Admin: ver qué contestó el asistente ──────────────────────────────────
  console.log('\n--- Ver conversaciones (admin) ---');
  const conv = w.prepare(`INSERT INTO conversations (business_id, customer_id) VALUES (?, '59899123456')`).run(id).lastInsertRowid;
  const insM = w.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)');
  insM.run(conv, 'user', 'Hola, ¿tienen lugar el viernes?');
  insM.run(conv, 'assistant', 'Por acá solo puedo ayudarte con temas del consultorio 😊');
  const convOther = w.prepare(`INSERT INTO conversations (business_id, customer_id) VALUES (?, '59899000000')`).run(otherId).lastInsertRowid;
  insM.run(convOther, 'assistant', 'Por acá solo puedo ayudarte con temas del consultorio 😊');
  r = await req('GET', `/admin/api/conv-find/${id}?q=${encodeURIComponent('solo puedo ayudarte')}`, null, owner);
  ok('el dueño no entra', r.status !== 200);
  r = await req('GET', `/admin/api/conv-find/${id}?q=${encodeURIComponent('solo puedo ayudarte')}`, null, admin);
  ok('busca por texto solo en ese negocio', r.status === 200 && r.body.messages.length === 1 && r.body.messages[0].conversation_id === conv, JSON.stringify(r.body));
  r = await req('GET', `/admin/api/conv/${conv}`, null, admin);
  ok('muestra la conversación en orden y sin el celular', r.status === 200 && r.body.messages.length === 2 && r.body.messages[0].role === 'user' && !JSON.stringify(r.body).includes('59899123456'), JSON.stringify(r.body));
  r = await req('GET', `/admin/api/conv-find/${id}?q=${encodeURIComponent('%')}`, null, admin);
  ok('búsqueda muy corta → error', r.status === 400);

  // ── 6. Panel ─────────────────────────────────────────────────────────────────
  console.log('\n--- Panel ---');
  // Un día cargado como el del consultorio: turnos de 15, 10 y 5 minutos seguidos.
  const DAY = [
    `${D4}\t17:00\tCorina (Bernardo)\tAjuste\t099100001\t\t1`, `${D4}\t17:15\tThiago Martinez\tAjuste\t099100002\t\t1`,
    `${D4}\t17:30\tLaura Miraballes\tResina\t099100003\t\t1`, `${D4}\t17:45\tSandra Duarte\tAjuste\t099100004\t\t1`,
    `${D4}\t18:00\tSandra y Fabri\tAjuste\t099100005\t\t2`, `${D4}\t18:10\tOtro Corto\tControl\t099100009\t\t1`,
    `${D4}\t18:15\tShirley y esposo\tResina\t099100006\t\t2`, `${D4}\t18:30\tJulia Sulivan\tAjuste\t099100007\tdebe $500\t1`,
    `${D4}\t18:40\tRodrigo Gallo\tEndodoncia\t099100008\t\t1`, `${D4}\t19:00\tMiranda Casis\tAjuste\t099100010\t\t1`,
  ].join('\n');
  r = await req('POST', `/admin/api/agenda-import/${id}`, { text: DAY, apply: true }, admin);
  ok('día de prueba cargado con turnos de 5 minutos', r.body.turnos === 12, JSON.stringify(r.body).slice(0, 300));
  const julia = w.prepare(`SELECT id FROM agenda_appointments WHERE business_id = ? AND client_name = 'Julia Sulivan'`).get(id).id;

  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  for (const vp of [{ width: 1366, height: 800, name: 'escritorio' }, { width: 390, height: 800, name: 'celular' }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://localhost:${PORT}/agenda.html?turno=${julia}`);
    await page.waitForSelector('#timeline .apt-block', { timeout: 10000 });
    await page.waitForSelector('#detail-work', { timeout: 5000 });
    const boxes = await page.$$eval('#timeline .apt-block:not(.cancelled)', (els) => els.map((e) => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, text: e.textContent.trim().replace(/\s+/g, ' '), h: b.height, clipped: [...e.querySelectorAll('.ab-name')].some((n) => n.getBoundingClientRect().bottom > b.bottom + 1) }; }).sort((a, b) => a.top - b.top));
    let overlap = 0; for (let i = 1; i < boxes.length; i++) if (boxes[i].top < boxes[i - 1].bottom - 0.5) overlap++;
    ok(`${vp.name}: 12 turnos y ninguno encimado con otro`, boxes.length === 12 && overlap === 0, JSON.stringify(boxes.map((b) => [Math.round(b.top), Math.round(b.bottom)])));
    ok(`${vp.name}: cada turno tiene alto para su renglón y el nombre no queda cortado`, boxes.every((b) => b.h >= 22 && !b.clipped), JSON.stringify(boxes.map((b) => Math.round(b.h))));
    ok(`${vp.name}: cada turno muestra hora, nombre y trabajo`, boxes.some((b) => /18:30.*Julia Sull?ivan.*Ajuste/.test(b.text)) && boxes.some((b) => /18:40.*Rodrigo Gallo.*Endodoncia/.test(b.text)), boxes.map((b) => b.text).join(' | '));
    const sheet = vp.width >= 1024 ? '#detail-panel-body' : '#sheet-body';
    const detail = (await page.textContent(sheet)).replace(/\s+/g, ' ');
    // (el celular corre después de la edición del escritorio: ya dura 5 minutos)
    const hora = vp.name === 'escritorio' ? /18:30 – 18:40 \(10 min\)/ : /18:30 – 18:35 \(5 min\)/;
    ok(`${vp.name}: el detalle muestra el trabajo, la duración y la nota`, /Trabajo\s*Ajuste/.test(detail) && hora.test(detail) && /Nota\s*debe \$500/.test(detail), detail.slice(0, 300));
    if (SHOTS) { await sleep(500); await page.screenshot({ path: path.join(SHOTS, `ajustes-dia-${vp.name}.png`) }); }

    // Editar: pasar a 5 minutos, ponerle servicio y cambiar el trabajo.
    await page.click(`${sheet} #btn-detail-edit`);
    await page.waitForSelector(`${sheet} #apt-edit:not([hidden])`);
    if (vp.name === 'escritorio') {
      ok('editar: propone lo que ya tiene', await page.inputValue('#ae-work') === 'Ajuste' && await page.inputValue('#ae-note') === 'debe $500' && await page.inputValue('#ae-dur') === '10'
        && await page.inputValue('#ae-name') === 'Julia Sulivan' && (await page.inputValue('#ae-phone')).replace(/\D/g, '').endsWith('99100007'));
      await page.selectOption('#ae-svc', { label: 'Blanqueamiento (30 min)' });
      ok('editar: elegir un servicio propone su duración', await page.inputValue('#ae-dur') === '30');
      await page.click('#ae-save');
      await page.waitForFunction(() => /se pisa/.test(document.getElementById('ae-error')?.textContent || ''));
      ok('editar: si no entra, lo dice y no cambia nada', hm(w.prepare('SELECT ends_at e FROM agenda_appointments WHERE id = ?').get(julia).e) === '18:40');
      await page.selectOption('#ae-svc', { label: 'Ajuste (15 min)' });
      await page.selectOption('#ae-dur', '5');
      await page.fill('#ae-work', 'Ajuste y control');
      await page.fill('#ae-phone', '099 555 666');
      await page.fill('#ae-name', 'Julia Sullivan');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'ajustes-editar.png') });
      await page.click('#ae-save');
      await page.waitForFunction(() => !document.getElementById('apt-edit') || !document.getElementById('detail-panel').classList.contains('open'));
      await sleep(400);
      const j = w.prepare('SELECT a.ends_at e, a.notes n, s.name s FROM agenda_appointments a LEFT JOIN agenda_services s ON s.id = a.service_id WHERE a.id = ?').get(julia);
      ok('editar: guarda duración, servicio, trabajo y nota', hm(j.e) === '18:35' && j.s === 'Ajuste' && j.n === 'Trabajo: Ajuste y control · debe $500', JSON.stringify(j));
      const j2 = w.prepare('SELECT client_name n, customer_phone p FROM agenda_appointments WHERE id = ?').get(julia);
      ok('editar: guarda el nombre y el teléfono corregidos', j2.n === 'Julia Sullivan' && j2.p === '59899555666', JSON.stringify(j2));
      const txt = await page.$$eval('#timeline .apt-block', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()).join(' | '));
      ok('editar: la agenda se actualiza sola', /18:30 Julia Sullivan · Ajuste · Ajuste y control/.test(txt), txt);
    }
    ok(`${vp.name}: sin errores de la página`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // Capturas del día cargado (solo si se pide con SHOTS_DIR).
  if (SHOTS) {
    for (const vp of [{ width: 1366, height: 900, name: 'escritorio' }, { width: 390, height: 800, name: 'celular' }]) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
      const page = await ctx.newPage();
      await page.goto(`http://localhost:${PORT}/agenda.html?turno=${julia}`);
      await page.waitForSelector('#timeline .apt-block');
      await page.click(vp.width >= 1024 ? '#detail-panel-close' : '#sheet-close');
      await page.evaluate(() => { const b = [...document.querySelectorAll('#timeline .apt-block')].find((e) => /Thiago/.test(e.textContent)); b.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); });
      await sleep(500);
      await page.screenshot({ path: path.join(SHOTS, `ajustes-turnos-cortos-${vp.name}.png`) });
      await ctx.close();
    }
  }

  // Formulario de turno: la fecha se lee entera y avisa si quedó en otro año.
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await page.waitForSelector('#btn-add-apt-header', { state: 'visible' });
    await page.click('#btn-add-apt-header');
    await page.waitForSelector('#apt-modal.open');
    const DOWS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const dowOf = (d) => DOWS[new Date(`${d}T12:00:00-03:00`).getUTCDay()];
    const hint0 = await page.textContent('#m-date-full');
    ok('formulario: muestra la fecha entera, con día y año', hint0.startsWith(`${dowOf(D(0))} ${Number(D(0).slice(8, 10))} de `) && hint0.endsWith(`de ${D(0).slice(0, 4)}`) && !(await page.$('#m-date-full.warn')), hint0);
    const FAR = D(372);
    ok('formulario: el campo de fecha llega hasta dos meses para adelante', (await page.getAttribute('#m-date', 'max')) === MAXD, await page.getAttribute('#m-date', 'max'));
    await page.fill('#m-date', FAR);
    await page.dispatchEvent('#m-date', 'change');
    await page.waitForFunction(() => /Elegí una fecha más cercana/.test(document.getElementById('m-slots-empty').textContent) && getComputedStyle(document.getElementById('m-slots-empty')).display !== 'none', null, { timeout: 6000 }).catch(() => {});
    const hint1 = await page.textContent('#m-date-full');
    ok('formulario: si la fecha quedó un año más adelante, avisa en rojo hasta qué día se puede', !!(await page.$('#m-date-full.warn')) && hint1.includes(`de ${FAR.slice(0, 4)}`)
      && hint1.includes(`Se pueden cargar turnos hasta dos meses para adelante (hasta el ${MD}/${MM}/${MY}). Revisá la fecha.`), hint1);
    const shown = (sel) => page.$eval(sel, (e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0);
    ok('formulario: para esa fecha no hay horas para elegir, y se ve escrito', (await page.$$('#m-slots .slot-btn')).length === 0 && /Elegí una fecha más cercana/.test(await page.textContent('#m-slots-empty')) && await shown('#m-slots-empty'));
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'ajustes-fecha-lejos.png') });
    await page.fill('#m-date', NEAR);
    await page.dispatchEvent('#m-date', 'change');
    await page.waitForSelector('#m-slots .slot-btn', { timeout: 6000 }).catch(() => {});
    ok('formulario: dentro de los dos meses no avisa y ofrece horas', !(await page.$('#m-date-full.warn')) && (await page.$$('#m-slots .slot-btn')).length > 0, await page.textContent('#m-date-full'));
    // Día cerrado (caso real: "no me deja agendar" sin ninguna explicación en pantalla).
    const CLOSED = D(6);
    const specialBefore = w.prepare('SELECT special_days FROM businesses WHERE id = ?').get(id).special_days;
    w.prepare('UPDATE businesses SET special_days = ? WHERE id = ?').run(JSON.stringify({ ...(specialBefore ? JSON.parse(specialBefore) : {}), [CLOSED]: [] }), id);
    const cl = await req('GET', `/api/agenda/slots?date=${CLOSED}`, null, owner);
    ok('un día cerrado no ofrece horas y la respuesta dice que está cerrado', cl.status === 200 && cl.body.slots.length === 0 && cl.body.closed === true && !cl.body.too_far, JSON.stringify(cl.body).slice(0, 160));
    await page.fill('#m-date', CLOSED);
    await page.dispatchEvent('#m-date', 'change');
    await page.waitForFunction(() => /figura cerrado/.test(document.getElementById('m-slots-empty').textContent), null, { timeout: 6000 }).catch(() => {});
    const closedTxt = await page.textContent('#m-slots-empty');
    ok('formulario: en un día cerrado se ve escrito que está cerrado y cómo abrirlo', await shown('#m-slots-empty') && closedTxt === `Ese día figura cerrado. Si vas a atender, escribí en el chat de la agenda: «El ${CLOSED.slice(8, 10)}/${CLOSED.slice(5, 7)} atiendo de 9 a 13».`, closedTxt);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'ajustes-dia-cerrado.png') });
    w.prepare('UPDATE businesses SET special_days = ? WHERE id = ?').run(specialBefore, id);
    await page.fill('#m-date', D(-1));
    ok('formulario: fecha pasada avisa', /ya pasó/.test(await page.textContent('#m-date-full')));
    await ctx.close();
  }

  // Tarjetas del admin.
  const actx = await browser.newContext();
  await actx.addCookies([{ name: admin.split('=')[0], value: admin.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
  const pa = await actx.newPage();
  const aerr = []; pa.on('pageerror', (e) => aerr.push(e.message));
  let dialogs = 0; pa.on('dialog', (d) => { dialogs++; d.dismiss(); });
  await pa.goto(`http://localhost:${PORT}/admin/negocio/${id}`);
  await pa.waitForFunction(() => /Servicios de hoy/.test(document.getElementById('svc-status').textContent));
  ok('admin: muestra los días especiales y los servicios cargados', (await pa.inputValue('#special-text')) === `${dmy(D2)}: cerrado\n${dmy(D3)}: 10:00 a 12:00` && /Ajuste: 15 min · Diagnóstico control: 15 min · Prótesis: 15 min · Blanqueamiento: 30 min/.test(await pa.textContent('#svc-status')), await pa.textContent('#svc-status'));
  await pa.fill('#special-text', `${dmy(D2)}: cerrado`);
  await pa.click('#special-save');
  ok('admin: guardar días pide confirmar', /Sí, guardar/.test(await pa.textContent('#special-status')) && (await pa.textContent('#special-save')) === 'Sí, guardar');
  await pa.click('#special-save');
  await pa.waitForFunction(() => /^Guardado/.test(document.getElementById('special-status').textContent));
  ok('admin: guardó los días', w.prepare('SELECT special_days s FROM businesses WHERE id = ?').get(id).s === JSON.stringify({ [D2]: [] }));
  w.prepare(`UPDATE businesses SET owner_rules = 'Regla uno.\nRegla dos.' WHERE id = ?`).run(id);
  await pa.reload();
  await pa.waitForFunction(() => document.getElementById('rules-text').value.length > 0 && /Servicios de hoy/.test(document.getElementById('svc-status').textContent));
  await pa.fill('#rules-add', '- Regla nueva al final.');
  await pa.click('#rules-save');
  ok('admin: agregar una regla cuenta el texto completo antes de guardar', /\(45 caracteres\)/.test(await pa.textContent('#rules-status')), await pa.textContent('#rules-status'));
  await pa.click('#rules-save');
  await pa.waitForFunction(() => /^Guardado/.test(document.getElementById('rules-status').textContent));
  ok('admin: la regla nueva queda al final y lo de antes no cambia', w.prepare('SELECT owner_rules r FROM businesses WHERE id = ?').get(id).r === 'Regla uno.\nRegla dos.\n- Regla nueva al final.' && (await pa.inputValue('#rules-add')) === '');
  await pa.fill('#svc-text', 'Limpieza: 30');
  await pa.click('#svc-save'); await pa.click('#svc-save');
  await pa.waitForFunction(() => /^Guardado/.test(document.getElementById('svc-status').textContent));
  ok('admin: agrega un servicio', /Nuevos: Limpieza/.test(await pa.textContent('#svc-status')) && w.prepare('SELECT COUNT(*) n FROM agenda_services WHERE business_id = ? AND active = 1').get(id).n === 5, await pa.textContent('#svc-status'));
  await pa.fill('#agenda-import-text', `${D1}\t18:15\tUltimo Paciente\t\t099100020\t\t1\t15`);
  await pa.check('#agenda-import-shorten');
  await pa.click('#agenda-import-check');
  await pa.waitForFunction(() => /Revisión/.test(document.getElementById('agenda-import-status').textContent));
  ok('admin: la revisión de la planilla dice a quién acorta', /Se van a acortar:\n- Lucia Arias: 18:00 a 18:30 → 18:00 a 18:15/.test(await pa.textContent('#agenda-import-status')), await pa.textContent('#agenda-import-status'));
  ok('admin: sin ventanas del navegador ni errores', dialogs === 0 && aerr.length === 0, aerr.join(' | '));
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
