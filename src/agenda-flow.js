'use strict';

/**
 * Agenda level 2 — what happens with the appointment tags the model writes.
 *
 * The model only points at a slot ([TURNO_RESERVAR:S1|2026-12-02|10:00]). This module decides:
 *   1. the slot is one the code would offer right now (agenda.checkSlot: opening hours, not in
 *      the past, duration, capacity, blocks);
 *   2. the customer's own words back that day and that time (agenda-auto.groundSlotChoice);
 *   3. only then: confirm on the spot (agenda_auto_confirm = 1) or leave it pending for the
 *      owner (level 1: pending_bookings, the owner confirms).
 * Whatever is said to the customer about the result is written here, not by the model.
 */

const db = require('./db');
const agenda = require('./agenda');
const auto = require('./agenda-auto');
const { sendWhatsAppMessage } = require('./whatsapp');
const { sendAgendaNewAppointmentEmail } = require('./email');
const { notifyOwnerOfBooking } = require('./bookings');

const PENDING_CONFIRM_TTL_MS = 60 * 60 * 1000;
const appUrl = () => process.env.APP_URL || 'https://daxos.lat';

// 'legacy' = business that already had the agenda on before level 2 and nobody chose yet: the
// previous flow runs untouched. 'v2' = this module.
function modeFor(business) {
  if (business.agenda_auto_confirm == null && Number(business.agenda_legacy) === 1) return 'legacy';
  return 'v2';
}
const autoConfirmOn = (business) => Number(business.agenda_auto_confirm) === 1;

function formatMinutes(m) {
  const h = Math.floor(m / 60), r = m % 60;
  if (h === 0) return `${m} min`;
  if (r === 0) return h === 1 ? '1 hora' : `${h} horas`;
  return `${h} hora${h > 1 ? 's' : ''} ${r} min`;
}

function mvdDateOf(utcIso) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: agenda.TZ }).format(new Date(utcIso));
}
// "Mar 02/12 a las 10:00"
function summary(startsAtIso) {
  return `${agenda.formatDayLabel(mvdDateOf(startsAtIso))} a las ${agenda.utcIsoToMvdHHMM(startsAtIso)}`;
}
const slotSummary = (date, time) => `${agenda.formatDayLabel(date)} a las ${time}`;

// Free times for every duration in use, and the same list merged per day (for the checks).
function computeAvailability(business, services, nowMs, excludeAptId = null) {
  const byDuration = new Map();
  for (const s of services) {
    if (!byDuration.has(s.duration)) byDuration.set(s.duration, []);
    byDuration.get(s.duration).push(s);
  }
  const groups = [...byDuration.entries()].map(([duration, svcs]) => ({
    services: svcs,
    days: agenda.getAvailability(business, duration, { nowMs, excludeAptId }),
  }));
  const merged = new Map();
  for (const g of groups) {
    for (const d of g.days) {
      if (!merged.has(d.date)) merged.set(d.date, { date: d.date, label: d.label, times: new Set() });
      d.times.forEach((t) => merged.get(d.date).times.add(t));
    }
  }
  const days = [...merged.values()].map((d) => ({ date: d.date, label: d.label, times: [...d.times].sort() }));
  return { groups, days };
}

const REASON_TEXT = {
  past: 'ya pasó', closed_day: 'ese día no se atiende', outside_hours: 'fuera del horario de atención',
  taken: 'no hay lugar', off_grid: 'no es un horario que se ofrezca', out_of_window: 'fuera del calendario de reservas',
};

/**
 * The customer named one concrete day and time: what the code says about that exact slot, per
 * service. Saves the model from looking it up in a long list (and from answering "no hay" when
 * there is). Empty when the message names no day, no time, or several.
 * @returns [{ date, time, results: [{ service, ok, reason }] }]
 */
function slotFacts(business, services, userText, nowMs, todayStr) {
  const dates = [...auto.parseDays(userText, todayStr).dates];
  const times = auto.parseTimes(userText);
  if (dates.length !== 1 || times.length !== 1) return [];
  const facts = [];
  for (const min of times[0].options) {
    const time = auto.hhmm(min);
    const results = services.map((s) => {
      const c = agenda.checkSlot(business, dates[0], time, s.duration, { nowMs });
      return { service: s, ok: c.ok, reason: c.ok ? null : c.reason };
    });
    facts.push({ date: dates[0], time, results });
  }
  // "a las 3" reads as 03:00 and 15:00: keep the reading that is free, or the daytime one.
  const free = facts.filter((f) => f.results.some((r) => r.ok));
  if (free.length) return free;
  const inHours = facts.filter((f) => f.results.some((r) => r.reason !== 'outside_hours'));
  return inHours.length ? inHours.slice(0, 1) : facts.slice(-1);
}
function slotFactsText(facts) {
  return facts.map((f) => `${agenda.formatDayLabel(f.date)} (${f.date}) a las ${f.time} → ${f.results.map((r) => `${r.service.name}: ${r.ok ? 'LIBRE' : `NO DISPONIBLE (${REASON_TEXT[r.reason] || 'no disponible'})`}`).join('; ')}`).join('\n');
}

// Days the customer named that are beyond the booking window (not in the past).
function farDates(text, todayStr) {
  const last = agenda.addDays(todayStr, agenda.BOOKING_DAYS - 1);
  return [...auto.parseDays(text || '', todayStr).dates].filter((d) => d > last).sort();
}
function outOfWindowText(userText, todayStr) {
  const far = farDates(userText, todayStr);
  if (!far.length) return null;
  const maxDate = agenda.formatDayLabel(agenda.addDays(todayStr, agenda.BOOKING_DAYS - 1));
  return `El cliente nombra ${far.map((d) => `${agenda.formatDayLabel(d)} (${d})`).join(', ')}: está fuera del calendario de reservas, que llega hasta ${maxDate}. No lo reserves. Ofrecele los 2 o 3 horarios más cercanos de la lista y decile que, si prefiere esa fecha, le pasás el pedido al equipo. Si insiste en esa fecha, usá [TURNO_PEDIDO:Sx|la fecha y la hora que pide].`;
}

// A pending request that names one concrete day and time inside the opening hours carries the slot,
// so that if the owner confirms it, it lands in the agenda (capacity and blocks still apply then).
function requestMeta(business, svc, text, todayStr) {
  const base = { kind: 'free', serviceId: svc ? svc.id : null };
  if (!svc) return base;
  const dates = [...auto.parseDays(text, todayStr).dates];
  const times = auto.parseTimes(text);
  if (dates.length !== 1 || times.length !== 1) return base;
  const ranges = agenda.getBizHoursForDate(business, dates[0]);
  const fits = times[0].options.filter((m) => ranges.some(([a, b]) => m >= auto.toMin(a) && m + svc.duration <= auto.toMin(b)));
  if (fits.length !== 1) return base;
  const startsAt = agenda.mvdToUtcIso(dates[0], auto.hhmm(fits[0]));
  return { kind: 'slot', serviceId: svc.id, startsAt, endsAt: new Date(new Date(startsAt).getTime() + svc.duration * 60000).toISOString() };
}

// The code offered "si preferís ese horario, le paso el pedido al equipo" and the customer insists.
const OFFERED_REQUEST_RE = /le paso el pedido al equipo/;
// The customer names a day beyond the calendar AND is asking for an appointment. Whole words only:
// "ahora no estoy, vuelvo el 5" is not a request ("ahora" used to match "hora").
const FAR_DATE_ASK_RE = /\b(turnos?|turnito|reserv\w*|agend\w*|citas?|lugar|hora|horas|horarios?|anot\w*)\b/;
const INSIST_RE = /\b(igual|ese dia|esa fecha|ese horario|esa hora|prefiero|pasale|pasalo|pasa el pedido|pedido|si o si|no puedo otro|no puedo en otr|solo puedo)\b/;

// Which service the customer is talking about: the only one, or the one they named.
function serviceInTexts(services, texts) {
  if (services.length === 1) return services[0];
  const hay = auto.norm(texts.join(' '));
  const named = services.filter((s) => hay.includes(auto.norm(s.name)));
  return named.length === 1 ? named[0] : null;
}

/**
 * Context for the prompt and for handleReply. Recomputed on every customer message: the list of
 * free times is never older than the message being answered.
 */
function buildContext({ business, customerPhone, state, waProfileName = null, userText = '', nowMs = Date.now() }) {
  let nextState = (state && state.mode === 'agenda') ? { ...state } : { mode: 'agenda' };
  // Name: what the customer said wins; otherwise the WhatsApp profile name (kept in sync with it).
  const profile = waProfileName ? String(waProfileName).trim().slice(0, 80) : '';
  if (profile && (!nextState.clientName || (nextState.nameSource === 'profile' && nextState.clientName !== profile))) {
    nextState.clientName = profile;
    nextState.nameSource = 'profile';
  }

  const services = db.getAgendaServices(business.id)
    .map((s, i) => ({ code: `S${i + 1}`, id: s.id, name: s.name, duration: s.duration_min }));
  const upcoming = db.getUpcomingAppointmentsForPhone(business.id, customerPhone);
  const { text: appointmentsText, appointmentsMap } = agenda.formatAppointmentsBlock(upcoming);
  const todayStr = mvdDateOf(new Date(nowMs).toISOString());
  const { groups, days } = computeAvailability(business, services, nowMs);

  let pendingRequestText = null;
  if (nextState.pendingBookingId) {
    const b = db.getBookingById(nextState.pendingBookingId);
    if (b && b.status === 'pending') pendingRequestText = `${b.reason} — ${b.slots.join(' / ')}`;
    else nextState.pendingBookingId = null;
  }

  const ctx = {
    v2: true,
    autoConfirm: autoConfirmOn(business),
    services,
    maxDate: agenda.formatDayLabel(agenda.addDays(todayStr, agenda.BOOKING_DAYS - 1)),
    appointmentsText: appointmentsText || null,
    appointmentsMap,
    slotsText: auto.availabilityText(groups, todayStr),
    clientName: nextState.clientName ?? null,
    nameFromProfile: nextState.nameSource === 'profile',
    outOfWindowText: outOfWindowText(userText, todayStr),
    cancelText: formatMinutes(business.agenda_cancel_min_before ?? 120),
    pendingRequestText,
    slotFactsText: slotFactsText(slotFacts(business, services, userText, nowMs, todayStr)) || null,
    awaitingName: !!nextState.awaitingName && !nextState.clientName,
    // not for the prompt
    groups, days, todayStr, nowMs,
  };
  return { ctx, state: nextState };
}

const TAG_RE = {
  book: /\[TURNO_RESERVAR:\s*(S\d+)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*(\d{1,2}):(\d{2})\s*\]/,
  move: /\[TURNO_CAMBIAR:\s*(A\d+)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*(\d{1,2}):(\d{2})\s*\]/,
  cancel: /\[TURNO_CANCELAR:\s*(A\d+)\s*\]/,
  request: /\[TURNO_PEDIDO:\s*(S\d+)?\s*\|?\s*([^\]]*)\]/,
  name: /\[AGENDA_CLIENT_NAME:\s*([^\]]+)\]/,
};
const STRIP_RE = /\[(?:TURNO_[A-Z]+|AGENDA_CLIENT_NAME|AGENDA_SERVICE|BOOK_SLOT|BOOK_RESCHEDULE|WANT_RESCHEDULE|CANCEL_APPOINTMENT)(?::[^\]]*)?\]\n?/g;
const pad2 = (n) => String(n).padStart(2, '0');

function parseAction(reply) {
  const found = [];
  for (const kind of ['book', 'move', 'cancel', 'request']) {
    const m = reply.match(TAG_RE[kind]);
    if (m) found.push({ kind, m, index: m.index });
  }
  if (!found.length) return null;
  found.sort((a, b) => a.index - b.index);
  const { kind, m } = found[0];
  if (kind === 'book') return { kind, svcCode: m[1], date: m[2], time: `${pad2(m[3])}:${m[4]}` };
  if (kind === 'move') return { kind, aptCode: m[1], date: m[2], time: `${pad2(m[3])}:${m[4]}` };
  if (kind === 'cancel') return { kind, aptCode: m[1] };
  return { kind, svcCode: m[1] || null, text: (m[2] || '').trim() };
}

const CANCEL_INTENT_RE = /cancel|anul|dar de baja|suspend|no (voy|puedo|podre|llego|vamos|podemos|quiero)|borra/;
const MOVE_INTENT_RE = /cambi|mov|pas(a|ar|ame|alo)|reprogram|reagend|correr|otro (dia|horario)|otra hora|en vez|mejor/;
// "al final no va a poder ir", "se nos complicó": cannot come, without the word cancel.
const CANT_COME_RE = /no (va|van|vas|voy|vamos) a (poder|ir|llegar|asistir)|no (puede|pueden|llega|llegan|llegamos|viene|vienen|vendra|vendran|asist\w*)\b|se (me|nos|le|les) complic|imposible (ir|llegar)/;
// The customer is rescheduling: said so, or said they cannot make it.
const RESCHEDULE_RE = /cambi|mover|muev|pasar|pasam|pasalo|pasarlo|reprogram|reagend|correr|otro dia|otra hora|otro horario|en vez|quedar para|semana que viene|sem q viene|proxima semana|otra semana/;

// ── Tratamientos que agenda el equipo (businesses.agenda_team_only) ──────────
// Por ejemplo extracciones: el tiempo depende del caso y las agenda una persona. Si el cliente
// pide turno para algo de esto, el asistente no ofrece horarios ni anota el turno: avisa al
// equipo. Lo decide el código, aunque el modelo haya ofrecido horarios.
const TEAM_ONLY_REPLY = 'Ese tratamiento lo coordina directamente el equipo, porque el tiempo depende de cada caso. Ya les avisé y te escriben por acá para darte el día y la hora 😊';
// Si eso ya se le dijo hace un momento y la persona sigue escribiendo sobre lo mismo (suma un dato,
// agradece, pregunta de nuevo), no se repite el mismo texto: va una respuesta corta. Dos variantes
// para que tampoco salga dos veces seguidas la misma.
const TEAM_ONLY_FOLLOWUPS = [
  'Anotado 😊 Se lo paso al equipo para que lo tenga en cuenta cuando te escriba.',
  'Perfecto, eso también queda avisado al equipo 😊',
];
const TEAM_ONLY_TEXTS = [TEAM_ONLY_REPLY, ...TEAM_ONLY_FOLLOWUPS];
// msgs: historial sin el mensaje que se está contestando. Mira los últimos 6 mensajes.
function teamOnlyReplyFor(msgs) {
  const recent = msgs.slice(-6).filter((m) => m.role === 'assistant').map((m) => String(m.content || '').trim());
  if (!recent.some((t) => TEAM_ONLY_TEXTS.includes(t))) return TEAM_ONLY_REPLY;
  const last = recent[recent.length - 1];
  return last === TEAM_ONLY_FOLLOWUPS[0] ? TEAM_ONLY_FOLLOWUPS[1] : TEAM_ONLY_FOLLOWUPS[0];
}
const BOOKING_WORDS_RE = /\b(turno|turnos|turnito|agend\w*|coordin\w*|reserv\w*|hora|horas|horario|horarios|dia|dias|cuando|lunes|martes|miercoles|jueves|viernes|sabado|manana|pasado|semana|ir|pasar|venir|atender|atienden|cupo|lugar)\b/;
function teamOnlyWords(business) {
  return String(business.agenda_team_only || '').split(/[,;\n]/).map((w) => auto.norm(w).trim()).filter((w) => w.length >= 3);
}
function mentionsAny(words, text) {
  const t = auto.norm(text || '');
  return words.some((w) => t.includes(w));
}
/**
 * ¿Este mensaje es un pedido de turno para algo que agenda el equipo?
 * - El tratamiento está en el mensaje, o en los dos anteriores del cliente y el mensaje no nombra
 *   otro servicio de la agenda.
 * - Y es un pedido de turno: el modelo quiso reservar, el cliente habla de turno, día u hora, o la
 *   respuesta ofrecía horarios.
 * Cambiar o cancelar un turno que ya tiene sigue como siempre.
 */
function isTeamOnlyRequest({ business, services, userText, earlierUserTexts, visible, action }) {
  const words = teamOnlyWords(business);
  if (!words.length) return false;
  if (action && (action.kind === 'move' || action.kind === 'cancel')) return false;
  const now = mentionsAny(words, userText);
  const before = !now && earlierUserTexts.slice(-2).some((t) => mentionsAny(words, t))
    && !services.some((s) => auto.norm(userText).includes(auto.norm(s.name)));
  if (!now && !before) return false;
  if (action && (action.kind === 'book' || action.kind === 'request')) return true;
  return asksForAppointment(userText) || auto.parseTimes(visible).length > 0;
}
// The customer talks about an appointment as already theirs: "¿a las 12.30 tengo hora?", "a qué hora
// era mi turno", "estaba agendada para hoy". Not: "no tengo turno", "tengo que sacar turno",
// "quiero sacar mi turno" — and not "el viernes tengo consulta en la mutualista", which is the
// customer saying when they cannot come: "tengo hora / turno / consulta" only counts as a question.
const OWN_APT_RES = [
  /\ba que hora (tengo|tenia|tenemos|teniamos|me toca|nos toca|quede|quedamos)\b/,
  /\ba que hora (es|era) (mi|el|la|nuestro|nuestra) (turno|hora|cita|consulta)\b/,
  /\b(estoy|estaba|estamos|estabamos|quede|quedamos|sigo) (agendad|anotad|reservad)[ao]s?\b/,
  /\bcuando me toca\b/,
  /(?<!\b(sacar|pedir|reservar|agendar|quiero|quisiera|necesito|coordinar|para) )\bmi (turno|cita)\b/,
];
const OWN_APT_REPLY = 'No encuentro un turno con este número de WhatsApp. Ya le avisé al equipo para que lo revise y te escriben por acá.';
const OWN_APT_QUESTION_RE = /\b(tengo|tenemos)\s+(hora|turno|cita|consulta)\b/;
function refersToOwnAppointment(text) {
  const t = auto.norm(text || '');
  if (/\bno (tengo|tenemos|tenia|estoy|estaba)\b/.test(t)) return false;
  if (OWN_APT_RES.some((re) => re.test(t))) return true;
  return t.split(/(?<=[!?\n])/).some((s) => /\?\s*$/.test(s.trim()) && OWN_APT_QUESTION_RE.test(s));
}
// "Buen día" is a greeting, not a day; "¿cuánto sale la extracción? te transfiero ahora" is a
// question about money, not a request for an appointment (unless it also says turno / agendar).
const GREETING_RE = /\b(muy )?(buen dia|buenos dias|buenas tardes|buenas noches|feliz dia|lindo dia|que tengas[a-z ]{0,12} dia|todo el dia|hoy en dia|el otro dia|otro dia te|dia a dia)\b/g;
const STRONG_BOOKING_RE = /\b(turno|turnos|turnito|agend\w*|coordin\w*|reserv\w*|cita|citas|cupo)\b/;
const MONEY_QUESTION_RE = /\b(cuanto|precio|precios|cuesta|cuestan|sale|salen|vale|valen|costo|costos|presupuesto|transfer\w*|pago|pagar|pague|pagos|abon\w*|sena|cuota|cuotas|financ\w*|debo|deuda|saldo)\b/;
function asksForAppointment(text) {
  const t = auto.norm(text || '').replace(GREETING_RE, ' ');
  if (STRONG_BOOKING_RE.test(t)) return true;
  if (MONEY_QUESTION_RE.test(t)) return false;
  return BOOKING_WORDS_RE.test(t);
}

/**
 * Applies the model's reply. Returns the text for the customer and the new conversation state.
 * @param {object} p
 * @param {object} p.business        @param {object} p.conversation   @param {string} p.customerPhone
 * @param {string} p.userText        the customer's message being answered
 * @param {string} p.reply           the model's reply, appointment tags still in it
 * @param {object} p.ctx             from buildContext()   @param {object} p.state  from buildContext()
 * @param {Array}  p.history         [{ role, content }] previous messages, oldest first
 * @param {object} p.waCredentials
 * @param {string[]} [p.businessTexts] business data the reply may quote times from
 * @returns {Promise<{ reply: string, state: object, events: string[] }>}
 */
async function handleReply({ business, conversation, customerPhone, userText, reply, ctx, state, history = [], waCredentials, businessTexts = [] }) {
  const events = [];
  const audit = (msg) => db.logError('agenda-audit', { message: `${msg} biz=${business.id} conv=${conversation.id}`, stack: '' });
  let next = { ...state };
  const nowMs = Date.now();
  const todayStr = mvdDateOf(new Date(nowMs).toISOString());

  const nameMatch = reply.match(TAG_RE.name);
  if (nameMatch) {
    const previous = next.clientName || null;
    next.clientName = nameMatch[1].trim().slice(0, 80);
    next.nameSource = 'customer';
    next.awaitingName = false;
    db.setUpcomingAppointmentsClientName(business.id, customerPhone, next.clientName, previous);
  }

  let action = parseAction(reply);
  const visible = reply.replace(STRIP_RE, '').trim();

  const msgs = [...history];
  if (msgs.length && msgs[msgs.length - 1].role === 'user' && msgs[msgs.length - 1].content === userText) msgs.pop();
  const prevAssistantText = [...msgs].reverse().find((m) => m.role === 'assistant')?.content || '';
  const earlierUserTexts = msgs.filter((m) => m.role === 'user').map((m) => m.content);

  if (isTeamOnlyRequest({ business, services: ctx.services || [], userText, earlierUserTexts, visible, action })) {
    next.pendingConfirm = null;
    const teamReply = teamOnlyReplyFor(msgs);
    audit(`tag=${action ? action.kind : 'none'} result=team_only${teamReply === TEAM_ONLY_REPLY ? '' : ':again'}`);
    return { reply: teamReply, state: next, events: ['team_only'], byCode: true, handoff: true };
  }

  // Fresh availability: the model saw the list computed before its call; decisions use now.
  const services = ctx.services;
  const svcOf = (code) => services.find((s) => s.code === code) || (services.length === 1 ? services[0] : null);
  const { days } = computeAvailability(business, services, nowMs);
  const part = auto.partOfDay(userText);
  const offerFor = (duration, dates = null, excludeAptId = null) => {
    const list = agenda.getAvailability(business, duration, { nowMs, excludeAptId });
    return auto.renderOffer(list, { part, dates });
  };
  const anyOffer = () => auto.renderOffer(days, { part });

  // ── The customer answered the yes/no question the code asked last time.
  let confirmedByCustomer = false;
  const pc = next.pendingConfirm && (nowMs - (next.pendingConfirm.at || 0) < PENDING_CONFIRM_TTL_MS) ? next.pendingConfirm : null;
  next.pendingConfirm = null;
  // A plain yes, or — for a booking or a change, never for a cancellation — a clear yes with a
  // few more words ("sí, para Atlántida") as long as any day or time in it is the one asked about.
  const yesWithExtra = () => {
    if (!pc || pc.kind === 'cancel' || !auto.isYesWithExtra(userText)) return false;
    const ut = auto.parseTimes(userText);
    const ud = auto.parseDays(userText, todayStr).dates;
    return (ut.length === 0 || ut.some((m) => m.options.includes(auto.toMin(pc.time)))) && (ud.size === 0 || ud.has(pc.date));
  };
  if (pc && (auto.isAffirmative(userText) || yesWithExtra())) {
    const same = !action || (action.kind === pc.kind && (pc.kind === 'cancel'
      ? action.aptCode === pc.aptCode
      : action.date === pc.date && action.time === pc.time));
    if (same) { action = { ...pc }; confirmedByCustomer = true; }
  }

  let serverReply = null;
  const askConfirm = (act, question) => {
    // Second time in a row the request cannot be pinned down: stop asking, hand it to the owner.
    if ((next.guardFails || 0) >= 1 && act.kind !== 'cancel') return null;
    next.pendingConfirm = { ...act, at: nowMs };
    next.guardFails = (next.guardFails || 0) + 1;
    return question;
  };

  const upcoming = Object.entries(ctx.appointmentsMap || {});
  const ownApt = (code) => {
    const a = (ctx.appointmentsMap || {})[code] || (upcoming.length === 1 ? upcoming[0][1] : null);
    if (!a) return null;
    if (String(a.business_id) !== String(business.id) || a.customer_phone !== customerPhone) return null;
    const fresh = db.getAppointmentById(a.id);
    return fresh && fresh.status === 'confirmed' ? fresh : null;
  };
  const cancelMin = business.agenda_cancel_min_before ?? 120;
  const tooLateToChange = (apt) => {
    const ms = new Date(apt.starts_at).getTime();
    if (ms < nowMs) return 'Ese turno ya empezó o pasó, no se puede modificar.';
    if (ms - nowMs < cancelMin * 60_000) return `Los cambios y cancelaciones se aceptan hasta ${formatMinutes(cancelMin)} antes del turno. Para este turno escribile directamente al equipo.`;
    return null;
  };

  // ── The customer talks about an appointment they already have ("¿a las 12.30 tengo hora?",
  // "¿a qué hora era mi turno?") and there is none for this number — typically one the team wrote
  // down by hand. The assistant must not answer by offering or booking new times: the team checks.
  if (upcoming.length === 0 && !ctx.pendingRequestText && !pc && refersToOwnAppointment(userText)) {
    const userMin = new Set(auto.parseTimes(userText).flatMap((m) => m.options));
    const offersNew = auto.slotsMentioned(visible, todayStr).some((sl) => {
      if (sl.options.some((o) => userMin.has(o))) return false;
      const pool = sl.date ? days.filter((d) => d.date === sl.date) : days;
      return pool.some((d) => d.times.some((t) => sl.options.includes(auto.toMin(t))));
    });
    if (offersNew || (action && (action.kind === 'book' || action.kind === 'request'))) {
      // Already told a moment ago: not the same paragraph twice (and src/repeat-guard.js keeps
      // the short notice from going out again right after the first one).
      const again = prevAssistantText.trim() === OWN_APT_REPLY;
      audit(`tag=${action ? action.kind : 'none'} result=own_appointment_not_found${again ? ':again' : ''}`);
      return {
        reply: again ? 'Ya le avisé al equipo, te escriben por acá.' : OWN_APT_REPLY,
        state: next, events: ['own_appointment_not_found'], byCode: true, handoff: true,
      };
    }
  }

  // Is this turn about an appointment? The customer asks for one, names a day or a time, answers
  // the code's question, or the assistant was offering times a moment ago (within 3 hours; an old
  // message with a time in it does not count).
  const turnIsAboutBooking = () => {
    if (action || pc) return true;
    if (asksForAppointment(userText) || auto.parseTimes(userText).length > 0 || auto.parseDays(userText, todayStr).dates.size > 0) return true;
    const prev = [...msgs].reverse().find((m) => m.role === 'assistant');
    if (!prev || !auto.parseTimes(prev.content).length) return false;
    const at = prev.created_at ? Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(prev.created_at) ? prev.created_at : String(prev.created_at).replace(' ', 'T') + 'Z') : NaN;
    return !Number.isFinite(at) || (nowMs - at) <= 3 * 60 * 60 * 1000;
  };

  const unavailableReply = (reason, duration, date, excludeAptId = null) => {
    const sameDay = offerFor(duration, new Set([date]), excludeAptId);
    const offer = sameDay || offerFor(duration, null, excludeAptId);
    const lead = reason === 'past' ? 'Ese horario ya pasó.'
      : reason === 'out_of_window' ? `Por ahora solo puedo dar turnos hasta el ${ctx.maxDate}.`
      : 'Ese horario no lo tengo disponible.';
    if (!offer) return `${lead} No me quedan horarios libres en los próximos días. Le aviso al equipo para que te escriba.`;
    const tail = reason === 'past' ? '' : ' Si igual preferís ese horario, decime y le paso el pedido al equipo.';
    return `${lead} Lo más cercano que tengo: ${offer}. ¿Te sirve alguno?${tail}`;
  };

  const createPending = ({ svc, slots, meta }) => {
    const booking = db.createBooking({
      businessId: business.id, conversationId: conversation.id, customerPhone,
      clientName: next.clientName || 'Cliente', reason: svc ? svc.name : 'Turno',
      slots, agendaMeta: meta,
    });
    next.pendingBookingId = booking.id;
    db.recordOwnerAlert(business.id, conversation.id, 'booking_created');
    notifyOwnerOfBooking({ business, owner: db.getUserByBusinessId(business.id), booking, waCredentials })
      .catch((err) => db.logError('agenda-notify-owner', { message: `pending booking=${booking.id}: ${err.message}`, stack: '' }));
    events.push(`pending:${booking.id}`);
    return booking;
  };

  // ── The model said "cancel" and the customer did not ────────────────────────────
  // Real case: a customer was moving her appointment ("Dale lunes a las 10"), the model sent a
  // cancel tag, the code asked "¿Querés cancelar…? Respondeme sí", she said yes thinking of the
  // change, and the appointment was cancelled with no new one. Her next "Muchas gracias!" got
  // "¿Querés cancelar tu turno del martes?". What the customer wrote decides what the tag is:
  //   · asks to cancel, or cannot come   → the cancel flow below, as always
  //   · is choosing a new day and time   → a change: it goes through the move flow
  //   · neither                          → the tag is ignored
  let moveFromCancel = null;      // null | { backed: boolean }
  let cancelTagIgnored = false;
  if (action && action.kind === 'cancel' && !confirmedByCustomer) {
    const apt0 = ownApt(action.aptCode);
    const un0 = auto.norm(userText);
    const wantsCancel = CANCEL_INTENT_RE.test(un0) || CANT_COME_RE.test(un0)
      || (auto.isAffirmative(userText) && /cancel/.test(auto.norm(prevAssistantText)));
    if (apt0 && !wantsCancel && !tooLateToChange(apt0)) {
      const aptDate0 = mvdDateOf(apt0.starts_at), aptMin0 = auto.toMin(agenda.utcIsoToMvdHHMM(apt0.starts_at));
      const uDates = [...auto.parseDays(userText, todayStr).dates];
      const uTimes = auto.parseTimes(userText);
      const namesThisApt = uDates.includes(aptDate0) || uTimes.some((m) => m.options.includes(aptMin0));
      // "nos vemos el martes" about another appointment she already has is not a new day.
      const aboutOtherApt = upcoming.some(([, a]) => a.id !== apt0.id && uDates.includes(mvdDateOf(a.starts_at))
        && (uTimes.length === 0 || uTimes.some((m) => m.options.includes(auto.toMin(agenda.utcIsoToMvdHHMM(a.starts_at))))));
      const recent = [userText, ...earlierUserTexts.slice(-4)];
      const context = recent.some((t) => { const n = auto.norm(t); return RESCHEDULE_RE.test(n) || CANT_COME_RE.test(n) || CANCEL_INTENT_RE.test(n); });
      if ((uDates.length > 0 || uTimes.length > 0) && !namesThisApt && !aboutOtherApt) {
        // A new day and time, in the customer's words (the day may come from the single day the
        // assistant had just offered).
        const pDates = [...auto.parseDays(prevAssistantText, todayStr).dates];
        const date = uDates.length === 1 ? uDates[0] : (uDates.length === 0 && pDates.length === 1 ? pDates[0] : null);
        const duration = Math.round((new Date(apt0.ends_at) - new Date(apt0.starts_at)) / 60000);
        let time = null;
        if (date && uTimes.length === 1) {
          const opts = uTimes[0].options.map(auto.hhmm);
          time = opts.find((t) => agenda.checkSlot(business, date, t, duration, { nowMs, excludeAptId: apt0.id }).ok)
            || opts.find((t) => t >= '08:00') || opts[0];
        }
        if (date && time) {
          // Which appointment, and that it is a change, must come from the customer too:
          // otherwise the code asks "¿te paso tu turno del … al …?" before touching anything.
          const named = upcoming.length <= 1 || recent.some((t) => auto.parseDays(t, todayStr).dates.has(aptDate0)
            || auto.parseTimes(t).some((m) => m.options.includes(aptMin0)));
          moveFromCancel = { backed: named && context };
          audit(`tag=cancel result=read_as_move slot=${date}T${time} backed=${moveFromCancel.backed}`);
          events.push('cancel_read_as_move');
          action = { kind: 'move', aptCode: action.aptCode, date, time };
        } else if (context) {
          serverReply = `¿Para qué día y hora querés pasar tu turno del ${summary(apt0.starts_at)}?`;
          audit('tag=cancel result=asked_new_slot');
          events.push('cancel_read_as_move');
          action = null;
        } else {
          audit('tag=cancel result=ignored:no_intent');
          events.push('cancel_ignored');
          action = null;
          cancelTagIgnored = true;
        }
      } else if (!namesThisApt) {
        audit('tag=cancel result=ignored:no_intent');
        events.push('cancel_ignored');
        action = null;
        cancelTagIgnored = true;
      }
    }
  }

  if (action && (action.kind === 'book' || action.kind === 'move')) {
    const isMove = action.kind === 'move';
    const apt = isMove ? ownApt(action.aptCode) : null;
    const svc = isMove
      ? (apt ? (services.find((s) => s.id === apt.service_id) || { id: apt.service_id, name: apt.service_name || 'Turno', duration: Math.round((new Date(apt.ends_at) - new Date(apt.starts_at)) / 60000) }) : null)
      : (action.svcId ? services.find((s) => s.id === action.svcId) : svcOf(action.svcCode));

    if (isMove && !apt) {
      serverReply = upcoming.length ? '¿Cuál de tus turnos querés cambiar?' : 'No encuentro un turno tuyo para cambiar. Si querés, te doy uno nuevo.';
      audit(`tag=${action.kind} result=apt_not_found`);
    } else if (!svc) {
      serverReply = `¿Para qué servicio querés el turno? Tengo: ${services.map((s) => s.name).join(', ')}.`;
      audit(`tag=${action.kind} result=service_unknown`);
    } else if (isMove && tooLateToChange(apt)) {
      serverReply = tooLateToChange(apt);
      audit(`tag=move result=too_late`);
    } else if (!isMove && upcoming.some(([, a]) => a.starts_at === agenda.mvdToUtcIso(action.date, action.time))) {
      // The model pointed again at the appointment the customer already has (typically right
      // after they gave their name): nothing to book.
      const mine = upcoming.find(([, a]) => a.starts_at === agenda.mvdToUtcIso(action.date, action.time))[1];
      serverReply = nameMatch
        ? `Gracias, ${next.clientName}. Tu turno queda a tu nombre: ${mine.service_name ? mine.service_name + ', ' : ''}${summary(mine.starts_at)}.`
        : `Te esperamos: tu turno es ${mine.service_name ? mine.service_name + ', ' : ''}${summary(mine.starts_at)}.`;
      audit('tag=book result=already_has_it');
    } else {
      const check = agenda.checkSlot(business, action.date, action.time, svc.duration, { nowMs, excludeAptId: apt ? apt.id : null });
      if (!check.ok) {
        serverReply = unavailableReply(check.reason, svc.duration, action.date, apt ? apt.id : null);
        audit(`tag=${action.kind} result=rejected:${check.reason} slot=${action.date}T${action.time}`);
        events.push(`rejected:${check.reason}`);
      } else {
        // The code asked a yes/no question last time: only a clear yes, or a message that names
        // the day or the time again, counts as an answer.
        const vagueAfterQuestion = pc && !confirmedByCustomer
          && auto.parseTimes(userText).length === 0 && auto.parseDays(userText, todayStr).dates.size === 0;
        const grounded = confirmedByCustomer ? { ok: true }
          : vagueAfterQuestion ? { ok: false, why: 'no_clear_yes' }
          : auto.groundSlotChoice({
            date: action.date, time: action.time, userText, prevAssistantText, earlierUserTexts, todayStr,
            freeByDate: new Map(agenda.getAvailability(business, svc.duration, { nowMs, excludeAptId: apt ? apt.id : null })
              .map((d) => [d.date, new Set(d.times.map(auto.toMin))])),
          });
        const moveBacked = moveFromCancel ? moveFromCancel.backed
          : (!isMove || confirmedByCustomer || MOVE_INTENT_RE.test(auto.norm(userText))
            || MOVE_INTENT_RE.test(auto.norm(prevAssistantText)) || earlierUserTexts.slice(-3).some((t) => MOVE_INTENT_RE.test(auto.norm(t))));
        if (!grounded.ok || !moveBacked) {
          const verb = isMove ? `paso tu turno del ${summary(apt.starts_at)} al` : `${ctx.autoConfirm ? 'reservo' : 'anoto'} ${svc.name} el`;
          const q = askConfirm({ kind: action.kind, svcId: svc.id, aptCode: action.aptCode || null, date: action.date, time: action.time },
            `Para no equivocarme: ¿te ${verb} ${slotSummary(action.date, action.time)}? Respondeme sí, o decime otro día y hora.`);
          audit(`tag=${action.kind} result=ungrounded:${grounded.ok ? 'no_move_intent' : grounded.why} slot=${action.date}T${action.time}`);
          events.push(`ungrounded:${grounded.ok ? 'no_move_intent' : grounded.why}`);
          if (q) serverReply = q;
          else {
            // Still ambiguous → level 1: the owner decides.
            createPending({
              svc, slots: [slotSummary(action.date, action.time)],
              meta: { kind: isMove ? 'move' : 'slot', serviceId: svc.id ?? null, startsAt: check.startsAt, endsAt: check.endsAt, oldId: apt ? apt.id : null },
            });
            next.guardFails = 0;
            serverReply = 'Para no darte un horario equivocado, le pasé tu pedido al equipo. Te confirman por acá.';
            audit(`tag=${action.kind} result=pending_ambiguous`);
          }
        } else if (!ctx.autoConfirm) {
          createPending({
            svc, slots: [slotSummary(action.date, action.time)],
            meta: { kind: isMove ? 'move' : 'slot', serviceId: svc.id ?? null, startsAt: check.startsAt, endsAt: check.endsAt, oldId: apt ? apt.id : null },
          });
          next.guardFails = 0;
          serverReply = isMove
            ? `Le pasé al equipo tu pedido de cambio al ${slotSummary(action.date, action.time)}. Te confirman por acá. Hasta entonces tu turno sigue como estaba.`
            : `Le pasé tu pedido al equipo: ${svc.name}, ${slotSummary(action.date, action.time)}. Te confirman por acá.`;
          audit(`tag=${action.kind} result=pending slot=${action.date}T${action.time}`);
        } else {
          try {
            const created = isMove
              ? db.rescheduleAppointment({
                  oldId: apt.id, businessId: business.id, customerPhone, conversationId: conversation.id,
                  serviceId: apt.service_id ?? null, clientName: next.clientName ?? apt.client_name ?? null,
                  notes: apt.notes ?? null, startsAt: check.startsAt, endsAt: check.endsAt, confirmedBy: 'bot',
                })
              : db.createAppointment({
                  businessId: business.id, conversationId: conversation.id, serviceId: svc.id ?? null, customerPhone,
                  clientName: next.clientName ?? null, startsAt: check.startsAt, endsAt: check.endsAt, confirmedBy: 'bot',
                });
            next.guardFails = 0;
            serverReply = isMove
              ? `Listo, tu turno quedó cambiado:\n${svc.name}, ${summary(check.startsAt)}.`
              : `Listo, tu turno quedó confirmado:\n${svc.name}, ${summary(check.startsAt)}.\nSi no podés venir, avisanos por acá.`;
            if (!next.clientName) { serverReply += '\n¿A nombre de quién lo dejo?'; next.awaitingName = true; }
            audit(`tag=${action.kind} result=confirmed apt=${created.id} slot=${action.date}T${action.time}`);
            events.push(`${isMove ? 'moved' : 'confirmed'}:${created.id}`);
            db.recordOwnerAlert(business.id, conversation.id, 'booking_created');
            notifyOwnerOfAppointment({
              business, apt: created, waCredentials, customerPhone,
              kind: isMove ? 'moved' : 'confirmed', previous: isMove ? apt : null,
            });
          } catch (err) {
            if (err.message === 'SLOT_TAKEN' || err.message === 'SLOT_BLOCKED') {
              serverReply = unavailableReply('taken', svc.duration, action.date, apt ? apt.id : null);
              audit(`tag=${action.kind} result=slot_taken_at_write`);
              events.push('rejected:taken');
            } else {
              db.logError('agenda-book-error', { message: err.message, stack: err.stack || '' });
              db.setNeedsHuman(conversation.id, 1);
              serverReply = 'Hubo un problema al guardar tu turno. Alguien del equipo te va a escribir.';
              audit(`tag=${action.kind} result=error:${err.message}`);
            }
          }
        }
      }
    }
  } else if (action && action.kind === 'cancel') {
    const apt = ownApt(action.aptCode);
    if (!apt) {
      serverReply = upcoming.length ? '¿Cuál de tus turnos querés cancelar?' : 'No encuentro un turno tuyo para cancelar.';
      audit('tag=cancel result=apt_not_found');
    } else if (tooLateToChange(apt)) {
      serverReply = tooLateToChange(apt);
      audit('tag=cancel result=too_late');
    } else {
      const un = auto.norm(userText);
      const backed = confirmedByCustomer || CANCEL_INTENT_RE.test(un)
        || (auto.isAffirmative(userText) && /cancel/.test(auto.norm(prevAssistantText)));
      // With several appointments the customer must say which one (its day or its time).
      const aptDate = mvdDateOf(apt.starts_at), aptMin = auto.toMin(agenda.utcIsoToMvdHHMM(apt.starts_at));
      const named = upcoming.length <= 1 || confirmedByCustomer
        || auto.parseDays(userText, todayStr).dates.has(aptDate)
        || auto.parseTimes(userText).some((m) => m.options.includes(aptMin));
      if (!backed || !named) {
        next.pendingConfirm = { kind: 'cancel', aptCode: action.aptCode, at: nowMs };
        serverReply = `¿Querés cancelar tu turno del ${summary(apt.starts_at)}${apt.service_name ? ' (' + apt.service_name + ')' : ''}? Respondeme sí para cancelarlo.`;
        audit(`tag=cancel result=ungrounded:${backed ? 'which' : 'no_intent'}`);
        events.push('ungrounded:cancel');
      } else if (db.cancelAppointment(apt.id, 'client')) {
        serverReply = `Listo, cancelé tu turno del ${summary(apt.starts_at)}${apt.service_name ? ' (' + apt.service_name + ')' : ''}.`;
        audit(`tag=cancel result=cancelled apt=${apt.id}`);
        events.push(`cancelled:${apt.id}`);
        notifyOwnerOfAppointment({ business, apt, waCredentials, customerPhone, kind: 'cancelled' });
      } else {
        serverReply = 'Ese turno ya estaba cancelado.';
      }
    }
  }

  if (!action && serverReply === null) {
    const insists = OFFERED_REQUEST_RE.test(prevAssistantText)
      && (INSIST_RE.test(auto.norm(userText)) || farDates(userText, todayStr).length > 0);
    if (insists) {
      // The model did not register it: the code does, with what the customer asked before.
      const asked = [...earlierUserTexts.slice(-3), userText].filter((t) => auto.parseDays(t, todayStr).dates.size || auto.parseTimes(t).length).pop() || userText;
      action = { kind: 'request', svcCode: null, text: asked, fromCode: true };
    } else if (farDates(userText, todayStr).length
      && (FAR_DATE_ASK_RE.test(auto.norm(userText)) || serviceInTexts(services.length > 1 ? services : [], [userText]) || /\b(horarios?|turnos?)\b/.test(auto.norm(prevAssistantText)))) {
      const far = farDates(userText, todayStr)[0];
      const svcF = serviceInTexts(services, [userText, ...earlierUserTexts.slice(-3)]);
      const offer = svcF ? offerFor(svcF.duration) : anyOffer();
      serverReply = offer
        ? `Por ahora doy turnos hasta el ${ctx.maxDate}. Lo más cercano que tengo: ${offer}. ¿Te sirve alguno? Si preferís el ${agenda.formatDayLabel(far)}, decime y le paso el pedido al equipo para que te confirme.`
        : `Por ahora doy turnos hasta el ${ctx.maxDate} y no me quedan horarios libres. Si querés, le paso tu pedido para el ${agenda.formatDayLabel(far)} al equipo para que te confirme.`;
      audit(`tag=none result=out_of_window_offer date=${far}`);
      events.push('offer:out_of_window');
    }
  }

  if (action && action.kind === 'request') {
    const svc = svcOf(action.svcCode) || (services.length === 1 ? services[0] : null);
    // The model sometimes copies the tag format ("2026-12-05|17:00"): write it the way people read it.
    const wanted = ((action.text || '').replace(/(\d{4}-\d{2}-\d{2})\s*\|?\s*/g, (m, d) => `${agenda.formatDayLabel(d)} `).replace(/\s*\|\s*/g, ' ').trim().slice(0, 160))
      || userText.slice(0, 160);
    // A request for a moment that already passed is not a request.
    const rd = [...auto.parseDays(wanted, todayStr).dates];
    const rt = auto.parseTimes(wanted);
    const nowMin = auto.toMin(agenda.utcIsoToMvdHHMM(new Date(nowMs).toISOString()));
    const allPast = rd.length > 0 && rd.every((d) => d < todayStr || (d === todayStr && rt.length > 0 && rt.every((m) => Math.max(...m.options) <= nowMin)));
    if (allPast) {
      const offer = anyOffer();
      serverReply = offer ? `Ese horario ya pasó. Lo más cercano que tengo: ${offer}. ¿Te sirve alguno?` : 'Ese horario ya pasó.';
      audit('tag=request result=rejected:past');
      events.push('rejected:past');
    } else if (ctx.pendingRequestText) {
      serverReply = 'Tu pedido ya lo tiene el equipo. Te confirman por acá apenas puedan.';
      audit('tag=request result=already_pending');
    } else {
      const svcR = svc || serviceInTexts(services, [wanted, userText, ...earlierUserTexts.slice(-3)]);
      createPending({ svc: svcR, slots: [wanted], meta: requestMeta(business, svcR, wanted, todayStr) });
      next.guardFails = 0;
      serverReply = 'Le pasé tu pedido al equipo. Te confirman por acá apenas puedan.';
      audit(`tag=request result=pending${action.fromCode ? ' by=code' : ''}`);
    }
  }

  // ── No action taken by the code: the model's own text must not confirm anything nor offer
  //    times the code did not calculate.
  // The customer named one exact slot that IS free and the model said it is not: the code answers.
  if (serverReply === null && !action) {
    const svcNamed = serviceInTexts(services, [userText, ...earlierUserTexts.slice(-3)]);
    const facts = svcNamed ? slotFacts(business, [svcNamed], userText, nowMs, todayStr).filter((f) => f.results[0].ok) : [];
    const saysNo = /\bno (lo |la |los )?(tengo|tenemos|hay|queda|esta|estan|es posible|puedo)\b|\bocupad|\bno disponible/.test(auto.norm(visible));
    if (facts.length === 1 && saysNo && !upcoming.some(([, a]) => a.starts_at === agenda.mvdToUtcIso(facts[0].date, facts[0].time))) {
      const f = facts[0];
      next.pendingConfirm = { kind: 'book', svcId: svcNamed.id, aptCode: null, date: f.date, time: f.time, at: nowMs };
      serverReply = `Sí, tengo lugar para ${svcNamed.name} el ${slotSummary(f.date, f.time)}. ¿Te lo ${ctx.autoConfirm ? 'reservo' : 'anoto'}?`;
      db.logError('agenda-guard', { message: `rule=said_no_but_free biz=${business.id} conv=${conversation.id} slot=${f.date}T${f.time}`, stack: '' });
      events.push('guard:said_no_but_free');
    }
  }

  let out = serverReply !== null ? serverReply : visible;
  if (serverReply === null && cancelTagIgnored) {
    // Nothing was cancelled, so no sentence about cancelling goes out.
    const kept = auto.dropClaims(out).split(/(?<=[.!?\n])/).filter((sn) => !/cancel|anul/.test(auto.norm(sn))).join('')
      .replace(/\n{3,}/g, '\n\n').trim();
    out = kept.replace(/[^\p{L}]/gu, '').length >= 4 ? kept : '¿En qué te puedo ayudar? 😊';
  } else if (serverReply === null) {
    // The model corrected itself inside the message ("…dejame revisar, el último es 18:30"):
    // only its final answer goes out.
    const rethink = auto.dropThinkingAloud(out);
    if (rethink.changed) {
      db.logError('agenda-guard', { message: `rule=thinking_aloud biz=${business.id} conv=${conversation.id} chars=${out.length}->${rethink.text.length}`, stack: '' });
      events.push('guard:thinking_aloud');
      out = rethink.text;
    }
    const aptTimes = upcoming.map(([, a]) => agenda.utcIsoToMvdHHMM(a.starts_at));
    const describesOwnApt = aptTimes.some((t) => out.includes(t));
    if (auto.claimsBooking(out) && !describesOwnApt && !turnIsAboutBooking()) {
      // The customer only said "Holiii" (or thanks, or anything that is not about an appointment)
      // and the model wrote that something is booked. "Todavía no te reservé nada…" plus a list
      // of times would be out of place: the false sentence is dropped and the rest goes out.
      const kept = auto.dropClaims(out);
      db.logError('agenda-guard', { message: `rule=claim_dropped biz=${business.id} conv=${conversation.id} chars=${out.length}->${kept.length}`, stack: '' });
      events.push('guard:claim_dropped');
      out = kept.replace(/[^\p{L}]/gu, '').length >= 4 ? kept : '¿En qué te puedo ayudar? 😊';
    } else if (auto.claimsBooking(out) && !describesOwnApt) {
      const offer = anyOffer();
      db.logError('agenda-guard', { message: `rule=claim biz=${business.id} conv=${conversation.id} chars=${out.length}`, stack: '' });
      events.push('guard:claim');
      out = offer
        ? `Todavía no te reservé nada. Decime qué día y hora te queda bien y lo dejo listo. Tengo: ${offer}.`
        : 'Todavía no te reservé nada: no me quedan horarios libres en los próximos días. Le aviso al equipo para que te escriba.';
    } else {
      const allowed = auto.allowedMinutes({
        userTexts: [userText, ...earlierUserTexts.slice(-4), ...businessTexts],
        appointmentTimes: aptTimes,
        hoursText: businessTexts.join('\n'),
      });
      const bad = auto.findUnofferedTimes(out, { days, allowed, todayStr });
      // A day offered with no time next to it ("tengo lugar el jueves 31 y el viernes 1") must
      // have room too: not a closed day, a full day or one beyond the calendar.
      const badDays = bad.length ? [] : auto.findUnofferedDays(out, {
        days, todayStr, allowedDates: new Set(upcoming.map(([, a]) => mvdDateOf(a.starts_at))),
      });
      if (bad.length) {
        const offer = anyOffer();
        db.logError('agenda-guard', { message: `rule=unoffered_time biz=${business.id} conv=${conversation.id} times=[${bad.map((b) => b.raw).join(',')}]`, stack: '' });
        events.push('guard:unoffered_time');
        out = offer ? `Los horarios que tengo libres: ${offer}. ¿Cuál te queda mejor?`
          : 'No me quedan horarios libres en los próximos días. Le aviso al equipo para que te escriba.';
      } else if (badDays.length) {
        // Prefer the days of the reply that do have room.
        const good = new Set([...auto.parseDays(out, todayStr).dates].filter((d) => days.some((x) => x.date === d && x.times.length > 0)));
        const offer = auto.renderOffer(days, { part, dates: good });
        db.logError('agenda-guard', { message: `rule=unoffered_day biz=${business.id} conv=${conversation.id} days=[${badDays.map((b) => b.date).join(',')}]`, stack: '' });
        events.push('guard:unoffered_day');
        out = offer ? `Los horarios que tengo libres: ${offer}. ¿Cuál te queda mejor?`
          : 'No me quedan horarios libres en los próximos días. Le aviso al equipo para que te escriba.';
      }
    }
  }

  // byCode: the text was written here (not the model's). Markers the model put in its own text
  // (e.g. [DATO_PENDIENTE]) no longer apply to it.
  return { reply: out, state: next, events, byCode: out !== visible };
}

/**
 * Tells the owner about an appointment the assistant confirmed, moved or cancelled on its own.
 * WhatsApp first; e-mail if WhatsApp cannot go out. Fire and forget: never blocks the reply.
 * The links open the agenda on that appointment with the cancel / move action ready.
 */
function notifyOwnerOfAppointment({ business, apt, waCredentials, customerPhone, kind, previous = null }) {
  (async () => {
    const owner = db.getUserByBusinessId(business.id);
    const ownerPhone = owner?.phone ? db.normalizeContactPhone(owner.phone) : null;
    const who = `${apt.client_name || 'Cliente'} (${customerPhone})`;
    const svc = apt.service_name ? `${apt.service_name}, ` : '';
    const base = `${appUrl()}/agenda.html?turno=${apt.id}`;
    const actions = `Cancelarlo: ${base}&accion=cancelar\nMoverlo: ${base}&accion=mover`;
    const msg = kind === 'cancelled'
      ? `📅 Turno cancelado por el cliente\n${who}\n${svc}${summary(apt.starts_at)}\nEse horario volvió a quedar libre.`
      : kind === 'moved'
        ? `📅 El cliente cambió su turno (lo confirmó el asistente)\n${who}\n${svc}${summary(apt.starts_at)}${previous ? `\nAntes: ${summary(previous.starts_at)}` : ''}\n\n${actions}`
        : `📅 Turno confirmado por el asistente\n${who}\n${svc}${summary(apt.starts_at)}\n\n${actions}`;
    const viaEmail = () => {
      if (!owner?.email || kind === 'cancelled') return Promise.resolve(false);
      return sendAgendaNewAppointmentEmail({
        to: owner.email, businessName: business.name, clientName: who,
        serviceName: apt.service_name || null, summary: summary(apt.starts_at), panelUrl: base,
      }).then(() => true);
    };
    try {
      if (!ownerPhone || !waCredentials) throw new Error('no owner phone or WhatsApp credentials');
      await sendWhatsAppMessage(ownerPhone, msg, waCredentials, { bypassPause: true });
      if (kind !== 'cancelled') db.updateAppointmentNotification(apt.id, { ownerNotifiedAt: new Date().toISOString(), waNotifyStatus: 'ok' });
    } catch (err) {
      db.logError('agenda-notify-owner', { message: `apt=${apt.id} kind=${kind}: ${err.message}`, stack: '' });
      try {
        const sent = await viaEmail();
        if (sent) db.updateAppointmentNotification(apt.id, { ownerNotifiedAt: new Date().toISOString() });
        else if (kind !== 'cancelled') db.logError('agenda-notify-owner', { message: `apt=${apt.id} biz=${business.id}: owner not notified (no WhatsApp, no e-mail)`, stack: '' });
      } catch (mailErr) {
        db.logError('agenda-notify-owner-email', { message: mailErr.message, stack: '' });
      }
    }
  })();
}

module.exports = { modeFor, autoConfirmOn, buildContext, handleReply, notifyOwnerOfAppointment, computeAvailability, summary, STRIP_RE, isTeamOnlyRequest, refersToOwnAppointment, OWN_APT_REPLY, TEAM_ONLY_REPLY, TEAM_ONLY_FOLLOWUPS, teamOnlyReplyFor };
