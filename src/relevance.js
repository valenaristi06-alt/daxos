'use strict';

// "Respondé lo que te preguntaron": control sobre la respuesta del bot, para todos los negocios.
//
// Una llamada corta a un modelo chico (el revisor) mira el último mensaje del cliente y la
// respuesta, y dice (1) si la respuesta contesta lo que el cliente pidió y (2) qué datos del
// negocio agrega que el cliente no pidió. Si falla: UNA regeneración diciendo qué estuvo mal;
// si sigue mal, se manda lo seguro (sin los datos no pedidos) o, si no contesta, se le dice al
// cliente que se le avisa al equipo y se avisa al dueño ([DATO_PENDIENTE]).
//
// Si el revisor falla (error, timeout, respuesta rara), la respuesta sale como estaba: este
// control nunca deja a un cliente sin respuesta.

const catalog = require('./catalog');
const { isTeamDeferral, norm: gnorm } = require('./grounding');

// Pedidos que solo puede contestar el equipo o el dueño: lo que el cliente debe, sus papeles, o
// algo que se hizo o se habló fuera de lo cargado. La respuesta tiene que decir que se lo pasa
// el equipo (y se avisa al dueño). Chequeo por código: el revisor a veces los deja pasar.
const _DIAS = '(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)';
const OWNER_ONLY_RE = new RegExp([
  '\\bcuanto (?:te |le |les )?(?:debo|debemos|adeudo)\\b',
  '\\b(?:mi|el|de|del) saldo\\b',
  '\\b(?:la|mi|el) (?:factura|boleta|recibo)\\b',
  `\\blo (?:de|del) (?:hoy|ayer|anteayer|la otra vez|el otro dia|${_DIAS}|el ${_DIAS}|la semana pasada)\\b`,
  '\\blo que (?:hablamos|quedamos|acordamos|charlamos|me (?:dijiste|dijo|dijeron|pasaste|comentaste|prometiste))\\b',
  '\\bque (?:me (?:dijiste|dijo la|dijo el|dijeron|comentaste|prometiste)|hablamos|quedamos|acordamos)\\b',
  '\\bya esta lo (?:mio|nuestro)\\b',
  '\\b(?:numero|codigo) de seguimiento\\b',
].join('|'));
function isOwnerOnlyRequest(text) { return OWNER_ONLY_RE.test(gnorm(text)); }
// "Avisales vos", "consultalo con ellos": le pasa el trabajo al cliente. Avisar al equipo es
// automático, así que eso no cuenta como derivar.
const PUSH_TO_CLIENT_RE = /\b(avisales|avisale|consultal[oa]s?|consultales|consultes|consultalo|preguntales|preguntale|preguntes|comunicate|comuniquese|escribiles|escribile|llamalos|contactalos|contactate)\b/;
function isDeferral(reply) {
  if (PUSH_TO_CLIENT_RE.test(gnorm(visibleText(reply)))) return false;
  return /\[(DATO_PENDIENTE|NEEDS_HUMAN)\]/.test(String(reply || '')) || isTeamDeferral(reply);
}

const FALLBACK = 'Le aviso al equipo para que te responda eso y te escriben por acá.';

function relevanceMode() {
  const m = String(process.env.RELEVANCE_MODE || 'enforce').toLowerCase();
  return ['enforce', 'log', 'off'].includes(m) ? m : 'enforce';
}

function visibleText(r) { return _visible(r); }
// Lo que lee el revisor: las propiedades del socio salen aparte como foto con su ficha
// ([ENVIAR_PROPIEDAD: ref], ver src/partner-catalog.js). Sin esto, "Te paso estas opciones:" solo
// parecería no contestar nada y el revisor la cambiaría por una derivación.
const _forJudge = (r) => _visible(String(r || '').replace(/\[ENVIAR_PROPIEDAD:\s*([^\]]*?)\s*\]/gi,
  '(se le manda aparte, con foto, la ficha de la propiedad Ref. $1: título, zona, dormitorios, metros, precio y link)'));
const _visible = (r) => String(r || '').replace(/\[[A-Z][A-Z_0-9]*(?::[^\]]*)?\]\n?/g, '').replace(/\|\|\|/g, '\n').trim();

// Últimos mensajes de la conversación, como los ve el revisor (sin teléfonos).
function recentContext(history, max = 8) {
  const mask = (s) => String(s || '').replace(/\+?\d[\d\s-]{6,}\d/g, '[tel]');
  return (history || [])
    .filter((m) => m && m.content && !/^\[(revoke|media:[a-z]+)\]$/.test(String(m.content).trim()))
    .slice(-max)
    .map((m) => `${m.role === 'assistant' ? 'NEGOCIO' : 'CLIENTE'}: ${mask(m.content).replace(/\s+/g, ' ').slice(0, 400)}`)
    .join('\n');
}

function buildNote({ userText, verdict }) {
  const parts = [`CORRECCIÓN OBLIGATORIA — el último mensaje del cliente es: «${String(userText || '').slice(0, 600)}».`];
  if (verdict.pedido) parts.push(`Lo que pide: ${verdict.pedido}.`);
  if (!verdict.responde) parts.push(`Tu respuesta anterior NO contestaba eso${verdict.motivo ? ` (${verdict.motivo})` : ''}.`);
  if (verdict.extras.length) parts.push(`Tu respuesta anterior agregaba datos que el cliente no pidió: ${verdict.extras.map((e) => `"${e}"`).join(', ')}. Sacalos.`);
  parts.push('Escribí la respuesta de nuevo contestando exactamente lo que pide, con lo cargado o con lo que ya está en la conversación. Si no lo tenés (por ejemplo un presupuesto, una factura, un monto que debe, algo que habló con el equipo o con el dueño), decile que le avisás al equipo para que se lo pase y poné [DATO_PENDIENTE] al final, en una línea aparte. No hables de otros temas ni agregues dirección, horarios, teléfonos, precios, promociones ni otros datos que no pidió (salvo lo que las REGLAS DEL NEGOCIO mandan decir en esta situación).');
  return parts.join(' ');
}

// Saca de la respuesta las oraciones con datos no pedidos. null si no se pueden ubicar o no queda nada.
function trimExtras(reply, extras) {
  const segs = [];
  for (const e of extras) {
      const t = String(e || '').trim();
    if (!t) continue;
    if (String(reply).includes(t)) segs.push({ segment: t });
    else return null;
  }
  if (!segs.length) return null;
  // Sin línea de derivación: lo quitado no era un dato faltante, era un dato que nadie pidió.
  const r = catalog.removeSegments(String(reply), segs.map((s) => s.segment));
  if (r.empty) return null;
  // Si se iría parte de lo que anuncia una línea que termina en ":" ("Tenés tres opciones:"),
  // no se recorta: mejor la respuesta entera que un anuncio colgando sin lo anunciado.
  if (leavesDanglingIntro(String(reply), r.text)) return null;
  return r.text;
}

// ¿Quedó una línea que presenta algo ("…:") sin todo lo que venía abajo?
function leavesDanglingIntro(original, trimmed) {
  const lines = original.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const intro = lines[i].trim();
    if (!intro.endsWith(':') || !trimmed.includes(intro)) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    // El bloque anunciado: los renglones que siguen hasta un renglón vacío.
    for (; j < lines.length && lines[j].trim(); j++) {
      if (!trimmed.includes(lines[j].trim())) return true;
    }
  }
  return false;
}

// Un "dato no pedido" tiene que ser un dato concreto del negocio. Preguntas, cortesía y frases
// sin datos no cuentan aunque el revisor las liste (el revisor marca de más).
const DATA_SIGNAL_RE = /\d|\$|@|www\.|https?:|\b(calle|ruta|avenida|av\.|bvar|entre|km|esquina|direcci[oó]n|local|sede|sucursal|showroom|horario|abiert|cerrad|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|transferencia|efectivo|tarjeta|d[eé]bito|cr[eé]dito|cuotas|mercado ?pago|promo|descuento|oferta|env[ií]o|instagram|facebook|web|p[aá]gina|tel[eé]fono|celular|whatsapp|mail|correo|servicios?|productos?|precios?|modelos?)\b/i;
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

function locate(reply, x) {
  const t = String(x || '').trim();
  if (!t) return null;
  if (String(reply).includes(t)) return t;
  const core = t.replace(/[.!?…]+$/, '');
  return core.length >= 4 && String(reply).includes(core) ? core : null;
}

function normalizeVerdict(v, reply) {
  if (!v || typeof v.responde !== 'boolean') return null;
  const answer = locate(reply, v.frase_que_contesta);
  // Si el revisor cita una frase que está en la respuesta y contesta, contesta (el revisor a
  // veces dice false igual). Si no cita nada, vale lo que dijo.
  const responde = v.responde || (answer != null && answer.replace(/[^\p{L}\p{N}]/gu, '').length >= 8);
  const nAnswer = norm(answer);
  const extras = [];
  for (const x of Array.isArray(v.datos_no_pedidos) ? v.datos_no_pedidos : []) {
    const seg = locate(reply, x);
    if (!seg || seg.length < 4) continue;
    if (/[?¿]/.test(seg)) continue;                         // pregunta al cliente
    if (!DATA_SIGNAL_RE.test(seg)) continue;               // sin datos concretos
    const n = norm(seg);
    if (nAnswer && (nAnswer.includes(n) || n.includes(nAnswer))) continue; // es lo que contesta
    if (!extras.includes(seg)) extras.push(seg);
  }
  return { responde, extras, pedido: String(v.pedido || '').slice(0, 200), motivo: String(v.motivo || '').slice(0, 200) };
}

/**
 * @param {object} p
 * @param {string} p.reply          respuesta ya pasada por los otros controles (con marcadores)
 * @param {string} p.userText       último mensaje del cliente
 * @param {Array}  p.history        historial que vio el modelo
 * @param {string} [p.ownerRules]   reglas del dueño (lo que manda decir no cuenta como "no pedido")
 * @param {(args)=>Promise<object>} p.judge        revisor (llamada al modelo)
 * @param {(note)=>Promise<string>} p.regenerate   regenera con una nota de corrección
 * @param {(reply)=>Array} [p.groundCheck]         verificador de datos inventados sobre la regeneración
 * @returns {Promise<{reply, action, first, second, regenerated, ms}>}
 *   action: ok | regenerated | trimmed | kept | deferred | logged | skipped | error
 */
async function apply({ reply, userText, history, ownerRules, judge, regenerate, groundCheck, mode = relevanceMode() }) {
  const t0 = Date.now();
  const out = { reply, action: 'ok', first: null, second: null, regenerated: false, ms: 0 };
  const done = () => { out.ms = Date.now() - t0; return out; };
  if (mode === 'off' || !visibleText(reply) || !String(userText || '').trim()) { out.action = 'skipped'; return done(); }

  const context = recentContext(history);
  const ownerOnly = isOwnerOnlyRequest(userText);
  const ask = async (r) => {
    let v = null;
    // Los datos "no pedidos" se buscan solo en el texto que escribió el modelo: la ficha de una
    // propiedad mandada aparte no se recorta.
    try { v = normalizeVerdict(await judge({ context, userText, reply: _forJudge(r), ownerRules }), visibleText(r)); }
    catch (_) { v = null; }
    if (ownerOnly && !isDeferral(r)) {
      // Lo pide algo que solo sabe el equipo y la respuesta no deriva: no contesta, diga lo que diga el revisor.
      v = { ...(v || { extras: [], pedido: '' }), responde: false, motivo: 'pide algo que solo sabe el equipo (lo que debe, una factura o algo que se hizo o se habló) y la respuesta no dice que se lo pasa el equipo' };
    }
    return v;
  };
  const bad = (v) => v && (!v.responde || v.extras.length > 0);

  out.first = await ask(reply);
  if (!out.first) { out.action = 'error'; return done(); }
  if (!bad(out.first)) return done();
  if (mode === 'log') { out.action = 'logged'; return done(); }

  let retry = null;
  try { retry = await regenerate(buildNote({ userText, verdict: out.first })); } catch (_) { retry = null; }
  out.regenerated = retry != null;
  if (typeof retry === 'string' && retry.trim() && !(groundCheck && groundCheck(retry).length)) {
    out.second = await ask(retry);
    if (out.second && !bad(out.second)) { out.reply = retry; out.action = 'regenerated'; return done(); }
    if (out.second && out.second.responde) {
      // Contesta, pero sigue agregando datos que no pidió: se mandan sin esas oraciones.
      const trimmed = trimExtras(retry, out.second.extras);
      if (trimmed) { out.reply = trimmed; out.action = 'trimmed'; return done(); }
    }
    if (!out.second) { out.reply = retry; out.action = 'regenerated'; return done(); } // revisor caído: la regeneración ya corrigió lo marcado
  }
  if (out.first.responde) {
    // La primera ya contestaba; el problema eran solo datos no pedidos. Nunca se cambia una
    // respuesta que contesta por una derivación (el revisor a veces se contradice en la segunda
    // pasada): se mandan sin esas oraciones o, si no se pueden quitar, tal cual.
    const trimmed = trimExtras(reply, out.first.extras);
    out.reply = trimmed || reply;
    out.action = trimmed ? 'trimmed' : 'kept';
    return done();
  }
  // Sigue sin contestar lo que preguntó: se le dice que se avisa al equipo y se avisa al dueño.
  out.reply = `${FALLBACK}\n[DATO_PENDIENTE]`;
  out.action = 'deferred';
  return done();
}

const summarize = (v) => (v ? `responde=${v.responde} extras=${v.extras.length}${v.extras.length ? ':' + v.extras.map((e) => e.slice(0, 30)).join('|') : ''}` : 'n/a');

module.exports = { isOwnerOnlyRequest, isDeferral, apply, relevanceMode, buildNote, recentContext, visibleText, trimExtras, leavesDanglingIntro, normalizeVerdict, summarize, FALLBACK };
