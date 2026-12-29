'use strict';

/**
 * Informe mensual del negocio (panel del dueño, sección "Informe").
 *
 * Qué hizo el asistente y qué pasó en la agenda en un mes, en hora de Uruguay. Solo cuenta lo
 * que está guardado; no estima nada. Nunca devuelve costos: el dueño no ve plata acá.
 *
 *  - Conversaciones: clientes distintos que escribieron en el mes (la misma cuenta que el plan).
 *  - Personas nuevas: su primer mensaje fue en el mes.
 *  - Respuestas del asistente: las que generó el asistente (no lo que escribió el dueño a mano).
 *  - Fuera de horario: conversaciones con un mensaje que llegó fuera del horario de atención y
 *    que el asistente contestó en menos de 10 minutos. Usa el horario cargado HOY (y los días
 *    especiales): si el horario cambió en el medio, es una aproximación. Sin horario cargado, no
 *    se muestra.
 *  - Por hora y por día: mensajes de clientes según la hora en que llegaron (separados en "con
 *    el negocio abierto" y "con el negocio cerrado") y conversaciones de cada día del mes. Son
 *    para los gráficos del informe.
 *  - Agenda: turnos cuya fecha cae en el mes. "Por WhatsApp" = nacieron en una conversación (los
 *    agendó el asistente o los pidió el cliente por chat); "a mano" = los cargó el equipo.
 *    Un turno movido no cuenta como cancelado.
 */

const agenda = require('./agenda');

const TZ = agenda.TZ;
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DOW = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ANSWER_WINDOW_MS = 10 * 60 * 1000;
const UY_OFFSET_MS = 3 * 3600 * 1000; // Uruguay es UTC−3 todo el año

const monthOf = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(ms)).slice(0, 7);
function addMonths(month, n) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const monthName = (month) => MONTHS[Number(month.slice(5)) - 1];
const monthLabel = (month) => `${monthName(month)} de ${month.slice(0, 4)}`;
// 'AAAA-MM-DD HH:MM:SS' (UTC, como guarda SQLite) o ISO → milisegundos
const toMs = (t) => new Date(/Z$|[+-]\d\d:\d\d$/.test(t) ? t : String(t).replace(' ', 'T') + 'Z').getTime();
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// Comienzo y fin del mes en Uruguay, en los dos formatos que usa la base.
function monthBounds(month) {
  const from = new Date(`${month}-01T00:00:00-03:00`).getTime();
  const to = new Date(`${addMonths(month, 1)}-01T00:00:00-03:00`).getTime();
  return { fromMs: from, toMs: to, fromSql: sqlTime(from), toSql: sqlTime(to), fromIso: new Date(from).toISOString(), toIso: new Date(to).toISOString() };
}

// ¿El negocio tiene algún horario cargado? Sin horario no se puede decir qué es "fuera de horario".
function hasWeeklyHours(business) {
  return [0, 1, 2, 3, 4, 5, 6].some((d) => agenda.getBizHoursForDow(business, d).length > 0);
}
function isOutsideHours(business, ms) {
  const local = new Date(ms - UY_OFFSET_MS).toISOString();
  const date = local.slice(0, 10);
  const min = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  return !agenda.getBizHoursForDate(business, date).some(([a, b]) => min >= toMin(a) && min < toMin(b));
}

// Conversaciones con un mensaje fuera de horario que el asistente contestó en menos de 10 minutos.
function countOutOfHours(business, customerTimes, aiTimes) {
  const repliesByConv = new Map();
  for (const r of aiTimes) {
    const list = repliesByConv.get(r.conversation_id) || [];
    list.push(toMs(r.created_at));
    repliesByConv.set(r.conversation_id, list);
  }
  const answered = new Set();
  for (const m of customerTimes) {
    if (answered.has(m.conversation_id)) continue;
    const t = toMs(m.created_at);
    if (!Number.isFinite(t) || !isOutsideHours(business, t)) continue;
    const replies = repliesByConv.get(m.conversation_id);
    if (replies && replies.some((r) => r >= t && r <= t + ANSWER_WINDOW_MS)) answered.add(m.conversation_id);
  }
  return answered.size;
}

// Mensajes de clientes por hora del día (0 a 23, hora de Uruguay), separados según si el negocio
// estaba abierto o cerrado en ese momento. Sin horario cargado, todo cuenta como "abierto".
function messagesByHour(business, customerTimes, hoursKnown) {
  const out = Array.from({ length: 24 }, (_, h) => ({ hour: h, open: 0, closed: 0 }));
  for (const m of customerTimes) {
    const t = toMs(m.created_at);
    if (!Number.isFinite(t)) continue;
    const h = new Date(t - UY_OFFSET_MS).getUTCHours();
    if (hoursKnown && isOutsideHours(business, t)) out[h].closed++; else out[h].open++;
  }
  return out;
}
// Conversaciones de cada día del mes (clientes distintos que escribieron ese día).
function conversationsByDay(month, customerTimes) {
  const [y, mo] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const sets = new Map();
  for (const m of customerTimes) {
    const t = toMs(m.created_at);
    if (!Number.isFinite(t)) continue;
    const date = new Date(t - UY_OFFSET_MS).toISOString().slice(0, 10);
    if (!sets.has(date)) sets.set(date, new Set());
    sets.get(date).add(m.conversation_id);
  }
  return Array.from({ length: days }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, '0')}`;
    return { date, count: sets.has(date) ? sets.get(date).size : 0 };
  });
}

// `charts`: además de los números, trae los datos de los gráficos (solo para el mes que se muestra).
function assistantNumbers(business, month, b, deps, charts) {
  const s = deps.getReportMessageStats(business.id, b.fromSql, b.toSql);
  const hoursKnown = hasWeeklyHours(business);
  const customerTimes = hoursKnown || charts ? deps.getReportCustomerMessageTimes(business.id, b.fromSql, b.toSql) : [];
  let outOfHours = null;
  if (hoursKnown) {
    outOfHours = countOutOfHours(business, customerTimes,
      deps.getReportAiReplyTimes(business.id, b.fromSql, sqlTime(b.toMs + ANSWER_WINDOW_MS)));
  }
  const out = {
    conversations: s.conversations, new_contacts: s.newContacts, customer_messages: s.customerMessages,
    ai_replies: s.aiReplies, out_of_hours: outOfHours, avg_reply_seconds: s.avgReplySeconds,
  };
  if (charts) {
    out.hours_known = hoursKnown;
    out.by_hour = messagesByHour(business, customerTimes, hoursKnown);
    out.by_day = conversationsByDay(month, customerTimes);
  }
  return out;
}

function agendaNumbers(business, b, deps, nowMs) {
  const rows = deps.getReportAppointments(business.id, b.fromIso, b.toIso);
  if (!business.agenda_enabled && !rows.length) return null;
  const confirmed = rows.filter((a) => a.status === 'confirmed');
  const cancelled = rows.filter((a) => a.status === 'cancelled' && a.cancel_reason !== 'rescheduled');
  const byService = new Map();
  for (const a of confirmed) {
    const name = a.service_name || 'Sin servicio';
    byService.set(name, (byService.get(name) || 0) + 1);
  }
  const services = [...byService.entries()].map(([name, count]) => ({ name, count }))
    .sort((x, y) => y.count - x.count || x.name.localeCompare(y.name, 'es')).slice(0, 5);
  const nowIso = new Date(nowMs).toISOString();
  return {
    total: confirmed.length,
    from_whatsapp: confirmed.filter((a) => a.conversation_id != null).length,
    by_hand: confirmed.filter((a) => a.conversation_id == null).length,
    upcoming: confirmed.filter((a) => a.starts_at > nowIso).length,
    cancelled: cancelled.length,
    cancelled_by_client: cancelled.filter((a) => a.cancelled_by === 'client').length,
    reminders_sent: rows.filter((a) => a.reminder_sent_at).length,
    services,
  };
}

/**
 * Informe de un mes.
 * @param {object} p
 * @param {object} p.business  negocio (con business_hours, special_days, agenda_enabled)
 * @param {string} [p.month]   'AAAA-MM'; sin mes = el mes en curso
 * @param {number} [p.nowMs]
 * @param {object} p.deps      { getReportMessageStats, getReportCustomerMessageTimes, getReportAiReplyTimes, getReportAppointments, getReportFirstActivity }
 * @returns {object | { error: string }}
 */
function buildMonthlyReport({ business, month, nowMs = Date.now(), deps }) {
  const current = monthOf(nowMs);
  const m = month == null || month === '' ? current : String(month);
  if (!MONTH_RE.test(m)) return { error: 'No entendí el mes.' };
  if (m > current) return { error: 'Ese mes todavía no empezó.' };

  // Desde qué mes hay algo para mostrar (no se navega más atrás).
  const first = deps.getReportFirstActivity(business.id);
  const firstTimes = [first.firstMessageAt, first.firstAppointmentAt].filter(Boolean).map(toMs).filter(Number.isFinite);
  let firstMonth = firstTimes.length ? monthOf(Math.min(...firstTimes)) : current;
  if (firstMonth > current) firstMonth = current;
  if (m < firstMonth) return { error: 'De ese mes no hay datos.' };

  const b = monthBounds(m);
  const out = {
    month: m, label: monthLabel(m), month_name: monthName(m), is_current: m === current,
    prev_month: m > firstMonth ? addMonths(m, -1) : null,
    next_month: m < current ? addMonths(m, 1) : null,
    assistant: assistantNumbers(business, m, b, deps, true),
    agenda: agendaNumbers(business, b, deps, nowMs),
    previous: null,
  };
  if (out.is_current) {
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(nowMs));
    out.through = `${DOW[agenda.getMvdDow(today)]} ${today.slice(8, 10)}/${today.slice(5, 7)}`;
    out.today = today;
  }
  if (out.prev_month) {
    const pb = monthBounds(out.prev_month);
    out.previous = {
      month: out.prev_month, month_name: monthName(out.prev_month),
      assistant: assistantNumbers(business, out.prev_month, pb, deps, false),
      agenda: agendaNumbers(business, pb, deps, nowMs),
    };
  }
  out.has_data = out.assistant.conversations > 0 || out.assistant.ai_replies > 0 || !!(out.agenda && (out.agenda.total || out.agenda.cancelled));
  return out;
}

module.exports = { buildMonthlyReport, monthBounds, monthOf, addMonths, monthLabel, countOutOfHours, isOutsideHours, hasWeeklyHours, messagesByHour, conversationsByDay };
