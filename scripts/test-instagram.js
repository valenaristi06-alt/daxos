#!/usr/bin/env node
'use strict';
/**
 * Canal Instagram (mensajes directos). Todo simulado: Instagram (Graph + OAuth), Meta
 * (WhatsApp del negocio, para avisos al dueño), Anthropic y ElevenLabs. Nada sale a la red.
 *
 * Cubre: verificación del webhook, firma, habilitar/conectar/desconectar desde el panel,
 * mensajes de texto / foto / audio / no compatibles, ecos (del asistente y del dueño),
 * duplicados, partir textos largos (≤1000 bytes), respuesta del dueño desde el panel,
 * avisos al dueño por WhatsApp, @usuario en Conversaciones y renovación del token.
 *
 * Run: node scripts/test-instagram.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

const PORT = 3311, IG_PORT = 3312, META_PORT = 3313, AI_PORT = 3314, EL_PORT = 3315;
const DB_DIR = '/tmp/test-instagram';
const ADMIN_TOK = 'test-ig-admin';
const IG_SECRET = 'ig-secret-test';
const META_SECRET = 'meta-secret-test';
const VERIFY = 'verify-ig-test';
const ENC_KEY = 'a'.repeat(64);
const ACCOUNT = '17841400000000001';   // cuenta profesional (webhooks)
const APP_SCOPED = '9000000000000001'; // id del login
const CUST = '1234567890123456';       // IGSID del cliente

let passed = 0, failed = 0;
const ok = (label, cond, extra = '') => {
  if (cond) { console.log('  ✓ ' + label); passed++; }
  else { console.error('  ✗ ' + label + (extra ? ' — ' + String(extra).slice(0, 400) : '')); failed++; }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let srv = null;
const servers = [];
function cleanup() {
  if (srv) { try { srv.kill(); } catch (_) {} }
  servers.forEach(s => { try { s.close(); } catch (_) {} });
  if (!process.env.KEEP_DB) { try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(1); });

// ── Simulaciones ─────────────────────────────────────────────────────────────
const igSent = [];      // mensajes que Daxos mandó por Instagram
const igCalls = [];     // todas las llamadas a Instagram
const waSent = [];      // mensajes por el WhatsApp del negocio
let midSeq = 0;
let aiReply = 'Hola, sí tenemos stock.';
const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]), Buffer.alloc(64, 1)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, 2)]);

function readBody(q) { return new Promise(r => { let d = ''; q.on('data', c => d += c); q.on('end', () => r(d)); }); }
function json(s, code, obj) { s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(obj)); }

servers.push(http.createServer(async (q, s) => {
  const body = await readBody(q);
  const u = new URL(q.url, 'http://x');
  igCalls.push({ method: q.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body });
  if (q.method === 'POST' && u.pathname === '/oauth/access_token') {
    const f = new URLSearchParams(body);
    if (f.get('code') !== 'good-code') return json(s, 400, { error_type: 'OAuthException', code: 400, error_message: 'bad code' });
    return json(s, 200, { data: [{ access_token: 'SHORT-TOKEN', user_id: APP_SCOPED, permissions: 'instagram_business_basic,instagram_business_manage_messages' }] });
  }
  if (u.pathname === '/access_token') return json(s, 200, { access_token: 'LONG-TOKEN', token_type: 'bearer', expires_in: 5184000 });
  if (u.pathname === '/refresh_access_token') return json(s, 200, { access_token: 'REFRESHED-TOKEN', token_type: 'bearer', expires_in: 5184000 });
  if (q.method === 'GET' && u.pathname === '/v26.0/me') return json(s, 200, { id: APP_SCOPED, user_id: ACCOUNT, username: 'fragmentouy' });
  if (q.method === 'POST' && u.pathname === '/v26.0/me/subscribed_apps') return json(s, 200, { success: true });
  if (q.method === 'POST' && u.pathname === '/v26.0/me/messages') {
    const b = JSON.parse(body || '{}');
    const mid = `mid.out.${++midSeq}`;
    igSent.push({ to: b.recipient && b.recipient.id, text: b.message && b.message.text, attachments: b.message && b.message.attachments, auth: q.headers.authorization, mid });
    return json(s, 200, { recipient_id: b.recipient && b.recipient.id, message_id: mid });
  }
  if (q.method === 'GET' && u.pathname === `/v26.0/${CUST}`) return json(s, 200, { name: 'Cliente Test', username: 'cliente_test' });
  if (u.pathname === '/img.jpg') { s.writeHead(200, { 'Content-Type': 'image/jpeg' }); return s.end(JPEG); }
  if (u.pathname === '/audio.m4a') { s.writeHead(200, { 'Content-Type': 'audio/mp4' }); return s.end(M4A); }
  json(s, 404, { error: { message: 'not mocked ' + u.pathname } });
}).listen(IG_PORT));

servers.push(http.createServer(async (q, s) => {
  const body = await readBody(q);
  if (q.method === 'POST' && q.url.includes('/messages')) {
    try { const b = JSON.parse(body); if (b.type === 'text') waSent.push({ to: b.to, text: b.text && b.text.body }); } catch (_) {}
    return json(s, 200, { messages: [{ id: 'wamid.x' }] });
  }
  json(s, 200, {});
}).listen(META_PORT));

servers.push(http.createServer(async (q, s) => {
  await readBody(q);
  json(s, 200, { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: aiReply }], model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
}).listen(AI_PORT));

servers.push(http.createServer(async (q, s) => {
  await readBody(q);
  if (q.url.includes('speech-to-text')) return json(s, 200, { text: 'quiero saber el precio del buzo negro' });
  json(s, 200, {});
}).listen(EL_PORT));

// ── HTTP al servidor ─────────────────────────────────────────────────────────
function req(method, p, body, { cookie, bearer, headers: extra, raw } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw != null ? raw : (body ? JSON.stringify(body) : null);
    const headers = { 'Content-Type': 'application/json', ...(extra || {}) };
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers }, res => {
      let d = ''; res.setEncoding('utf8'); res.on('data', c => d += c);
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch {} resolve({ status: res.statusCode, body: b, raw: d, headers: res.headers }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
function sign(raw, secret = IG_SECRET) { return 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'); }
function igWebhook(messaging, { secret = IG_SECRET, unsigned = false } = {}) {
  const raw = JSON.stringify({ object: 'instagram', entry: [{ id: ACCOUNT, time: Date.now(), messaging: [].concat(messaging) }] });
  const headers = unsigned ? {} : { 'X-Hub-Signature-256': sign(raw, secret) };
  return req('POST', '/webhook/instagram', null, { raw, headers });
}
const fromCustomer = (mid, message) => ({ sender: { id: CUST }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid, ...message } });
const echo = (mid, text) => ({ sender: { id: ACCOUNT }, recipient: { id: CUST }, timestamp: Date.now(), message: { mid, text, is_echo: true } });

async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); }
  return fn();
}

// ── Principal ────────────────────────────────────────────────────────────────
async function main() {
  // Partir textos: función pura, sin servidor.
  console.log('Partir textos para Instagram (≤ 1000 bytes)');
  {
    process.env.DB_DIR = DB_DIR + '-unit';
    fs.mkdirSync(process.env.DB_DIR, { recursive: true });
    const ig = require('../src/instagram');
    const long = Array.from({ length: 40 }, (_, i) => `Párrafo ${i + 1}: el buzo negro cuesta $1.290 y hay talles S, M y L. ¿Querés que te lo reserve? 😊`).join('\n\n');
    const parts = ig.splitText(long);
    ok('texto largo partido en varias partes', parts.length > 1, parts.length);
    ok('cada parte entra en 1000 bytes', parts.every(p => Buffer.byteLength(p, 'utf8') <= 1000), parts.map(p => Buffer.byteLength(p)).join(','));
    ok('no se pierde texto al partir', parts.join(' ').replace(/\s+/g, ' ') === long.replace(/\s+/g, ' '));
    const tildes = ig.splitText('á'.repeat(1200));
    ok('no parte letras con tilde al medio', tildes.every(p => !p.includes('�')) && tildes.join('') === 'á'.repeat(1200));
    ok('texto corto queda igual', JSON.stringify(ig.splitText(' hola ')) === JSON.stringify(['hola']));
    ok('ids de Instagram', ig.isIgCustomer('ig:1') && !ig.isIgCustomer('59899123456') && ig.igsidOf('ig:123') === '123');
    delete process.env.INSTAGRAM_VERIFY_TOKEN;
    process.env.INSTAGRAM_APP_SECRET = 'secreto-a';
    const t1 = ig.verifyToken();
    process.env.INSTAGRAM_APP_SECRET = 'secreto-b';
    const t2 = ig.verifyToken();
    ok('verify token derivado del secreto (sin variable aparte)', /^dx[0-9a-f]{30}$/.test(t1) && t1 !== t2, `${t1} ${t2}`);
    process.env.INSTAGRAM_VERIFY_TOKEN = 'fijo';
    ok('si hay INSTAGRAM_VERIFY_TOKEN, se usa ese', ig.verifyToken() === 'fijo');
    delete process.env.INSTAGRAM_VERIFY_TOKEN; delete process.env.INSTAGRAM_APP_SECRET;
    try { execSync(`rm -rf ${process.env.DB_DIR}`); } catch (_) {}
  }

  console.log('\nArrancando el servidor...');
  srv = spawn('node', ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 'ig-test-secret', ADMIN_SET_WA_TOKEN: ADMIN_TOK,
      ENCRYPTION_KEY: ENC_KEY, APP_URL: `http://localhost:${PORT}`,
      ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'x', GROUNDING_MODE: 'off',
      ELEVENLABS_API_KEY: 'x', ELEVENLABS_BASE_URL: `http://localhost:${EL_PORT}`,
      META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`, META_APP_SECRET: META_SECRET, META_SYSTEM_TOKEN: 'sys-test',
      INSTAGRAM_GRAPH_BASE_URL: `http://localhost:${IG_PORT}`, INSTAGRAM_OAUTH_BASE_URL: `http://localhost:${IG_PORT}`,
      INSTAGRAM_APP_ID: '555000', INSTAGRAM_APP_SECRET: IG_SECRET, INSTAGRAM_VERIFY_TOKEN: VERIFY,
      WEBHOOK_SIG_MODE: 'log', BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '', INSTAGRAM_OPEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Siempre se leen las dos salidas: si nadie las lee, el servidor se traba al llenarse.
  srv.stdout.on('data', d => { if (process.env.DEBUG) process.stdout.write('[srv] ' + d); });
  srv.stderr.on('data', d => { if (process.env.DEBUG) process.stderr.write('[srv] ' + d); });
  for (let i = 0; i < 120; i++) { try { const r = await req('GET', '/health'); if (r.status === 200) break; } catch (_) {} await sleep(500); }
  await sleep(500);
  const Database = require('better-sqlite3');
  const db = new Database(path.join(DB_DIR, 'daxos.db'));
  const get = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);

  // Negocio con WhatsApp conectado (para los avisos al dueño) y su dueño con teléfono.
  const email = 'fragmento@test.com';
  let r = await req('POST', '/auth/register', { email, password: 'Passw0rd!test' });
  const cookie = r.setCookie || (r.headers['set-cookie'] || [])[0].split(';')[0];
  await req('PUT', '/api/business', { name: 'Fragmento' }, { cookie });
  const bizId = get('SELECT business_id FROM users WHERE email = ?', email).business_id;
  run("UPDATE businesses SET phone_number_id = 'pnid-frag', wa_provider = 'meta', trial_starts_at = datetime('now', '-2 days'), trial_ends_at = datetime('now', '+12 days', '-2 days'), pause_keywords = 'humano', response_delay = 0 WHERE id = ?", bizId);
  run("UPDATE users SET phone = '59899111222' WHERE email = ?", email);

  console.log('\nVerificación del webhook');
  {
    const good = await req('GET', `/webhook/instagram?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=abc123`);
    ok('token correcto → devuelve el challenge', good.status === 200 && good.raw === 'abc123', good.raw);
    const bad = await req('GET', '/webhook/instagram?hub.mode=subscribe&hub.verify_token=otro&hub.challenge=abc123');
    ok('token incorrecto → 403', bad.status === 403);
  }

  console.log('\nTodavía no habilitado: el botón está, pero pide que lo habiliten');
  {
    r = await req('GET', '/api/instagram', null, { cookie });
    ok('panel: la tarjeta se ve (Instagram configurado)', r.status === 200 && r.body.available === true, JSON.stringify(r.body));
    ok('panel: todavía no puede conectar', r.body.can_connect === false && r.body.connected === false && r.body.requested === false);
    r = await req('GET', '/auth/instagram/start', null, { cookie });
    ok('conectar sin habilitar → vuelve con no-disponible', r.status === 302 && /instagram=no-disponible/.test(r.headers.location), r.headers.location);
    r = await req('POST', '/api/instagram/request', { username: '@fragmentouy' }, { cookie });
    ok('"Quiero conectar Instagram" → queda pedido', r.status === 200 && r.body.requested === true);
    const reqAt = get('SELECT ig_requested_at FROM businesses WHERE id = ?', bizId).ig_requested_at;
    ok('se guarda la fecha del pedido', !!reqAt);
    await sleep(20);
    await req('POST', '/api/instagram/request', {}, { cookie });
    ok('pedirlo dos veces no cambia nada (un solo aviso)', get('SELECT ig_requested_at FROM businesses WHERE id = ?', bizId).ig_requested_at === reqAt);
    r = await req('GET', '/api/instagram', null, { cookie });
    ok('panel: muestra "pedido enviado"', r.body.requested === true && r.body.can_connect === false);
    r = await req('POST', '/admin/set-instagram', { email, enabled: true }, { bearer: 'otro' });
    ok('habilitar con token equivocado → 403', r.status === 403);
    r = await req('GET', '/api/business', null, { cookie });
    ok('/api/business no trae nada de Instagram', !Object.keys(r.body || {}).some(k => k.startsWith('ig_') || k === 'instagram'), Object.keys(r.body || {}).filter(k => /ig_|instagram/.test(k)).join(','));
  }

  console.log('\nPanel de administración');
  let adminCookie;
  {
    const ra = await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
    ok('admin registrado', ra.status === 200);
    const la = await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' });
    adminCookie = (la.headers['set-cookie'] || [])[0] ? la.headers['set-cookie'][0].split(';')[0] : null;
    ok('admin entra', la.status === 200 && !!adminCookie, JSON.stringify(la.body));
    r = await req('GET', '/admin/api/instagram', null, { cookie });
    ok('un dueño no ve la configuración de admin', r.status === 403);
    r = await req('GET', '/admin/api/instagram', null, { cookie: adminCookie });
    ok('admin ve lo que hay que copiar en Meta', r.status === 200 && r.body.webhook_url === `http://localhost:${PORT}/webhook/instagram` && r.body.verify_token === VERIFY && r.body.redirect_uri === `http://localhost:${PORT}/auth/instagram/callback`, JSON.stringify(r.body));
    ok('admin ve que las variables están', r.body.app_id_set === true && r.body.secret_set === true && r.body.configured === true);
    const row = (r.body.businesses || []).find(b => b.id === bizId);
    ok('admin ve el pedido de Fragmento', row && row.requested_at && row.enabled === false && row.connected === false, JSON.stringify(r.body.businesses));
  }

  console.log('\nHabilitar y conectar');
  {
    r = await req('POST', `/admin/api/instagram/${bizId}`, { enabled: true }, { cookie: adminCookie });
    ok('admin habilita Instagram desde el panel de admin', r.status === 200 && r.body.ig_enabled === true);
    r = await req('POST', '/admin/set-instagram', { email, enabled: true }, { bearer: ADMIN_TOK });
    ok('también se puede habilitar con el token de admin', r.status === 200 && r.body.ig_enabled === true);
    r = await req('GET', '/api/instagram', null, { cookie });
    ok('panel: ya puede conectar', r.body.available === true && r.body.can_connect === true && r.body.connected === false, JSON.stringify(r.body));

    r = await req('GET', '/auth/instagram/start', null, { cookie });
    const loc = r.headers.location || '';
    const u = new URL(loc);
    ok('conectar → va a Instagram', r.status === 302 && u.origin + u.pathname === 'https://www.instagram.com/oauth/authorize', loc);
    ok('pide los permisos de mensajes', (u.searchParams.get('scope') || '').split(',').sort().join(',') === 'instagram_business_basic,instagram_business_manage_messages', u.searchParams.get('scope'));
    ok('manda client_id y redirect_uri', u.searchParams.get('client_id') === '555000' && u.searchParams.get('redirect_uri') === `http://localhost:${PORT}/auth/instagram/callback`);
    const state = u.searchParams.get('state');

    r = await req('GET', `/auth/instagram/callback?code=good-code&state=otro-state`, null, { cookie });
    ok('state equivocado → error, no conecta', /instagram=error/.test(r.headers.location) && !get('SELECT ig_user_id FROM businesses WHERE id = ?', bizId).ig_user_id);

    r = await req('GET', '/auth/instagram/start', null, { cookie });
    const state2 = new URL(r.headers.location).searchParams.get('state');
    ok('cada intento usa un state nuevo', state2 && state2 !== state);
    r = await req('GET', `/auth/instagram/callback?error=access_denied&error_reason=user_denied&state=${state2}`, null, { cookie });
    ok('el dueño cancela → vuelve con cancelado', /instagram=cancelado/.test(r.headers.location), r.headers.location);

    r = await req('GET', '/auth/instagram/start', null, { cookie });
    const state3 = new URL(r.headers.location).searchParams.get('state');
    igCalls.length = 0;
    r = await req('GET', `/auth/instagram/callback?code=good-code&state=${state3}`, null, { cookie });
    ok('conexión correcta → vuelve con conectado', /instagram=conectado/.test(r.headers.location), r.headers.location);
    const b = get('SELECT * FROM businesses WHERE id = ?', bizId);
    ok('guarda la cuenta (id de webhooks y usuario)', b.ig_user_id === ACCOUNT && b.ig_app_user_id === APP_SCOPED && b.ig_username === 'fragmentouy');
    ok('el token queda cifrado', b.ig_access_token && b.ig_access_token !== 'LONG-TOKEN' && !b.ig_access_token.includes('LONG'));
    ok('vence en ~60 días', Math.abs(Date.parse(b.ig_token_expires_at) - Date.now() - 5184000 * 1000) < 120000, b.ig_token_expires_at);
    ok('suscribe la cuenta a los mensajes', igCalls.some(c => c.method === 'POST' && c.path === '/v26.0/me/subscribed_apps' && c.query.subscribed_fields === 'messages'));
    ok('cambia el código por token largo', igCalls.some(c => c.path === '/access_token' && c.query.grant_type === 'ig_exchange_token'));
    r = await req('GET', '/api/instagram', null, { cookie });
    ok('panel: conectado como @fragmentouy', r.body.connected === true && r.body.username === 'fragmentouy', JSON.stringify(r.body));
    ok('/api/instagram nunca devuelve el token', !/TOKEN/.test(r.raw));
    const ad = await req('GET', `/admin/api/business/${bizId}`, null, { cookie: adminCookie });
    ok('la ficha de admin no trae el token de Instagram', ad.status === 200 && !('ig_access_token' in ad.body) && ad.body.ig_connected === true && !/LONG-TOKEN/.test(ad.raw));
  }

  console.log('\nFirma del webhook');
  {
    const n = igSent.length;
    r = await igWebhook(fromCustomer('mid.in.unsigned', { text: 'hola' }), { unsigned: true });
    ok('sin firma → 401', r.status === 401);
    r = await igWebhook(fromCustomer('mid.in.badsig', { text: 'hola' }), { secret: 'otro-secreto' });
    ok('firma equivocada → 401', r.status === 401);
    await sleep(600);
    ok('nada procesado sin firma válida', igSent.length === n && !get("SELECT id FROM conversations WHERE customer_id = ?", 'ig:' + CUST));
  }

  console.log('\nMensaje de texto del cliente');
  let convId;
  {
    r = await igWebhook(fromCustomer('mid.in.1', { text: '¿Tienen el buzo negro?' }));
    ok('webhook firmado → 200', r.status === 200);
    const reply = await waitFor(() => igSent.find(m => m.text === aiReply));
    ok('el asistente contesta por Instagram', !!reply, JSON.stringify(igSent));
    ok('le contesta al cliente correcto', reply && reply.to === CUST);
    ok('usa el token del negocio', reply && reply.auth === 'Bearer LONG-TOKEN');
    const conv = get('SELECT * FROM conversations WHERE business_id = ? AND customer_id = ?', bizId, 'ig:' + CUST);
    convId = conv && conv.id;
    ok('conversación ig:<IGSID>', !!conv);
    ok('guarda el @usuario del cliente', conv && conv.contact_name === '@cliente_test', conv && conv.contact_name);
    const msgs = all('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id', convId);
    ok('guarda mensaje del cliente y respuesta', msgs.some(m => m.role === 'user' && m.content === '¿Tienen el buzo negro?') && msgs.some(m => m.role === 'assistant' && m.content === aiReply), JSON.stringify(msgs));
    ok('no manda nada por WhatsApp al cliente', !waSent.some(m => m.to === 'ig:' + CUST || m.to === CUST));
  }

  console.log('\nDuplicados y ecos');
  {
    const n = igSent.length;
    await igWebhook(fromCustomer('mid.in.1', { text: '¿Tienen el buzo negro?' }));
    await sleep(800);
    ok('el mismo mensaje dos veces se procesa una sola vez', igSent.length === n);

    const botMid = igSent[igSent.length - 1].mid;
    const before = all('SELECT id FROM messages WHERE conversation_id = ?', convId).length;
    await igWebhook(echo(botMid, aiReply));
    await sleep(500);
    const conv = get('SELECT * FROM conversations WHERE id = ?', convId);
    ok('eco de lo que mandó el asistente → se ignora', all('SELECT id FROM messages WHERE conversation_id = ?', convId).length === before && !conv.needs_attention);
  }

  console.log('\nEl dueño contesta desde la app de Instagram');
  {
    await igWebhook(echo('mid.owner.1', 'Te lo guardo hasta el viernes'));
    await sleep(500);
    const conv = get('SELECT * FROM conversations WHERE id = ?', convId);
    ok('se guarda lo que escribió el dueño', all("SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant'", convId).some(m => m.content === 'Te lo guardo hasta el viernes'));
    ok('el asistente se calla en ese chat (pausa del dueño)', conv.needs_attention === 1 && conv.paused_reason === 'owner', `${conv.needs_attention} ${conv.paused_reason}`);
    const n = igSent.length;
    await igWebhook(fromCustomer('mid.in.2', { text: 'Dale, gracias' }));
    await sleep(900);
    ok('mientras el dueño atiende, el asistente no contesta', igSent.length === n);
    ok('pero el mensaje del cliente queda guardado', all("SELECT content FROM messages WHERE conversation_id = ? AND role = 'user'", convId).some(m => m.content === 'Dale, gracias'));
  }

  console.log('\nEl dueño contesta desde el panel');
  {
    const n = igSent.length;
    r = await req('POST', `/api/conversations/${convId}/send`, { text: 'Hola, soy del local' }, { cookie });
    ok('envío desde el panel → ok', r.status === 200, JSON.stringify(r.body));
    ok('sale por Instagram', igSent.length === n + 1 && igSent[igSent.length - 1].text === 'Hola, soy del local' && igSent[igSent.length - 1].to === CUST);
    const list = await req('GET', '/api/conversations', null, { cookie });
    const item = (list.body || []).find(c => c.customer_id === 'ig:' + CUST);
    ok('Conversaciones muestra el @usuario del cliente de Instagram', item && item.contact_name === '@cliente_test');
    const detail = await req('GET', `/api/conversations/${convId}/messages`, null, { cookie });
    ok('el detalle deja contestar', detail.body && detail.body.wa_connected === true && detail.body.conversation.contact_name === '@cliente_test');
    // Un cliente de WhatsApp del mismo negocio no cambia: sin contact_name en la lista.
    run("INSERT INTO conversations (business_id, customer_id, contact_name) VALUES (?, '59899000111', 'Juan')", bizId);
    const list2 = await req('GET', '/api/conversations', null, { cookie });
    const wa = (list2.body || []).find(c => c.customer_id === '59899000111');
    ok('cliente de WhatsApp: igual que antes (sin contact_name)', wa && !('contact_name' in wa));
  }

  console.log('\nOtro cliente: palabra de pausa (aviso al dueño por WhatsApp)');
  {
    const CUST2 = '2222333344445555';
    waSent.length = 0;
    const n = igSent.length;
    await igWebhook({ sender: { id: CUST2 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid: 'mid.in.h1', text: 'quiero hablar con un humano' } });
    await waitFor(() => igSent.length > n);
    ok('el cliente recibe la respuesta de pausa por Instagram', igSent.slice(n).some(m => m.to === CUST2));
    const ownerMsg = await waitFor(() => waSent.find(m => m.to === '59899111222'));
    ok('el aviso al dueño sale por el WhatsApp del negocio', !!ownerMsg, JSON.stringify(waSent));
    ok('nada por WhatsApp al cliente de Instagram', !waSent.some(m => String(m.to).includes(CUST2)));
  }

  console.log('\nFoto, audio y cosas que no se pueden leer');
  {
    const CUST3 = '3333444455556666';
    const n = igSent.length;
    await igWebhook({ sender: { id: CUST3 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid: 'mid.in.img', attachments: [{ type: 'image', payload: { url: `http://localhost:${IG_PORT}/img.jpg` } }] } });
    await waitFor(() => igSent.length > n);
    const c3 = get('SELECT id FROM conversations WHERE customer_id = ?', 'ig:' + CUST3);
    ok('foto: se guarda [imagen] y el asistente contesta', c3 && all("SELECT content FROM messages WHERE conversation_id = ? AND role = 'user'", c3.id).some(m => m.content === '[imagen]') && igSent.slice(n).some(m => m.to === CUST3 && m.text === aiReply));

    const CUST4 = '4444555566667777';
    const n2 = igSent.length;
    await igWebhook({ sender: { id: CUST4 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid: 'mid.in.aud', attachments: [{ type: 'audio', payload: { url: `http://localhost:${IG_PORT}/audio.m4a` } }] } });
    await waitFor(() => igSent.length > n2);
    const c4 = get('SELECT id FROM conversations WHERE customer_id = ?', 'ig:' + CUST4);
    ok('audio: se transcribe y se contesta', c4 && all("SELECT content FROM messages WHERE conversation_id = ? AND role = 'user'", c4.id).some(m => m.content === 'quiero saber el precio del buzo negro') && igSent.slice(n2).some(m => m.to === CUST4));

    const CUST5 = '5555666677778888';
    const n3 = igSent.length;
    await igWebhook({ sender: { id: CUST5 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid: 'mid.in.share', attachments: [{ type: 'share', payload: { url: 'https://www.instagram.com/p/xyz' } }] } });
    await waitFor(() => igSent.length > n3);
    ok('publicación compartida sin texto → respuesta honesta', igSent.slice(n3).some(m => m.to === CUST5 && /No puedo abrir ese tipo de mensaje/.test(m.text || '')), JSON.stringify(igSent.slice(n3)));

    const n4 = igSent.length;
    await igWebhook({ sender: { id: CUST5 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), reaction: { mid: 'mid.x', action: 'react', reaction: 'love' } });
    await igWebhook({ sender: { id: CUST5 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), read: { mid: 'mid.x' } });
    await sleep(700);
    ok('reacciones y vistos no generan respuesta', igSent.length === n4);
  }

  console.log('\nRespuesta larga');
  {
    aiReply = Array.from({ length: 30 }, (_, i) => `Opción ${i + 1}: buzo de algodón, $1.290, talles S a XL, envíos a todo el país.`).join('\n\n');
    const CUST6 = '6666777788889999';
    const n = igSent.length;
    await igWebhook({ sender: { id: CUST6 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid: 'mid.in.long', text: 'pasame todo' } });
    await waitFor(() => igSent.slice(n).filter(m => m.to === CUST6).length > 1, 8000);
    const parts = igSent.slice(n).filter(m => m.to === CUST6);
    ok('se manda en varias partes', parts.length > 1, parts.length);
    ok('ninguna parte pasa 1000 bytes', parts.every(p => Buffer.byteLength(p.text || '', 'utf8') <= 1000));
    aiReply = 'Hola, sí tenemos stock.';
  }

  console.log('\nRenovación del token');
  {
    run("UPDATE businesses SET ig_token_expires_at = ?, ig_token_refreshed_at = ? WHERE id = ?",
      new Date(Date.now() + 5 * 86400e3).toISOString(), new Date(Date.now() - 2 * 86400e3).toISOString(), bizId);
    r = await req('POST', '/admin/api/run-instagram-refresh', null, { bearer: ADMIN_TOK });
    ok('renovación corre', r.status === 200 && r.body.ok);
    const b = get('SELECT * FROM businesses WHERE id = ?', bizId);
    ok('el token se renovó (otros 60 días)', Date.parse(b.ig_token_expires_at) - Date.now() > 50 * 86400e3, b.ig_token_expires_at);
    const n = igSent.length;
    const CUST7 = '7777888899990000';
    await igWebhook({ sender: { id: CUST7 }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid: 'mid.in.after', text: 'hola' } });
    const after = await waitFor(() => igSent.slice(n).find(m => m.to === CUST7));
    ok('después de renovar usa el token nuevo', after && after.auth === 'Bearer REFRESHED-TOKEN', after && after.auth);
    const callsBefore = igCalls.filter(c => c.path === '/refresh_access_token').length;
    await req('POST', '/admin/api/run-instagram-refresh', null, { bearer: ADMIN_TOK });
    ok('un token recién renovado no se vuelve a renovar', igCalls.filter(c => c.path === '/refresh_access_token').length === callsBefore);
  }

  console.log('\nOtra cuenta no puede robar la conexión');
  {
    const email2 = 'otro@test.com';
    const r2 = await req('POST', '/auth/register', { email: email2, password: 'Passw0rd!test' });
    const cookie2 = (r2.headers['set-cookie'] || [])[0].split(';')[0];
    await req('PUT', '/api/business', { name: 'Otro' }, { cookie: cookie2 });
    await req('POST', '/admin/set-instagram', { email: email2, enabled: true }, { bearer: ADMIN_TOK });
    let x = await req('GET', '/auth/instagram/start', null, { cookie: cookie2 });
    const st = new URL(x.headers.location).searchParams.get('state');
    x = await req('GET', `/auth/instagram/callback?code=good-code&state=${st}`, null, { cookie: cookie2 });
    ok('la misma cuenta de Instagram en otro negocio → otra-cuenta', /instagram=otra-cuenta/.test(x.headers.location), x.headers.location);
    const otherBiz = get('SELECT b.ig_user_id FROM businesses b JOIN users u ON u.business_id = b.id WHERE u.email = ?', email2);
    ok('el otro negocio queda sin conectar', !otherBiz.ig_user_id);
  }

  console.log('\nDesconectar');
  {
    r = await req('POST', '/api/instagram/disconnect', null, { cookie });
    ok('desconectar → ok', r.status === 200);
    const b = get('SELECT * FROM businesses WHERE id = ?', bizId);
    ok('se borra el token y la cuenta', !b.ig_access_token && !b.ig_user_id);
    ok('las conversaciones quedan', !!get('SELECT id FROM conversations WHERE id = ?', convId));
    const n = igSent.length;
    await igWebhook(fromCustomer('mid.in.afterdisc', { text: 'hola?' }));
    await sleep(800);
    ok('desconectado: ya no contesta', igSent.length === n);
    r = await req('GET', '/api/instagram', null, { cookie });
    ok('panel: disponible para volver a conectar', r.body.available === true && r.body.can_connect === true && r.body.connected === false);
  }

  console.log('\nLink para que el cliente conecte su Instagram (sin entrar a Daxos)');
  {
    const cookieOf = (x) => ((x.headers['set-cookie'] || [])[0] || '').split(';')[0];
    let r = await req('POST', '/api/instagram/link', null, { cookie });
    const link = r.body && r.body.url ? new URL(r.body.url) : null;
    ok('el dueño crea el link desde su panel', r.status === 200 && link && /^\/conectar-instagram\/\d+\.[0-9a-z]+\.[A-Za-z0-9_-]{32}$/.test(link.pathname), JSON.stringify(r.body));
    ok('vale 7 días', Math.abs(Date.parse(r.body.expires_at) - Date.now() - 7 * 86400000) < 120000, r.body.expires_at);
    const path = link.pathname, token = path.split('/').pop();
    r = await req('GET', path);
    ok('el cliente abre el link sin sesión: ve el nombre del negocio y el botón', r.status === 200 && /Conectar el Instagram de/.test(r.raw) && r.raw.includes(`href="${path}/start"`), r.raw.slice(0, 300));
    ok('la página no es indexable ni pasa el link a otros sitios', /noindex/.test(r.raw) && r.headers['referrer-policy'] === 'no-referrer');
    const bad = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    r = await req('GET', `/conectar-instagram/${bad}`);
    ok('link tocado → no sirve', r.status === 404 && /no sirve/.test(r.raw));
    const [bid, exp36, sig] = token.split('.');
    r = await req('GET', `/conectar-instagram/${Number(bid) + 1}.${exp36}.${sig}`);
    ok('la firma de un negocio no sirve para otro', r.status === 404);
    const old = Math.floor(Date.now() / 1000) - 60;
    const oldSig = crypto.createHmac('sha256', 'ig-test-secret').update(`ig-connect-link:${bid}:${old}`).digest('base64url').slice(0, 32);
    r = await req('GET', `/conectar-instagram/${bid}.${old.toString(36)}.${oldSig}`);
    ok('link vencido → pide uno nuevo', r.status === 410 && /venció/.test(r.raw));
    r = await req('GET', `/conectar-instagram/${bid}.${old.toString(36)}.${oldSig}/start`);
    ok('link vencido no lleva a Instagram', r.status === 302 && !/instagram\.com/.test(r.headers.location || ''));

    // Cancela en Instagram
    r = await req('GET', `${path}/start`);
    let anon = cookieOf(r);
    let st = new URL(r.headers.location).searchParams.get('state');
    ok('"Conectar con Instagram" → va a Instagram con sesión nueva', r.status === 302 && /instagram\.com\/oauth\/authorize/.test(r.headers.location) && !!anon);
    r = await req('GET', `/auth/instagram/callback?error=access_denied&state=${st}`, null, { cookie: anon });
    ok('cancela → vuelve a la página del link (no al panel)', r.headers.location === `${path}?r=cancelado`, r.headers.location);
    r = await req('GET', `${path}?r=cancelado`);
    ok('la página dice qué pasó y deja intentar de nuevo', /no se tocó (&quot;|")Permitir/.test(r.raw) && /Intentar de nuevo/.test(r.raw));

    // Conecta
    r = await req('GET', `${path}/start`);
    anon = cookieOf(r);
    st = new URL(r.headers.location).searchParams.get('state');
    r = await req('GET', `/auth/instagram/callback?code=good-code&state=${st}`, null, { cookie: anon });
    ok('acepta → vuelve con conectado', r.headers.location === `${path}?r=conectado`, r.headers.location);
    const b = get('SELECT ig_user_id, ig_username FROM businesses WHERE id = ?', bizId);
    ok('queda conectado al negocio del link', b.ig_user_id === ACCOUNT && b.ig_username === 'fragmentouy');
    r = await req('GET', `${path}?r=conectado`);
    ok('el cliente ve "¡Listo!" con su usuario', /¡Listo! Instagram quedó conectado/.test(r.raw) && /@fragmentouy/.test(r.raw));
    r = await req('GET', '/api/instagram', null, { cookie });
    ok('el panel del dueño lo ve conectado', r.body.connected === true && r.body.username === 'fragmentouy');

    // Ya conectado: el link no reemplaza la cuenta
    r = await req('GET', `${path}/start`);
    ok('con la cuenta conectada el link ya no lleva a Instagram', r.status === 302 && r.headers.location === path, r.headers.location);
    r = await req('GET', path);
    ok('y la página dice que ya está conectado', /ya está conectado/.test(r.raw));

    // Lo de siempre no cambia
    r = await req('GET', '/auth/instagram/callback?code=good-code&state=x');
    ok('sin sesión ni link, la vuelta de Instagram sigue pidiendo sesión', r.status === 401);
    r = await req('POST', '/api/instagram/link');
    ok('crear el link pide sesión', r.status === 401);
    r = await req('POST', `/admin/api/instagram/${bizId}/link`, null, { cookie: adminCookie });
    ok('el admin también puede crear el link', r.status === 200 && /\/conectar-instagram\//.test(r.body.url || ''), JSON.stringify(r.body));
    r = await req('POST', `/admin/api/instagram/${bizId}/link`, null, { cookie });
    ok('un dueño no usa la ruta de admin', r.status === 401 || r.status === 403);
  }

  console.log('\nAdmin: mail y celular del dueño (a donde llegan los avisos)');
  {
    let r = await req('GET', `/admin/api/business/${bizId}`, null, { cookie: adminCookie });
    ok('la ficha de admin muestra mail y celular del dueño', r.status === 200 && r.body.owner_email === email && 'owner_phone' in r.body, JSON.stringify({ e: r.body.owner_email, p: r.body.owner_phone }));
    r = await req('POST', `/admin/api/owner-contact/${bizId}`, { email: 'cliente@fragmento.test' }, { cookie });
    ok('un dueño no puede usar la acción de admin', r.status === 401 || r.status === 403);
    r = await req('POST', `/admin/api/owner-contact/${bizId}`, { email: 'no-es-un-mail' }, { cookie: adminCookie });
    ok('mail inválido → explica', r.status === 400 && /no es válido/.test(r.body.error || ''));
    r = await req('POST', `/admin/api/owner-contact/${bizId}`, { email: 'Admin@Test.com' }, { cookie: adminCookie });
    ok('mail de otra cuenta → no lo pisa', r.status === 409 && /otra cuenta/.test(r.body.error || ''));
    r = await req('POST', `/admin/api/owner-contact/${bizId}`, { phone: '12' }, { cookie: adminCookie });
    ok('celular inválido → explica', r.status === 400 && /celular/.test(r.body.error || ''));
    r = await req('POST', `/admin/api/owner-contact/${bizId}`, { email: ' Cliente@Fragmento.test ', phone: '+598 99 123 456' }, { cookie: adminCookie });
    ok('cambia mail y celular del dueño', r.status === 200 && r.body.owner_email === 'cliente@fragmento.test' && r.body.owner_phone === '59899123456', JSON.stringify(r.body));
    r = await req('POST', '/auth/login', { email, password: 'Passw0rd!test' });
    ok('el mail viejo ya no entra', r.status !== 200);
    r = await req('POST', '/auth/login', { email: 'cliente@fragmento.test', password: 'Passw0rd!test' });
    ok('el mail nuevo entra con la misma contraseña', r.status === 200, JSON.stringify(r.body));
    const nc = (r.headers['set-cookie'] || [])[0] ? r.headers['set-cookie'][0].split(';')[0] : null;
    r = await req('GET', '/api/instagram', null, { cookie: nc });
    ok('y ve su mismo negocio', r.status === 200 && r.body.connected === true);
    r = await req('POST', `/admin/api/owner-contact/${bizId}`, { phone: '' }, { cookie: adminCookie });
    ok('se puede borrar el celular', r.status === 200 && r.body.owner_phone === null && r.body.owner_email === 'cliente@fragmento.test');
  }

  console.log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error('Fatal:', err.stack || err.message); process.exit(1); });
