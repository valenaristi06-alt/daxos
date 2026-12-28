'use strict';

const { getConfirmedAppointmentsInRange, getAgendaBlocksInRange, getAgendaCapacity } = require('./db');
const { specialHoursFor } = require('./hours');

const TZ            = 'America/Montevideo';
const SLOT_TTL_MS   = 10 * 60 * 1000;
const MIN_ADVANCE_MS = 30 * 60 * 1000;

const DOW_LABELS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

// ── Timezone utilities ─────────────────────────────────────────────────────────

function getMvdDateStr() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date());
}

// UTC ISO → MVD "HH:MM"
function utcIsoToMvdHHMM(utcIso) {
  const parts = new Intl.DateTimeFormat('default', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(utcIso));
  const h = (parts.find(p => p.type === 'hour')?.value   ?? '00').padStart(2, '0');
  const m = (parts.find(p => p.type === 'minute')?.value ?? '00').padStart(2, '0');
  return `${h}:${m}`;
}

// MVD date + time "HH:MM" → UTC ISO  (Uruguay UTC-3, no DST since 2015)
function mvdToUtcIso(dateStr, timeStr) {
  return new Date(`${dateStr}T${timeStr}:00-03:00`).toISOString();
}

// Day of week (0=Sun) for a MVD date string
function getMvdDow(dateStr) {
  return new Date(`${dateStr}T12:00:00-03:00`).getUTCDay();
}

// Add N days to MVD date string
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00-03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(d);
}

// Hasta qué día se pueden cargar o mover turnos a mano (formulario y chat de la agenda): dos
// meses para adelante. Mismo número de día dos meses después; si ese mes no lo tiene (31 → febrero),
// el último día de ese mes. El asistente de WhatsApp tiene su propia ventana (BOOKING_DAYS).
const OWNER_MAX_MONTHS_AHEAD = 2;
function getOwnerMaxDate(todayStr) {
  const [y, m, d] = todayStr.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + OWNER_MAX_MONTHS_AHEAD, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
}
// "Se pueden cargar turnos hasta dos meses para adelante (hasta el 28/02/2027)."
function ownerMaxDateText(todayStr) {
  const [y, m, d] = getOwnerMaxDate(todayStr).split('-');
  return `Se pueden cargar turnos hasta dos meses para adelante (hasta el ${d}/${m}/${y}).`;
}

// "Lun 17/11" label for a MVD date string
function formatDayLabel(dateStr) {
  const dow    = getMvdDow(dateStr);
  const [, mm, dd] = dateStr.split('-');
  return `${DOW_LABELS[dow]} ${dd}/${mm}`;
}

// Parse business_hours for a day-of-week → [[startHHMM, endHHMM], ...]
function getBizHoursForDow(business, dow) {
  if (!business.business_hours) return [];
  try {
    const bh = typeof business.business_hours === 'string'
      ? JSON.parse(business.business_hours)
      : business.business_hours;
    return bh[String(dow)] || [];
  } catch { return []; }
}

// Horario de una FECHA: si es un día especial del negocio (feriado, cierre, horario distinto)
// manda ese; si no, el horario semanal. Todo lo que ofrece o valida turnos pasa por acá.
function getBizHoursForDate(business, dateStr) {
  const special = specialHoursFor(business, dateStr);
  return special !== null ? special : getBizHoursForDow(business, getMvdDow(dateStr));
}

// ── Occupancy ──────────────────────────────────────────────────────────────────

// What is taken in [fromUtc, toUtc): confirmed appointments, blocked ranges and the capacity
// (how many appointments fit at the same time).
function getOccupancy(business, fromUtc, toUtc, excludeAptId = null) {
  return {
    appointments: getConfirmedAppointmentsInRange(business.id, fromUtc, toUtc)
      .filter(a => excludeAptId == null || a.id !== excludeAptId),
    blocks: getAgendaBlocksInRange(business.id, fromUtc, toUtc),
    capacity: getAgendaCapacity(business.id),
  };
}

// True when [startsAt, endsAt) cannot take one more appointment: it touches a block, or at some
// moment of the range the business is already at capacity. Ranges are half-open.
function isRangeTaken(occ, startsAt, endsAt) {
  if (occ.blocks.some(b => b.starts_at < endsAt && b.ends_at > startsAt)) return true;
  const over = occ.appointments.filter(a => a.starts_at < endsAt && a.ends_at > startsAt);
  if (over.length < occ.capacity) return false;
  const points = [startsAt, ...over.map(a => a.starts_at).filter(p => p > startsAt)];
  return points.some(p => over.filter(a => a.starts_at <= p && a.ends_at > p).length >= occ.capacity);
}

// ── Slot generation ────────────────────────────────────────────────────────────

// Free slots for a single MVD date → [{ code, time, startsAt, endsAt }, ...]
// codeStart: first numeric code (T1, T2...)
function getFreeSlotsForDate(business, dateStr, durationMin, nowMs, codeStart = 1, excludeAptId = null) {
  const intervals = getBizHoursForDate(business, dateStr);
  if (intervals.length === 0) return [];

  const dayStartUtc = mvdToUtcIso(dateStr, '00:00');
  const dayEndUtc   = mvdToUtcIso(addDays(dateStr, 1), '00:00');
  const occ         = getOccupancy(business, dayStartUtc, dayEndUtc, excludeAptId);
  const minStartMs  = nowMs + MIN_ADVANCE_MS;

  const slots  = [];
  let codeNum  = codeStart;
  for (const [startTime, endTime] of intervals) {
    const closeMs = new Date(mvdToUtcIso(dateStr, endTime)).getTime();
    let cursor    = new Date(mvdToUtcIso(dateStr, startTime)).getTime();

    while (cursor + durationMin * 60_000 <= closeMs) {
      const slotEndMs = cursor + durationMin * 60_000;
      if (cursor < minStartMs) { cursor = slotEndMs; continue; }

      const startsAt = new Date(cursor).toISOString();
      const endsAt   = new Date(slotEndMs).toISOString();
      const overlap  = isRangeTaken(occ, startsAt, endsAt);

      if (!overlap) slots.push({ code: `T${codeNum++}`, time: utcIsoToMvdHHMM(startsAt), startsAt, endsAt });
      cursor = slotEndMs;
    }
  }
  return slots;
}

/**
 * Get free slots for the next 7 days from today (MVD).
 * @returns {{ slotsByDay, slotsMap, generatedAt }}
 */
function getFreeSlots(business, durationMin) {
  const todayStr   = getMvdDateStr();
  const nowMs      = Date.now();
  const slotsByDay = [];
  const slotsMap   = {};
  let codeNum      = 1;

  for (let i = 0; i < 7; i++) {
    const dateStr  = i === 0 ? todayStr : addDays(todayStr, i);
    const rawSlots = getFreeSlotsForDate(business, dateStr, durationMin, nowMs, codeNum);
    codeNum += rawSlots.length;
    rawSlots.forEach(s => { slotsMap[s.code] = { startsAt: s.startsAt, endsAt: s.endsAt, time: s.time }; });
    slotsByDay.push({ date: dateStr, dayLabel: formatDayLabel(dateStr), slots: rawSlots });
  }

  return { slotsByDay, slotsMap, generatedAt: nowMs };
}

// All slots for a date (available + occupied), used by GET /api/agenda/slots panel UI
// Horas para el formulario del panel. stepMin: cada cuántos minutos se ofrece una hora de inicio
// (por defecto, la duración). excludeAptId: al mover un turno, su propio lugar no cuenta como ocupado.
function getAllSlotsForDate(business, dateStr, durationMin, { stepMin = null, excludeAptId = null } = {}) {
  const intervals = getBizHoursForDate(business, dateStr);
  if (!intervals.length) return [];

  const dayStartUtc = mvdToUtcIso(dateStr, '00:00');
  const dayEndUtc   = mvdToUtcIso(addDays(dateStr, 1), '00:00');
  const occ         = getOccupancy(business, dayStartUtc, dayEndUtc, excludeAptId);
  const minStartMs  = Date.now() + MIN_ADVANCE_MS;
  const stepMs      = (stepMin > 0 ? stepMin : durationMin) * 60_000;

  const slots = [];
  for (const [startTime, endTime] of intervals) {
    const closeMs = new Date(mvdToUtcIso(dateStr, endTime)).getTime();
    let cursor    = new Date(mvdToUtcIso(dateStr, startTime)).getTime();
    while (cursor + durationMin * 60_000 <= closeMs) {
      const slotEndMs  = cursor + durationMin * 60_000;
      const startsAt   = new Date(cursor).toISOString();
      const endsAt     = new Date(slotEndMs).toISOString();
      const isPast     = cursor < minStartMs;
      const isOccupied = isRangeTaken(occ, startsAt, endsAt);
      slots.push({ time: utcIsoToMvdHHMM(startsAt), available: !isPast && !isOccupied });
      cursor += stepMs;
    }
  }
  return slots;
}

// ── Level 2: availability the assistant may offer, and the final check ──────────

const BOOKING_DAYS = 7; // today + 6, same window as getFreeSlots

/**
 * Free start times for the next 7 days, for one duration. This is the ONLY list the assistant
 * may offer from, and checkSlot() below validates against this same calculation.
 * @returns [{ date: 'YYYY-MM-DD', label: 'Mar 02/12', times: ['10:00', ...] }, ...]
 */
function getAvailability(business, durationMin, { nowMs = Date.now(), excludeAptId = null } = {}) {
  const todayStr = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(nowMs));
  const days = [];
  for (let i = 0; i < BOOKING_DAYS; i++) {
    const date = i === 0 ? todayStr : addDays(todayStr, i);
    const slots = getFreeSlotsForDate(business, date, durationMin, nowMs, 1, excludeAptId);
    days.push({ date, label: formatDayLabel(date), times: slots.map(s => s.time) });
  }
  return days;
}

/**
 * Final gate before any appointment is confirmed by the assistant. A slot is valid only if the
 * code itself would offer it right now: inside the loaded opening hours, not in the past (30 min
 * minimum notice), inside the booking window, not blocked and with room left (duration and
 * capacity). `reason` says which rule failed.
 * @returns {{ ok: true, startsAt, endsAt } | { ok: false, reason }}
 *   reason: 'bad_input' | 'past' | 'out_of_window' | 'closed_day' | 'outside_hours' | 'off_grid' | 'taken'
 */
function checkSlot(business, dateStr, timeStr, durationMin, { nowMs = Date.now(), excludeAptId = null } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') || !/^\d{2}:\d{2}$/.test(timeStr || '')) return { ok: false, reason: 'bad_input' };
  const startMs = new Date(mvdToUtcIso(dateStr, timeStr)).getTime();
  if (!Number.isFinite(startMs)) return { ok: false, reason: 'bad_input' };
  if (startMs < nowMs + MIN_ADVANCE_MS) return { ok: false, reason: 'past' };
  const todayStr = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(nowMs));
  if (dateStr > addDays(todayStr, BOOKING_DAYS - 1)) return { ok: false, reason: 'out_of_window' };
  const intervals = getBizHoursForDate(business, dateStr);
  if (intervals.length === 0) return { ok: false, reason: 'closed_day' };
  const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const tMin = toMin(timeStr);
  const range = intervals.find(([s, e]) => tMin >= toMin(s) && tMin + durationMin <= toMin(e));
  if (!range) return { ok: false, reason: 'outside_hours' };
  // Same steps getFreeSlotsForDate walks from the opening time.
  if ((tMin - toMin(range[0])) % durationMin !== 0) return { ok: false, reason: 'off_grid' };
  const free = getFreeSlotsForDate(business, dateStr, durationMin, nowMs, 1, excludeAptId);
  const slot = free.find(s => s.time === timeStr);
  if (!slot) return { ok: false, reason: 'taken' };
  return { ok: true, startsAt: slot.startsAt, endsAt: slot.endsAt };
}

// ── Prompt formatting ──────────────────────────────────────────────────────────

function formatSlotsForPrompt(slotsByDay) {
  return slotsByDay.map(day => {
    if (day.slots.length === 0) return `${day.dayLabel}: (sin disponibilidad)`;
    return `${day.dayLabel}: ${day.slots.map(s => `${s.code}=${s.time}`).join(' ')}`;
  }).join('\n');
}

// Client-visible slot list — no T-codes, just readable times.
function formatSlotsForClient(slotsByDay) {
  return slotsByDay
    .filter(day => day.slots.length > 0)
    .map(day => `${day.dayLabel}: ${day.slots.map(s => s.time).join(', ')}`)
    .join('\n');
}

/**
 * Format upcoming appointments for cancel/reschedule context.
 * @returns {{ text: string, appointmentsMap: { A1: apt, A2: apt, ... } }}
 */
function formatAppointmentsBlock(appointments) {
  const appointmentsMap = {};
  const lines = appointments.map((a, i) => {
    const code    = `A${i + 1}`;
    appointmentsMap[code] = a;
    const time    = utcIsoToMvdHHMM(a.starts_at);
    const dateStr = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(a.starts_at));
    const [, mm, dd] = dateStr.split('-');
    const label   = `${DOW_LABELS[getMvdDow(dateStr)]} ${dd}/${mm} ${time}`;
    return `${code}=${label}${a.service_name ? ' — ' + a.service_name : ''}`;
  });
  return { text: lines.join('\n'), appointmentsMap };
}

// Last bookable date label ("Sáb 22/11")
function getMaxBookingDate() {
  return formatDayLabel(addDays(getMvdDateStr(), 6));
}

// True if the slotsMap is still within TTL
function isSlotsMapFresh(generatedAt) {
  return Date.now() - generatedAt < SLOT_TTL_MS;
}

module.exports = {
  getFreeSlots,
  getAvailability,
  checkSlot,
  getOccupancy,
  isRangeTaken,
  BOOKING_DAYS,
  TZ,
  formatSlotsForPrompt,
  formatSlotsForClient,
  formatAppointmentsBlock,
  getMaxBookingDate,
  isSlotsMapFresh,
  // exported for testing
  getMvdDateStr,
  utcIsoToMvdHHMM,
  mvdToUtcIso,
  getMvdDow,
  addDays,
  getOwnerMaxDate,
  ownerMaxDateText,
  OWNER_MAX_MONTHS_AHEAD,
  formatDayLabel,
  getBizHoursForDow,
  getBizHoursForDate,
  getFreeSlotsForDate,
  getAllSlotsForDate,
  DOW_LABELS,
  SLOT_TTL_MS,
  MIN_ADVANCE_MS,
};
