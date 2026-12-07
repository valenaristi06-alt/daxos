'use strict';

// Catálogo del socio (Pupi): las propiedades / productos que el negocio tiene cargados en el
// sistema del socio, traídos en el momento para contestar.
//
// Un negocio creado por el socio (crm_user_id) puede tener en el sistema del socio un catálogo
// que no entra en "Archivos para el asistente" (una inmobiliaria con 1.100 propiedades). Antes
// de contestar cada mensaje, Daxos le manda al socio lo último que escribió el cliente y el
// socio devuelve, ya escrito como texto, lo que coincide (con precio y enlace exactos). Ese
// texto se suma al contexto del mensaje (src/claude.js) y a las fuentes del verificador
// (src/grounding.js), así los precios y enlaces que salgan de ahí son válidos.
//
//   PARTNER_CATALOG_URL   p. ej. https://pupi-pi.vercel.app/api/daxos/propiedades
//   PARTNER_CRM_KEY       la misma clave del socio, ahora de Daxos hacia el socio (Bearer)
//
// Sin PARTNER_CATALOG_URL no hace nada. Si el socio no responde a tiempo o responde mal, no
// hay bloque y la respuesta sale como siempre: esto nunca deja a un cliente sin respuesta.
// Si el socio dice que ese negocio no tiene catálogo ({ catalogo: false }), no se le vuelve
// a preguntar por unas horas.

const TIMEOUT_MS = Number(process.env.PARTNER_CATALOG_TIMEOUT_MS) || 4000;
const NO_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TEXT = 12000;
const noCatalogUntil = new Map(); // business.id → epoch ms

function catalogUrl() {
  const raw = (process.env.PARTNER_CATALOG_URL || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol === 'https:' || (local && process.env.NODE_ENV !== 'production')) return u.href;
  } catch (_) {}
  return null;
}

function enabled() { return !!(catalogUrl() && process.env.PARTNER_CRM_KEY); }

/**
 * @param {object} p
 * @param {object} p.business        negocio (solo los creados por el socio: crm_user_id)
 * @param {string} p.ownerEmail      mail de la cuenta dueña (el mismo de su cuenta en el socio)
 * @param {string[]} p.customerTexts lo que escribió el cliente, del más viejo al más nuevo
 * @param {Function} [p.fetchImpl]   para tests
 * @returns {Promise<{ text: string, refs: number[], total: number } | null>}
 */
async function lookup({ business, ownerEmail, customerTexts, fetchImpl } = {}) {
  const url = catalogUrl();
  const key = process.env.PARTNER_CRM_KEY;
  if (!url || !key || !business || !business.crm_user_id || !ownerEmail) return null;
  const until = noCatalogUntil.get(business.id);
  if (until && until > Date.now()) return null;

  const mensajes = (customerTexts || [])
    .filter((t) => typeof t === 'string' && t.trim() && !/^\[(revoke|media:[a-z]+)\]$/.test(t.trim()))
    .slice(-6)
    .map((t) => t.slice(0, 1500));
  if (!mensajes.length) return null;

  const f = fetchImpl || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await f(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: String(ownerEmail).toLowerCase(), crm_user_id: String(business.crm_user_id), mensajes, formato: 'tarjetas' }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.log(`[partner-catalog] biz=${business.id} status=${res.status}`);
      return null;
    }
    const data = await res.json();
    if (!data || data.catalogo === false) {
      noCatalogUntil.set(business.id, Date.now() + NO_CATALOG_TTL_MS);
      return null;
    }
    const text = typeof data.texto === 'string' ? data.texto.trim().slice(0, MAX_TEXT) : '';
    if (!text) return null;
    const refs = Array.isArray(data.refs) ? data.refs.filter((n) => Number.isFinite(n)).slice(0, 20) : [];
    const cards = parseCards(data.tarjetas);
    console.log(`[partner-catalog] biz=${business.id} total=${Number(data.total) || 0} refs=${refs.length} cards=${cards.length}`);
    return { text, refs, total: Number(data.total) || 0, cards };
  } catch (err) {
    console.log(`[partner-catalog] biz=${business.id} error=${err && err.name === 'AbortError' ? 'timeout' : 'fetch'}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── Tarjetas: cada propiedad como foto con su texto abajo (2026-12-07) ─────────────────────────
//
// El socio devuelve, junto con el bloque de texto, cada propiedad lista para WhatsApp:
//   { ref, foto: "https://…jpg" | null, texto: "*Título*\nTipo en Zona\n2 dormitorios · 53 m²\nVenta USD …\nhttps://…" }
// El modelo NUNCA escribe esos datos: pone [ENVIAR_PROPIEDAD: <ref>] y el sistema manda la tarjeta
// tal como vino del socio. Una ref que el socio no devolvió en ESTE mensaje no se manda.

const CARDS_MAX_PER_REPLY = 5;
const CARD_TEXT_MAX = 1024;              // tope de WhatsApp para el texto de una foto
const PHOTO_MAX_BYTES = 5 * 1024 * 1024; // tope de WhatsApp para una imagen
const PHOTO_TIMEOUT_MS = 8000;
const SERVICE_WINDOW_SEC = 24 * 60 * 60;
const TAG_RE = /\[ENVIAR_PROPIEDAD:\s*\[?\s*(?:ref\.?\s*)?#?\s*([^\[\]]*?)\s*\]?\s*\]/gi;

function _photoUrlOk(raw) {
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    return u.protocol === 'https:' || (local && process.env.NODE_ENV !== 'production');
  } catch (_) { return false; }
}

function parseCards(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list.slice(0, 20)) {
    const ref = Number(c && c.ref);
    const texto = typeof (c && c.texto) === 'string' ? c.texto.trim().slice(0, CARD_TEXT_MAX) : '';
    if (!Number.isFinite(ref) || !texto || out.some(x => x.ref === ref)) continue;
    out.push({ ref, texto, foto: typeof c.foto === 'string' && _photoUrlOk(c.foto) ? c.foto : null });
  }
  return out;
}

/**
 * Lee cada [ENVIAR_PROPIEDAD: ref] de la respuesta. Devuelve el texto SIN etiquetas (siempre, aunque
 * no haya tarjetas: nunca le llega una etiqueta al cliente) y las tarjetas a mandar: solo refs que el
 * socio devolvió para este mensaje, ninguna ya mandada en esta conversación, sin repetir, como mucho `max`.
 */
function pickCards(reply, cards, sentRefs, max = CARDS_MAX_PER_REPLY) {
  const out = { text: String(reply || ''), cards: [], unknown: [], repeated: [], overLimit: [] };
  const sent = new Set((sentRefs || []).map(Number));
  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(out.text)) !== null) {
    const ref = Number(String(m[1]).replace(/[^\d]/g, ''));
    const card = (cards || []).find(c => c.ref === ref);
    if (!card) { out.unknown.push(m[1]); continue; }
    if (sent.has(ref) || out.cards.some(c => c.ref === ref)) { out.repeated.push(ref); continue; }
    if (out.cards.length >= max) { out.overLimit.push(ref); continue; }
    out.cards.push(card);
  }
  out.text = out.text.replace(TAG_RE, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

/** Instrucciones para el modelo (van en el bloque dinámico, junto a las propiedades). */
function cardsNote(cards, sentCards, max = CARDS_MAX_PER_REPLY) {
  if (!cards || !cards.length) return '';
  const lines = [
    'CÓMO MOSTRAR PROPIEDADES EN WHATSAPP: cuando le muestres propiedades al cliente, escribí una o dos líneas cortas de introducción (sin precios, sin links y sin describirlas una por una) y después, cada una en su propia línea, la etiqueta [ENVIAR_PROPIEDAD: número de Ref.] de cada propiedad que quieras mostrar, por ejemplo [ENVIAR_PROPIEDAD: ' + cards[0].ref + ']. El sistema la manda como foto con el título, la zona, los dormitorios, los metros, el precio y el link exactos: vos no escribas esos datos.',
    `- Lo normal son 3; como mucho ${max} por respuesta. Solo números de Ref. de la lista de propiedades de arriba.`,
    '- Si el cliente pregunta un dato de una propiedad (si tiene garage, en qué piso está, si acepta mascotas), contestalo en texto con la ficha y sin etiqueta.',
    '- Si no hay ninguna que coincida con lo que pide, decilo y preguntale qué puede ajustar (zona, presupuesto, dormitorios o fechas).',
  ];
  if (sentCards && sentCards.length) {
    lines.push(`- YA MANDADAS EN ESTA CONVERSACIÓN, en este orden (no las vuelvas a mandar; si quiere verla de nuevo, decile que está más arriba en el chat): ${sentCards.map((c, i) => `${i + 1}) Ref. ${c.ref}${c.title ? ` — ${c.title}` : ''}`).join('; ')}.`);
  }
  return lines.join('\n');
}

/** Primera línea de la tarjeta sin formato (para la lista de "ya mandadas"). */
function cardTitle(texto) {
  return String(texto || '').split('\n')[0].replace(/[*_~`]+/g, '').trim().slice(0, 120);
}

/**
 * Ventana de atención de WhatsApp: los mensajes libres (texto, fotos) solo se pueden mandar dentro de
 * las 24 horas desde el último mensaje del cliente. `msgTimestamp` (segundos) es el mensaje que se está
 * contestando; sin él, se está contestando en el momento. Se deja un margen de 10 minutos.
 */
function withinServiceWindow(msgTimestamp, nowMs = Date.now()) {
  if (msgTimestamp == null || !Number.isFinite(Number(msgTimestamp))) return true;
  return (nowMs / 1000) - Number(msgTimestamp) < SERVICE_WINDOW_SEC - 600;
}

/** Baja la foto de portada. null si no se pudo (la tarjeta sale entonces como texto). */
async function fetchPhoto(url, { fetchImpl, timeoutMs = PHOTO_TIMEOUT_MS } = {}) {
  if (!url || !_photoUrlOk(url)) return null;
  const f = fetchImpl || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await f(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) return null;
    const len = Number(res.headers && res.headers.get && res.headers.get('content-length'));
    if (len && len > PHOTO_MAX_BYTES) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length || buffer.length > PHOTO_MAX_BYTES) return null;
    // Solo JPG o PNG (lo que WhatsApp acepta como foto), mirando el archivo y no lo que dice el servidor.
    const isJpg = buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
    if (!isJpg && !isPng) return null;
    return { buffer, mime: isPng ? 'image/png' : 'image/jpeg', ext: isPng ? 'png' : 'jpg' };
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function _reset() { noCatalogUntil.clear(); }

module.exports = {
  lookup, enabled, _reset,
  parseCards, pickCards, cardsNote, cardTitle, withinServiceWindow, fetchPhoto,
  CARDS_MAX_PER_REPLY,
};
