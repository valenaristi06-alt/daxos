'use strict';

// Canal Instagram: mensajes directos con la API de Instagram (inicio de sesión de Instagram).
//
// Cómo encaja con el resto de Daxos:
//  - Un cliente de Instagram es una conversación más; su customer_id es 'ig:<IGSID>'.
//  - El motor (processIncomingMessage) no cambia: recibe credenciales con provider
//    'instagram' y manda como siempre. whatsapp.js desvía a este módulo todo envío a un
//    destinatario 'ig:'. Los avisos al dueño (a su teléfono) siguen saliendo por el
//    WhatsApp del negocio, si tiene; si no, solo por mail.
//  - Nada de esto se activa para un negocio que no conectó Instagram.
//
// Documentación de Meta usada: Business Login for Instagram, Send Messages (messaging-api),
// Webhooks (setup y ejemplos). Límite de texto: 1000 bytes por mensaje.

const crypto = require('crypto');
const {
  logError, getBusinessById, getBusinessByPhoneNumberId, getInstagramToken, tryMarkProcessed,
} = require('./db');

const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
// Las pruebas redirigen a un servidor simulado; en producción se ignoran.
const GRAPH_BASE = (!IS_PROD && process.env.INSTAGRAM_GRAPH_BASE_URL) || 'https://graph.instagram.com';
const OAUTH_BASE = (!IS_PROD && process.env.INSTAGRAM_OAUTH_BASE_URL) || 'https://api.instagram.com';
const AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';
const API_VERSION = 'v26.0';
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages'];
const TEXT_MAX_BYTES = 1000;
const HTTP_TIMEOUT_MS = 15_000;

const IG_PREFIX = 'ig:';

function appUrl() { return process.env.APP_URL || 'https://daxos.lat'; }
function appId() { return process.env.INSTAGRAM_APP_ID || ''; }
function appSecret() { return process.env.INSTAGRAM_APP_SECRET || ''; }
function redirectUri() { return process.env.INSTAGRAM_REDIRECT_URI || `${appUrl()}/auth/instagram/callback`; }
// Token para que Meta verifique el webhook. Si no se configura uno, se deriva del secreto
// de la app (así no hace falta otra variable); el administrador lo ve en /admin/inicio.
function verifyToken() {
  if (process.env.INSTAGRAM_VERIFY_TOKEN) return process.env.INSTAGRAM_VERIFY_TOKEN;
  if (!appSecret()) return '';
  return 'dx' + crypto.createHmac('sha256', appSecret()).update('daxos-instagram-webhook').digest('hex').slice(0, 30);
}
function isConfigured() { return !!(appId() && appSecret()); }
// Cuando Meta apruebe la app para cualquier cuenta: INSTAGRAM_OPEN=1 y cualquier negocio
// puede conectar sin que el administrador lo habilite uno por uno.
function isOpenToAll() { return process.env.INSTAGRAM_OPEN === '1'; }
function webhookUrl() { return `${appUrl()}/webhook/instagram`; }

// ── Identificadores ─────────────────────────────────────────────────────────
function isIgCustomer(id) { return typeof id === 'string' && id.startsWith(IG_PREFIX); }
function customerIdFor(igsid) { return IG_PREFIX + String(igsid); }
function igsidOf(customerId) { return String(customerId).slice(IG_PREFIX.length); }
function isIgCreds(creds) { return !!creds && creds.provider === 'instagram'; }

// Credenciales del canal Instagram para un negocio. waFallback: su WhatsApp (para los
// avisos al dueño), o null si no tiene.
function credsFor(business) {
  const wa = business && business.phone_number_id
    ? { phoneNumberId: business.phone_number_id, wabaId: business.waba_id, accessToken: business.wa_access_token || undefined, provider: business.wa_provider || 'meta' }
    : null;
  return { provider: 'instagram', businessId: business.id, waFallback: wa };
}

// Negocio de unas credenciales (de Instagram o de WhatsApp).
function businessOf(creds) {
  if (!creds) return null;
  try {
    if (creds.businessId) return getBusinessById(creds.businessId);
    if (creds.phoneNumberId) return getBusinessByPhoneNumberId(creds.phoneNumberId);
  } catch (_) {}
  return null;
}

// ── Texto: Instagram acepta hasta 1000 bytes por mensaje ────────────────────
// Corta por párrafos, después por oraciones, después por palabras. Nunca parte una
// letra con tilde ni un emoji al medio.
function splitText(text, maxBytes = TEXT_MAX_BYTES) {
  const bytes = (s) => Buffer.byteLength(s, 'utf8');
  const clean = String(text == null ? '' : text).trim();
  if (!clean) return [];
  if (bytes(clean) <= maxBytes) return [clean];
  const out = [];
  let cur = '';
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; };
  const addPiece = (piece, sep) => {
    const candidate = cur ? cur + sep + piece : piece;
    if (bytes(candidate) <= maxBytes) { cur = candidate; return true; }
    return false;
  };
  for (const para of clean.split(/\n{2,}/)) {
    if (addPiece(para, '\n\n')) continue;
    push();
    if (bytes(para) <= maxBytes) { cur = para; continue; }
    for (const sentence of para.split(/(?<=[.!?…])\s+/)) {
      if (addPiece(sentence, ' ')) continue;
      push();
      if (bytes(sentence) <= maxBytes) { cur = sentence; continue; }
      for (const word of sentence.split(/\s+/)) {
        if (addPiece(word, ' ')) continue;
        push();
        if (bytes(word) <= maxBytes) { cur = word; continue; }
        // Una "palabra" más larga que el límite (un link enorme): se corta por caracteres.
        let chunk = '';
        for (const ch of Array.from(word)) {
          if (bytes(chunk + ch) > maxBytes) { out.push(chunk); chunk = ''; }
          chunk += ch;
        }
        cur = chunk;
      }
    }
  }
  push();
  return out;
}

// ── HTTP ────────────────────────────────────────────────────────────────────
async function _fetchJson(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function _apiError(tag, r) {
  const e = r && r.data && r.data.error;
  const msg = e ? `${e.code || ''} ${e.error_subcode || ''} ${e.message || ''}`.trim() : `status ${r && r.status}`;
  const err = new Error(`instagram ${tag}: ${msg}`);
  err.igCode = e && e.code;
  err.status = r && r.status;
  return err;
}

// ── Lo que mandó el asistente (para no confundir sus ecos con el dueño) ─────
// Cada mensaje enviado por la API vuelve como eco por el webhook. Se marca su id como
// procesado y, por si el eco llega antes que la respuesta, se recuerda el texto 5 minutos.
const _recentSends = new Map(); // `${bizId}:${igsid}` → [{ text, at }]
const RECENT_MS = 5 * 60_000;
function _rememberSend(bizId, igsid, text) {
  const key = `${bizId}:${igsid}`;
  const now = Date.now();
  const list = (_recentSends.get(key) || []).filter(x => now - x.at < RECENT_MS);
  list.push({ text: String(text || ''), at: now });
  _recentSends.set(key, list.slice(-20));
  if (_recentSends.size > 5000) _recentSends.clear();
}
function wasSentByAssistant(bizId, igsid, text) {
  const list = _recentSends.get(`${bizId}:${igsid}`) || [];
  const now = Date.now();
  const t = String(text || '').trim();
  return list.some(x => now - x.at < RECENT_MS && x.text.trim() === t);
}

// ── Envíos ──────────────────────────────────────────────────────────────────
async function _post(business, token, body, tag) {
  const url = `${GRAPH_BASE}/${API_VERSION}/me/messages`;
  const r = await _fetchJson(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw _apiError(tag, r);
  const mid = r.data && r.data.message_id;
  if (mid) { try { tryMarkProcessed(business.id, mid); } catch (_) {} }
  return r.data || {};
}

function _ready(to, creds) {
  const business = businessOf(creds);
  if (!business) throw new Error('instagram: negocio no encontrado para el envío');
  const token = getInstagramToken(business.id);
  if (!token) throw new Error(`instagram: business ${business.id} sin Instagram conectado`);
  return { business, token, igsid: igsidOf(to) };
}

async function sendText(to, text, creds) {
  const { business, token, igsid } = _ready(to, creds);
  const parts = splitText(text);
  const ids = [];
  for (const part of parts) {
    _rememberSend(business.id, igsid, part);
    const data = await _post(business, token, { recipient: { id: igsid }, message: { text: part } }, 'send-text');
    if (data.message_id) ids.push(data.message_id);
  }
  return { provider: 'instagram', to, message_ids: ids, messages: ids.map(id => ({ id })) };
}

// type: 'image' | 'file' (PDF). url: dirección pública que Instagram descarga.
async function sendAttachment(to, type, url, creds) {
  const { business, token, igsid } = _ready(to, creds);
  _rememberSend(business.id, igsid, '');
  const data = await _post(business, token, {
    recipient: { id: igsid },
    message: { attachments: { type, payload: { url } } },
  }, `send-${type}`);
  return { provider: 'instagram', to, message_ids: data.message_id ? [data.message_id] : [], messages: data.message_id ? [{ id: data.message_id }] : [] };
}

// ── Archivos para mandar ────────────────────────────────────────────────────
// Instagram no recibe archivos subidos: los descarga de una dirección. Se guardan en
// memoria 15 minutos bajo un código imposible de adivinar (/ig-media/<código>).
const _media = new Map(); // token → { buffer, mime, at }
const MEDIA_TTL_MS = 15 * 60_000;
function stashMedia(buffer, mime) {
  const now = Date.now();
  for (const [k, v] of _media) if (now - v.at > MEDIA_TTL_MS) _media.delete(k);
  const token = crypto.randomBytes(24).toString('hex');
  _media.set(token, { buffer, mime: mime || 'application/octet-stream', at: now });
  return `igmedia:${token}`;
}
function isStashedMedia(mediaId) { return typeof mediaId === 'string' && mediaId.startsWith('igmedia:'); }
function mediaUrl(mediaId) { return `${appUrl()}/ig-media/${String(mediaId).slice('igmedia:'.length)}`; }
function takeMedia(token) {
  const m = _media.get(String(token || ''));
  if (!m) return null;
  if (Date.now() - m.at > MEDIA_TTL_MS) { _media.delete(token); return null; }
  return m;
}

// ── Inicio de sesión (conectar la cuenta) ───────────────────────────────────
function authorizeUrl(state) {
  const q = new URLSearchParams({
    client_id: appId(), redirect_uri: redirectUri(), response_type: 'code',
    scope: SCOPES.join(','), state, enable_fb_login: 'false', force_reauth: 'true',
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

// El código puede venir con "#_" al final: no es parte del código.
function cleanCode(code) { return String(code || '').replace(/#_$/, '').trim(); }

async function exchangeCode(code) {
  const form = new URLSearchParams({
    client_id: appId(), client_secret: appSecret(), grant_type: 'authorization_code',
    redirect_uri: redirectUri(), code: cleanCode(code),
  });
  const r = await _fetchJson(`${OAUTH_BASE}/oauth/access_token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(),
  });
  if (!r.ok) throw _apiError('exchange-code', r);
  // La respuesta puede venir como { data: [ {...} ] } o plana.
  const d = (r.data && Array.isArray(r.data.data) ? r.data.data[0] : r.data) || {};
  if (!d.access_token) throw new Error('instagram exchange-code: sin access_token');
  return { shortToken: d.access_token, appUserId: d.user_id != null ? String(d.user_id) : null, permissions: d.permissions || '' };
}

async function toLongLived(shortToken) {
  const q = new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: appSecret(), access_token: shortToken });
  const r = await _fetchJson(`${GRAPH_BASE}/access_token?${q.toString()}`);
  if (!r.ok || !r.data || !r.data.access_token) throw _apiError('long-lived', r);
  return { token: r.data.access_token, expiresAt: new Date(Date.now() + (Number(r.data.expires_in) || 0) * 1000).toISOString() };
}

async function refreshToken(token) {
  const q = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: token });
  const r = await _fetchJson(`${GRAPH_BASE}/refresh_access_token?${q.toString()}`);
  if (!r.ok || !r.data || !r.data.access_token) throw _apiError('refresh', r);
  return { token: r.data.access_token, expiresAt: new Date(Date.now() + (Number(r.data.expires_in) || 0) * 1000).toISOString() };
}

// Cuenta conectada: user_id es el id de la cuenta profesional (el que traen los webhooks).
async function getMe(token) {
  const q = new URLSearchParams({ fields: 'user_id,username', access_token: token });
  const r = await _fetchJson(`${GRAPH_BASE}/${API_VERSION}/me?${q.toString()}`);
  if (!r.ok || !r.data) throw _apiError('me', r);
  return { igUserId: String(r.data.user_id || r.data.id || ''), appScopedId: r.data.id != null ? String(r.data.id) : null, username: r.data.username || null };
}

// Pide a Meta que mande los mensajes de esta cuenta a nuestro webhook.
async function subscribe(token) {
  const q = new URLSearchParams({ subscribed_fields: 'messages', access_token: token });
  const r = await _fetchJson(`${GRAPH_BASE}/${API_VERSION}/me/subscribed_apps?${q.toString()}`, { method: 'POST' });
  if (!r.ok || !(r.data && r.data.success)) throw _apiError('subscribe', r);
  return true;
}

// Nombre de usuario del cliente que escribe (para mostrarlo en el panel). Si falla, null.
async function getProfile(business, igsid) {
  const token = getInstagramToken(business.id);
  if (!token) return null;
  try {
    const q = new URLSearchParams({ fields: 'name,username', access_token: token });
    const r = await _fetchJson(`${GRAPH_BASE}/${API_VERSION}/${encodeURIComponent(igsid)}?${q.toString()}`);
    if (!r.ok || !r.data) return null;
    const { username, name } = r.data;
    if (username) return `@${username}`;
    return name || null;
  } catch (_) {
    return null;
  }
}

// ── Webhook ─────────────────────────────────────────────────────────────────
// Firma X-Hub-Signature-256. Se acepta la del secreto de la app de Instagram o la del
// secreto de la app de Meta (la documentación habla del "App Secret" sin aclarar cuál).
function signatureMatches(rawBody, header) {
  if (!rawBody || !header) return false;
  const secrets = [process.env.INSTAGRAM_APP_SECRET, process.env.META_APP_SECRET].filter(Boolean);
  const got = Buffer.from(String(header));
  return secrets.some((secret) => {
    const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex'));
    return expected.length === got.length && crypto.timingSafeEqual(expected, got);
  });
}

// Eventos de mensajes de un cuerpo de webhook. Ignora reacciones, vistos y borrados.
// Devuelve [{ accountId, kind: 'message'|'echo', igsid, mid, text, attachments, referral, timestamp }].
function parseWebhook(body) {
  const out = [];
  if (!body || body.object !== 'instagram') return out;
  for (const entry of body.entry || []) {
    const accountId = entry && entry.id != null ? String(entry.id) : null;
    for (const ev of (entry && entry.messaging) || []) {
      const m = ev && ev.message;
      if (!m || m.is_deleted || m.is_unsupported) continue;
      const echo = !!m.is_echo;
      const igsid = String(echo ? (ev.recipient && ev.recipient.id) : (ev.sender && ev.sender.id) || '');
      if (!igsid || igsid === accountId) continue;
      out.push({
        accountId,
        kind: echo ? 'echo' : 'message',
        igsid,
        mid: m.mid || null,
        text: typeof m.text === 'string' ? m.text : '',
        attachments: Array.isArray(m.attachments) ? m.attachments : [],
        referral: m.referral || ev.referral || null,
        timestamp: ev.timestamp || null,
      });
    }
  }
  return out;
}

// Descarga un adjunto (foto o audio) que mandó el cliente. Solo https.
async function downloadAttachment(url, { maxBytes, timeoutMs = 15_000 } = {}) {
  let u;
  try { u = new URL(url); } catch (_) { throw new Error('bad_url'); }
  if (u.protocol !== 'https:' && !(!IS_PROD && u.protocol === 'http:' && u.hostname === 'localhost')) throw new Error('bad_url');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`status_${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (maxBytes && len > maxBytes) throw new Error(`too_large:${len}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (maxBytes && buffer.length > maxBytes) throw new Error(`too_large:${buffer.length}`);
    return { buffer, contentType: (res.headers.get('content-type') || '').split(';')[0].trim() };
  } finally {
    clearTimeout(timer);
  }
}

function logIg(message) {
  try { logError('instagram', { message, stack: '' }); } catch (_) {}
}

module.exports = {
  isConfigured, isOpenToAll, verifyToken, redirectUri, webhookUrl,
  isIgCustomer, customerIdFor, igsidOf, isIgCreds, credsFor, businessOf,
  splitText, sendText, sendAttachment, wasSentByAssistant,
  stashMedia, isStashedMedia, mediaUrl, takeMedia,
  authorizeUrl, cleanCode, exchangeCode, toLongLived, refreshToken, getMe, subscribe, getProfile,
  signatureMatches, parseWebhook, downloadAttachment, logIg,
  TEXT_MAX_BYTES,
};
