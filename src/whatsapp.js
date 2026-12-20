'use strict';

const { logError, getBusinessByPhoneNumberId, getBusinessById } = require('./db');
const { isBotMuted } = require('./pause');
// Canal demo (demo pública): captura en memoria, nunca sale a la red. Ver src/demo-transport.js.
const demoTransport = require('./demo-transport');
// Canal Instagram (src/instagram.js). Un destinatario 'ig:<IGSID>' sale por Instagram, con
// cualquier credencial del negocio. Con las credenciales del canal Instagram, un teléfono
// (aviso al dueño) sale por el WhatsApp del negocio si tiene; si no tiene, no sale.
// Para un negocio sin Instagram nada de esto se usa: ningún destinatario empieza con 'ig:'.
const instagram = require('./instagram');

// Chokepoint de pausa: último paso antes de Meta/Kapso/Baileys. Si el negocio está
// pausado (bot_paused) o silenciado por admin (silent_until), NO se envía nada al
// cliente. Default = bloqueado; los envíos que NO son del bot (avisos al dueño, envío
// manual del dueño, confirmaciones de agenda) pasan opts.bypassPause = true.
function _blockedByPause(creds, opts) {
  if (opts && opts.bypassPause) return false;
  const pnid = creds && creds.phoneNumberId;
  const bizId = creds && creds.provider === 'instagram' ? creds.businessId : null;
  if (!pnid && !bizId) return false;
  let biz = null;
  try { biz = bizId ? getBusinessById(bizId) : getBusinessByPhoneNumberId(pnid); } catch (_) { return false; }
  if (isBotMuted(biz)) {
    try { logError('send-blocked-paused', { message: `business_id=${biz && biz.id} — envío a cliente bloqueado (bot_paused/silent)`, stack: '' }); } catch (_) {}
    return true;
  }
  return false;
}

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
// KAPSO_API_BASE_URL and KAPSO_TEST_ALLOW_LOCALHOST are only honoured outside production.
const KAPSO_BASE = (!IS_PROD && process.env.KAPSO_API_BASE_URL) || 'https://api.kapso.ai/meta/whatsapp/v24.0';
// META_GRAPH_BASE_URL allows tests to redirect Meta calls to a local mock server.
const META_BASE = (!IS_PROD && process.env.META_GRAPH_BASE_URL) || GRAPH_BASE;

// For Meta calls: try bizToken (or systemToken if absent); on token error, retry once with META_SYSTEM_TOKEN.
// optionsOrFactory: plain options object (JSON body), or () => options (for FormData — stream can't be reused).
// Token errors: HTTP 401, or HTTP 400 with error.code 190 (expired token).
async function metaFetch(url, optionsOrFactory, bizToken, logTag) {
  const systemToken = process.env.META_SYSTEM_TOKEN;
  const token = bizToken || systemToken;
  if (!token) throw new Error('meta: no access token available');
  const makeOpts = typeof optionsOrFactory === 'function' ? optionsOrFactory : () => optionsOrFactory;
  const inject = (t) => { const o = makeOpts(); return { ...o, headers: { ...o.headers, 'Authorization': `Bearer ${t}` } }; };
  const res = await fetch(url, inject(token));
  let isTokenError = res.status === 401;
  if (!isTokenError && res.status === 400) {
    try { isTokenError = (await res.clone().json())?.error?.code === 190; } catch {}
  }
  if (isTokenError && bizToken && systemToken && bizToken !== systemToken) {
    console.error(`[meta-token-fallback] ${logTag}: token error (status=${res.status}), retrying with META_SYSTEM_TOKEN`);
    return fetch(url, inject(systemToken));
  }
  return res;
}

function getApiConfig({ provider, accessToken }) {
  if (provider === 'kapso') {
    const key = process.env.KAPSO_API_KEY || '';
    return {
      messagesUrl: (phoneNumberId) => `${KAPSO_BASE}/${phoneNumberId}/messages`,
      mediaUrl:    (phoneNumberId) => `${KAPSO_BASE}/${phoneNumberId}/media`,
      jsonHeaders: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      formHeaders: { 'X-API-Key': key },
      doFetch: (url, optionsOrFactory) => fetch(url, typeof optionsOrFactory === 'function' ? optionsOrFactory() : optionsOrFactory),
    };
  }
  return {
    messagesUrl: (phoneNumberId) => `${META_BASE}/${phoneNumberId}/messages`,
    mediaUrl:    (phoneNumberId) => `${META_BASE}/${phoneNumberId}/media`,
    jsonHeaders: { 'Content-Type': 'application/json' },
    formHeaders: {},
    doFetch: (url, optionsOrFactory, logTag) => metaFetch(url, optionsOrFactory, accessToken, logTag),
  };
}

async function sendWhatsAppMessage(to, text, creds, opts) {
  if (demoTransport.isDemoCreds(creds)) return demoTransport.deliver(to, text);
  if (instagram.isIgCustomer(to)) {
    if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
    return instagram.sendText(to, text, creds);
  }
  if (instagram.isIgCreds(creds)) {
    if (!creds.waFallback) return { skipped: 'no_whatsapp' };
    return sendWhatsAppMessage(to, text, creds.waFallback, opts);
  }
  if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
  if (creds.provider === 'baileys') {
    const sock = creds.socket;
    if (!sock) throw new Error('baileys: socket not available');
    // Use the original remoteJid directly — never reconstruct from phone digits,
    // which would fail for @lid JIDs or non-standard formats.
    const jid = creds.remoteJid;
    if (!jid) throw new Error('baileys: no remoteJid in credentials');
    await sock.sendMessage(jid, { text });
    return { provider: 'baileys', to };
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  const res = await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { body: text },
    }),
  }, 'sendWhatsAppMessage');
  const data = await res.json();
  if (!res.ok) throw new Error(`WhatsApp API error ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// Mensaje con plantilla aprobada por Meta: lo único que WhatsApp deja mandar cuando el cliente no
// escribió en las últimas 24 h. Meta cobra cada uno. params = textos del cuerpo, en orden.
// No pasa por la pausa del asistente: un recordatorio de turno sale igual.
async function sendWhatsAppTemplate(to, { name, lang = 'es', params = [] }, creds) {
  if (demoTransport.isDemoCreds(creds) || instagram.isIgCustomer(to) || instagram.isIgCreds(creds) || creds.provider === 'baileys') {
    throw new Error('template: canal no soportado');
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  const res = await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name,
        language: { code: lang },
        components: [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) }],
      },
    }),
  }, 'sendWhatsAppTemplate');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`WhatsApp API error ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// Plantillas de la cuenta de WhatsApp del negocio (solo conexión directa con Meta).
async function createMessageTemplate({ wabaId, accessToken }, template) {
  const res = await metaFetch(`${META_BASE}/${encodeURIComponent(wabaId)}/message_templates`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(template),
  }, accessToken, 'createMessageTemplate');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.error_user_msg || data?.error?.message || `Meta respondió ${res.status}`), { status: res.status });
  return data;
}
async function getMessageTemplate({ wabaId, accessToken }, name) {
  const res = await metaFetch(`${META_BASE}/${encodeURIComponent(wabaId)}/message_templates?name=${encodeURIComponent(name)}&fields=name,status,category,language,rejected_reason`, {
    method: 'GET', headers: {},
  }, accessToken, 'getMessageTemplate');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.message || `Meta respondió ${res.status}`), { status: res.status });
  return (data.data || []).find((t) => t.name === name) || null;
}

// Voice note = OGG container, Opus codec, mono. Each API has its own marker:
//   Meta    → upload type "audio/ogg" + audio.voice = true
//   Baileys → mimetype "audio/ogg; codecs=opus" + ptt = true (+ seconds and waveform)
const VOICE_UPLOAD_MIME  = 'audio/ogg';
const VOICE_BAILEYS_MIME = 'audio/ogg; codecs=opus';

async function uploadMedia(buffer, filename, mimeType, creds) {
  if (demoTransport.isDemoCreds(creds)) return null; // la demo es solo texto
  if (instagram.isIgCreds(creds)) return instagram.stashMedia(buffer, mimeType); // Instagram lo descarga de una dirección
  if (creds.provider === 'baileys') {
    // Baileys sends directly from buffer — no separate upload step.
    // Returns a sentinel that sendWhatsApp{Audio,Document,Image} detect.
    return { _baileys: true, buffer, filename, mimeType };
  }
  const { mediaUrl, formHeaders, doFetch } = getApiConfig(creds);
  // Meta lists the voice-note format as plain "audio/ogg" (Opus only, mono). Declaring
  // "audio/ogg; codecs=opus" is not one of its documented types, and the voice flag is
  // only honoured for audio/ogg — so the codecs parameter is dropped for Meta uploads.
  // Kapso keeps the exact type it was given.
  const declaredType = (creds.provider !== 'kapso' && /^audio\/ogg\b/i.test(mimeType || '')) ? VOICE_UPLOAD_MIME : mimeType;
  const makeForm = () => {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', declaredType);
    form.append('file', new Blob([buffer], { type: declaredType }), filename);
    return { method: 'POST', headers: formHeaders, body: form };
  };
  const res = await doFetch(mediaUrl(creds.phoneNumberId), makeForm, 'uploadMedia');
  const data = await res.json();
  if (!res.ok) throw new Error(`WhatsApp media upload error ${res.status}: ${JSON.stringify(data)}`);
  if (!data.id) throw new Error('WhatsApp media upload did not return an id');
  return data.id;
}

async function sendWhatsAppAudio(to, mediaId, creds, opts) {
  if (demoTransport.isDemoCreds(creds)) return { provider: 'demo', to };
  // En Instagram el asistente contesta siempre por escrito (no manda notas de voz).
  if (instagram.isIgCustomer(to) || instagram.isIgCreds(creds)) return { skipped: 'instagram_no_audio' };
  if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
  if (creds.provider === 'baileys') {
    const sock = creds.socket;
    if (!sock) throw new Error('baileys: socket not available');
    if (!mediaId?._baileys) throw new Error('baileys: expected _baileys sentinel from uploadMedia');
    // ptt=true is what makes it a voice note. seconds + waveform draw the duration and the
    // wave; without them the note shows a flat line (see analyzeVoiceNote in audio.js).
    const voice = opts && opts.voice;
    await sock.sendMessage(creds.remoteJid, {
      audio:    mediaId.buffer,
      mimetype: VOICE_BAILEYS_MIME,
      ptt:      true,
      ...(voice && voice.seconds ? { seconds: voice.seconds } : {}),
      ...(voice && voice.waveform ? { waveform: voice.waveform } : {}),
    });
    return { provider: 'baileys', to };
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  const res = await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'audio',
      audio: { id: mediaId, voice: true },
    }),
  }, 'sendWhatsAppAudio');
  const data = await res.json();
  if (!res.ok) throw new Error(`WhatsApp API error ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

async function sendWhatsAppDocument(to, mediaId, filename, creds, opts) {
  if (demoTransport.isDemoCreds(creds)) return { provider: 'demo', to };
  if (instagram.isIgCustomer(to) || instagram.isIgCreds(creds)) {
    if (!instagram.isIgCustomer(to) || !instagram.isStashedMedia(mediaId)) return { skipped: 'instagram_media' };
    if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
    return instagram.sendAttachment(to, 'file', instagram.mediaUrl(mediaId), creds);
  }
  if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
  if (creds.provider === 'baileys') {
    const sock = creds.socket;
    if (!sock) throw new Error('baileys: socket not available');
    if (!mediaId?._baileys) throw new Error('baileys: expected _baileys sentinel from uploadMedia');
    await sock.sendMessage(creds.remoteJid, {
      document: mediaId.buffer,
      mimetype: mediaId.mimeType || 'application/octet-stream',
      fileName: filename || mediaId.filename || 'file',
    });
    return { provider: 'baileys', to };
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  const res = await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'document',
      document: { id: mediaId, filename },
    }),
  }, 'sendWhatsAppDocument');
  const data = await res.json();
  if (!res.ok) throw new Error(`WhatsApp API error ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

async function sendWhatsAppImage(to, mediaId, caption, creds, opts) {
  if (demoTransport.isDemoCreds(creds)) return { provider: 'demo', to };
  if (instagram.isIgCustomer(to) || instagram.isIgCreds(creds)) {
    if (!instagram.isIgCustomer(to)) return { skipped: 'instagram_media' };
    if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
    // Instagram no lleva texto debajo de la foto: la foto y después el texto, aparte.
    let res = { skipped: 'instagram_media' };
    if (instagram.isStashedMedia(mediaId)) res = await instagram.sendAttachment(to, 'image', instagram.mediaUrl(mediaId), creds);
    if (caption) res = await instagram.sendText(to, caption, creds);
    return res;
  }
  if (_blockedByPause(creds, opts)) return { skipped: 'bot_paused' };
  if (creds.provider === 'baileys') {
    const sock = creds.socket;
    if (!sock) throw new Error('baileys: socket not available');
    if (!mediaId?._baileys) throw new Error('baileys: expected _baileys sentinel from uploadMedia');
    const content = { image: mediaId.buffer };
    if (caption) content.caption = caption;
    await sock.sendMessage(creds.remoteJid, content);
    return { provider: 'baileys', to };
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  const res = await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'image',
      image: { id: mediaId, ...(caption ? { caption } : {}) },
    }),
  }, 'sendWhatsAppImage');
  const data = await res.json();
  if (!res.ok) throw new Error(`WhatsApp API error ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

async function markAsRead(messageId, creds) {
  if (demoTransport.isDemoCreds(creds)) return;
  if (instagram.isIgCreds(creds)) return; // Instagram lo marca como leído al responder
  if (creds.provider === 'baileys') {
    const sock = creds.socket;
    const remoteJid = creds.remoteJid;
    if (!sock || !remoteJid) return;
    await sock.readMessages([{ remoteJid, id: messageId, fromMe: false }]).catch(() => {});
    return;
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    }),
  }, 'markAsRead').catch(() => {});
}

async function sendTypingIndicator(to, creds) {
  if (demoTransport.isDemoCreds(creds)) return;
  if (instagram.isIgCustomer(to) || instagram.isIgCreds(creds)) return;
  if (creds.provider === 'baileys') {
    const sock = creds.socket;
    const remoteJid = creds.remoteJid;
    if (!sock || !remoteJid) return;
    await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});
    return;
  }
  const { messagesUrl, jsonHeaders, doFetch } = getApiConfig(creds);
  await doFetch(messagesUrl(creds.phoneNumberId), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'action',
      action: { action_type: 'SHOW_TYPING' },
    }),
  }, 'sendTypingIndicator').catch(() => {});
}

const AUDIO_MAX_BYTES = 2 * 1024 * 1024; // ~2 min at 128 kbps

async function downloadMetaMedia(mediaId, bizToken, { maxBytes = AUDIO_MAX_BYTES, timeoutMs = 15000 } = {}) {
  // META_BASE equals GRAPH_BASE in production; outside production tests can point it at a mock.
  const metaRes = await metaFetch(
    `${META_BASE}/${encodeURIComponent(mediaId)}`,
    { method: 'GET', headers: {} },
    bizToken,
    'downloadMetaMedia'
  );
  if (!metaRes.ok) {
    const body = await metaRes.text().catch(() => '');
    throw new Error(`meta_resolve:status=${metaRes.status} body=${body.slice(0, 150)}`);
  }
  const meta = await metaRes.json();
  const fileSize = meta.file_size ?? 0;
  if (fileSize > maxBytes) throw new Error(`too_large:file_size=${fileSize}`);
  const downloadUrl = meta.url;
  if (!downloadUrl) throw new Error('meta_media_no_url');

  const token = bizToken || process.env.META_SYSTEM_TOKEN;
  const dlRes = await fetch(downloadUrl, {
    headers: { 'Authorization': `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!dlRes.ok) throw new Error(`meta_download:status=${dlRes.status}`);
  const cl = parseInt(dlRes.headers.get('content-length') || '0', 10);
  if (cl > maxBytes) throw new Error(`too_large:content_length=${cl}`);
  const buffer = await readBodyCapped(dlRes, maxBytes);
  const contentType = (dlRes.headers.get('content-type') || '').split(';')[0].trim()
    || meta.mime_type
    || 'audio/ogg';
  return { buffer, contentType };
}

// Host allowlist for incoming Kapso media URLs.
const KAPSO_HOST_RE = /^(?:[a-z0-9-]+\.)?kapso\.ai$/i;

function isAllowedKapsoHost(urlStr) {
  try {
    const u = new URL(urlStr);
    if (!IS_PROD && process.env.KAPSO_TEST_ALLOW_LOCALHOST === '1' && u.hostname === 'localhost') return true;
    return u.protocol === 'https:' && KAPSO_HOST_RE.test(u.hostname);
  } catch { return false; }
}

async function readBodyCapped(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`too_large:streaming=${total}`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c)));
}

// Follows redirects manually: each hop must be https; X-API-Key only sent to Kapso hosts.
async function fetchManual(initialUrl, headers, maxHops) {
  let url = initialUrl;
  let hdrs = headers || {};
  for (let hops = 0; ; hops++) {
    const res = await fetch(url, {
      headers: hdrs,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      if (hops >= maxHops) throw new Error(`too_many_redirects:hops=${hops + 1}`);
      const next = new URL(loc, url);
      if (next.protocol !== 'https:') throw new Error(`redirect_not_https:${next.protocol}`);
      url = next.href;
      hdrs = isAllowedKapsoHost(url) ? hdrs : {};
      continue;
    }
    return res;
  }
}

async function downloadKapsoMedia(mediaUrl, mediaId, phoneNumberId) {
  const MAX_BYTES = 5 * 1024 * 1024;
  const apiKey = process.env.KAPSO_API_KEY || '';

  if (mediaUrl) {
    if (!isAllowedKapsoHost(mediaUrl)) {
      const hostname = (() => { try { return new URL(mediaUrl).hostname; } catch { return 'invalid'; } })();
      const err = new Error('blocked:host_not_allowed');
      err.hostname = hostname;
      throw err;
    }
    let dlRes = await fetchManual(mediaUrl, {}, 3);
    if ((dlRes.status === 401 || dlRes.status === 403) && apiKey) {
      dlRes = await fetchManual(mediaUrl, { 'X-API-Key': apiKey }, 3);
    }
    if (dlRes.ok) {
      const contentType = (dlRes.headers.get('content-type') || '').split(';')[0].trim();
      const cl = parseInt(dlRes.headers.get('content-length') || '0', 10);
      if (cl > MAX_BYTES) throw new Error(`too_large:content_length=${cl}`);
      const buf = await readBodyCapped(dlRes, MAX_BYTES);
      return { buffer: buf, contentType };
    }
    if (!mediaId) throw new Error(`media_url_failed:status=${dlRes.status}`);
  }

  if (!mediaId) throw new Error('no_media_url_and_no_media_id');

  // Plan B: Kapso resolves download_url (token embedded, no auth needed for download)
  const resolveUrl = `${KAPSO_BASE}/${mediaId}?phone_number_id=${encodeURIComponent(phoneNumberId || '')}`;
  const resolveRes = await fetchManual(resolveUrl, { 'X-API-Key': apiKey }, 1);
  if (!resolveRes.ok) throw new Error(`resolve_failed:status=${resolveRes.status}`);
  const resolveData = await resolveRes.json();
  const downloadUrl = resolveData.download_url;
  if (!downloadUrl) throw new Error('resolve_no_download_url');
  if (!isAllowedKapsoHost(downloadUrl)) {
    const hostname = (() => { try { return new URL(downloadUrl).hostname; } catch { return 'invalid'; } })();
    const err = new Error('resolve_download_url_host_not_allowed');
    err.hostname = hostname;
    throw err;
  }
  const dlRes2 = await fetchManual(downloadUrl, {}, 3);
  if (!dlRes2.ok) throw new Error(`download_failed:status=${dlRes2.status}`);
  const contentType2 = (dlRes2.headers.get('content-type') || '').split(';')[0].trim();
  const buf2 = await readBodyCapped(dlRes2, MAX_BYTES);
  return { buffer: buf2, contentType: contentType2 };
}

/**
 * Parses a reply string into split parts.
 * Returns null if no split is needed (no "|||" or only one non-empty part).
 * Merges overflow beyond 4 parts into the 4th.
 */
// Returns false if the text block contains list-formatted lines (-, •, 1.) so it stays intact.
function _hasListLines(text) {
  return text.split('\n').some(line => /^[\-•*]\s/.test(line.trim()) || /^\d+\.\s/.test(line.trim()));
}

// Splits a text block on blank lines unless it contains list formatting.
function _expandByParagraphs(text) {
  const paragraphs = text.split(/\n\n+/).map(p => p.trim()).filter(Boolean);
  if (paragraphs.length <= 1 || _hasListLines(text)) return [text.trim()];
  return paragraphs;
}

function parseSplitParts(reply) {
  const byDelimiter = reply.split('|||').map(p => p.trim()).filter(Boolean);

  // Safety net: expand any segment that contains blank-line paragraph breaks.
  const expanded = [];
  for (const seg of byDelimiter) {
    expanded.push(..._expandByParagraphs(seg));
  }

  if (expanded.length <= 1) return null;

  return expanded.length <= 4
    ? expanded
    : [...expanded.slice(0, 3), expanded.slice(3).join('\n\n')];
}

const _SPLIT_TOTAL_PAUSE_MS = 8000;

/**
 * Meta Cloud API: marks the incoming message as read AND shows "typing..." in one call.
 * The typing indicator stays active until the bot sends its reply or 25 s elapse.
 * Only fires for Meta provider; no-op otherwise.
 * Non-2xx responses are logged to error_log (never silenced).
 * Accepts _doFetch / _logFn overrides for unit testing.
 */
async function markReadAndTyping(msgId, creds, { _doFetch, _logFn, _timeoutMs = 3000 } = {}) {
  if (!msgId || creds.provider !== 'meta') return;
  const { messagesUrl, jsonHeaders, doFetch: defaultDoFetch } = getApiConfig(creds);
  const fetch = _doFetch || defaultDoFetch;
  const log   = _logFn   || logError;
  let res;
  try {
    res = await fetch(messagesUrl(creds.phoneNumberId), {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: msgId,
        typing_indicator: { type: 'text' },
      }),
      signal: AbortSignal.timeout(_timeoutMs),
    }, 'markReadAndTyping');
  } catch (err) {
    log('markReadAndTyping-error', {
      message: `network error: ${err.message} msgId=${msgId}`,
      stack: err.stack || '',
    });
    return;
  }
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch {}
    log('markReadAndTyping-error', {
      message: `status=${res.status} msgId=${msgId} body=${body.slice(0, 300)}`,
      stack: '',
    });
  }
}

/**
 * Sends an array of message parts sequentially with typing indicators between them.
 * response_delay for the first part is already consumed upstream — do NOT re-wait here.
 *
 * For Meta provider: markReadAndTyping replaces sendTypingIndicator.
 *   - Part 0 (first): server.js calls markReadAndTyping before splitAndSend; no internal call here.
 *   - Parts 1+ (subsequent): splitAndSend calls markReadAndTyping to re-activate typing.
 *   - If msgId is null (needsHuman path), no typing call is made for any part.
 * For Kapso/Baileys: sendTypingIndicator called before every part as before.
 *
 * Accepts _sendFn / _typingFn / _markReadTypingFn overrides for testing.
 */
async function splitAndSend(parts, { customerPhone, waCredentials, msgId, _sendFn, _typingFn, _markReadTypingFn } = {}) {
  const send  = _sendFn  || sendWhatsAppMessage;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sentParts = [];
  const charsFromPart2 = parts.slice(1).reduce((s, p) => s + p.length, 0);
  const isMetaProvider = waCredentials?.provider === 'meta';

  for (let i = 0; i < parts.length; i++) {
    try {
      if (isMetaProvider) {
        // Parts 2, 3, 4 (i > 0): re-activate typing + re-mark read (idempotent).
        // Part 0 (i = 0): handled by server.js before splitAndSend is called.
        if (i > 0 && msgId) {
          await (_markReadTypingFn || markReadAndTyping)(msgId, waCredentials);
        }
      } else {
        // Kapso / Baileys: typing indicator before every part.
        await (_typingFn || sendTypingIndicator)(customerPhone, waCredentials).catch(() => {});
      }
      if (i > 0 && charsFromPart2 > 0) {
        const pause = Math.max(800, Math.min(4000,
          Math.round(_SPLIT_TOTAL_PAUSE_MS * parts[i].length / charsFromPart2)
        ));
        await sleep(pause);
      }
      await send(customerPhone, parts[i], waCredentials);
      sentParts.push(parts[i]);
    } catch (err) {
      return { sentParts, fullySent: false };
    }
  }
  return { sentParts, fullySent: true };
}

function sanitizeForClient(txt, logFn) {
  if (!txt) return txt;
  const cleaned = txt.replace(/\[[A-Z][A-Z_0-9]*(?::[^\]]+)?\]/g, '').replace(/[ \t]{2,}/g, ' ').trim();
  if (cleaned !== txt && logFn) logFn('marker-leak', { message: `stripped from client text: ${JSON.stringify(txt.slice(0, 300))}`, stack: '' });
  return cleaned;
}

module.exports = { sendWhatsAppMessage, sendWhatsAppTemplate, createMessageTemplate, getMessageTemplate, uploadMedia, sendWhatsAppAudio, sendWhatsAppDocument, sendWhatsAppImage, markAsRead, sendTypingIndicator, markReadAndTyping, downloadKapsoMedia, downloadMetaMedia, isAllowedKapsoHost, parseSplitParts, splitAndSend, sanitizeForClient, isSendBlocked: _blockedByPause, VOICE_UPLOAD_MIME, VOICE_BAILEYS_MIME };
