'use strict';
/**
 * Agenda: no two confirmed appointments of the same business may overlap (duration-aware),
 * enforced by the DATABASE (migration 039 triggers), not only by the code.
 *
 * - Overlap with a different start time → second one rejected (code path and raw SQL).
 * - Back-to-back (one ends 10:30, next starts 10:30) → both valid.
 * - The bot is only offered free slots.
 * - Rescheduling may overlap the appointment being moved.
 * - Migration 039 is idempotent and reports pre-existing overlaps without touching them.
 * - Sobreturno (migration 054): only with the owner's explicit permission an appointment may be
 *   stored on top of another; it stays marked, still takes its place, and never crosses a block.
 *
 * Run: node scripts/test-agenda-overlap.js
 */

const path = require('path');
const fs   = require('fs');
const { execSync } = require('child_process');

const DB_DIR = '/tmp/test-agenda-overlap';
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;

const db     = require('../src/db');
const agenda = require('../src/agenda');
const Database = require('better-sqlite3');
const raw = new Database(path.join(DB_DIR, 'daxos.db'));

let passed = 0;
let failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}
function throws(label, fn, msgSubstr) {
  try { fn(); console.error(`  ✗ ${label} — expected throw, got none`); failed++; }
  catch (e) {
    if (msgSubstr && !e.message.includes(msgSubstr)) { console.error(`  ✗ ${label} — threw "${e.message}" not "${msgSubstr}"`); failed++; }
    else { console.log(`  ✓ ${label}`); passed++; }
  }
}

let n = 0;
function seedBiz(hours) {
  n++;
  const b = db.upsertBusiness({ whatsapp_number: `+59899555${String(1000 + n)}`, name: `Overlap ${n}` });
  if (hours) db.upsertBusiness({ id: b.id, name: `Overlap ${n}`, business_hours: JSON.stringify(hours) });
  return b.id;
}
// A fixed future weekday (UTC times; Montevideo is UTC-3).
const day = (() => { const d = new Date(Date.now() + 3 * 86400000); return d.toISOString().slice(0, 10); })();
const at = (hhmm) => `${day}T${hhmm}:00.000Z`;
const book = (bizId, phone, from, to) => db.createAppointment({ businessId: bizId, customerPhone: phone, startsAt: at(from), endsAt: at(to), clientName: 'Test' });
const rawInsert = raw.prepare(`INSERT INTO agenda_appointments (business_id, customer_phone, starts_at, ends_at, status) VALUES (?, ?, ?, ?, ?)`);
const confirmed = (bizId) => raw.prepare(`SELECT COUNT(*) AS c FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed'`).get(bizId).c;

// ── Different start time, overlapping by duration ─────────────────────────────
console.log('\n--- overlap with a different start time is rejected ---');
{
  const biz = seedBiz();
  book(biz, '+59891000001', '13:00', '14:00');
  throws('starts inside an existing one (13:30–14:00)', () => book(biz, '+59891000002', '13:30', '14:00'), 'SLOT_TAKEN');
  throws('starts before and ends inside (12:30–13:30)', () => book(biz, '+59891000002', '12:30', '13:30'), 'SLOT_TAKEN');
  throws('contains the existing one (12:00–15:00)',     () => book(biz, '+59891000002', '12:00', '15:00'), 'SLOT_TAKEN');
  ok('only the first one is stored', confirmed(biz) === 1);
}

// ── Back-to-back is fine ──────────────────────────────────────────────────────
console.log('\n--- back-to-back appointments are both valid ---');
{
  const biz = seedBiz();
  book(biz, '+59891000001', '13:00', '13:30');
  let second = null, before = null;
  try { second = book(biz, '+59891000002', '13:30', '14:00'); } catch (e) { second = e; }
  ok('one ends 13:30, next starts 13:30 → accepted', second && second.id > 0, String(second && second.message));
  try { before = book(biz, '+59891000003', '12:30', '13:00'); } catch (e) { before = e; }
  ok('one ends 13:00, the existing starts 13:00 → accepted', before && before.id > 0, String(before && before.message));
  ok('three confirmed appointments', confirmed(biz) === 3);
}

// ── The database itself refuses, whatever the code path ───────────────────────
console.log('\n--- the database rejects overlaps even with raw SQL ---');
{
  const biz = seedBiz();
  const other = seedBiz();
  rawInsert.run(biz, '+59891000001', at('13:00'), at('14:00'), 'confirmed');
  throws('raw INSERT overlapping with a different start', () => rawInsert.run(biz, '+59891000002', at('13:30'), at('14:30'), 'confirmed'), 'SLOT_TAKEN');
  ok('raw INSERT back-to-back is accepted', rawInsert.run(biz, '+59891000002', at('14:00'), at('14:30'), 'confirmed').changes === 1);
  ok('same time in ANOTHER business is accepted', rawInsert.run(other, '+59891000002', at('13:15'), at('13:45'), 'confirmed').changes === 1);
  ok('a CANCELLED row may overlap (it holds no slot)', rawInsert.run(biz, '+59891000003', at('13:10'), at('13:40'), 'cancelled').changes === 1);
  const cancelledId = raw.prepare(`SELECT id FROM agenda_appointments WHERE business_id = ? AND status = 'cancelled'`).get(biz).id;
  throws('raw UPDATE cancelled → confirmed into a taken slot', () => raw.prepare(`UPDATE agenda_appointments SET status = 'confirmed' WHERE id = ?`).run(cancelledId), 'SLOT_TAKEN');
  const laterId = raw.prepare(`SELECT id FROM agenda_appointments WHERE business_id = ? AND starts_at = ?`).get(biz, at('14:00')).id;
  throws('raw UPDATE moving an appointment onto another', () => raw.prepare(`UPDATE agenda_appointments SET starts_at = ?, ends_at = ? WHERE id = ?`).run(at('13:45'), at('14:15'), laterId), 'SLOT_TAKEN');
  ok('raw UPDATE moving it to a free time is accepted', raw.prepare(`UPDATE agenda_appointments SET starts_at = ?, ends_at = ? WHERE id = ?`).run(at('15:00'), at('15:30'), laterId).changes === 1);
  throws('an appointment that ends before it starts is rejected', () => rawInsert.run(biz, '+59891000004', at('17:00'), at('16:30'), 'confirmed'), 'BAD_APPOINTMENT_RANGE');
  ok('updating other fields of a confirmed appointment still works', raw.prepare(`UPDATE agenda_appointments SET notes = 'x' WHERE id = ?`).run(laterId).changes === 1);
  db.updateAppointmentNotification(laterId, { ownerNotifiedAt: new Date().toISOString() });
  ok('notification updates still work', !!raw.prepare(`SELECT owner_notified_at FROM agenda_appointments WHERE id = ?`).get(laterId).owner_notified_at);
  ok('cancel still works', db.cancelAppointment(laterId, 'owner') === true);
}

// ── Rescheduling ──────────────────────────────────────────────────────────────
console.log('\n--- rescheduling ---');
{
  const biz = seedBiz();
  const a = book(biz, '+59891000001', '13:00', '14:00');
  const b = book(biz, '+59891000002', '15:00', '16:00');
  const moved = db.rescheduleAppointment({ oldId: a.id, businessId: biz, customerPhone: '+59891000001', startsAt: at('13:15'), endsAt: at('14:15'), clientName: 'Test' });
  ok('client moves 13:00 → 13:15 (overlaps only itself) → accepted', moved && moved.id !== a.id && moved.status === 'confirmed');
  ok('the old one is cancelled, one stays in that slot', raw.prepare(`SELECT status FROM agenda_appointments WHERE id = ?`).get(a.id).status === 'cancelled');
  throws('client moves onto someone else (15:30)', () => db.rescheduleAppointment({ oldId: moved.id, businessId: biz, customerPhone: '+59891000001', startsAt: at('15:30'), endsAt: at('16:30'), clientName: 'Test' }), 'SLOT_TAKEN');
  ok('after a rejected move the appointment is still confirmed where it was', raw.prepare(`SELECT status, starts_at FROM agenda_appointments WHERE id = ?`).get(moved.id).status === 'confirmed');
  const owner = db.rescheduleAppointmentByOwner({ oldId: b.id, businessId: biz, startsAt: at('15:00'), endsAt: at('15:30') });
  ok('owner changes the same start to a shorter service → accepted', owner && owner.status === 'confirmed' && owner.ends_at === at('15:30'));
  throws('owner moves onto someone else', () => db.rescheduleAppointmentByOwner({ oldId: owner.id, businessId: biz, startsAt: at('13:30'), endsAt: at('14:00') }), 'SLOT_TAKEN');
  ok('exactly two confirmed appointments remain', confirmed(biz) === 2);
}

// ── The bot is only offered free slots ────────────────────────────────────────
console.log('\n--- the bot only gets free slots ---');
{
  const allWeek = { '0': [['09:00', '18:00']], '1': [['09:00', '18:00']], '2': [['09:00', '18:00']], '3': [['09:00', '18:00']], '4': [['09:00', '18:00']], '5': [['09:00', '18:00']], '6': [['09:00', '18:00']] };
  const biz = seedBiz(allWeek);
  const business = db.getBusinessById(biz);
  const mvdDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo' }).format(new Date(Date.now() + 3 * 86400000));
  // A 60-minute appointment 10:00–11:00 Montevideo = 13:00–14:00 UTC.
  db.createAppointment({ businessId: biz, customerPhone: '+59891000001', startsAt: `${mvdDay}T13:00:00.000Z`, endsAt: `${mvdDay}T14:00:00.000Z`, clientName: 'Test' });
  const now = Date.now();
  const s30 = agenda.getFreeSlotsForDate(business, mvdDay, 30, now).map((s) => s.time);
  ok('30-min slots: 10:00 and 10:30 are NOT offered', !s30.includes('10:00') && !s30.includes('10:30'), s30.join(','));
  ok('30-min slots: 09:30 and 11:00 (back-to-back) ARE offered', s30.includes('09:30') && s30.includes('11:00'));
  const s60 = agenda.getFreeSlotsForDate(business, mvdDay, 60, now).map((s) => s.time);
  ok('60-min slots: 10:00 is NOT offered; 09:00 and 11:00 are', !s60.includes('10:00') && s60.includes('09:00') && s60.includes('11:00'), s60.join(','));
  const s90 = agenda.getFreeSlotsForDate(business, mvdDay, 90, now).map((s) => s.time);
  ok('90-min slots: 09:00 (would run into 10:00) is NOT offered', !s90.includes('09:00'), s90.join(','));
  // Every slot the bot is offered can actually be booked, and none overlaps another confirmed appointment.
  const week = agenda.getFreeSlots(business, 30);
  const allSlots = week.slotsByDay.flatMap((d) => d.slots);
  const taken = raw.prepare(`SELECT starts_at, ends_at FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed'`).all(biz);
  ok('no offered slot overlaps a confirmed appointment', allSlots.length > 0 && allSlots.every((s) => !taken.some((t) => t.starts_at < s.endsAt && t.ends_at > s.startsAt)));
}

// ── Migration 039 ─────────────────────────────────────────────────────────────
console.log('\n--- migration 039 ---');
{
  const applied = raw.prepare(`SELECT COUNT(*) AS c FROM schema_migrations WHERE version = '039_agenda_no_overlap'`).get().c;
  ok('recorded once in schema_migrations', applied === 1);
  const triggers = raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'agenda_appointments' ORDER BY name`).all().map((r) => r.name);
  // Migration 042 replaced the two overlap triggers of 039 with capacity-aware ones (same rule at capacity 1).
  ok('four triggers on agenda_appointments', ['trg_apt_capacity_insert', 'trg_apt_capacity_update', 'trg_apt_range_insert', 'trg_apt_range_update'].every((t) => triggers.includes(t)) && triggers.length === 4, triggers.join(','));
  const idx = raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_apt_biz_start'`).get();
  ok('the start-time index is still there, no longer unique (042)', !!idx && !/UNIQUE/i.test(idx.sql));

  // Idempotent on a database that already has overlapping rows (created before the triggers existed):
  // the migration must not fail, must not delete or change them, and must protect new writes.
  const DIR2 = '/tmp/test-agenda-overlap-legacy';
  try { execSync(`rm -rf ${DIR2}`); } catch (_) {}
  fs.mkdirSync(DIR2, { recursive: true });
  const script = `
    process.env.DB_DIR = '${DIR2}';
    const Database = require('better-sqlite3');
    const path = require('path');
    require('${path.join(__dirname, '../src/db').replace(/\\/g, '/')}');
  `;
  execSync(`node -e "${script.replace(/\n/g, ' ').replace(/"/g, '\\"')}"`, { stdio: 'ignore' });
  const legacy = new Database(path.join(DIR2, 'daxos.db'));
  const bizId = legacy.prepare(`INSERT INTO businesses (name, whatsapp_number) VALUES ('Legacy', '+59899555000')`).run().lastInsertRowid;
  // Simulate the old state: drop the triggers and the migration mark, then insert two overlapping rows.
  for (const t of ['trg_apt_no_overlap_insert', 'trg_apt_no_overlap_update', 'trg_apt_range_insert', 'trg_apt_range_update', 'trg_apt_capacity_insert', 'trg_apt_capacity_update']) legacy.exec(`DROP TRIGGER IF EXISTS ${t}`);
  legacy.prepare(`DELETE FROM schema_migrations WHERE version IN ('039_agenda_no_overlap', '042_agenda_auto_confirm')`).run();
  const ins = legacy.prepare(`INSERT INTO agenda_appointments (business_id, customer_phone, starts_at, ends_at) VALUES (?, ?, ?, ?)`);
  ins.run(bizId, '+59891000001', at('13:00'), at('14:00'));
  ins.run(bizId, '+59891000002', at('13:30'), at('14:30'));
  legacy.close();
  let out = '';
  try { out = execSync(`node -e "${script.replace(/\n/g, ' ').replace(/"/g, '\\"')}" 2>&1`).toString(); } catch (e) { out = String(e.stdout || e.message); }
  const again = new Database(path.join(DIR2, 'daxos.db'));
  ok('re-running on a database with old overlaps does not fail', /\[migration 039\] agenda overlap triggers created/.test(out), out.split('\n').filter((l) => /039/.test(l)).join(' | '));
  ok('it reports the pre-existing overlapping pair', /pre-existing overlapping pairs: 1/.test(out));
  ok('the old rows are untouched', again.prepare(`SELECT COUNT(*) AS c FROM agenda_appointments WHERE status = 'confirmed'`).get().c === 2);
  let blocked = false;
  try { again.prepare(`INSERT INTO agenda_appointments (business_id, customer_phone, starts_at, ends_at) VALUES (?, ?, ?, ?)`).run(bizId, '+59891000003', at('13:45'), at('14:15')); } catch (e) { blocked = /SLOT_TAKEN/.test(e.message); }
  ok('new overlapping writes are rejected from then on', blocked);
  // Third start: nothing to do, nothing logged, still one mark.
  let out3 = '';
  try { out3 = execSync(`node -e "${script.replace(/\n/g, ' ').replace(/"/g, '\\"')}" 2>&1`).toString(); } catch (e) { out3 = String(e.stdout || e.message); }
  ok('a later start does not run it again', !/\[migration 039\]/.test(out3) && again.prepare(`SELECT COUNT(*) AS c FROM schema_migrations WHERE version = '039_agenda_no_overlap'`).get().c === 1);
  again.close();
}

// ── Sobreturno: el dueño carga un turno encima de otro (migración 054) ───────
console.log('\n--- sobreturno: solo con permiso expreso, y sigue ocupando el lugar ---');
{
  const biz = seedBiz({ 0: [['00:00', '23:59']], 1: [['00:00', '23:59']], 2: [['00:00', '23:59']], 3: [['00:00', '23:59']], 4: [['00:00', '23:59']], 5: [['00:00', '23:59']], 6: [['00:00', '23:59']] });
  const base = book(biz, '+59891000001', '13:00', '13:30');
  const forced = (phone, from, to, extra = {}) => db.createAppointment({ businessId: biz, customerPhone: phone, startsAt: at(from), endsAt: at(to), clientName: 'Sobre', confirmedBy: 'owner', allowOverlap: true, ...extra });
  throws('sin permiso, encima de otro → rechazado (como siempre)', () => book(biz, '+59891000002', '13:10', '13:40'), 'SLOT_TAKEN');
  throws('un permiso que no es exactamente true no vale', () => db.createAppointment({ businessId: biz, customerPhone: '+59891000002', startsAt: at('13:10'), endsAt: at('13:40'), allowOverlap: 'true' }), 'SLOT_TAKEN');
  const over = forced('+59891000002', '13:10', '13:40');
  ok('con permiso → se guarda, marcado como sobreturno', over && over.id > 0 && over.over_capacity === 1 && over.status === 'confirmed' && confirmed(biz) === 2, JSON.stringify(over));
  ok('el turno que ya estaba no cambia y no queda marcado', db.getAppointmentById(base.id).over_capacity === 0 && db.getAppointmentById(base.id).ends_at === at('13:30'));
  const free = forced('+59891000003', '15:00', '15:30');
  ok('con permiso pero en una hora libre → turno común, sin marca', free.over_capacity === 0);
  throws('después del sobreturno, nadie más entra en ese horario', () => book(biz, '+59891000004', '13:30', '13:45'), 'SLOT_TAKEN');
  throws('ni por SQL directo (regla de la base)', () => rawInsert.run(biz, '+59891000004', at('13:15'), at('13:35'), 'confirmed'), 'SLOT_TAKEN');
  let rawOver = null;
  try { rawOver = raw.prepare(`INSERT INTO agenda_appointments (business_id, customer_phone, starts_at, ends_at, status, over_capacity) VALUES (?, ?, ?, ?, 'confirmed', 1)`).run(biz, '+59891000005', at('13:20'), at('13:30')); } catch (e) { rawOver = e; }
  ok('la base deja pasar solo al que viene marcado', rawOver && rawOver.changes === 1, String(rawOver && rawOver.message));
  raw.prepare('DELETE FROM agenda_appointments WHERE business_id = ? AND customer_phone = ?').run(biz, '+59891000005');
  const slots = agenda.getFreeSlotsForDate(db.getBusinessById(biz), day, 30, Date.now()).map((x) => x.startsAt);
  ok('al asistente no se le ofrece ninguna hora que pise a los dos turnos', !slots.some((x) => x < at('13:40') && new Date(new Date(x).getTime() + 30 * 60000).toISOString() > at('13:00')) && slots.includes(at('13:40')) === false && slots.some((x) => x >= at('13:40')), slots.filter((x) => x >= at('12:00') && x <= at('14:30')).join(','));

  // Un horario bloqueado se respeta aunque haya permiso.
  db.createAgendaBlock(biz, { startsAt: at('17:00'), endsAt: at('18:00'), reason: 'trámite' });
  throws('un horario bloqueado no se pisa ni con permiso', () => forced('+59891000006', '17:15', '17:45'), 'SLOT_BLOCKED');

  // El turno de abajo se puede acortar y cancelar; alargarlo sobre otro no.
  let shrink = null;
  try { shrink = db.updateAppointmentDetails(base.id, biz, { endsAt: at('13:20') }); } catch (e) { shrink = e; }
  ok('acortar el turno que tiene un sobreturno encima → se puede', !(shrink instanceof Error) && db.getAppointmentById(base.id).ends_at === at('13:20'), String(shrink && shrink.message));
  throws('alargarlo de vuelta sobre el sobreturno → no', () => db.updateAppointmentDetails(base.id, biz, { endsAt: at('13:30') }), 'SLOT_TAKEN');
  let shrinkOver = null;
  try { shrinkOver = db.updateAppointmentDetails(over.id, biz, { endsAt: at('13:30') }); } catch (e) { shrinkOver = e; }
  ok('acortar el sobreturno → se puede', !(shrinkOver instanceof Error) && db.getAppointmentById(over.id).ends_at === at('13:30'), String(shrinkOver && shrinkOver.message));
  ok('cancelar el de abajo → se puede, y el sobreturno queda', db.cancelAppointment(base.id, 'owner') === true && db.getAppointmentById(over.id).status === 'confirmed' && confirmed(biz) === 2);
  throws('el sobreturno sigue ocupando su hora', () => book(biz, '+59891000007', '13:15', '13:25'), 'SLOT_TAKEN');
  let back = null;
  try { back = book(biz, '+59891000007', '13:00', '13:10'); } catch (e) { back = e; }
  ok('y la parte que quedó libre se puede volver a usar', back && back.id > 0, String(back && back.message));
  const marks = raw.prepare(`SELECT COUNT(*) AS c FROM schema_migrations WHERE version = '054_agenda_over_capacity'`).get().c;
  ok('la migración 054 quedó anotada una sola vez', marks === 1, marks);
}

raw.close();
console.log(`\ntests — ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
