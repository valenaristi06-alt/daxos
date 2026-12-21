'use strict';

/**
 * Carga de una planilla de turnos (admin).
 *
 * Entra texto con una fila por turno, columnas separadas por TAB:
 *   fecha (AAAA-MM-DD) · hora (HH:MM) · nombre · trabajo · teléfono · nota · personas · minutos
 * Sale un plan: turnos y bloqueos con su hora de inicio y fin, listo para db.importAgendaPlan.
 *
 * Reglas:
 *  - Duración: hasta el turno siguiente del mismo día, con un máximo de 30 minutos. El último
 *    del día dura 30. Si la fila trae "minutos" (5 a 240), manda ese número.
 *  - Varias personas en una fila: una consulta por persona, seguidas, de 10 minutos. Si no
 *    entran antes del turno siguiente, se acortan a 5 minutos; si tampoco, queda un solo turno.
 *  - El teléfono es el dato que identifica al cliente. Fila sin teléfono válido: no se puede
 *    guardar como turno, así que se bloquea ese horario con el nombre, para que no se pise.
 *  - Nada de esto manda avisos.
 */

const { mvdToUtcIso } = require('./agenda');

const MAX_MIN = 30;
const GROUP_MIN = 10;
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const clean = (v, n) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// Celular uruguayo → 598XXXXXXXX. Devuelve '' si no es un número usable.
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (/^09\d{7}$/.test(d)) d = '598' + d.slice(1);
  else if (/^9\d{7}$/.test(d)) d = '598' + d;
  return /^5989\d{7}$/.test(d) || (/^\d{10,15}$/.test(d) && !d.startsWith('598')) ? d : '';
}

function parseRows(text) {
  const rows = [], errors = [];
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const c = line.split('\t');
    const date = clean(c[0], 10), time = clean(c[1], 5).replace(/^(\d):/, '0$1:');
    if (/^fecha$/i.test(date)) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { errors.push(`Línea ${i + 1}: fecha u hora inválida`); return; }
    const name = clean(c[2], 80);
    if (!name) { errors.push(`Línea ${i + 1}: sin nombre`); return; }
    const people = Math.min(6, Math.max(1, parseInt(c[6], 10) || 1));
    const mins = parseInt(c[7], 10);
    if (c[7] != null && String(c[7]).trim() && !(mins >= 5 && mins <= 240)) { errors.push(`Línea ${i + 1}: los minutos tienen que ser entre 5 y 240`); return; }
    rows.push({ line: i + 1, date, time, name, work: clean(c[3], 80), phoneRaw: clean(c[4], 30), phone: normalizePhone(c[4]), note: clean(c[5], 120), people, minutes: mins >= 5 ? mins : null });
  });
  return { rows, errors };
}

function buildPlan(rows) {
  const appointments = [], blocks = [], notes = [];
  const byDay = new Map();
  for (const r of rows) { if (!byDay.has(r.date)) byDay.set(r.date, []); byDay.get(r.date).push(r); }
  for (const [date, list] of [...byDay.entries()].sort()) {
    list.sort((a, b) => toMin(a.time) - toMin(b.time));
    list.forEach((r, i) => {
      const start = toMin(r.time);
      const next = list.slice(i + 1).find((x) => toMin(x.time) > start);
      const gap = next ? toMin(next.time) - start : MAX_MIN;
      if (gap <= 0) return;
      const iso = (m) => (m >= 1440 ? mvdToUtcIso(require('./agenda').addDays(date, 1), fromMin(m - 1440)) : mvdToUtcIso(date, fromMin(m)));
      const noteText = [r.work ? `Trabajo: ${r.work}` : '', r.note].filter(Boolean).join(' · ');
      if (!r.phone) {
        const dur = Math.min(gap, MAX_MIN);
        blocks.push({ line: r.line, date, time: r.time, startsAt: iso(start), endsAt: iso(start + dur), reason: clean(`${r.name}${r.work ? ' · ' + r.work : ''} (falta el teléfono)`, 120) });
        notes.push(`${date} ${r.time} ${r.name}: ${r.phoneRaw ? 'el teléfono no es válido' : 'no tiene teléfono'}; se bloquea el horario con su nombre.`);
        return;
      }
      let parts = r.people, each = r.minutes && r.people === 1 ? r.minutes : Math.min(gap, MAX_MIN);
      if (parts > 1) {
        if (gap >= parts * GROUP_MIN) each = GROUP_MIN;
        else if (gap >= parts * 5) { each = 5; notes.push(`${date} ${r.time} ${r.name}: ${parts} consultas de 5 minutos (no entraban de 10 antes del turno siguiente).`); }
        else { parts = 1; notes.push(`${date} ${r.time} ${r.name}: son ${r.people} personas pero no entran por separado; queda un solo turno.`); }
      }
      for (let k = 0; k < parts; k++) {
        const s = start + k * each;
        appointments.push({
          line: r.line, date, time: fromMin(s), durationMin: each, name: r.name, phone: r.phone,
          notes: clean([noteText, parts > 1 ? `Consulta ${k + 1} de ${parts}` : (r.people > 1 ? `${r.people} personas` : '')].filter(Boolean).join(' · '), 300),
          startsAt: iso(s), endsAt: iso(s + each),
        });
      }
    });
  }
  // Dos filas del mismo día a la misma hora: la segunda no se puede cargar.
  const seen = new Set();
  for (const r of rows) { const k = `${r.date} ${r.time}`; if (seen.has(k)) notes.push(`${k}: hay dos filas a la misma hora.`); seen.add(k); }
  return { appointments, blocks, notes };
}

function summarize(plan, result) {
  const perDay = {};
  for (const a of result.created) perDay[a.date] = (perDay[a.date] || 0) + 1;
  return {
    turnos: result.created.length, ya_estaban: result.skipped.length, bloqueos: result.blocks, bloqueos_ya_estaban: result.blocksSkipped,
    acortados: (result.shortened || []).map((s) => ({ nombre: s.name, empieza: s.startsAt, terminaba: s.oldEndsAt, termina: s.endsAt })),
    no_entraron: result.failed.map((f) => `${f.date} ${f.time} ${f.name}: ${f.reason}`),
    por_dia: perDay, notas: plan.notes,
  };
}

module.exports = { parseRows, buildPlan, summarize, normalizePhone };
