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
      body: JSON.stringify({ email: String(ownerEmail).toLowerCase(), crm_user_id: String(business.crm_user_id), mensajes }),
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
    console.log(`[partner-catalog] biz=${business.id} total=${Number(data.total) || 0} refs=${refs.length}`);
    return { text, refs, total: Number(data.total) || 0 };
  } catch (err) {
    console.log(`[partner-catalog] biz=${business.id} error=${err && err.name === 'AbortError' ? 'timeout' : 'fetch'}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function _reset() { noCatalogUntil.clear(); }

module.exports = { lookup, enabled, _reset };
