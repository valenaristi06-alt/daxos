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
const { isTeamDeferral } = require('./grounding');
const DEFER_LINE = 'Lo demás te lo confirma el equipo.';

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

// Autocorrecciones a la vista ("perdón, en realidad…", "espera", "---"): el cliente no puede
// ver al bot corrigiéndose. Chequeo por texto, sin modelo.
const SELF_FIX_RE = /\b(en realidad|perd[oó]n|disculp[aá]|me corrijo|mejor dicho|d[eé]jame (?:darte|ordenar|corregir|revisar)|espera|esper[aá]|me equivoqu[eé]|corrijo|voy a ser claro)\b|^\s*-{3,}\s*$/i;
function checkSelfCorrections(reply) {
  const out = [];
  for (const line of String(reply).split('\n')) {
    for (const sen of line.split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ¿¡])/)) {
      const t = sen.trim();
      if (t && SELF_FIX_RE.test(t)) out.push({ type: 'autocorreccion', value: t.slice(0, 40), detail: `te corregiste a la vista del cliente: "${t.slice(0, 80)}"`, segment: t });
    }
  }
  return out;
}
function buildSelfFixNote(v) {
  return `CORRECCIÓN OBLIGATORIA: en tu respuesta anterior te corregiste a la vista del cliente (${v.map((x) => `"${x.value}"`).join(', ')}). El cliente solo ve el mensaje final: escribí la respuesta una sola vez, ya correcta, sin "en realidad", "perdón", "espera" ni separadores. Revisá los datos contra la lista antes de escribir.`;
}

// Respuesta que el verificador de montos iba a reemplazar entera: se sacan solo las oraciones
// que traen el dato inventado. Devuelve el texto seguro + derivación, o null si no queda nada.
function rescueUngrounded(retry, violations) {
  const text = String(retry || '');
  const segments = [];
  for (const v of violations || []) {
    const val = String(v.value || '').trim();
    if (val && text.includes(val)) segments.push(val);
    else return null; // no se puede ubicar el dato: mejor el reemplazo completo de siempre
  }
  if (!segments.length) return null;
  const safe = catalog.safeReply(text, segments.map((s) => ({ segment: s })));
  return safe.gutted ? null : safe.text;
}

// Frases que nunca son una afirmación no cargada: derivar o decir que el dato no está.
const NOT_LOADED_RE = /confirma (el|alguien del) equipo|te lo (confirma|aclara|pasa)|lo confirm[ao]|no (tengo|tenemos|esta|estan|figura|figuran|hay)\b[^.]*\b(cargad|publicad|especificad|ese dato|catalogo|lista)/;

const isNotLoadedStatement = (segment) => NOT_LOADED_RE.test(catalog.squashText(String(segment || '')));

// "10 mil pesos", "15mil" → "$10.000 $15.000": el monto que dijo el cliente, en cifras.
function spelledAmounts(text) {
  const out = [];
  const re = /(\d{1,3})\s?mil\b/gi;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(`$${m[1]}.000`);
  return out.join(' ');
}

function buildClaimsNote(claims) {
  const list = claims.map((c) => `- "${c.segment}"${c.detail ? ` (${c.detail})` : ''}`).join('\n');
  return `CORRECCIÓN OBLIGATORIA: tu respuesta anterior afirmaba o negaba cosas que NO están en la información cargada del negocio:\n${list}\nRespondé de nuevo al último mensaje del cliente. Lo que no está cargado no se afirma, no se niega y no se explica: decí que eso lo confirma el equipo, sin prometer cuándo (nada de "ahora", "enseguida" ni "en breve"). Mantené igual todo lo demás de tu respuesta (lo que SÍ está cargado se responde completo): cambiá solo esas frases.`;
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
      const bad = groundCheck ? groundCheck(r) : [];
      if (bad.length === 0) return r;
      // La regeneración trajo un monto que no está cargado: se le saca esa oración y se usa
      // el resto (mejor que descartarla entera y quedarse sin respuesta).
      const rescued = rescueUngrounded(r, bad);
      if (rescued) { out.deferred = true; return rescued; }
      return null;
    } catch (_) { return null; }
  };
  const trim = (r, violations) => {
    out.deferred = true;
    const text = catalog.safeReply(r, violations).text;
    // Si lo que quedó ya deriva al equipo, no se repite la derivación en otro renglón.
    const lines = text.split('\n');
    const i = lines.findIndex((l) => l.trim() === DEFER_LINE);
    if (i > 0) {
      const rest = lines.filter((_, k) => k !== i).join('\n').trim();
      if (isTeamDeferral(rest)) return rest.replace(/\n{3,}/g, '\n\n');
    }
    return text;
  };

  // 1) Productos y autocorrecciones a la vista (sin llamadas al modelo).
  {
    const check = (r) => [...productCheck(r), ...checkSelfCorrections(r)];
    out.catalog.first = check(out.reply);
    if (out.catalog.first.length) {
      const prod = out.catalog.first.filter((v) => v.type !== 'autocorreccion');
      const self = out.catalog.first.filter((v) => v.type === 'autocorreccion');
      const note = [prod.length ? catalog.buildCatalogNote(prod) : null, self.length ? buildSelfFixNote(self) : null].filter(Boolean).join('\n');
      const retry = await tryRegenerate(note);
      if (retry) {
        out.catalog.second = check(retry);
        out.reply = out.catalog.second.length ? trim(retry, out.catalog.second) : retry;
      } else {
        out.reply = trim(out.reply, out.catalog.first);
      }
    }
  }

  // 2) Afirmaciones no cargadas.
  if (business.claims_check_enabled && claimsJudge) {
    const info = buildInfoText(business, runtimeCtx);
    // El revisor puede marcar de más. Dos filtros por código, sin modelo:
    //  - nunca es una falla decir que algo no está cargado o que lo confirma el equipo;
    //  - un renglón de producto que el verificador del catálogo da por bueno (modelo + precio
    //    que coinciden) es un dato cargado, diga lo que diga el revisor.
    const keep = (c) => {
      const t = catalog.squashText(c.segment);
      if (NOT_LOADED_RE.test(t) || isTeamDeferral(c.segment)) return false;
      if (cat && catalog.isVerifiedCatalogLine(c.segment, cat.idx, c.fullReply)) return false;
      return true;
    };
    const judge = async (r) => {
      const j0 = Date.now();
      try { return (await claimsJudge({ business, info, userText, reply: r })).map((c) => ({ ...c, fullReply: r })).filter(keep); }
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

// ── Derivar sin prometer plazos (todos los negocios, sin modelo) ──
// El asistente no sabe cuándo va a contestar el equipo. En una oración que deriva ("el equipo
// te pasa los datos ahora", "te escriben en breve") se quita la promesa de tiempo y queda la
// derivación. No toca oraciones que no derivan ni "en cuanto puedan" (no promete un plazo).
const DEFER_SENTENCE_RE = /\b(equipo|alguien del negocio|una persona del negocio)\b|\bte (lo |los |la |las )?(escrib|respond|contest|avis|confirm|pas|mand|llam)\w*n\b|\bte lleg\w+\b/i;
const TIME_PROMISE_RE = /\b(ahora mismo|ahora|ya mismo|en ?seguida|en breve|al toque|en un (?:momento|momentito|ratito|rato|minuto|segundo|toque)|en (?:dos|unos|pocos|un par de) (?:segundos|minutos)|en minutos|cuanto antes|lo antes posible|a la brevedad)\b/gi;
const NOT_A_PROMISE_BEFORE_RE = /\b(por|hasta|de|desde|para|hasta)\s+$/i;
function softenDeferralPromises(reply) {
  if (!reply || typeof reply !== 'string') return reply;
  return reply.split('\n').map((line) => {
    if (/^\s*\[[A-Z_]+(?::[^\]]*)?\]\s*$/.test(line)) return line;
    return line.split(/(?<=[.!?…])\s+/).map((sent) => {
      if (!DEFER_SENTENCE_RE.test(sent)) return sent;
      let out = sent.replace(TIME_PROMISE_RE, (m, _w, off) => (NOT_A_PROMISE_BEFORE_RE.test(sent.slice(0, off)) ? m : ''));
      if (out === sent) return sent;
      out = out.replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').replace(/,\s*,/g, ',').replace(/^[\s,]+/, '').replace(/[\s,]+$/, '');
      if (out.replace(/[^\p{L}]/gu, '').length < 6) return sent; // no dejar la oración vacía
      if (/^\p{Lu}/u.test(sent.trimStart()) && /^\p{Ll}/u.test(out)) out = out[0].toUpperCase() + out.slice(1);
      return out;
    }).join(' ');
  }).join('\n');
}

const summarize = (vs) => vs.map((v) => `${v.type}:${String(v.value || '').slice(0, 40)}`).join(' | ').slice(0, 300);

module.exports = { softenDeferralPromises, isNotLoadedStatement, enabledFor, apply, buildInfoText, buildClaimsNote, summarize, checkSelfCorrections, rescueUngrounded, spelledAmounts };
