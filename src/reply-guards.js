'use strict';

// Controles extra sobre la respuesta del bot, por negocio y apagados por defecto:
//   - catalog_guard_enabled: verificador de productos contra el catálogo estructurado
//     (sin llamadas al modelo) — src/catalog.js;
//   - claims_check_enabled: segunda pasada que busca afirmaciones o negaciones de datos
//     que no están cargados (una llamada corta a un modelo chico).
// Mismo mecanismo que el verificador de montos: si falla, UNA regeneración diciendo qué
// estuvo mal; si vuelve a fallar, se manda solo lo seguro y se deriva al equipo.
// Para un negocio sin estas opciones, apply() ni se llama.

const catalog = require('./catalog');

function enabledFor(business) {
  return !!business && (!!business.catalog_guard_enabled || !!business.claims_check_enabled);
}

// Información cargada, tal como la ve el revisor de afirmaciones.
function buildInfoText(business, runtimeCtx) {
  const parts = [`Negocio: ${business.name}`];
  if (business.business_context) parts.push(`QUÉ HACE O VENDE:\n${business.business_context}`);
  if (business.pricing_info) parts.push(`PRECIOS Y SERVICIOS:\n${business.pricing_info}`);
  if (runtimeCtx && runtimeCtx.catalogSummary) parts.push(runtimeCtx.catalogSummary);
  if (runtimeCtx && runtimeCtx.hoursText) parts.push(`HORARIO:\n${runtimeCtx.hoursText}`);
  if (business.owner_rules) parts.push(`REGLAS DEL DUEÑO:\n${business.owner_rules}`);
  for (const d of (runtimeCtx && runtimeCtx.documents) || []) parts.push(`DOCUMENTO ${d.name}:\n${d.text}`);
  return parts.join('\n\n');
}

function buildClaimsNote(claims) {
  const list = claims.map((c) => `- "${c.segment}"${c.detail ? ` (${c.detail})` : ''}`).join('\n');
  return `CORRECCIÓN OBLIGATORIA: tu respuesta anterior afirmaba o negaba cosas que NO están en la información cargada del negocio:\n${list}\nRespondé de nuevo al último mensaje del cliente. Lo que no está cargado no se afirma, no se niega y no se explica: decí que eso lo confirma el equipo. Lo que SÍ está cargado, respondelo normalmente.`;
}

/**
 * @param {object} p
 * @param {object} p.business
 * @param {string} p.reply                    respuesta ya pasada por el verificador de montos
 * @param {string} p.userText                 último mensaje del cliente
 * @param {object} p.runtimeCtx
 * @param {(note:string)=>Promise<string>} p.regenerate
 * @param {(reply:string)=>Array} p.groundCheck      verificador de montos sobre una regeneración
 * @param {(args:object)=>Promise<Array>} p.claimsJudge  revisor de afirmaciones (llamada al modelo)
 * @returns {Promise<{reply, deferred, regenerations, catalog:{first,second}, claims:{first,second}, ms}>}
 */
async function apply({ business, reply, userText, runtimeCtx, regenerate, groundCheck, claimsJudge }) {
  const t0 = Date.now();
  const out = { reply, deferred: false, regenerations: 0, catalog: { first: [], second: [] }, claims: { first: [], second: [] }, judgeMs: 0, ms: 0 };
  const cat = catalog.catalogFor(business);
  const productCheck = (r) => (cat ? catalog.checkReply(r, cat.idx) : []);
  const tryRegenerate = async (note) => {
    out.regenerations++;
    try {
      const r = await regenerate(note);
      if (typeof r !== 'string' || !r.trim()) return null;
      if (groundCheck && groundCheck(r).length > 0) return null; // la regeneración inventó un monto: no sirve
      return r;
    } catch (_) { return null; }
  };
  const trim = (r, violations) => { out.deferred = true; return catalog.safeReply(r, violations).text; };

  // 1) Productos (sin llamadas al modelo).
  if (cat) {
    out.catalog.first = productCheck(out.reply);
    if (out.catalog.first.length) {
      const retry = await tryRegenerate(catalog.buildCatalogNote(out.catalog.first));
      if (retry) {
        out.catalog.second = productCheck(retry);
        out.reply = out.catalog.second.length ? trim(retry, out.catalog.second) : retry;
      } else {
        out.reply = trim(out.reply, out.catalog.first);
      }
    }
  }

  // 2) Afirmaciones no cargadas.
  if (business.claims_check_enabled && claimsJudge) {
    const info = buildInfoText(business, runtimeCtx);
    const judge = async (r) => {
      const j0 = Date.now();
      try { return await claimsJudge({ business, info, userText, reply: r }); }
      catch (_) { return []; } // si el revisor falla, no frena la respuesta
      finally { out.judgeMs += Date.now() - j0; }
    };
    out.claims.first = await judge(out.reply);
    if (out.claims.first.length) {
      const retry = await tryRegenerate(buildClaimsNote(out.claims.first));
      if (retry && productCheck(retry).length === 0) {
        out.claims.second = await judge(retry);
        out.reply = out.claims.second.length ? trim(retry, out.claims.second) : retry;
      } else {
        out.reply = trim(out.reply, out.claims.first);
      }
    }
  }
  out.ms = Date.now() - t0;
  return out;
}

const summarize = (vs) => vs.map((v) => `${v.type}:${String(v.value || '').slice(0, 40)}`).join(' | ').slice(0, 300);

module.exports = { enabledFor, apply, buildInfoText, buildClaimsNote, summarize };
