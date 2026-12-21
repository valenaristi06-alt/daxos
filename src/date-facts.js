'use strict';

/**
 * Fechas que el asistente no tiene que calcular.
 *
 * El modelo se equivoca con la cuenta de días ("reabrimos el lunes 22" cuando el lunes es 21).
 * Por eso:
 *  - calendarLines(): los próximos días escritos con su fecha y si el negocio abre o no, para
 *    que el modelo los copie en vez de calcularlos.
 *  - fixWeekdayDates(): revisa la respuesta antes de mandarla. Si dice un día de la semana con
 *    un número que no coincide ("lunes 22" y el 22 es martes), corrige el número al día más
 *    cercano con ese nombre. El nombre del día se respeta porque es lo que el modelo copia del
 *    contexto ("abre mañana", "el lunes"); el número es lo que calcula.
 */

const TZ = 'America/Montevideo';
const DOW = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DAY_MS = 86_400_000;

const todayMvd = (nowMs) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(nowMs));
// Fecha "AAAA-MM-DD" → Date a mediodía UTC (evita líos de zona para contar días).
const asDate = (s) => new Date(`${s}T12:00:00Z`);
const fmt = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => fmt(new Date(asDate(s).getTime() + n * DAY_MS));
const dowOf = (s) => asDate(s).getUTCDay();
const ddmm = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;

function parseHours(json) {
  if (!json) return null;
  try {
    const h = typeof json === 'string' ? JSON.parse(json) : json;
    return h && typeof h === 'object' && !Array.isArray(h) ? h : null;
  } catch (_) { return null; }
}

/** Próximos días con su fecha y el horario de ese día. */
function calendarLines(businessHours, nowMs = Date.now(), days = 14) {
  const hours = parseHours(businessHours);
  const today = todayMvd(nowMs);
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(today, i);
    const label = `${i === 0 ? 'hoy ' : i === 1 ? 'mañana ' : ''}${DOW[dowOf(d)]} ${ddmm(d)}`;
    if (!hours) { out.push(label); continue; }
    const iv = Array.isArray(hours[String(dowOf(d))]) ? hours[String(dowOf(d))] : [];
    out.push(`${label}: ${iv.length ? iv.map(([a, b]) => `${a}–${b}`).join(' y ') : 'cerrado'}`);
  }
  return out;
}

const NORM_DOW = { domingo: 0, lunes: 1, martes: 2, miercoles: 3, 'miércoles': 3, jueves: 4, viernes: 5, sabado: 6, 'sábado': 6 };
const MONTH_IDX = Object.fromEntries(MONTHS.map((m, i) => [m, i + 1]).concat([['setiembre', 9]]));

/**
 * Corrige "lunes 22", "lunes 22 de diciembre" y "lunes 22/12" cuando el número no cae ese día.
 * Solo mira fechas cercanas (de 7 días atrás a 60 adelante). Devuelve { text, fixes }.
 */
function fixWeekdayDates(text, nowMs = Date.now()) {
  if (!text || typeof text !== 'string') return { text, fixes: [] };
  const today = todayMvd(nowMs);
  const fixes = [];
  const re = /\b(domingo|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado)(\s+)(\d{1,2})(?!\d)(?![:.]\d)(?:(\s+de\s+)(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)|(\/)(\d{1,2})(?!\d))?/gi;
  const out = text.replace(re, (full, dowWord, sp, numStr, deSep, monthWord, slash, monthNum) => {
    const wantDow = NORM_DOW[dowWord.toLowerCase()];
    const day = Number(numStr);
    if (wantDow === undefined || day < 1 || day > 31) return full;
    const month = monthWord ? MONTH_IDX[monthWord.toLowerCase()] : monthNum ? Number(monthNum) : null;
    if (monthNum && (month < 1 || month > 12)) return full;
    // La fecha que quiso decir: la más cercana a hoy con ese día y (si lo dijo) ese mes.
    let stated = null;
    for (let i = -7; i <= 60; i++) {
      const d = addDays(today, i);
      if (Number(d.slice(8, 10)) === day && (!month || Number(d.slice(5, 7)) === month)) { stated = d; break; }
    }
    if (!stated || dowOf(stated) === wantDow) return full;
    // El día con ese nombre más cercano a lo que dijo (a 3 días como mucho) y no en el pasado.
    let best = null;
    for (let k = 1; k <= 3 && !best; k++) {
      for (const cand of [addDays(stated, -k), addDays(stated, k)]) {
        if (dowOf(cand) === wantDow && cand >= today) { best = cand; break; }
      }
    }
    if (!best) return full;
    const newDay = String(Number(best.slice(8, 10)));
    const newMonth = Number(best.slice(5, 7));
    let rep = `${dowWord}${sp}${newDay}`;
    if (deSep) rep += `${deSep}${MONTHS[newMonth - 1]}`;
    else if (slash) rep += `/${monthNum.length === 2 ? String(newMonth).padStart(2, '0') : newMonth}`;
    fixes.push(`${full} → ${rep}`);
    return rep;
  });
  return { text: out, fixes };
}

module.exports = { calendarLines, fixWeekdayDates, todayMvd };
