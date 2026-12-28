'use strict';

// Horario de atención: el ÚNICO formato que guardan el panel y la agenda es JSON
// { "<día 0=dom … 6=sáb>": [["HH:MM","HH:MM"], …] } (máx 3 tramos por día).
// Este módulo valida ese formato y convierte texto libre ("Lun a vie 9 a 18, sáb 9 a 13")
// SOLO cuando la conversión es segura. Si hay cualquier duda devuelve { ok:false } y el
// configurador lo pregunta con botones. Nunca adivina.

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// Devuelve null si es válido, o el mensaje de error (mismo texto que usaba server.js).
function validateHoursJSON(raw) {
  let parsed;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return 'business_hours: JSON inválido.'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'business_hours: debe ser un objeto.';
  for (const [dayStr, slots] of Object.entries(parsed)) {
    const day = parseInt(dayStr, 10);
    if (isNaN(day) || day < 0 || day > 6 || String(day) !== String(dayStr).trim()) return `business_hours: día inválido "${dayStr}" (use 0=dom … 6=sáb).`;
    if (!Array.isArray(slots)) return `business_hours: día ${dayStr}: los tramos deben ser un array.`;
    if (slots.length > 3) return `business_hours: día ${dayStr}: máximo 3 tramos.`;
    for (const slot of slots) {
      if (!Array.isArray(slot) || slot.length !== 2) return `business_hours: día ${dayStr}: tramo inválido (use ["HH:MM","HH:MM"]).`;
      const [s, e] = slot;
      if (!HHMM_RE.test(s)) return `business_hours: día ${dayStr}: hora inválida "${s}" (use HH:MM).`;
      if (!HHMM_RE.test(e)) return `business_hours: día ${dayStr}: hora inválida "${e}" (use HH:MM).`;
      if (s === e) return `business_hours: día ${dayStr}: inicio y fin no pueden ser iguales.`;
    }
  }
  return null;
}

function isValidHoursJSON(raw) {
  if (raw == null || raw === '') return false;
  return validateHoursJSON(raw) === null;
}

// JSON canónico: días ordenados, tramos ordenados. Para comparar y guardar.
function canonicalHours(raw) {
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const out = {};
  for (const k of Object.keys(obj).map(Number).sort((a, b) => a - b)) {
    out[String(k)] = [...obj[k]].map((s) => [s[0], s[1]]).sort((a, b) => a[0].localeCompare(b[0]));
  }
  return JSON.stringify(out);
}

// ── Texto libre → JSON ────────────────────────────────────────────────────────

const _strip = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// Palabras de día (sin tildes). Las letras sueltas solo valen en rangos compactos (L a V, L-V).
const DAY_WORDS = [
  [1, ['lunes', 'lun', 'lu']],
  [2, ['martes', 'mar', 'ma']],
  [3, ['miercoles', 'mier', 'mie', 'mi', 'x']],
  [4, ['jueves', 'jue', 'ju']],
  [5, ['viernes', 'vie', 'vi']],
  [6, ['sabados', 'sabado', 'sab', 'sa']],
  [0, ['domingos', 'domingo', 'dom', 'do']],
];
const LETTERS = { l: 1, m: 2, x: 3, j: 4, v: 5, s: 6, d: 0 };
const WORD_TO_DAY = {};
for (const [d, ws] of DAY_WORDS) for (const w of ws) WORD_TO_DAY[w] = d;
const DAY_ALT = Object.keys(WORD_TO_DAY).sort((a, b) => b.length - a.length).join('|');
const DAY_TOKEN = `(?:${DAY_ALT})\\.?`;

function _wordDay(tok) {
  const t = tok.replace(/\.$/, '');
  return WORD_TO_DAY[t] != null ? WORD_TO_DAY[t] : null;
}
function _range(a, b) {
  // Lunes(1)…Domingo(0): el orden de la semana uruguaya es 1,2,3,4,5,6,0.
  const order = [1, 2, 3, 4, 5, 6, 0];
  const ia = order.indexOf(a), ib = order.indexOf(b);
  if (ia < 0 || ib < 0 || ib < ia) return null;
  return order.slice(ia, ib + 1);
}

// Encuentra expresiones de días en un texto ya normalizado. Devuelve [{start,end,days}].
function _findDayExprs(t) {
  const found = [];
  const push = (m, days) => { if (days && days.length) found.push({ start: m.index, end: m.index + m[0].length, days }); };
  let m;
  // "todos los dias" / "toda la semana"
  const allRe = /\b(todos los dias|toda la semana|de lunes a domingo|lunes a domingo)\b/g;
  while ((m = allRe.exec(t))) push(m, [0, 1, 2, 3, 4, 5, 6]);
  // Rango con palabras: "lunes a viernes", "lun-vie", "de lun. a sab."
  const rangeRe = new RegExp(`\\b(${DAY_TOKEN})\\s*(?:a|al|-|–|—|hasta)\\s*(${DAY_TOKEN})(?![a-z])`, 'g');
  while ((m = rangeRe.exec(t))) push(m, _range(_wordDay(m[1]), _wordDay(m[2])));
  // Rango compacto con letras: "L a V", "L-S"
  const letterRe = /\b([lmxjvsd])\s*(?:a|-|–)\s*([lmxjvsd])\b/g;
  while ((m = letterRe.exec(t))) push(m, _range(LETTERS[m[1]], LETTERS[m[2]]));
  // Días sueltos: "lunes", "sabados", "mie." — abreviaturas de 1-2 letras solo valen en rangos.
  const singleRe = new RegExp(`\\b(${DAY_TOKEN})(?![a-z])`, 'g');
  while ((m = singleRe.exec(t))) {
    const tok = m[1].replace(/\.$/, '');
    if (tok.length < 3) continue;
    push(m, [_wordDay(m[1])]);
  }
  // Quitar solapados (gana el primero que empieza y el más largo).
  found.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const out = [];
  for (const f of found) {
    const last = out[out.length - 1];
    if (last && f.start < last.end) continue;
    out.push(f);
  }
  // Unir enumeraciones contiguas: "lunes, miercoles y viernes".
  const merged = [];
  for (const f of out) {
    const last = merged[merged.length - 1];
    if (last && /^\s*(,|y|e)\s*$/.test(t.slice(last.end, f.start))) {
      last.days = [...new Set([...last.days, ...f.days])];
      last.end = f.end;
    } else merged.push({ ...f });
  }
  return merged;
}

function _toHHMM(h, min, mer) {
  let hh = parseInt(h, 10);
  const mm = min != null ? parseInt(min, 10) : 0;
  if (isNaN(hh) || isNaN(mm) || mm > 59) return null;
  if (mer) {
    if (hh < 1 || hh > 12) return null;
    if (mer === 'pm' && hh !== 12) hh += 12;
    if (mer === 'am' && hh === 12) hh = 0;
  }
  if (hh === 24 && mm === 0) return '23:59';
  if (hh > 23) return null;
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}

// Tramos horarios dentro de un segmento: "de 9 a 13 y de 15 a 19", "9:00-18:00", "8.30 a 17 hs".
// Devuelve { slots, rest } (rest = el segmento sin los tramos) o null si un tramo es raro.
const SLOT_RE = /(?:de|desde)?\s*(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*(?:hs?\.?|horas)?\s*(?:a|al|-|–|—|hasta)\s*(?:las\s*)?(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*(?:hs?\.?|horas)?/g;
function _findSlots(seg) {
  const slots = [];
  let bad = false;
  const rest = seg.replace(SLOT_RE, (all, h1, m1, a1, h2, m2, a2) => {
    const mer1 = a1 ? a1.replace(/\./g, '') : null;
    const mer2 = a2 ? a2.replace(/\./g, '') : null;
    let s = _toHHMM(h1, m1, mer1 || mer2);
    const e = _toHHMM(h2, m2, mer2);
    // "8 a 5 pm" → 08:00–17:00
    if (s && e && s >= e && !mer1 && mer2 === 'pm') s = _toHHMM(h1, m1, 'am');
    if (!s || !e || s >= e) { bad = true; return ' '; } // nocturno o raro → no es seguro
    slots.push([s, e]);
    return ' ';
  });
  if (bad) return null;
  return { slots, rest };
}

// Convierte texto libre a JSON del panel. { ok:true, value } o { ok:false, reason }.
function parseHoursText(text) {
  if (text == null) return { ok: false, reason: 'vacío' };
  if (typeof text !== 'string') {
    try { if (isValidHoursJSON(text)) return { ok: true, value: canonicalHours(text) }; } catch (_) {}
    return { ok: false, reason: 'formato' };
  }
  const raw = text.trim();
  if (!raw) return { ok: false, reason: 'vacío' };
  // Ya es JSON válido.
  if (raw.startsWith('{')) {
    if (isValidHoursJSON(raw)) return { ok: true, value: canonicalHours(raw) };
    return { ok: false, reason: 'json inválido' };
  }
  const t = _strip(raw).replace(/\s+/g, ' ');

  // 24 horas todos los días.
  if (/\b(24 ?(hs?|horas)|las 24 horas|siempre abierto|abierto siempre)\b/.test(t)) {
    const dx = _findDayExprs(t);
    const hasOtherTimes = /\d{1,2}[:.h]\d{2}|\b\d{1,2}\s*(a|-|–)\s*\d{1,2}\b/.test(t.replace(/24 ?(hs?|horas)/g, ''));
    if (hasOtherTimes) return { ok: false, reason: '24h mezclado con otros horarios' };
    const days = dx.length ? [...new Set(dx.flatMap((d) => d.days))] : [0, 1, 2, 3, 4, 5, 6];
    const obj = {};
    for (const d of days) obj[d] = [['00:00', '23:59']];
    return { ok: true, value: canonicalHours(obj) };
  }

  const exprs = _findDayExprs(t);
  if (!exprs.length) return { ok: false, reason: 'sin días' };
  // Texto antes del primer día con números → horario sin día claro.
  if (/\d/.test(t.slice(0, exprs[0].start))) return { ok: false, reason: 'horas sin día' };

  const obj = {};
  for (let i = 0; i < exprs.length; i++) {
    const seg = t.slice(exprs[i].end, i + 1 < exprs.length ? exprs[i + 1].start : t.length);
    if (/\b(cerrado|cerramos|no (abrimos|atendemos))\b/.test(seg) && !/\d/.test(seg)) continue; // ese día no abre
    if (/\bferiad/.test(seg) && !/\d/.test(seg)) continue;
    const r = _findSlots(seg);
    if (!r) return { ok: false, reason: 'tramo inválido' };
    if (!r.slots.length) return { ok: false, reason: 'día sin horario' };
    // Números sueltos que no son parte de un tramo (ej "9 a 13 y 15") → dudoso.
    if (/\d/.test(r.rest)) return { ok: false, reason: 'números sin entender' };
    for (const d of exprs[i].days) {
      obj[d] = [...(obj[d] || []), ...r.slots];
      if (obj[d].length > 2) return { ok: false, reason: 'más de 2 tramos (el panel admite 2 por día)' };
    }
  }
  if (!Object.keys(obj).length) return { ok: false, reason: 'sin tramos' };
  if (validateHoursJSON(obj)) return { ok: false, reason: 'inválido' };
  // Tramos solapados en un mismo día → dudoso.
  for (const slots of Object.values(obj)) {
    const s = [...slots].sort((a, b) => a[0].localeCompare(b[0]));
    for (let i = 1; i < s.length; i++) if (s[i][0] < s[i - 1][1]) return { ok: false, reason: 'tramos solapados' };
  }
  return { ok: true, value: canonicalHours(obj) };
}

// Une dos horarios (por día; lo nuevo reemplaza el día). Para confirmaciones sueltas.
function mergeHours(baseJSON, addJSON) {
  const base = baseJSON && isValidHoursJSON(baseJSON) ? JSON.parse(baseJSON) : {};
  const add = JSON.parse(addJSON);
  return canonicalHours({ ...base, ...add });
}

const DAY_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
// "Lun a Vie 09:00–18:00 · Sáb 09:00–13:00" (para el chat).
function describeHours(json) {
  if (!isValidHoursJSON(json)) return '';
  const obj = JSON.parse(json);
  const order = [1, 2, 3, 4, 5, 6, 0];
  const groups = [];
  for (const d of order) {
    if (!obj[d]) continue;
    const key = obj[d].map((s) => `${s[0]}–${s[1]}`).join(' y ');
    const last = groups[groups.length - 1];
    if (last && last.key === key && order.indexOf(last.to) === order.indexOf(d) - 1) last.to = d;
    else groups.push({ from: d, to: d, key });
  }
  return groups.map((g) => (g.from === g.to ? DAY_SHORT[g.from] : `${DAY_SHORT[g.from]} a ${DAY_SHORT[g.to]}`) + ' ' + g.key).join(' · ');
}

// ── Días especiales ───────────────────────────────────────────────────────────
// businesses.special_days guarda JSON { "AAAA-MM-DD": [] | [["HH:MM","HH:MM"], …] }.
// [] = ese día no se atiende (feriado, cierre). Con tramos = ese día se atiende solo en esos
// horarios. Pisa al horario semanal para esa fecha exacta: turnos, "abierto ahora" y lo que el
// asistente dice del calendario salen todos de acá.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const _realDate = (d) => DATE_RE.test(d) && !isNaN(new Date(`${d}T12:00:00Z`).getTime()) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;

function parseSpecialDays(raw) {
  if (!raw) return {};
  let obj;
  try { obj = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return {}; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [d, slots] of Object.entries(obj)) {
    if (!_realDate(d) || !Array.isArray(slots) || slots.length > 3) continue;
    const ok = slots.every((s) => Array.isArray(s) && s.length === 2 && HHMM_RE.test(s[0]) && HHMM_RE.test(s[1]) && s[0] < s[1]);
    if (ok) out[d] = slots.map((s) => [s[0], s[1]]).sort((a, b) => a[0].localeCompare(b[0]));
  }
  return out;
}

// Horario de una fecha exacta si es un día especial ([] = cerrado), o null si es un día común.
function specialHoursFor(business, dateStr) {
  const days = parseSpecialDays(business && business.special_days);
  return Object.prototype.hasOwnProperty.call(days, dateStr) ? days[dateStr] : null;
}

/**
 * Cambia el horario de UNA fecha (o lo devuelve al de siempre) en los días especiales.
 * Lo usa el chat de la agenda cuando el dueño confirma. No toca los otros días.
 * @param {string|object|null} raw  businesses.special_days
 * @param {object} change  { date: 'AAAA-MM-DD', intervals: [['HH:MM','HH:MM'], …] }  o  { date, reset: true }
 * @param {string} todayStr  hoy en Montevideo (AAAA-MM-DD)
 * @returns {{ value: string|null, date: string, slots: Array|null, reset: boolean } | { error: string }}
 */
function setSpecialDay(raw, change, todayStr) {
  const c = change && typeof change === 'object' ? change : {};
  const date = typeof c.date === 'string' ? c.date : '';
  if (!_realDate(date)) return { error: 'No entendí el día.' };
  if (date < todayStr) return { error: 'Ese día ya pasó.' };
  const limit = new Date(`${todayStr}T12:00:00Z`);
  limit.setUTCDate(limit.getUTCDate() + 366);
  if (date > limit.toISOString().slice(0, 10)) return { error: 'Se puede cambiar el horario hasta un año para adelante.' };
  const days = parseSpecialDays(raw);
  const reset = c.reset === true;
  if (reset) {
    delete days[date];
  } else {
    if (!Array.isArray(c.intervals) || c.intervals.length < 1 || c.intervals.length > 3) return { error: 'Decime de qué hora a qué hora atendés ese día.' };
    const slots = [];
    for (const it of c.intervals) {
      if (!Array.isArray(it) || it.length !== 2 || !HHMM_RE.test(it[0]) || !HHMM_RE.test(it[1])) return { error: 'No entendí las horas. Escribilas así: de 9 a 17.' };
      if (it[0] >= it[1]) return { error: 'La hora «hasta» tiene que ser después de la hora «desde».' };
      slots.push([it[0], it[1]]);
    }
    slots.sort((a, b) => a[0].localeCompare(b[0]));
    for (let i = 1; i < slots.length; i++) if (slots[i][0] < slots[i - 1][1]) return { error: 'Los horarios de ese día se pisan entre sí.' };
    days[date] = slots;
  }
  // Si se junta mucho, se sacan los días que ya pasaron (no cambian nada).
  if (Object.keys(days).length > 60) for (const d of Object.keys(days)) if (d < todayStr) delete days[d];
  if (Object.keys(days).length > 60) return { error: 'Ya tenés muchos días con un horario distinto. Avisale a soporte para ordenarlos.' };
  return { value: Object.keys(days).length ? JSON.stringify(days) : null, date, slots: reset ? null : days[date], reset };
}

// Texto del admin → días especiales. Una línea por día:
//   "25/12/2026: cerrado"   "2026-12-31: 10:00 a 12:15"   "24/12/2026: 9 a 13 y 15 a 17"
// Devuelve { days, errors }. Si hay errores no se guarda nada.
function parseSpecialDaysText(text) {
  const days = {}, errors = [];
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const l = line.trim();
    if (!l) return;
    const m = l.match(/^(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})\s*:?\s*(.*)$/);
    if (!m) { errors.push(`Línea ${i + 1}: empezá con la fecha (25/12/2026).`); return; }
    let date = m[1];
    if (date.includes('/')) { const [dd, mm, yy] = date.split('/'); date = `${yy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`; }
    if (!_realDate(date)) { errors.push(`Línea ${i + 1}: la fecha no existe.`); return; }
    const rest = _strip(m[2]).trim();
    if (/^(cerrado|cerrada|no se atiende|no atiende|feriado)\b/.test(rest)) { days[date] = []; return; }
    const slots = [];
    const re = /(\d{1,2})(?:[:.](\d{2}))?\s*(?:hs?\.?)?\s*(?:a|-|–|hasta)\s*(?:las\s*)?(\d{1,2})(?:[:.](\d{2}))?/g;
    let s;
    while ((s = re.exec(rest))) {
      const a = _toHHMM(s[1], s[2], null), b = _toHHMM(s[3], s[4], null);
      if (!a || !b || a >= b) { errors.push(`Línea ${i + 1}: horario raro.`); return; }
      slots.push([a, b]);
    }
    if (!slots.length) { errors.push(`Línea ${i + 1}: poné "cerrado" o el horario (10:00 a 12:15).`); return; }
    if (slots.length > 3) { errors.push(`Línea ${i + 1}: máximo 3 tramos.`); return; }
    days[date] = slots.sort((x, y) => x[0].localeCompare(y[0]));
  });
  return { days, errors };
}

// ── Horario semanal como texto, un día por línea (para el admin) ─────────────────────────────
// "lunes: 10:00 a 13:00 y 15:00 a 20:30" · "sábado: cerrado". Los días que no se nombran quedan
// como están. Devuelve { value: JSON canónico, changed: [{ day, before, after }], errors }.
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const WEEK_NAMES = { 0: 'domingo', 1: 'lunes', 2: 'martes', 3: 'miércoles', 4: 'jueves', 5: 'viernes', 6: 'sábado' };
const _dayLine = (slots) => (slots && slots.length ? slots.map(([a, b]) => `${a} a ${b}`).join(' y ') : 'cerrado');
function weeklyHoursToText(json) {
  let obj = {};
  try { obj = isValidHoursJSON(json) ? JSON.parse(typeof json === 'string' ? json : JSON.stringify(json)) : {}; } catch (_) { obj = {}; }
  return WEEK_ORDER.map((d) => `${WEEK_NAMES[d]}: ${_dayLine(obj[d])}`).join('\n');
}
function applyWeeklyHoursText(currentJson, text) {
  let obj = {};
  try { obj = isValidHoursJSON(currentJson) ? JSON.parse(typeof currentJson === 'string' ? currentJson : JSON.stringify(currentJson)) : {}; } catch (_) { obj = {}; }
  const before = JSON.parse(JSON.stringify(obj));
  const errors = [], seen = new Set();
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const l = _strip(line).trim();
    if (!l) return;
    const m = l.match(/^(lunes|martes|miercoles|jueves|viernes|sabado|domingo)(?![a-z])\s*:?\s*(.*)$/);
    if (!m) { errors.push(`Línea ${i + 1}: empezá con el día (lunes: 10:00 a 13:00).`); return; }
    const day = Number(Object.keys(WEEK_NAMES).find((k) => _strip(WEEK_NAMES[k]) === m[1]));
    if (seen.has(day)) { errors.push(`Línea ${i + 1}: ${WEEK_NAMES[day]} está dos veces.`); return; }
    seen.add(day);
    const rest = m[2].trim();
    if (/^(cerrado|cerrada|no se atiende|no atiende)\b/.test(rest)) { delete obj[day]; return; }
    const slots = [];
    const re = /(\d{1,2})(?:[:.](\d{2}))?\s*(?:hs?\.?)?\s*(?:a|-|–|hasta)\s*(?:las\s*)?(\d{1,2})(?:[:.](\d{2}))?/g;
    let x, bad = false;
    while ((x = re.exec(rest))) {
      const a = _toHHMM(x[1], x[2], null), b = _toHHMM(x[3], x[4], null);
      if (!a || !b || a >= b) { bad = true; break; }
      slots.push([a, b]);
    }
    if (bad) { errors.push(`Línea ${i + 1}: horario raro.`); return; }
    if (!slots.length) { errors.push(`Línea ${i + 1}: poné "cerrado" o el horario (10:00 a 13:00 y 15:00 a 20:30).`); return; }
    if (slots.length > 3) { errors.push(`Línea ${i + 1}: máximo 3 tramos.`); return; }
    slots.sort((p, q) => p[0].localeCompare(q[0]));
    if (slots.some((sl, k) => k > 0 && sl[0] < slots[k - 1][1])) { errors.push(`Línea ${i + 1}: los tramos se pisan.`); return; }
    obj[day] = slots;
  });
  if (errors.length) return { value: null, changed: [], errors };
  const changed = WEEK_ORDER.filter((d) => _dayLine(before[d]) !== _dayLine(obj[d])).map((d) => ({ day: WEEK_NAMES[d], before: _dayLine(before[d]), after: _dayLine(obj[d]) }));
  const value = Object.keys(obj).length ? canonicalHours(obj) : null;
  if (value && validateHoursJSON(value)) return { value: null, changed: [], errors: ['El horario no quedó válido.'] };
  return { value, changed, errors: [] };
}

function specialDaysToText(raw) {
  const days = parseSpecialDays(raw);
  return Object.keys(days).sort().map((d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}: ${days[d].length ? days[d].map(([a, b]) => `${a} a ${b}`).join(' y ') : 'cerrado'}`).join('\n');
}

module.exports = {
  parseSpecialDays, specialHoursFor, setSpecialDay, parseSpecialDaysText, specialDaysToText, weeklyHoursToText, applyWeeklyHoursText, validateHoursJSON, isValidHoursJSON, canonicalHours, parseHoursText, mergeHours, describeHours };
