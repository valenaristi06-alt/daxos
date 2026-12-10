'use strict';

// Demo pública con el motor REAL. Una página web donde un lead chatea con el bot tal
// cual funciona en producción: cada mensaje entra por processIncomingMessage (la misma
// función que usan Meta, Kapso y Baileys) con el canal 'demo' como transporte.
// Acá NO hay lógica de bot: solo identidad del visitante, topes y mostrar lo que el
// motor mandó. Ver src/demo-transport.js (captura) y scripts/seed-demo-tecnoventas.js.

const path = require('path');
const crypto = require('crypto');
const demoTransport = require('./demo-transport');
const {
  getDemoBusinessBySlug, getBusinessById, getUserByBusinessId, getConversationById,
  countDemoUserMessages, getDemoMessages, getDemoTranscripts, getOrCreateConversation, logError,
} = require('./db');

const MAX_PER_VISITOR_DAY = 30;
const MAX_PER_DEMO_DAY = 300;
const MAX_CHARS = 500;
const COOKIE = 'dx_demo';
const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;

const MSG = {
  expired: 'Esta demo ya venció. Si querés seguir probando Daxos, escribinos y te armamos una nueva.',
  visitorCap: 'Llegaste al máximo de mensajes de esta demo por hoy. Mañana podés seguir probando.',
  demoCap: 'Esta demo recibió muchas consultas hoy. Probá de nuevo mañana.',
  tooLong: `El mensaje es muy largo. Escribí hasta ${MAX_CHARS} caracteres.`,
  empty: 'Escribí un mensaje.',
  busy: 'Esperá la respuesta anterior antes de mandar otro mensaje.',
  error: 'No pude responder ahora. Probá de nuevo en un momento.',
};

// Preguntas sugeridas: están FUERA del chat y solo rellenan el campo de texto.
// Las de siempre (Tecnoventas); cada demo puede traer las suyas en demo_options.
const SUGGESTIONS = ['¿Qué equipos tienen?', '¿Cómo puedo pagar?', '¿Hacen envíos?', '¿Qué garantía tienen?'];
const CHANNELS = ['Instagram', 'WhatsApp'];

// Opciones de pantalla de la demo (businesses.demo_options, JSON). Sin opciones o con un
// JSON roto, la demo se ve como siempre.
function demoOptions(biz) {
  let o = null;
  try { o = biz && biz.demo_options ? JSON.parse(biz.demo_options) : null; } catch (_) { o = null; }
  if (!o || typeof o !== 'object') o = {};
  const list = (v, max, len) => (Array.isArray(v) ? v : [])
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().slice(0, len))
    .slice(0, max);
  const suggestions = list(o.suggestions, 4, 200);
  return {
    suggestions: suggestions.length ? suggestions : SUGGESTIONS,
    channel: CHANNELS.includes(o.channel) ? o.channel : 'Instagram',
    notes: list(o.notes, 8, 400),
  };
}

// Inicio del día de Uruguay (UTC-3) en el formato de created_at ('YYYY-MM-DD HH:MM:SS', UTC).
function uyDayStartUtc(nowMs = Date.now()) {
  const uyDate = new Date(nowMs - 3 * 3600 * 1000).toISOString().slice(0, 10);
  return `${uyDate} 03:00:00`;
}

function isExpired(biz, nowMs = Date.now()) {
  if (!biz.demo_expires_at) return true;
  const t = Date.parse(biz.demo_expires_at);
  return !Number.isFinite(t) || t <= nowMs;
}

function displayName(biz) {
  return String(biz.name || '').replace(/\s*\(demo\)\s*$/i, '').trim();
}

// Visitante: cookie con un id al azar (no adivinable) y el número de conversación.
function readVisitor(req) {
  const raw = String(req.headers.cookie || '').split(';').map((p) => p.trim()).find((p) => p.startsWith(COOKIE + '='));
  if (!raw) return null;
  const m = /^([a-f0-9]{24})\.(\d{1,3})$/.exec(decodeURIComponent(raw.slice(COOKIE.length + 1)));
  return m ? { vid: m[1], n: parseInt(m[2], 10) } : null;
}
function writeVisitor(res, v) {
  res.cookie(COOKIE, `${v.vid}.${v.n}`, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 30 * 24 * 3600 * 1000, path: '/' });
}
function ensureVisitor(req, res) {
  let v = readVisitor(req);
  if (!v) { v = { vid: crypto.randomBytes(12).toString('hex'), n: 1 }; writeVisitor(res, v); }
  return v;
}
// Id del visitante dentro de Daxos (lo que ocupa el lugar del teléfono del cliente). Es corto
// porque aparece en los avisos al dueño; se deriva de la cookie, que es la parte secreta.
const visitorKey = (v) => crypto.createHash('sha256').update(v.vid).digest('hex').slice(0, 10);
const customerIdOf = (v) => `demo-${visitorKey(v)}-${v.n}`;
const visitorPrefix = (v) => `demo-${visitorKey(v)}-`;

function remainingFor(biz, v) {
  const since = uyDayStartUtc();
  const mine = countDemoUserMessages(biz.id, since, visitorPrefix(v));
  const all = countDemoUserMessages(biz.id, since);
  return { mine, all, left: Math.max(0, Math.min(MAX_PER_VISITOR_DAY - mine, MAX_PER_DEMO_DAY - all)) };
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function mount(app, { processIncomingMessage, requireAdmin, rateLimitWith }) {
  const inFlight = new Set();
  const noIndex = (res) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Cache-Control', 'no-store'); };

  // Página del chat.
  app.get('/demo/:slug', (req, res) => {
    noIndex(res);
    const biz = getDemoBusinessBySlug(req.params.slug);
    if (!biz) return res.status(404).send('Demo no encontrada');
    res.sendFile(path.join(__dirname, 'views', 'demo-chat.html'));
  });

  // Estado: cartel, conversación del visitante, topes.
  app.get('/api/demo-chat/:slug/state', (req, res) => {
    noIndex(res);
    const biz = getDemoBusinessBySlug(req.params.slug);
    if (!biz) return res.status(404).json({ error: 'Demo no encontrada' });
    const v = ensureVisitor(req, res);
    const expired = isExpired(biz);
    const opts = demoOptions(biz);
    res.json({
      business: displayName(biz),
      expired,
      notice: expired ? MSG.expired : null,
      max_chars: MAX_CHARS,
      suggestions: opts.suggestions,
      channel: opts.channel,
      notes: opts.notes,
      messages: getDemoMessages(biz.id, customerIdOf(v)).map((m) => ({ role: m.role, text: m.content })),
      left: expired ? 0 : remainingFor(biz, v).left,
    });
  });

  // Conversación nueva para el mismo visitante (los topes del día siguen contando).
  app.post('/api/demo-chat/:slug/new', (req, res) => {
    noIndex(res);
    const biz = getDemoBusinessBySlug(req.params.slug);
    if (!biz) return res.status(404).json({ error: 'Demo no encontrada' });
    const v = ensureVisitor(req, res);
    if (getDemoMessages(biz.id, customerIdOf(v)).length > 0 && v.n < 999) { v.n += 1; writeVisitor(res, v); }
    res.json({ ok: true });
  });

  // Mensaje del visitante → motor real → lo que el motor mandó.
  app.post('/api/demo-chat/:slug/message',
    rateLimitWith(120, 60 * 60 * 1000, (req) => `demo-chat-ip:${req.ip}`),
    async (req, res) => {
      noIndex(res);
      const row = getDemoBusinessBySlug(req.params.slug);
      if (!row) return res.status(404).json({ error: 'Demo no encontrada' });
      if (isExpired(row)) return res.status(410).json({ error: MSG.expired, expired: true });

      const text = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      if (!text) return res.status(400).json({ error: MSG.empty });
      if (text.length > MAX_CHARS) return res.status(400).json({ error: MSG.tooLong });

      const v = ensureVisitor(req, res);
      const usage = remainingFor(row, v);
      if (usage.mine >= MAX_PER_VISITOR_DAY) return res.status(429).json({ error: MSG.visitorCap, limit: true });
      if (usage.all >= MAX_PER_DEMO_DAY) return res.status(429).json({ error: MSG.demoCap, limit: true });

      const customerId = customerIdOf(v);
      if (inFlight.has(customerId)) return res.status(409).json({ error: MSG.busy });
      inFlight.add(customerId);
      try {
        // El motor ve un negocio con un canal conectado (el canal demo). En la base el
        // negocio NO tiene WhatsApp: esto vive solo durante este pedido.
        const business = { ...getBusinessById(row.id), phone_number_id: `demo:${row.id}`, wa_provider: 'demo' };
        const creds = { provider: 'demo', phoneNumberId: business.phone_number_id, accessToken: null };
        const captured = await demoTransport.runCaptured(row, () => processIncomingMessage(business, creds, {
          msgId: `demo.${crypto.randomBytes(8).toString('hex')}`,
          customerPhone: customerId,
          text,
        }));

        const replies = captured.messages.filter((m) => m.to === customerId).map((m) => m.text).filter(Boolean);
        // Todo lo que el motor mandó a otro destino es un aviso al dueño (texto real, tal cual).
        // En pantalla el cliente figura como "visitante de la demo" (en un negocio real ahí va su
        // número); el resto del texto es el que arma el motor.
        const notices = captured.messages.filter((m) => m.to !== customerId).map((m) => m.text).filter(Boolean)
          .map((t) => t.split(customerId).join('visitante de la demo'));

        const out = { replies, notices, left: remainingFor(row, v).left };
        if (replies.length === 0) {
          // El motor no respondió (ej. la conversación quedó en manos de una persona).
          const conv = getOrCreateConversation(row.id, customerId);
          const fresh = getConversationById(conv.id) || conv;
          out.handed_off = !!fresh.needs_attention;
        }
        res.json(out);
      } catch (err) {
        logError('demo-chat', { message: `biz=${row.id} ${err.message}`, stack: err.stack || '' });
        res.status(500).json({ error: MSG.error });
      } finally {
        inFlight.delete(customerId);
      }
    });

  // Para leer qué preguntó el lead (solo admin). Sin costos ni tokens.
  app.get('/admin/demo/:slug', requireAdmin, (req, res) => {
    noIndex(res);
    const biz = getDemoBusinessBySlug(req.params.slug);
    if (!biz) return res.status(404).send('Demo no encontrada');
    const owner = getUserByBusinessId(biz.id);
    const convs = getDemoTranscripts(biz.id);
    const total = convs.reduce((n, c) => n + c.messages.filter((m) => m.role === 'user').length, 0);
    const body = convs.map((c) => `
      <section>
        <h2>${esc(c.customer_id)} <small>${esc(c.started_at)} → ${esc(c.last_at)} (UTC)${c.needs_human ? ' · pidió/necesita una persona' : ''}${c.needs_attention ? ' · pausada' : ''}</small></h2>
        ${c.messages.map((m) => `<p class="${m.role}"><b>${m.role === 'user' ? 'Visitante' : 'Bot'}</b> <small>${esc(m.created_at)}</small><br>${esc(m.content).replace(/\n/g, '<br>')}</p>`).join('')}
      </section>`).join('');
    res.send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
      <title>Demo ${esc(biz.name)} — conversaciones</title>
      <style>body{font-family:system-ui,sans-serif;background:#0a0a0a;color:#f0ede8;max-width:760px;margin:0 auto;padding:24px 16px;line-height:1.5}
      h1{font-size:20px}h2{font-size:14px;margin:28px 0 8px;color:#C45C1A}small{color:#888;font-weight:400}
      p{margin:8px 0;padding:10px 12px;border-radius:8px;background:#111;border:1px solid #1e1e1e;font-size:14px}p.user{border-left:3px solid #C45C1A}
      .meta{color:#888;font-size:13px}</style></head><body>
      <h1>${esc(biz.name)} — conversaciones de la demo</h1>
      <p class="meta">Link: /demo/${esc(biz.demo_slug)} · vence ${esc(biz.demo_expires_at)} · ${convs.length} conversaciones · ${total} mensajes de visitantes${owner ? '' : ' · sin dueño cargado'}</p>
      ${body || '<p class="meta">Todavía no escribió nadie.</p>'}</body></html>`);
  });
}

module.exports = { mount, uyDayStartUtc, isExpired, demoOptions, MAX_PER_VISITOR_DAY, MAX_PER_DEMO_DAY, MAX_CHARS, MSG };
