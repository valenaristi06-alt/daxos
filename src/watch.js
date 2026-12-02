'use strict';
// Vigilancia de negocios puntuales (primeras semanas de un cliente nuevo).
// Qué negocios: runtime_config "watch_businesses" = [{"id":10,"until":"2026-12-17"}]
// (se cambia sin publicar código; vacío o vencido = no hace nada).
//
//  - Conexión de WhatsApp (cada 5 min): desconectado → aviso al admin al momento; recordatorio
//    cada 6 h; aviso cuando vuelve.
//  - Respuestas (cada hora): revisa las respuestas que el bot mandó en la última hora contra lo
//    cargado (verificador de datos + revisor de afirmaciones) y busca mensajes de clientes que
//    quedaron sin respuesta. Solo avisa si encuentra algo.
// Los avisos no llevan datos de clientes: negocio, número de conversación y tipo de problema.

const { buildSources, findUngrounded, isTeamDeferral } = require('./grounding');
const replyGuards = require('./reply-guards');

const KEY_LIST = 'watch_businesses';
const REMIND_MS = 6 * 60 * 60 * 1000;
const MAX_AUDIT = 30;

function createWatch(deps) {
  const {
    getBusinessById, getRuntimeConfig, setRuntimeConfig, notifyAdmin, logError,
    getRepliesForAudit,       // (businessId, afterMessageId, sinceIso) → [{ id, conversation_id, content, created_at }]
    getMessagesBefore,        // (conversationId, messageId, limit) → [{ role, content }] ascending
    getUnansweredConversations, // (businessId, minMinutes, maxMinutes) → [{ id, customer_id }]
    isPhoneExcluded,
    connectionState,          // (business) → { connected: bool, state: string, needsQr: bool }
    claimsJudge,              // optional: ({ business, info, userText, reply }) → [{ segment, detail }]
    buildCtx,                 // optional: (business) → runtime ctx used for the sources
  } = deps;
  const now = deps.now || (() => Date.now());
  const log = (message) => { try { logError('watch', { message, stack: '' }); } catch (_) {} };
  const tell = (event, data) => { try { return Promise.resolve(notifyAdmin(event, data)).catch(() => {}); } catch (_) { return Promise.resolve(); } };
  const getJson = (k, d) => { try { const v = getRuntimeConfig(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } };
  const setJson = (k, v) => setRuntimeConfig(k, JSON.stringify(v));

  function watched() {
    const today = new Date(now()).toISOString().slice(0, 10);
    const list = getJson(KEY_LIST, []);
    if (!Array.isArray(list)) return [];
    return list
      .filter((w) => w && Number.isInteger(w.id) && (!w.until || String(w.until) >= today))
      .map((w) => getBusinessById(w.id)).filter(Boolean);
  }

  async function checkConnections() {
    const out = [];
    for (const business of watched()) {
      const key = `watch_wa_${business.id}`;
      const st = getJson(key, { strikes: 0, downSince: null, alertedAt: null });
      let c;
      try { c = connectionState(business); } catch (e) { log(`biz=${business.id} connection check failed: ${e.message}`); continue; }
      if (c.connected) {
        if (st.alertedAt) {
          await tell('watch_wa_up', { negocio: business.name, estuvo_caido_desde: st.downSince });
          out.push({ id: business.id, event: 'up' });
        }
        setJson(key, { strikes: 0, downSince: null, alertedAt: null });
        continue;
      }
      // A reconnect takes seconds: one miss is not an outage, unless it is asking for the QR.
      const strikes = (st.strikes || 0) + 1;
      const downSince = st.downSince || new Date(now()).toISOString();
      const due = !st.alertedAt ? (c.needsQr || strikes >= 2) : (now() - Date.parse(st.alertedAt) >= REMIND_MS);
      if (due) {
        await tell('watch_wa_down', {
          negocio: business.name, estado: c.state, desde: downSince,
          que_hacer: c.needsQr
            ? 'Hay que escanear el QR de nuevo desde el WhatsApp del negocio. Mientras tanto el bot no recibe ni contesta mensajes.'
            : 'El bot no está recibiendo ni contestando mensajes. Revisar la conexión.',
        });
        out.push({ id: business.id, event: st.alertedAt ? 'reminder' : 'down' });
        setJson(key, { strikes, downSince, alertedAt: new Date(now()).toISOString() });
      } else {
        setJson(key, { strikes, downSince, alertedAt: st.alertedAt || null });
      }
    }
    return out;
  }

  async function auditReply(business, msg) {
    const history = getMessagesBefore(msg.conversation_id, msg.id, 60);
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    const userText = lastUser ? lastUser.content : '';
    const ctx = buildCtx ? buildCtx(business) : null;
    const problems = [];
    const sources = buildSources({ business, runtimeCtx: ctx, history, userTexts: [userText], extraTexts: [replyGuards.spelledAmounts(userText)] });
    for (const v of findUngrounded(msg.content, sources)) problems.push(`${v.type} que no está cargado: ${String(v.value).slice(0, 40)}`);
    if (claimsJudge) {
      try {
        const info = replyGuards.buildInfoText(business, ctx || {});
        const claims = (await claimsJudge({ business, info, userText, reply: msg.content }))
          .filter((c) => !replyGuards.isNotLoadedStatement(c.segment) && !isTeamDeferral(c.segment || ''));
        for (const c of claims) problems.push(`afirmación sin respaldo: "${String(c.segment).slice(0, 80)}"`);
      } catch (_) { /* the reviewer being down is not a problem with the reply */ }
    }
    return problems;
  }

  async function checkReplies() {
    const out = [];
    for (const business of watched()) {
      const key = `watch_replies_cursor_${business.id}`;
      const cursor = parseInt(getRuntimeConfig(key) || '0', 10) || 0;
      const since = new Date(now() - 65 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      const replies = getRepliesForAudit(business.id, cursor, since).slice(0, MAX_AUDIT);
      const flagged = [];
      for (const msg of replies) {
        let problems = [];
        try { problems = await auditReply(business, msg); } catch (e) { log(`biz=${business.id} audit failed msg=${msg.id}: ${e.message}`); }
        if (problems.length) flagged.push({ conv: msg.conversation_id, problems });
      }
      if (replies.length) setRuntimeConfig(key, String(Math.max(...replies.map((m) => m.id))));

      let unanswered = [];
      try {
        if (!business.bot_paused) {
          unanswered = getUnansweredConversations(business.id, 15, 75)
            .filter((c) => { try { return !isPhoneExcluded(business.id, c.customer_id); } catch (_) { return true; } });
        }
      } catch (e) { log(`biz=${business.id} unanswered check failed: ${e.message}`); }

      log(`biz=${business.id} replies=${replies.length} flagged=${flagged.length} unanswered=${unanswered.length}`);
      if (!flagged.length && !unanswered.length) { out.push({ id: business.id, replies: replies.length, flagged: 0, unanswered: 0 }); continue; }
      const parts = [];
      if (flagged.length) parts.push(`${flagged.length} de ${replies.length} respuestas de la última hora para revisar`);
      if (unanswered.length) parts.push(`${unanswered.length} conversación(es) con un mensaje sin responder hace más de 15 min`);
      const data = { negocio: business.name, resumen: parts.join('; ') };
      flagged.slice(0, 8).forEach((f, i) => { data[`respuesta_${i + 1}`] = `conversación #${f.conv}: ${f.problems.slice(0, 3).join(' | ')}`; });
      if (unanswered.length) data.sin_responder = unanswered.slice(0, 10).map((c) => `#${c.id}`).join(', ');
      await tell('watch_replies', data);
      out.push({ id: business.id, replies: replies.length, flagged: flagged.length, unanswered: unanswered.length });
    }
    return out;
  }

  return { watched, checkConnections, checkReplies, auditReply };
}

module.exports = { createWatch, KEY_LIST };
