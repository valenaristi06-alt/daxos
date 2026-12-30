'use strict';
/**
 * Agenda level 2 — the assistant confirms appointments on its own.
 * No model call: the model's reply is given by hand; what is tested is what the CODE does with it.
 *
 *   A. Database: capacity, blocked times, default on first activation, legacy businesses untouched
 *   B. Slot engine: free times respect hours, duration, capacity, blocks, past
 *   C. Text reading: times and days the customer wrote
 *   D. Flow: confirm only what is valid AND what the customer asked; everything else is not confirmed
 *   E. Level 1 fallback: pending request, owner confirms → appointment in the agenda
 *
 * Run: node scripts/test-agenda-auto.js
 */

const fs = require('fs');
const { execSync } = require('child_process');

const DB_DIR = '/tmp/test-agenda-auto';
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
process.env.RESEND_API_KEY = '';

const db = require('../src/db');
const agenda = require('../src/agenda');
const auto = require('../src/agenda-auto');
const flow = require('../src/agenda-flow');
const { resolveBooking } = require('../src/bookings');
const Database = require('better-sqlite3');
const raw = new Database(`${DB_DIR}/daxos.db`);

let passed = 0, failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}

// ── Fixtures ───────────────────────────────────────────────────────────────────
const HOURS = JSON.stringify({ 0: [], 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']], 6: [['09:00', '13:00']] });
let seq = 0;
function makeBusiness({ enabled = true, autoConfirm = 1, capacity = 1, legacy = 0 } = {}) {
  seq++;
  const user = db.createUser(`owner${seq}@test.dev`, 'x');
  const biz = db.upsertBusiness({ name: `Peluquería ${seq}`, business_hours: HOURS });
  db.setUserBusiness(user.id, biz.id);
  raw.prepare('UPDATE businesses SET agenda_enabled = ?, agenda_auto_confirm = ?, agenda_capacity = ?, agenda_legacy = ? WHERE id = ?')
    .run(enabled ? 1 : 0, autoConfirm, capacity, legacy, biz.id);
  db.createAgendaService(biz.id, { name: 'Corte', durationMin: 30, sortOrder: 0 });
  return db.getBusinessById(biz.id);
}
const today = agenda.getMvdDateStr();
// Next open weekday at least 2 days ahead (never today: the hour of the run must not matter).
function openDay(offset = 2) {
  for (let i = offset; i < 7; i++) { const d = agenda.addDays(today, i); const dow = agenda.getMvdDow(d); if (dow >= 1 && dow <= 5) return d; }
  return agenda.addDays(today, offset);
}
const D1 = openDay(1) === today ? openDay(2) : openDay(1);
const D2 = (() => { for (let i = 1; i < 7; i++) { const d = agenda.addDays(D1, i); const dow = agenda.getMvdDow(d); if (dow >= 1 && dow <= 5 && d <= agenda.addDays(today, 6)) return d; } return null; })();
const iso = (d, t) => agenda.mvdToUtcIso(d, t);
const plus30 = (d, t) => new Date(new Date(iso(d, t)).getTime() + 30 * 60000).toISOString();
const dayWord = (d) => ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][agenda.getMvdDow(d)];
const ddmm = (d) => `${d.slice(8)}/${d.slice(5, 7)}`;
const confirmedCount = (bizId) => raw.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed'").get(bizId).n;
const pendingCount = (bizId) => raw.prepare("SELECT COUNT(*) n FROM pending_bookings WHERE business_id = ? AND status = 'pending'").get(bizId).n;

let convSeq = 0;
function newConv(biz) {
  convSeq++;
  const phone = `5989100${String(convSeq).padStart(4, '0')}`;
  return { phone, conv: db.getOrCreateConversation(biz.id, phone), history: [], state: null };
}
// One turn: customer says `userText`, the model "answers" `modelReply`.
async function turn(biz, c, userText, modelReply, waProfileName = null) {
  const fresh = db.getBusinessById(biz.id);
  const built = flow.buildContext({ business: fresh, customerPhone: c.phone, state: c.state, waProfileName, userText });
  c.lastCtx = built.ctx;
  const r = await flow.handleReply({
    business: fresh, conversation: c.conv, customerPhone: c.phone, userText, reply: modelReply,
    ctx: built.ctx, state: built.state, history: c.history, waCredentials: null,
    businessTexts: ['Lunes a viernes 09:00 a 18:00, sábados 09:00 a 13:00'],
  });
  c.history.push({ role: 'user', content: userText }, { role: 'assistant', content: r.reply });
  c.state = r.state;
  return r;
}

(async () => {
  // ── A. Database ──────────────────────────────────────────────────────────────
  console.log('\n--- A. Database: capacity, blocks, defaults ---');
  {
    const biz = makeBusiness({ capacity: 2 });
    const mk = (phone, t) => db.createAppointment({ businessId: biz.id, customerPhone: phone, startsAt: iso(D1, t), endsAt: plus30(D1, t) });
    mk('1', '10:00'); mk('2', '10:00');
    let err = null; try { mk('3', '10:00'); } catch (e) { err = e.message; }
    ok('capacity 2: third appointment at the same time is rejected', err === 'SLOT_TAKEN', String(err));
    err = null; try { mk('3', '10:30'); } catch (e) { err = e.message; }
    ok('capacity 2: back-to-back is fine', err === null, String(err));
    // straight to the table, skipping the functions: the trigger must stop it
    err = null;
    try { raw.prepare('INSERT INTO agenda_appointments (business_id, customer_phone, starts_at, ends_at) VALUES (?,?,?,?)').run(biz.id, '9', iso(D1, '10:00'), plus30(D1, '10:00')); } catch (e) { err = e.message; }
    ok('capacity 2: a raw insert over capacity is rejected by the database', /SLOT_TAKEN/.test(String(err)), String(err));
    raw.prepare('UPDATE businesses SET agenda_capacity = 1 WHERE id = ?').run(biz.id);
    err = null; try { mk('4', '11:00'); mk('5', '11:00'); } catch (e) { err = e.message; }
    ok('capacity 1: second appointment at the same time is rejected', err === 'SLOT_TAKEN', String(err));

    db.createAgendaBlock(biz.id, { startsAt: iso(D1, '15:00'), endsAt: iso(D1, '17:00'), reason: 'Médico' });
    err = null; try { mk('6', '15:30'); } catch (e) { err = e.message; }
    ok('blocked range: appointment inside is rejected', err === 'SLOT_BLOCKED', String(err));
    err = null;
    try { raw.prepare('INSERT INTO agenda_appointments (business_id, customer_phone, starts_at, ends_at) VALUES (?,?,?,?)').run(biz.id, '9', iso(D1, '16:30'), plus30(D1, '16:30')); } catch (e) { err = e.message; }
    ok('blocked range: a raw insert inside is rejected by the database', /SLOT_BLOCKED/.test(String(err)), String(err));
    err = null; try { mk('7', '17:00'); } catch (e) { err = e.message; }
    ok('blocked range: right after the block is fine', err === null, String(err));

    // defaults on activation
    const fresh = makeBusiness({ enabled: false, autoConfirm: null });
    ok('never activated: option not chosen yet', db.getBusinessById(fresh.id).agenda_auto_confirm === null);
    db.setAgendaEnabled(fresh.id, true); db.applyAgendaActivationDefaults(fresh.id);
    ok('first activation: "confirmar turnos automáticamente" on by default', db.getBusinessById(fresh.id).agenda_auto_confirm === 1);
    ok('first activation: default capacity is 1', db.getBusinessById(fresh.id).agenda_capacity === 1);
    const legacy = makeBusiness({ enabled: true, autoConfirm: null, legacy: 1 });
    db.setAgendaEnabled(legacy.id, false); db.setAgendaEnabled(legacy.id, true); db.applyAgendaActivationDefaults(legacy.id);
    ok('already had the agenda: turning it off and on does NOT switch the option on', db.getBusinessById(legacy.id).agenda_auto_confirm === null);
    ok('already had the agenda: keeps the previous flow', flow.modeFor(db.getBusinessById(legacy.id)) === 'legacy');
    db.setAgendaAutoConfirm(legacy.id, true);
    ok('already had the agenda: once chosen, uses the new flow', flow.modeFor(db.getBusinessById(legacy.id)) === 'v2');
  }

  // ── B. Slot engine ───────────────────────────────────────────────────────────
  console.log('\n--- B. Slot engine ---');
  {
    const biz = makeBusiness({ capacity: 1 });
    db.createAppointment({ businessId: biz.id, customerPhone: '1', startsAt: iso(D1, '10:00'), endsAt: plus30(D1, '10:00') });
    db.createAgendaBlock(biz.id, { startsAt: iso(D1, '14:00'), endsAt: iso(D1, '15:00') });
    const day = agenda.getAvailability(biz, 30).find((d) => d.date === D1);
    ok('free list: taken time is not offered', !day.times.includes('10:00'));
    ok('free list: blocked times are not offered', !day.times.includes('14:00') && !day.times.includes('14:30'));
    ok('free list: free times are offered', day.times.includes('09:00') && day.times.includes('10:30') && day.times.includes('15:00'));
    ok('free list: nothing past closing', !day.times.includes('18:00') && day.times.includes('17:30'));
    ok('free list: today has no time earlier than now + 30 min', agenda.getAvailability(biz, 30)[0].times.every((t) => new Date(iso(today, t)).getTime() >= Date.now() + 30 * 60000));
    const chk = (d, t, dur = 30) => agenda.checkSlot(biz, d, t, dur);
    ok('checkSlot: free slot ok', chk(D1, '09:00').ok === true);
    ok('checkSlot: taken', chk(D1, '10:00').reason === 'taken');
    ok('checkSlot: blocked counts as taken', chk(D1, '14:30').reason === 'taken');
    ok('checkSlot: before opening', chk(D1, '08:00').reason === 'outside_hours');
    ok('checkSlot: after closing', chk(D1, '22:00').reason === 'outside_hours');
    ok('checkSlot: would end after closing', chk(D1, '17:30', 60).reason === 'outside_hours');
    ok('checkSlot: time the code does not offer (10:15)', chk(D1, '10:15').reason === 'off_grid');
    ok('checkSlot: yesterday', chk(agenda.addDays(today, -1), '10:00').reason === 'past');
    ok('checkSlot: earlier today', chk(today, '00:00').reason === 'past');
    ok('checkSlot: too far ahead', chk(agenda.addDays(today, 10), '10:00').reason === 'out_of_window');
    const sunday = (() => { for (let i = 0; i < 7; i++) { const d = agenda.addDays(today, i); if (agenda.getMvdDow(d) === 0) return d; } })();
    ok('checkSlot: closed day', ['closed_day', 'past'].includes(chk(sunday, '10:00').reason));
    raw.prepare('UPDATE businesses SET agenda_capacity = 2 WHERE id = ?').run(biz.id);
    ok('capacity 2: the taken time has one place left', agenda.checkSlot(db.getBusinessById(biz.id), D1, '10:00', 30).ok === true);
    ok('capacity 2: a block still closes everything', agenda.checkSlot(db.getBusinessById(biz.id), D1, '14:00', 30).ok === false);
  }

  // ── C. Text reading ──────────────────────────────────────────────────────────
  console.log('\n--- C. Reading times and days ---');
  {
    const T = '2026-12-01'; // Tuesday
    const times = (s) => auto.parseTimes(s).map((m) => m.options.map(auto.hhmm).join('|'));
    ok('"a las 10" → 10:00 or 22:00', times('a las 10')[0] === '10:00|22:00');
    ok('"15:30" → 15:30', times('15:30')[0] === '15:30');
    ok('"3 de la tarde" → 15:00', times('el martes a las 3 de la tarde')[0] === '15:00');
    ok('"10 y media" → 10:30', times('10 y media')[0].startsWith('10:30'));
    ok('"las diez y media" → 10:30', times('a las diez y media')[0].startsWith('10:30'));
    ok('"15hs" → 15:00', times('15hs')[0] === '15:00');
    ok('"mediodía" → 12:00', times('al mediodía')[0] === '12:00');
    ok('a price is not a time', times('sale $1.500').length === 0);
    ok('a date is not a time', times('el 02/12').length === 0);
    ok('"quiero 2 turnos" is not a time', times('quiero 2 turnos').length === 0);
    const days = (s) => [...auto.parseDays(s, T).dates];
    ok('"mañana" → tomorrow', days('mañana a las 10')[0] === '2026-12-02');
    ok('"a la mañana" is not tomorrow', days('a la mañana').length === 0);
    ok('"mañana a la mañana" → tomorrow', days('mañana a la mañana').join() === '2026-12-02');
    ok('"pasado mañana"', days('pasado mañana').join() === '2026-12-03');
    ok('"el jueves"', days('el jueves').join() === '2026-12-03');
    ok('"03/12"', days('03/12').join() === '2026-12-03');
    ok('"el 3"', days('el 3 a las 9').join() === '2026-12-03');
    ok('"hoy"', days('hoy a la tarde').join() === T);
    ok('affirmative: "dale"', auto.isAffirmative('dale') && auto.isAffirmative('sí, perfecto'));
    ok('not affirmative: "sí pero más tarde"', !auto.isAffirmative('si pero mas tarde') && !auto.isAffirmative('mejor el jueves'));
    ok('claims a booking: "te agendé"', auto.claimsBooking('Listo, te agendé para mañana') && auto.claimsBooking('Tu turno quedó confirmado'));
    ok('does not claim: a question', !auto.claimsBooking('¿Te reservo ese horario?'));
    ok('does not claim: an offer or a negation', !auto.claimsBooking('Si querés te reservo para hoy a las 16:30.') && !auto.claimsBooking('Tu turno todavía no quedó confirmado.'));
    const bad = auto.findUnofferedTimes('Tengo mañana a las 10:00 o 11:30.', { days: [{ date: '2026-12-02', times: ['10:00', '11:00'] }], todayStr: T });
    ok('a time that is not in the list is caught', bad.length === 1 && bad[0].raw === '11:30');
    const bad2 = auto.findUnofferedTimes('El jueves a las 10:00.', { days: [{ date: '2026-12-02', times: ['10:00'] }, { date: '2026-12-03', times: ['09:00'] }], todayStr: T });
    ok('a time free on another day but not on the day named is caught', bad2.length === 1);
    ok('part of the day', auto.partOfDay('cualquier día a la tarde') === 'tarde' && auto.partOfDay('mañana') === null && auto.partOfDay('de mañana temprano') === 'manana');
    const offer = auto.renderOffer([{ date: 'a', label: 'Mié 02/12', times: ['10:00', '11:00', '15:00', '16:00'] }], { part: 'tarde' });
    ok('offer honours "a la tarde"', offer === 'Mié 02/12 a las 15:00 o 16:00', offer);
  }

  // ── D. Flow ──────────────────────────────────────────────────────────────────
  console.log('\n--- D. Flow: what gets confirmed and what does not ---');
  {
    const biz = makeBusiness({ autoConfirm: 1 });
    const w = dayWord(D1);

    let c = newConv(biz);
    let r = await turn(biz, c, `quiero un corte el ${w} ${ddmm(D1)} a las 10`, `Dale.\n[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('explicit day and time, free → confirmed', r.events.some((e) => e.startsWith('confirmed:')) && confirmedCount(biz.id) === 1, r.reply);
    ok('the customer is told by the code, with day and time', /confirmado/.test(r.reply) && r.reply.includes('10:00') && r.reply.includes(ddmm(D1)));
    const apt = raw.prepare("SELECT * FROM agenda_appointments WHERE business_id = ? AND status='confirmed'").get(biz.id);
    ok('stored at the exact time, marked as confirmed by the assistant', apt.starts_at === iso(D1, '10:00') && apt.confirmed_by === 'bot');
    ok('no name yet → the code asks for it after confirming', /¿A nombre de quién/.test(r.reply));
    r = await turn(biz, c, 'Martina Suárez', `Gracias Martina.\n[AGENDA_CLIENT_NAME:Martina Suárez]\n[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('name given (and the model points at the same slot again) → name saved, no "no disponible", no second appointment',
      raw.prepare('SELECT client_name FROM agenda_appointments WHERE id = ?').get(apt.id).client_name === 'Martina Suárez' && confirmedCount(biz.id) === 1 && /a tu nombre/.test(r.reply), r.reply);

    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 10`, `Listo.\n[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('taken time → not confirmed, alternatives offered', confirmedCount(biz.id) === 1 && /no lo tengo disponible/.test(r.reply) && /\d{2}:\d{2}/.test(r.reply), r.reply);
    ok('the alternatives are free times', auto.findUnofferedTimes(r.reply, { days: flow.computeAvailability(biz, [{ duration: 30 }], Date.now()).days, todayStr: today }).length === 0);

    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 22`, `Ok.\n[TURNO_RESERVAR:S1|${D1}|22:00]`);
    ok('outside opening hours → not confirmed', confirmedCount(biz.id) === 1 && r.events.includes('rejected:outside_hours'), r.reply);

    c = newConv(biz);
    const yest = agenda.addDays(today, -1);
    r = await turn(biz, c, 'quiero turno para ayer a las 10', `Ok.\n[TURNO_RESERVAR:S1|${yest}|10:00]`);
    ok('past day → not confirmed', confirmedCount(biz.id) === 1 && /ya pasó/.test(r.reply), r.reply);
    r = await turn(biz, c, 'entonces anotame igual para ayer', `[TURNO_PEDIDO:S1|ayer ${ddmm(yest)} a las 10]\nLe paso el pedido al equipo.`);
    ok('past day → not even a pending request', pendingCount(biz.id) === 0 && /ya pasó/.test(r.reply), r.reply);

    // the model books a different day than the customer asked
    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 11`, `Listo.\n[TURNO_RESERVAR:S1|${D2}|11:00]`);
    ok('model points at another day → not confirmed, the code asks', confirmedCount(biz.id) === 1 && r.events.includes('ungrounded:day_mismatch') && /Para no equivocarme/.test(r.reply), r.reply);
    // the model books a different time than the customer asked
    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 11`, `Listo.\n[TURNO_RESERVAR:S1|${D1}|11:30]`);
    ok('model points at another time → not confirmed', confirmedCount(biz.id) === 1 && r.events.includes('ungrounded:time_mismatch'), r.reply);
    r = await turn(biz, c, 'sí', 'Perfecto.');
    ok('customer says yes to the code\'s question → confirmed at the time asked in that question', confirmedCount(biz.id) === 2 && r.reply.includes('11:30'), r.reply);

    // "cualquier día a la tarde": nothing may be booked from that
    c = newConv(biz);
    r = await turn(biz, c, 'quiero un turno cualquier día a la tarde', `Te anoto.\n[TURNO_RESERVAR:S1|${D1}|15:00]`);
    ok('"cualquier día a la tarde" → not confirmed', confirmedCount(biz.id) === 2 && r.events.some((e) => e.startsWith('ungrounded')), r.reply);
    r = await turn(biz, c, 'no, mejor otro día', 'Dale, decime cuál.');
    ok('customer does not say yes → still nothing confirmed', confirmedCount(biz.id) === 2);

    // offer two, customer says "dale"
    c = newConv(biz);
    c.history.push({ role: 'user', content: 'quiero un turno' }, { role: 'assistant', content: `Tengo el ${w} ${ddmm(D1)} a las 12:00 o a las 12:30, ¿cuál te queda?` });
    r = await turn(biz, c, 'dale', `Listo.\n[TURNO_RESERVAR:S1|${D1}|12:00]`);
    ok('two options offered and "dale" → not confirmed', confirmedCount(biz.id) === 2 && r.events.includes('ungrounded:several_options'), r.reply);
    c = newConv(biz);
    c.history.push({ role: 'user', content: 'quiero un turno' }, { role: 'assistant', content: `Tengo el ${w} ${ddmm(D1)} a las 12:00 o a las 12:30, ¿cuál te queda?` });
    r = await turn(biz, c, 'el de las 12:30', `Listo.\n[TURNO_RESERVAR:S1|${D1}|12:30]`);
    ok('two options offered and customer names one → confirmed', confirmedCount(biz.id) === 3 && r.reply.includes('12:30'), r.reply);

    // the model says it booked but sends no tag
    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} a las 16`, `Listo, te agendé el ${w} a las 16:00. ¡Te esperamos!`);
    ok('model says "te agendé" with no tag → that text never reaches the customer', !/agend/.test(r.reply) && /Todavía no te reservé/.test(r.reply) && confirmedCount(biz.id) === 3, r.reply);
    // the model offers a time that is taken
    c = newConv(biz);
    r = await turn(biz, c, `tenés lugar el ${w}?`, `Sí, el ${w} ${ddmm(D1)} tengo a las 10:00 o a las 09:30.`);
    ok('model offers a taken time → replaced by the code\'s list', r.events.includes('guard:unoffered_time') && !r.reply.includes(`${ddmm(D1)} a las 10:00`), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, `tenés lugar el ${w}?`, `Sí, el ${w} ${ddmm(D1)} tengo a las 09:00 o a las 09:30. ¿Cuál preferís?`);
    ok('model offers free times → its text goes out as is', r.events.length === 0 && r.reply.includes('09:30'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'qué horario tienen?', 'Atendemos de lunes a viernes de 09:00 a 18:00 y sábados de 09:00 a 13:00.');
    ok('opening hours are not treated as an invented time', r.events.length === 0, r.reply);

    // cancel and move
    c = newConv(biz);
    r = await turn(biz, c, `quiero un corte el ${w} ${ddmm(D1)} a las 13`, `[TURNO_RESERVAR:S1|${D1}|13:00]`);
    const before = confirmedCount(biz.id);
    r = await turn(biz, c, 'gracias', '[TURNO_CANCELAR:A1]\nListo, cancelado.');
    ok('cancel tag on a plain "gracias" → not cancelled, and nothing about cancelling is said', confirmedCount(biz.id) === before && !/cancel/i.test(r.reply), r.reply);
    r = await turn(biz, c, 'al final no va a poder ir', '[TURNO_CANCELAR:A1]\nListo, cancelado.');
    ok('cancel tag when the customer says they cannot come, without asking to cancel → not cancelled, the code asks', confirmedCount(biz.id) === before && /¿Querés cancelar/.test(r.reply), r.reply);
    r = await turn(biz, c, `mejor pasame el turno al ${w} a las 16`, `[TURNO_CAMBIAR:A1|${D1}|16:00]`);
    ok('move to a free time → moved', r.events.some((e) => e.startsWith('moved:')) && r.reply.includes('16:00'), r.reply);
    const mine = raw.prepare("SELECT starts_at FROM agenda_appointments WHERE business_id = ? AND customer_phone = ? AND status='confirmed'").all(biz.id, c.phone);
    ok('after moving: one appointment, at the new time', mine.length === 1 && mine[0].starts_at === iso(D1, '16:00'));
    r = await turn(biz, c, `cambiámelo al ${w} a las 10`, `[TURNO_CAMBIAR:A1|${D1}|10:00]`);
    ok('move to a taken time → not moved, keeps the old one', raw.prepare("SELECT starts_at FROM agenda_appointments WHERE business_id = ? AND customer_phone = ? AND status='confirmed'").get(biz.id, c.phone).starts_at === iso(D1, '16:00'), r.reply);
    r = await turn(biz, c, 'al final no puedo ir, cancelame el turno', '[TURNO_CANCELAR:A1]');
    ok('customer asks to cancel → cancelled', r.events.some((e) => e.startsWith('cancelled:')) && raw.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND customer_phone = ? AND status='confirmed'").get(biz.id, c.phone).n === 0, r.reply);
    ok('the freed time is offered again', agenda.checkSlot(db.getBusinessById(biz.id), D1, '16:00', 30).ok === true);

    // owner blocks a range: the assistant cannot give it
    db.createAgendaBlock(biz.id, { startsAt: iso(D1, '17:00'), endsAt: iso(D1, '18:00') });
    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 17`, `[TURNO_RESERVAR:S1|${D1}|17:00]`);
    ok('blocked by the owner → not confirmed', r.events.includes('rejected:taken') && !r.events.some((e) => e.startsWith('confirmed')), r.reply);

    // no overlapping pair exists after all of the above
    const overlaps = raw.prepare(`SELECT COUNT(*) n FROM agenda_appointments a JOIN agenda_appointments b ON a.business_id=b.business_id AND a.id<b.id
      AND a.status='confirmed' AND b.status='confirmed' AND a.starts_at<b.ends_at AND b.starts_at<a.ends_at WHERE a.business_id = ?`).get(biz.id).n;
    ok('capacity 1: no two confirmed appointments overlap', overlaps === 0);
  }

  // ── F. Name from the WhatsApp profile ───────────────────────────────────────
  console.log('\n--- F. Name: profile name, then the one the customer says ---');
  {
    const biz = makeBusiness({ autoConfirm: 1 });
    const w = dayWord(D1);
    const c = newConv(biz);
    let r = await turn(biz, c, `quiero un corte el ${w} ${ddmm(D1)} a las 9`, `[TURNO_RESERVAR:S1|${D1}|09:00]`, 'Caro 🌸');
    const apt = raw.prepare("SELECT * FROM agenda_appointments WHERE business_id = ? AND status='confirmed'").get(biz.id);
    ok('profile name → the appointment carries it', apt && apt.client_name === 'Caro 🌸', apt && apt.client_name);
    ok('profile name → the code does not ask for a name', !/A nombre de quién/.test(r.reply), r.reply);
    ok('profile name → the model is told it comes from the profile', c.lastCtx.nameFromProfile === true);
    r = await turn(biz, c, 'ah, anotalo a nombre de Carolina Gómez', 'Listo, Carolina.\n[AGENDA_CLIENT_NAME:Carolina Gómez]', 'Caro 🌸');
    ok('customer says another name → the appointment is updated', raw.prepare('SELECT client_name FROM agenda_appointments WHERE id = ?').get(apt.id).client_name === 'Carolina Gómez');
    r = await turn(biz, c, 'gracias', 'De nada.', 'Caro 🌸');
    ok('after that, the profile name does not overwrite what the customer said', c.state.clientName === 'Carolina Gómez' && c.state.nameSource === 'customer');
    db.createAppointment({ businessId: biz.id, customerPhone: c.phone, clientName: 'Nombre que puso el dueño', startsAt: iso(D1, '16:00'), endsAt: plus30(D1, '16:00') });
    await turn(biz, c, 'me llamo Carolina G.', '[AGENDA_CLIENT_NAME:Carolina G.]');
    ok('a name the owner typed by hand is not overwritten', raw.prepare("SELECT client_name FROM agenda_appointments WHERE business_id = ? AND starts_at = ?").get(biz.id, iso(D1, '16:00')).client_name === 'Nombre que puso el dueño');
    const c2 = newConv(biz);
    r = await turn(biz, c2, `corte el ${w} ${ddmm(D1)} a las 9:30`, `[TURNO_RESERVAR:S1|${D1}|09:30]`);
    ok('no profile name → confirmed anyway, name asked once', /confirmado/.test(r.reply) && /A nombre de quién/.test(r.reply));
    r = await turn(biz, c2, 'gracias!', 'De nada, te esperamos.');
    ok('customer does not give it → the appointment stays, nobody insists', confirmedCount(biz.id) === 3 && !/nombre/i.test(r.reply), r.reply);
  }

  // ── G. Beyond the booking window ────────────────────────────────────────────
  console.log('\n--- G. Dates beyond the booking window ---');
  {
    const biz = makeBusiness({ autoConfirm: 1 });
    let far = agenda.addDays(today, 21);
    while (![1, 2, 3, 4, 5].includes(agenda.getMvdDow(far))) far = agenda.addDays(far, 1);
    const c = newConv(biz);
    ok('the model is told the date is beyond the window', !!flow.buildContext({ business: db.getBusinessById(biz.id), customerPhone: c.phone, state: null, userText: `quiero turno el ${ddmm(far)} a las 10` }).ctx.outOfWindowText);
    let r = await turn(biz, c, `quiero un turno de corte el ${ddmm(far)} a las 10`, 'No puedo reservar esa fecha.');
    ok('far date → never "no se puede" alone: nearest times offered + offer to pass it on', /Lo más cercano/.test(r.reply) && /pedido al equipo/.test(r.reply) && confirmedCount(biz.id) === 0, r.reply);
    ok('the times offered are free', auto.findUnofferedTimes(r.reply, { days: flow.computeAvailability(biz, [{ duration: 30 }], Date.now()).days, todayStr: today }).length === 0, r.reply);
    r = await turn(biz, c, 'no, prefiero esa fecha igual', 'Entiendo.');
    ok('customer insists (and the model does nothing) → pending request for the owner', pendingCount(biz.id) === 1 && confirmedCount(biz.id) === 0 && /equipo/.test(r.reply), r.reply);
    const b = db.getPendingBookingsByBusiness(biz.id)[0];
    const meta = JSON.parse(b.agenda_meta);
    ok('the request carries that day and time', meta.kind === 'slot' && meta.startsAt === iso(far, '10:00'), b.agenda_meta);
    const res = await resolveBooking({ business: biz, booking: b, action: 'confirm', slot: b.slots[0], waCredentials: null });
    ok('owner confirms → it lands in the agenda on that date', res.ok && confirmedCount(biz.id) === 1);
    const c2 = newConv(biz);
    r = await turn(biz, c2, `reservame corte el ${ddmm(far)} a las 11`, `[TURNO_RESERVAR:S1|${far}|11:00]`);
    ok('model tries to book a far date → not confirmed, offer + pass-on', confirmedCount(biz.id) === 1 && /pedido al equipo/.test(r.reply), r.reply);
    r = await turn(biz, c2, 'sí, pasale el pedido', `[TURNO_PEDIDO:S1|${ddmm(far)} a las 11]`);
    ok('then the model registers it → pending', pendingCount(biz.id) === 1, r.reply);
  }

  // ── E. Level 1 ───────────────────────────────────────────────────────────────
  console.log('\n--- E. Level 1: pending, the owner confirms ---');
  {
    const biz = makeBusiness({ autoConfirm: 0 });
    const w = dayWord(D1);
    let c = newConv(biz);
    let r = await turn(biz, c, `quiero un corte el ${w} ${ddmm(D1)} a las 10`, `[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('option off: valid request → NOT confirmed, left pending', confirmedCount(biz.id) === 0 && pendingCount(biz.id) === 1, r.reply);
    ok('option off: the customer is told the team confirms', /equipo/.test(r.reply) && !/qued[oó] confirmado/.test(r.reply), r.reply);
    const booking = db.getPendingBookingsByBusiness(biz.id)[0];
    const res = await resolveBooking({ business: biz, booking, action: 'confirm', slot: booking.slots[0], waCredentials: null });
    const apt = raw.prepare("SELECT * FROM agenda_appointments WHERE business_id = ? AND status='confirmed'").get(biz.id);
    ok('owner confirms → the appointment is in the agenda at that time', res.ok && apt && apt.starts_at === iso(D1, '10:00') && apt.confirmed_by === 'owner');
    ok('owner confirms → the request is no longer pending', pendingCount(biz.id) === 0);

    c = newConv(biz);
    r = await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 10`, `[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('option off: a taken time is not even left pending', pendingCount(biz.id) === 0 && /no lo tengo disponible/.test(r.reply), r.reply);

    // option on: an out-of-hours request the customer insists on goes to the owner
    const biz2 = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz2);
    r = await turn(biz2, c, `puede ser el ${w} a las 20? salgo tarde de trabajar`, `[TURNO_RESERVAR:S1|${D1}|20:00]`);
    ok('option on: out of hours → not confirmed', confirmedCount(biz2.id) === 0 && r.events.includes('rejected:outside_hours'));
    r = await turn(biz2, c, 'no puedo en esos, prefiero a las 20 igual', `[TURNO_PEDIDO:S1|${w} ${ddmm(D1)} a las 20:00]\nLe paso tu pedido al equipo.`);
    ok('option on: customer insists → pending request for the owner, nothing confirmed', pendingCount(biz2.id) === 1 && confirmedCount(biz2.id) === 0, r.reply);
    r = await turn(biz2, c, 'y? me confirman?', `[TURNO_PEDIDO:S1|${w} a las 20:00]`);
    ok('the same request is not registered twice', pendingCount(biz2.id) === 1, r.reply);
    const b2 = db.getPendingBookingsByBusiness(biz2.id)[0];
    const rej = await resolveBooking({ business: biz2, booking: b2, action: 'reject', waCredentials: null });
    ok('owner rejects → nothing in the agenda', rej.ok && confirmedCount(biz2.id) === 0 && pendingCount(biz2.id) === 0);

    // ambiguous twice in a row → level 1
    const biz3 = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz3);
    r = await turn(biz3, c, 'quiero un turno a la tarde', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    r = await turn(biz3, c, 'el que tengas', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    ok('still ambiguous after the code asked → pending for the owner, nothing confirmed', confirmedCount(biz3.id) === 0 && pendingCount(biz3.id) === 1, r.reply);
    const b3 = db.getPendingBookingsByBusiness(biz3.id)[0];
    db.createAppointment({ businessId: biz3.id, customerPhone: 'x', startsAt: iso(D1, '15:00'), endsAt: plus30(D1, '15:00') });
    const late = await resolveBooking({ business: biz3, booking: b3, action: 'confirm', slot: b3.slots[0], waCredentials: null });
    ok('owner confirms a request whose time got taken → refused, stays pending', late.ok === false && pendingCount(biz3.id) === 1 && confirmedCount(biz3.id) === 1, late.error);
  }

  await new Promise((r) => setTimeout(r, 300)); // fire-and-forget owner notices
  raw.close();
  console.log(`\ntests — ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
