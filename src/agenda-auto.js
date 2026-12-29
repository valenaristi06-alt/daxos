'use strict';

/**
 * Agenda level 2 — the assistant confirms appointments on its own.
 *
 * Everything here is deterministic (no model call) and has no database access: it reads what the
 * customer and the assistant wrote and decides whether a booking the model asked for is backed
 * by the conversation, and whether the times the model wrote are times the code calculated.
 *
 * The rule of the feature: the model never decides that a slot exists. It can only point at a
 * slot (date + time); the code validates it (agenda.checkSlot) and checks here that the customer
 * really asked for that day and that time. If anything does not match, nothing is confirmed.
 */

const { addDays, getMvdDow, formatDayLabel } = require('./agenda');

function norm(s) {
  return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

const WORD_HOURS = {
  una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12,
};
const WORD_ALT = Object.keys(WORD_HOURS).join('|');
const MONTH_ALT = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
// Two numbers that are not a time: two days ("el 15 y 20"), a street corner ("calle 9 y 15"),
// an amount ("10 y 15 años").
const NOT_A_TIME_BEFORE = /\b(el|los|dia|dias|del|calle|calles|ruta|km|avenida|av|esquina|esq|entre|casi|numero|nro|tel|telefono|cel|celular)\.?\s*$/;
const NOT_A_TIME_AFTER = new RegExp(`^\\s*((de\\s+)?(${MONTH_ALT})|anos?|meses|dias|personas|pesos|usd|dolares|cuotas|minutos|min|kilos|kg|%)\\b`);
const WEEKDAYS = { domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6 };

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// ── Times ──────────────────────────────────────────────────────────────────────

/**
 * Clock times mentioned in a text. Each mention is a set of possible readings in minutes of the
 * day: "a las 3" can be 03:00 or 15:00, "15:30" is only 15:30, "3 de la tarde" is only 15:00.
 * @returns [{ raw, index, options: number[] }]
 */
function parseTimes(text) {
  const t = norm(text);
  const out = [];
  const taken = [];
  const free = (i, len) => !taken.some(([a, b]) => i < b && i + len > a);
  const add = (m, h, min, marker) => {
    if (!free(m.index, m[0].length)) return;
    h = Number(h); min = Number(min || 0);
    if (!(h >= 0 && h <= 24) || !(min >= 0 && min <= 59)) return;
    const options = new Set();
    if (marker === 'pm') options.add(((h % 12) + 12) * 60 + min);
    else if (marker === 'am') options.add((h % 12) * 60 + min);
    else {
      options.add((h % 24) * 60 + min);
      if (h >= 1 && h <= 11) options.add((h + 12) * 60 + min); // "a las 3" → 15:00 too
    }
    taken.push([m.index, m.index + m[0].length]);
    out.push({ raw: m[0].trim(), index: m.index, options: [...options] });
  };
  const markerOf = (s) => {
    if (!s) return null;
    if (/pm|p\.m|tarde|noche/.test(s)) return 'pm';
    if (/am|a\.m|manana|madrugada/.test(s)) return 'am';
    return null;
  };
  const each = (re, fn) => { let m; re.lastIndex = 0; while ((m = re.exec(t)) !== null) { if (m[0] === '') { re.lastIndex++; continue; } fn(m); } };
  const TAIL = '(?:\\s*(?:hs|hrs|h|horas))?\\s*(pm|p\\.m\\.?|am|a\\.m\\.?|de la tarde|de la noche|de la manana|de la madrugada)?';
  const FRACTION = (s) => (/media/.test(s || '') ? 30 : /menos cuarto/.test(s || '') ? -15 : /cuarto/.test(s || '') ? 15 : 0);
  const withFraction = (m, h, frac, marker) => {
    const f = FRACTION(frac);
    if (f < 0) add(m, Number(h) - 1, 45, marker); else add(m, h, f, marker);
  };

  // 10:30 · 10.30 hs · 10:30 pm (not dates like 02/12, not amounts like 1.500)
  each(new RegExp(`(?<![\\d/.,$])([01]?\\d|2[0-3])[:.]([0-5]\\d)(?![\\d/])${TAIL}`, 'g'), (m) => add(m, m[1], m[2], markerOf(m[3])));
  // mediodía
  each(/\b(?:al |el )?mediodia\b/g, (m) => add(m, 12, 0, 'am12'));
  // "10y45" · "10 y 45" · "a las 18y30" (before "a las 10", so the minutes are not lost): minutes in steps of 5. Not two days: "el 15 y 20", "15 y 20 de enero".
  each(new RegExp(`(?<![\\d/.,$:])([01]?\\d|2[0-3])\\s*y\\s*([0-5][05])(?![\\d/:.,])${TAIL}`, 'g'), (m) => {
    const before = t.slice(Math.max(0, m.index - 14), m.index);
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 16);
    if (NOT_A_TIME_BEFORE.test(before) || NOT_A_TIME_AFTER.test(after)) return;
    add(m, m[1], m[2], markerOf(m[3]));
  });
  // "a las 10 y media" · "las 3 de la tarde" · "a la 1"
  // (a full stop or comma right after the hour is fine: "el miércoles a las 10." — only "10.30" / "10,5" is not)
  each(new RegExp(`\\b(?:a\\s+)?las?\\s+(\\d{1,2})(?![\\d/:]|[.,]\\d)(\\s+y\\s+media|\\s+y\\s+cuarto|\\s+menos\\s+cuarto)?${TAIL}`, 'g'),
    (m) => withFraction(m, m[1], m[2], markerOf(m[3])));
  each(new RegExp(`\\b(?:a\\s+)?las?\\s+(${WORD_ALT})\\b(\\s+y\\s+media|\\s+y\\s+cuarto|\\s+menos\\s+cuarto)?${TAIL}`, 'g'),
    (m) => withFraction(m, WORD_HOURS[m[1]], m[2], markerOf(m[3])));
  // "10 y media" · "diez y media"
  each(new RegExp(`(?<![\\d/.,$])(\\d{1,2})\\s+y\\s+(media|cuarto)\\b${TAIL}`, 'g'), (m) => withFraction(m, m[1], m[2], markerOf(m[3])));
  each(new RegExp(`\\b(${WORD_ALT})\\s+y\\s+(media|cuarto)\\b${TAIL}`, 'g'), (m) => withFraction(m, WORD_HOURS[m[1]], m[2], markerOf(m[3])));
  // "15 30" · "bien 10 45" (hour, space, minutes in steps of 5), never inside a run of numbers (a phone).
  each(new RegExp(`(?<![\\d/.,$:]|\\d\\s)(1\\d|2[0-3]|0?[7-9])\\s([0-5][05])(?![\\d/:.,]|\\s\\d)${TAIL}`, 'g'), (m) => {
    const before = t.slice(Math.max(0, m.index - 14), m.index);
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 16);
    if (NOT_A_TIME_BEFORE.test(before) || NOT_A_TIME_AFTER.test(after)) return;
    add(m, m[1], m[2], markerOf(m[3]));
  });
  // "10hs" · "10 hs" · "15 horas" · "10 am" · "3 de la tarde"
  each(/(?<![\d/.,$:])(\d{1,2})\s*(hs|hrs|h|horas)\b\s*(pm|am|de la tarde|de la noche|de la manana)?/g, (m) => add(m, m[1], 0, markerOf(m[3])));
  each(/(?<![\d/.,$:])(\d{1,2})\s*(pm|p\.m\.?|am|a\.m\.?|de la tarde|de la noche|de la manana|de la madrugada)(?![a-z])/g, (m) => add(m, m[1], 0, markerOf(m[2])));
  each(new RegExp(`\\b(${WORD_ALT})\\s+(de la tarde|de la noche|de la manana)`, 'g'), (m) => add(m, WORD_HOURS[m[1]], 0, markerOf(m[2])));
  // The whole message is just an hour: "10", "10?", "las 10"
  each(/^\s*(\d{1,2})\s*[?.!]*\s*$/g, (m) => add(m, m[1], 0, null));

  // "mediodía" was stored with a private marker → exactly 12:00.
  for (const o of out) if (/mediodia/.test(o.raw)) o.options = [720];
  return out.sort((a, b) => a.index - b.index);
}

// ── Days ───────────────────────────────────────────────────────────────────────

/**
 * Calendar days mentioned in a text, resolved from `todayStr` (YYYY-MM-DD, Montevideo).
 * "mañana" counts as tomorrow only when it is not "a la mañana" / "de mañana" (the morning).
 * Weekdays resolve to their next occurrence (today included).
 * @returns {{ dates: Set<string>, mentions: [{ raw, index, date }] }}
 */
function parseDays(text, todayStr) {
  let t = norm(text);
  const mentions = [];
  const add = (raw, index, date) => { if (date) mentions.push({ raw, index, date }); };
  const each = (re, fn) => { let m; re.lastIndex = 0; while ((m = re.exec(t)) !== null) { if (m[0] === '') { re.lastIndex++; continue; } fn(m); } };
  const blank = (m) => { t = t.slice(0, m.index) + ' '.repeat(m[0].length) + t.slice(m.index + m[0].length); };

  each(/\bpasado\s+manana\b/g, (m) => { add(m[0], m.index, addDays(todayStr, 2)); blank(m); });
  // the morning, not tomorrow
  each(/\b(?:a|de|por|en|toda)\s+la\s+manana\b|\bde\s+manana\b|\bmanana\s+temprano\b(?=\s*$)/g, (m) => { if (!/manana temprano/.test(m[0])) blank(m); });
  each(/\bmanana\b/g, (m) => add(m[0], m.index, addDays(todayStr, 1)));
  each(/\bhoy\b/g, (m) => add(m[0], m.index, todayStr));
  const todayDow = getMvdDow(todayStr);
  each(/\b(domingo|lunes|martes|miercoles|jueves|viernes|sabado)s?\b/g, (m) => {
    const diff = (WEEKDAYS[m[1]] - todayDow + 7) % 7;
    add(m[0], m.index, addDays(todayStr, diff));
  });
  const [ty, tm] = todayStr.split('-').map(Number);
  const dateFor = (d, mo) => {
    if (!(d >= 1 && d <= 31) || !(mo >= 1 && mo <= 12)) return null;
    let y = ty;
    if (mo < tm - 1) y += 1; // "05/01" said in December is next year
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  each(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/g, (m) => add(m[0], m.index, dateFor(Number(m[1]), Number(m[2]))));
  const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  each(new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${MONTHS.join('|')}|setiembre)\\b`, 'g'), (m) => {
    const mo = m[2] === 'setiembre' ? 9 : MONTHS.indexOf(m[2]) + 1;
    add(m[0], m.index, dateFor(Number(m[1]), mo));
  });
  // "el 3", "el día 3": day of the month, the next one from today
  each(/\b(?:el|dia)\s+(\d{1,2})\b(?!\s*(?:[:./]\d|hs|h\b|horas|y\s+media|y\s+cuarto|de\s+la|pm|am|de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)))/g, (m) => {
    const d = Number(m[1]);
    for (let i = 0; i < 31; i++) {
      const cand = addDays(todayStr, i);
      if (Number(cand.slice(8)) === d) { add(m[0], m.index, cand); break; }
    }
  });
  return { dates: new Set(mentions.map((x) => x.date)), mentions: mentions.sort((a, b) => a.index - b.index) };
}

// ── Is the booking the model asked for backed by the conversation? ──────────────

const ORDINAL_RE = /\b(primer[oa]?|segund[oa]|tercer[oa]?|ultim[oa]|mas temprano|mas tarde|el de la manana|el de la tarde)\b/;

/**
 * The model asked to book `date` at `time`. Before the code confirms anything, the customer's
 * own words must point at that same slot:
 *   - time: the customer's message names that time, or — if the customer named no time — the
 *     assistant's previous message offered it (and it was the only one offered, or the customer
 *     picked with an ordinal or with the day).
 *   - day: the customer's message names that day, or — if it names none — the day appears in the
 *     recent conversation (previous assistant message or earlier customer messages).
 * @param {object} p
 * @param {string} p.date 'YYYY-MM-DD'   @param {string} p.time 'HH:MM'
 * @param {string} p.userText            current customer message
 * @param {string} p.prevAssistantText   last assistant message (may be '')
 * @param {string[]} p.earlierUserTexts  customer messages before the current one (most recent last)
 * @param {string} p.todayStr
 * @param {Map<string, Set<number>>} [p.freeByDate]  free minutes per day for this service; when
 *   given, only times the customer could really take count as "several options"
 * @returns {{ ok: true } | { ok: false, why }}
 *   why: 'time_mismatch' | 'time_missing' | 'several_options' | 'day_mismatch' | 'day_missing'
 */
function groundSlotChoice({ date, time, userText, prevAssistantText = '', earlierUserTexts = [], todayStr, freeByDate = null }) {
  const want = toMin(time);
  const userTimes = parseTimes(userText);
  const userDays = parseDays(userText, todayStr);
  const prevTimes = parseTimes(prevAssistantText);
  const prevDays = parseDays(prevAssistantText, todayStr);
  const earlier = earlierUserTexts.slice(-4);

  // ── time
  if (userTimes.length > 0) {
    if (!userTimes.some((m) => m.options.includes(want))) return { ok: false, why: 'time_mismatch' };
  } else {
    const offered = new Set(prevTimes.flatMap((m) => m.options.length === 1 ? m.options : m.options.filter((o) => o === want)));
    if (!offered.has(want)) {
      // Not offered just now: the customer may have named the time a few messages ago.
      const earlierHas = earlier.some((tx) => parseTimes(tx).some((m) => m.options.includes(want)));
      if (!earlierHas) return { ok: false, why: 'time_missing' };
    } else {
      // How many different times did the assistant really put on the table? With the free list
      // at hand (freeByDate), a time it only mentioned as NOT available ("el de las 12:30 no lo
      // tengo, el siguiente es 12:45") is not an option, and the same time written twice is one.
      const distinct = new Set();
      if (freeByDate) {
        for (const sl of slotsMentioned(prevAssistantText, todayStr)) {
          const free = freeByDate.get(sl.date || date);
          const opts = free ? sl.options.filter((o) => free.has(o)) : [];
          if (!opts.length) continue;
          distinct.add(opts.includes(want) && (sl.date || date) === date ? `${date}|${want}` : `${sl.date || date}|${opts.join('|')}`);
        }
      } else {
        for (const m of prevTimes) distinct.add(m.options.join('|'));
      }
      if (distinct.size > 1) {
        // Several times were offered and the customer named none: they must have picked some
        // other way — by day (only one offered slot that day) or with an ordinal.
        const pickedByDay = userDays.dates.has(date) && timesOfferedOn(prevAssistantText, date, todayStr).length === 1;
        if (!pickedByDay && !ORDINAL_RE.test(norm(userText))) return { ok: false, why: 'several_options' };
      }
    }
  }

  // ── day
  if (userDays.dates.size > 0) {
    if (!userDays.dates.has(date)) return { ok: false, why: 'day_mismatch' };
  } else {
    const inPrev = prevDays.dates.has(date);
    const inEarlier = earlier.some((tx) => parseDays(tx, todayStr).dates.has(date));
    if (!inPrev && !inEarlier) return { ok: false, why: 'day_missing' };
    // The previous message talked about several days and the customer picked none of them.
    if (inPrev && prevDays.dates.size > 1 && userTimes.length === 0 && !ORDINAL_RE.test(norm(userText))) {
      return { ok: false, why: 'several_options' };
    }
    if (inPrev && prevDays.dates.size > 1 && userTimes.length > 0) {
      // "a las 10" after an offer with two days: fine only if that time was offered on one day only.
      const daysWithTime = [...prevDays.dates].filter((d) => timesOfferedOn(prevAssistantText, d, todayStr).includes(want));
      if (daysWithTime.length > 1) return { ok: false, why: 'several_options' };
      if (daysWithTime.length === 1 && daysWithTime[0] !== date) return { ok: false, why: 'day_mismatch' };
    }
  }
  return { ok: true };
}

// Every time a text mentions, with the day it belongs to (same rule as timesOfferedOn; date is
// null when the text names no day before it).
function slotsMentioned(text, todayStr) {
  const out = [];
  let lastDate = null;
  for (const line of String(text || '').split(/\n+/)) {
    const days = parseDays(line, todayStr).mentions;
    for (const tm of parseTimes(line)) {
      const before = days.filter((d) => d.index <= tm.index);
      const d = before.length ? before[before.length - 1].date : (days.length ? days[0].date : lastDate);
      out.push({ date: d, options: tm.options, raw: tm.raw });
    }
    if (days.length) lastDate = days[days.length - 1].date;
  }
  return out;
}

// Times (minutes) a text attaches to one day: each time belongs to the closest day mention
// before it in the same line; if the line has none, to the last day mentioned before.
function timesOfferedOn(text, date, todayStr) {
  const out = [];
  let lastDate = null;
  for (const line of String(text || '').split(/\n+/)) {
    const days = parseDays(line, todayStr).mentions;
    for (const tm of parseTimes(line)) {
      const before = days.filter((d) => d.index <= tm.index);
      const d = before.length ? before[before.length - 1].date : (days.length ? days[0].date : lastDate);
      if (d === date) out.push(...tm.options);
    }
    if (days.length) lastDate = days[days.length - 1].date;
  }
  return out;
}

// ── The assistant only offers times the code calculated ─────────────────────────

/**
 * Times written in the assistant's reply that the code did not calculate.
 * A time is fine when it is free (on the day named in the same line, or on any day when the line
 * names none), or when it is not an offer at all: it repeats what the customer wrote, one of the
 * customer's own appointments, or the opening hours.
 * @param {string} reply
 * @param {object} p
 * @param {Array<{date, times: string[]}>} p.days   merged availability (all durations)
 * @param {Set<number>} p.allowed                   minutes that are always fine to mention
 * @param {string} p.todayStr
 * @returns [{ raw, line }]
 */
function findUnofferedTimes(reply, { days, allowed = new Set(), todayStr }) {
  const byDate = new Map(days.map((d) => [d.date, new Set(d.times.map(toMin))]));
  const anyDay = new Set(days.flatMap((d) => d.times.map(toMin)));
  const bad = [];
  let lastDates = null;
  for (const line of String(reply || '').split(/\n+/)) {
    const dayMentions = parseDays(line, todayStr).mentions;
    for (const tm of parseTimes(line)) {
      if (tm.options.some((o) => allowed.has(o))) continue;
      const before = dayMentions.filter((d) => d.index <= tm.index);
      const dates = before.length ? [before[before.length - 1].date]
        : dayMentions.length ? [dayMentions[0].date]
        : lastDates;
      const ok = dates
        ? dates.some((d) => byDate.has(d) && tm.options.some((o) => byDate.get(d).has(o)))
        : tm.options.some((o) => anyDay.has(o));
      if (!ok) bad.push({ raw: tm.raw, line: line.trim() });
    }
    if (dayMentions.length) lastDates = [dayMentions[dayMentions.length - 1].date];
  }
  return bad;
}

// Minutes the assistant may always mention: what the customer wrote, the customer's own
// appointments and the loaded opening hours.
function allowedMinutes({ userTexts = [], appointmentTimes = [], hoursText = '' }) {
  const out = new Set();
  for (const tx of userTexts) for (const m of parseTimes(tx)) m.options.forEach((o) => out.add(o));
  for (const t of appointmentTimes) out.add(toMin(t));
  for (const m of parseTimes(hoursText)) m.options.forEach((o) => out.add(o));
  // Opening hours are also written as ranges without "a las": "09:00–18:00", "9 a 18".
  const rangeRe = /\b(\d{1,2})(?::(\d{2}))?\s*(?:a|-|–|—|hasta)\s*(\d{1,2})(?::(\d{2}))?\b/g;
  let m; const h = norm(hoursText);
  while ((m = rangeRe.exec(h)) !== null) {
    for (const [hh, mm] of [[m[1], m[2]], [m[3], m[4]]]) {
      const n = Number(hh) * 60 + Number(mm || 0);
      if (Number(hh) <= 24) out.add(n);
    }
  }
  return out;
}

// ── Texts the code writes ───────────────────────────────────────────────────────

const PARTS = {
  manana: (min) => min < 12 * 60,
  tarde: (min) => min >= 12 * 60 && min < 20 * 60,
  noche: (min) => min >= 19 * 60,
};
// Part of the day the customer asked for, if any ("a la tarde", "de mañana", "a la noche").
function partOfDay(text) {
  const t = norm(text);
  if (/\b(a|de|por|en)\s+la\s+tarde\b|\btardecita\b|\bdespues del mediodia\b/.test(t)) return 'tarde';
  if (/\b(a|de|por|en)\s+la\s+manana\b|\bde\s+manana\b|\btemprano\b/.test(t)) return 'manana';
  if (/\b(a|de|por|en)\s+la\s+noche\b/.test(t)) return 'noche';
  return null;
}

/**
 * A short, concrete offer written by the code: up to `max` free times, at most 2 per day,
 * honouring the part of the day and the days the customer named when there is room there.
 * @returns {string|null} "Mar 02/12 a las 10:00 o 11:30, o Mié 03/12 a las 09:00" (null = nothing free)
 */
function renderOffer(days, { part = null, dates = null, max = 4, perDay = 2 } = {}) {
  const pick = (filterDates, filterPart) => {
    const picked = [];
    for (const d of days) {
      if (filterDates && !filterDates.has(d.date)) continue;
      const times = d.times.filter((t) => !filterPart || PARTS[filterPart](toMin(t))).slice(0, perDay);
      if (times.length) picked.push({ label: d.label, times });
      if (picked.reduce((n, p) => n + p.times.length, 0) >= max) break;
    }
    return picked;
  };
  const wantDates = dates && dates.size ? dates : null;
  const picked = [pick(wantDates, part), pick(null, part), pick(wantDates, null), pick(null, null)].find((p) => p.length) || [];
  if (!picked.length) return null;
  return picked.map((p) => `${p.label} a las ${p.times.join(' o ')}`).join(', o ');
}

// "sí", "dale", "ok confirmo"… and nothing that changes the plan.
function isAffirmative(text) {
  const t = norm(text).replace(/[!.,¡¿?]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 40) return false;
  if (/\b(no|pero|mejor|otro|otra|cambi|cancel|despues|antes|mas tarde|mas temprano)\b/.test(t)) return false;
  return /^(si+|sip|see+|dale|ok+|okay|oki|bueno|listo|perfecto|genial|confirmo|confirmado|de una|joya|barbaro|buenisimo|esta bien|bien|ese|esa|correcto|exacto|va|vamos|claro)( (si+|dale|ok|gracias|por favor|porfa|ese|esa|confirmo|confirmado|perfecto|genial|esta bien|bien|reservame|reservalo|agendame|agendalo|anotame|me sirve|me queda bien|de una))*$/.test(t);
}

// Answer to the code's own "¿te anoto …? Respondeme sí": a clear yes followed by words that do
// not change the plan — "sí, para Atlántida", "si confirmo esa hora gracias", "sii me queda bien".
// Never a yes: a "no", "pero", "mejor", "otro", "sería…", or a question. The caller checks that
// any day or time in the message is the one that was asked about.
const YES_START_RE = /^(si+|sip|see+|dale|ok+|okay|oki|listo|perfecto|genial|confirmo|confirmado|confirmada|de una|joya|barbaro|buenisimo|esta bien|correcto|exacto|claro)\b/;
const CHANGES_PLAN_RE = /\b(no|pero|mejor|otro|otra|otros|otras|cambi\w*|cancel\w*|despues|antes|mas tarde|mas temprano|en vez|prefiero|preferiria|seria|sino|salvo|excepto|aunque|tampoco|ningun\w*)\b/;
// "si puedo te aviso", "si llego paso": a condition, not a yes (unless written "sí" or "si,").
const CONDITIONAL_SI_RE = /^si (puedo|puede|pueden|podes|podemos|pudiera|llego|llegamos|tengo|tenes|tiene|tienen|hay|es|fuera|fuese|se|queres|quieren|quiere|quiero|consigo|salgo|termino|logro|estoy|estan|voy|vas|va|vamos|van|necesito|hace|hacen|llueve|sale|ya|acaso|algun\w*|llegara|me (dan|dejan|da|deja|avisan|confirman|sale|surge|desocupo|libero)|te (parece|sirve)|esta (libre|disponible|ocupad\w*))\b/;
function isYesWithExtra(text) {
  if (isAffirmative(text)) return true;
  const raw = String(text || '');
  if (/[?¿]/.test(raw)) return false;
  const t = norm(raw).replace(/[!.,¡:;()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 120) return false;
  if (CHANGES_PLAN_RE.test(t)) return false;
  const clearSi = /^\s*[¡!]*\s*(s[íÍ]|s[iI]{2,}|s[iI]\s*[,.!])/.test(raw);
  if (!clearSi && CONDITIONAL_SI_RE.test(t)) return false;
  return YES_START_RE.test(t);
}

// ── The assistant's text is the final answer, not its notes ─────────────────────

// "…a las 18:00 no me queda libre, el último es a las 18:00... dejame revisar, el último
// disponible es a las 18:30." The model corrected itself inside the message. Only what comes
// after the correction is its answer, so only that is kept. Applies when both halves talk about
// times; "dejame revisar con el equipo y te aviso" is left alone.
const RETHINK_RE = /(?:\.{2,}|…|[,;.!])\s*(?:(?:a ver|esper[aá](?:me)?|perd[oó]n)[,.…\s]*)?(?:(?:d[eé]jame|perm[ií]t[ií]me|dej[aá])\s+(?:que\s+)?(?:lo\s+|me\s+)?(?:revis\w+|ver\b|veo|chequ\w+|fij\w+|confirm\w+|mir\w+)(?:\s+bien)?|mejor dicho|me equivoqu[eé]|me confund[ií]|quise decir|me corrijo|corrijo)\s*[,.:;…]*\s*/i;
function dropThinkingAloud(text) {
  const src = String(text || '');
  const m = RETHINK_RE.exec(src);
  if (!m) return { text: src, changed: false };
  const before = src.slice(0, m.index);
  const after = src.slice(m.index + m[0].length).trim();
  if (!parseTimes(before).length || !parseTimes(after).length) return { text: src, changed: false };
  return { text: after.charAt(0).toUpperCase() + after.slice(1), changed: true };
}

// ── The assistant only offers days the code has room on ─────────────────────────

const OFFER_DAY_RE = /\b(tengo|tenemos|hay|queda|quedan|me queda|me quedan)\s+(lugar|lugares|turno|turnos|horario|horarios|hora|horas|disponib\w*|libre|libres|espacio|cupo)\b|\b(disponible|disponibles|libre|libres)\s+(el|para el|los|para)\b|\bpuedo (darte|ofrecerte|agendarte|anotarte)\b/;
const NOT_OFFER_RE = /\b(no|ni|sin|cerrad\w*|ocupad\w*|complet\w*|lleno|llena|feriado|hasta)\b/;
/**
 * Days the reply offers ("tengo lugar el jueves 31 y el viernes 1") on which the code has no
 * free time at all: a closed day, a full day or a day beyond the booking calendar.
 * Sentence by sentence; a sentence that denies ("el 1° no, está cerrado") or only tells until
 * when something runs is not an offer.
 * @param {string} reply
 * @param {object} p
 * @param {Array<{date, times: string[]}>} p.days   merged availability (all durations)
 * @param {string} p.todayStr
 * @param {Set<string>} [p.allowedDates]            days that are fine to name (the customer's own appointments)
 * @returns [{ date, sentence }]
 */
function findUnofferedDays(reply, { days, todayStr, allowedDates = new Set() }) {
  const withRoom = new Set(days.filter((d) => d.times.length > 0).map((d) => d.date));
  const bad = [];
  for (const sentence of String(reply || '').split(/(?<=[.!?\n])\s*/)) {
    const n = norm(sentence);
    if (!OFFER_DAY_RE.test(n) || NOT_OFFER_RE.test(n)) continue;
    for (const d of parseDays(sentence, todayStr).dates) {
      if (d < todayStr || withRoom.has(d) || allowedDates.has(d)) continue;
      bad.push({ date: d, sentence: sentence.trim() });
    }
  }
  return bad;
}

// The model wrote that it booked / confirmed something (only the code may say that).
const CLAIM_RE = /\b(te (lo |la |los )?(agende|reserve|anote|confirme)|(ya )?(te )?qued[oa] (confirmad|reservad|agendad|anotad)|(turno|reserva|cita) (queda |quedo |esta |fue )?(confirmad|reservad|agendad)|ya esta (reservad|agendad|confirmad)|listo,? (ya )?(te )?(agende|reserve|anote))/;
// Sentence by sentence: a question ("¿te lo reservo?"), a negation ("todavía no quedó confirmado")
// or an offer ("si querés te reservo…") is not a claim.
function claimsBooking(text) {
  const sentences = norm(text).split(/(?<=[.!?\n])/);
  return sentences.some((sn) => CLAIM_RE.test(sn) && !/\?\s*$/.test(sn.trim()) && !/\b(no|todavia|aun|si queres|cuando|apenas|una vez que)\b/.test(sn));
}

// The same reply without the sentences that claim a booking.
function dropClaims(text) {
  return String(text || '').split(/(?<=[.!?\n])/)
    .filter((sn) => { const n = norm(sn); return !(CLAIM_RE.test(n) && !/\?\s*$/.test(n.trim()) && !/\b(no|todavia|aun|si queres|cuando|apenas|una vez que)\b/.test(n)); })
    .join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
}

// ── Prompt block ────────────────────────────────────────────────────────────────

/**
 * The availability table the model sees. One block per duration; each day carries its date so
 * the model copies it into the tag instead of working it out.
 * @param {Array<{ services: [{code,name,duration}], days: [{date,label,times}] }>} groups
 */
function availabilityText(groups, todayStr) {
  const tomorrow = addDays(todayStr, 1);
  const tag = (d) => (d === todayStr ? 'hoy ' : d === tomorrow ? 'mañana ' : '');
  return groups.map((g) => {
    const head = `Para ${g.services.map((s) => `${s.code} ${s.name}`).join(', ')} (${g.services[0].duration} min):`;
    const lines = g.days.map((d) => `${tag(d.date)}${d.label} = ${d.date}: ${d.times.length ? d.times.join(', ') : 'sin lugar'}`);
    return `${head}\n${lines.join('\n')}`;
  }).join('\n\n');
}

function dayLabelFor(date) { return formatDayLabel(date); }

module.exports = {
  parseTimes, parseDays, groundSlotChoice, timesOfferedOn, findUnofferedTimes, allowedMinutes,
  partOfDay, renderOffer, isAffirmative, isYesWithExtra, claimsBooking, availabilityText, dayLabelFor,
  slotsMentioned, dropThinkingAloud, findUnofferedDays, dropClaims,
  hhmm, toMin, norm,
};
