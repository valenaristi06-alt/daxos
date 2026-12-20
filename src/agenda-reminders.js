'use strict';

/**
 * Recordatorios de turnos: el día anterior, un WhatsApp por cliente.
 *
 *  - Apagados por defecto; se prenden por negocio (admin).
 *  - Se mandan entre las 10:00 y las 20:00 (hora de Uruguay) del día anterior al turno.
 *  - Un mensaje por teléfono y nombre: si la misma persona tiene varias consultas seguidas ese
 *    día (un grupo dividido), recibe uno solo, con la hora de la primera.
 *  - Si el cliente escribió en las últimas 24 h va como mensaje común; si no, con la plantilla
 *    aprobada por Meta (WhatsApp no deja escribir primero de otra forma, y Meta la cobra).
 *  - Cada turno queda marcado: enviado, o por qué no salió. No se reintenta ni se manda dos veces.
 *  - El texto dice que es un mensaje automático, a nombre de quién es el turno y cuándo es.
 */

const agenda = require('./agenda');

const TZ = agenda.TZ;
const TEMPLATE_NAME = 'recordatorio_de_turno_v2'; // v2: texto más cercano (la v1 quedó sin usar)
const TEMPLATE_LANG = 'es';
const SEND_FROM_HOUR = 10;
const SEND_TO_HOUR = 20;
const MAX_PER_RUN = 60;
const WINDOW_MS = 23.5 * 3600 * 1000;
const FRESH_MS = 3 * 3600 * 1000; // el cliente lo acaba de agendar por chat: todavía no hace falta recordárselo
const DOW = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// Texto de la plantilla. {{1}} negocio · {{2}} a nombre de quién · {{3}} día · {{4}} hora.
const TEMPLATE_BODY = '¡Hola! 😊 Te escribimos de {{1}} para recordarte el turno a nombre de {{2}}: {{3}} a las {{4}}.\n\nSi no podés venir, avisanos respondiendo este mensaje. ¡Te esperamos!\n\nEste es un mensaje automático de recordatorio.';
function templateDefinition() {
  return {
    name: TEMPLATE_NAME, language: TEMPLATE_LANG, category: 'UTILITY',
    components: [{ type: 'BODY', text: TEMPLATE_BODY, example: { body_text: [['Dental Center', 'Juan Pérez', 'mañana martes 22/12', '10:30']] } }],
  };
}
const renderText = (p) => TEMPLATE_BODY.replace(/\{\{(\d)\}\}/g, (_, n) => p[Number(n) - 1]);

const todayMvd = (nowMs) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(nowMs));
const hourMvd = (nowMs) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date(nowMs)));

// "Lilian (pelu)" → "Lilian". Lo que va entre paréntesis son notas internas del negocio: no se
// le mandan al cliente. Sin saltos de línea (Meta no los acepta en un dato de plantilla).
function publicName(name) {
  const n = String(name || '').replace(/\([^)]*\)?/g, ' ').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 60);
  return n || 'vos';
}
function dayLabel(date) {
  const [, mm, dd] = date.split('-');
  return `mañana ${DOW[agenda.getMvdDow(date)]} ${dd}/${mm}`;
}
const isWaPhone = (p) => /^\d{8,15}$/.test(String(p || ''));

/**
 * Recordatorios que tocan ahora para un negocio.
 * @returns {Array<{ ids, phone, params, text }>}
 */
function dueReminders(business, appointments, nowMs) {
  const tomorrow = agenda.addDays(todayMvd(nowMs), 1);
  const groups = new Map();
  for (const a of appointments) {
    const created = new Date(String(a.created_at).replace(' ', 'T') + (/[zZ]$/.test(a.created_at) ? '' : 'Z')).getTime();
    if (a.confirmed_by === 'bot' && Number.isFinite(created) && nowMs - created < FRESH_MS) continue;
    const name = publicName(a.client_name);
    const key = `${a.customer_phone}|${name.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { ids: [], phone: a.customer_phone, name, first: a.starts_at });
    const g = groups.get(key);
    g.ids.push(a.id);
    if (a.starts_at < g.first) g.first = a.starts_at;
  }
  return [...groups.values()].map((g) => {
    const params = [String(business.name || 'el consultorio').slice(0, 60), g.name, dayLabel(tomorrow), agenda.utcIsoToMvdHHMM(g.first)];
    return { ids: g.ids, phone: g.phone, params, text: renderText(params) };
  });
}

/**
 * Una pasada del trabajo. deps: lo que toca la base y WhatsApp (se inyecta para probarlo).
 */
async function runOnce(deps, nowMs = Date.now()) {
  const hour = hourMvd(nowMs);
  if (hour < SEND_FROM_HOUR || hour >= SEND_TO_HOUR) return { ran: false };
  const tomorrow = agenda.addDays(todayMvd(nowMs), 1);
  const from = agenda.mvdToUtcIso(tomorrow, '00:00');
  const to = agenda.mvdToUtcIso(agenda.addDays(tomorrow, 1), '00:00');
  const totals = { ran: true, sent: 0, failed: 0 };
  for (const biz of deps.getBusinessesWithAgendaReminders()) {
    if (!deps.accessOk(biz)) continue;
    const creds = deps.credsFor(biz);
    const due = dueReminders(biz, deps.getAppointmentsNeedingReminder(biz.id, from, to), nowMs).slice(0, MAX_PER_RUN);
    for (const r of due) {
      const fail = (why) => { deps.markAppointmentReminder(r.ids, { error: why }); deps.logError('agenda-reminder', { message: `biz=${biz.id} apts=${r.ids.join(',')} ${why}`, stack: '' }); totals.failed++; };
      if (!isWaPhone(r.phone)) { fail('no es un número de WhatsApp'); continue; }
      if (!creds) { fail('WhatsApp no está conectado'); continue; }
      const last = deps.lastUserMessageMs(biz.id, r.phone);
      const inWindow = last && nowMs - last < WINDOW_MS;
      try {
        if (inWindow) await deps.sendText(r.phone, r.text, creds);
        else if (biz.agenda_reminder_template) await deps.sendTemplate(r.phone, { name: biz.agenda_reminder_template, lang: TEMPLATE_LANG, params: r.params }, creds);
        else { fail('falta la plantilla aprobada por Meta'); continue; }
        deps.markAppointmentReminder(r.ids, { sentAt: new Date(nowMs).toISOString() });
        deps.recordSent(biz, r.phone, r.text);
        totals.sent++;
      } catch (err) {
        fail(String(err.message || err).slice(0, 200));
      }
      if (deps.pauseMs) await new Promise((res) => setTimeout(res, deps.pauseMs));
    }
  }
  return totals;
}

module.exports = { runOnce, dueReminders, templateDefinition, publicName, renderText, TEMPLATE_NAME, TEMPLATE_BODY, SEND_FROM_HOUR, SEND_TO_HOUR };
