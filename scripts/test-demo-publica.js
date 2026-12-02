#!/usr/bin/env node
'use strict';
const mockRelevance = require('./fixtures/mock-relevance');
// Demo pública con el motor real (/demo/:slug). Sin red: Anthropic, Meta y Resend son mocks.
//  (1) Mismo motor: el pedido al modelo desde la demo es idéntico (modelo, parámetros, prompt)
//      al de un negocio normal con los mismos datos que recibe el mensaje por WhatsApp (Meta).
//  (2) Chat: responde, mantiene el contexto por visitante, guarda la conversación.
//  (3) Verificador anti-invención: un precio inventado no llega al visitante.
//  (4) Avisos al dueño: texto real en "notices"; nada sale por WhatsApp ni por mail.
//  (5) Topes: 500 caracteres, 30 por visitante por día, 300 por demo por día, vencimiento.
//  (6) Aislamiento: fuera de métricas, pruebas, crons de conexión; sin costos en pantalla.
//  (7) Página en celular (Chromium 390): cartel, solo texto, sugerencias solo rellenan. Capturas.
// Run: node scripts/test-demo-publica.js     (SHOTS_DIR para elegir dónde van las capturas)

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const PORT = 3290, AI_PORT = 3291, META_PORT = 3292, MAIL_PORT = 3293;
const DB_DIR = '/tmp/test-demo-publica';
const SHOTS_DIR = process.env.SHOTS_DIR || '/tmp/demo-publica-shots';
const data = require('./demo/tecnoventas-data');
let passed = 0, failed = 0, serverProc = null;
const servers = [];
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } servers.forEach(s => { try { s.close(); } catch (_) {} }); try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
process.on('exit', cleanup);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 500) : ''}`); failed++; } }
const J = JSON.stringify;

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers }, (x) => {
      let raw = ''; x.on('data', c => raw += c);
      x.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch {} resolve({ status: x.statusCode, body: b, raw, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}
const cookieOf = (r) => (r.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith('dx_demo='));

// ── Mocks ──
const aiCalls = [], metaCalls = [], mailCalls = [];
function lastUserText(body) {
  const m = [...(body.messages || [])].reverse().find(x => x.role === 'user');
  if (!m) return '';
  return typeof m.content === 'string' ? m.content : (m.content || []).map(c => c.text || '').join(' ');
}
function systemText(body) {
  return typeof body.system === 'string' ? body.system : (body.system || []).map(b => b.text || '').join('\n');
}
// El "modelo" de prueba: respuestas fijas según lo que pregunta el visitante.
function mockReply(body) {
  const q = lastUserText(body).toLowerCase();
  const sys = systemText(body);
  if (/correcci|no figura|no est[aá] cargad/i.test(sys) && /xiaomi/.test(q)) return 'Un Xiaomi sale $99.999 en oferta.'; // insiste → el verificador lo reemplaza
  if (/xiaomi/.test(q)) return 'Sí, tenemos Xiaomi a $99.999.';
  if (/lo quiero|comprar/.test(q)) return '[INTERES_COMPRA]\nGenial. Decime cómo preferís pagar y coordinamos la entrega.';
  if (/direcci/.test(q)) return 'La dirección exacta te la confirma alguien del equipo.\n[DATO_PENDIENTE]';
  if (/watch/.test(q)) return 'El Apple Watch SE 40mm Plata sale USD 250, o 12 cuotas de $950 con Mercado Pago. Tiene 12 meses de garantía.';
  if (/garant/.test(q)) return 'Los iPhone sellados tienen 12 meses de garantía, los Samsung 6 meses y los seminuevos 3 meses.';
  if (/pagar|pago/.test(q)) return 'Podés pagar por transferencia o efectivo sin recargo, o con Mercado Pago con 11% adicional.';
  return 'Hola. Tenemos iPhone y Samsung, nuevos sellados y seminuevos. ¿Qué equipo estás buscando?';
}
function startMocks() {
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
    let body = {}; try { body = JSON.parse(b); } catch {}
    if (mockRelevance.isJudge(body)) { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end(mockRelevance.okVerdict(body)); }
    aiCalls.push(body);
    s.writeHead(200, { 'Content-Type': 'application/json' });
    s.end(J({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: mockReply(body) }], model: body.model || 'x', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  }); }).listen(AI_PORT));
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
    metaCalls.push({ url: q.url, method: q.method, body: b });
    s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"messages":[{"id":"w"}]}');
  }); }).listen(META_PORT));
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
    mailCalls.push(b); s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"id":"e"}');
  }); }).listen(MAIL_PORT));
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  startMocks();
  const env = { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
    ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'x', META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`,
    RESEND_API_KEY: 'x', RESEND_BASE_URL: `http://localhost:${MAIL_PORT}`, ADMIN_EMAIL: 'admin@test.invalid',
    WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '', GROUNDING_MODE: 'enforce', ELEVENLABS_API_KEY: '' };
  // Este test prueba la demo con el motor base (controles extra apagados): así se compara
  // letra por letra con un negocio normal. Los controles extra tienen su test: test-reply-guards.
  env.DEMO_GUARDS = 'off';

  // ── Script de alta: idempotente ──
  console.log('Suite (0): script de alta del negocio demo');
  const seed = () => spawnSync('node', ['scripts/seed-demo-tecnoventas.js'], { cwd: ROOT, env, encoding: 'utf8' });
  const s1 = seed(), s2 = seed();
  const slug = (/Link: \/demo\/(\S+)/.exec(s1.stdout) || [])[1];
  assert(s1.status === 0 && !!slug && slug.length >= 20, 'crea el negocio y da un link difícil de adivinar', s1.stderr || s1.stdout);
  assert((/Link: \/demo\/(\S+)/.exec(s2.stdout) || [])[1] === slug, 'correrlo de nuevo conserva el mismo link (idempotente)');
  let db = new Database(path.join(DB_DIR, 'daxos.db'));
  const biz = db.prepare('SELECT * FROM businesses WHERE demo_slug = ?').get(slug);
  assert(db.prepare('SELECT COUNT(*) n FROM businesses').get().n === 1 && db.prepare('SELECT COUNT(*) n FROM users').get().n === 1, 'un solo negocio y un solo dueño tras correrlo dos veces');
  assert(biz.is_demo === 1 && biz.plan_cortesia === 1 && biz.phone_number_id == null && biz.whatsapp_number == null && biz.trial_starts_at == null, 'marcado demo, cortesía, sin WhatsApp, sin prueba');
  assert(biz.name === 'Tecnoventas' && biz.business_context === data.BUSINESS_CONTEXT && biz.pricing_info === data.PRICING_INFO && biz.owner_rules === data.OWNER_RULES, 'datos en los campos del panel (nombre, qué hacés, precios, reglas)');
  assert(biz.website_url == null && biz.business_hours == null && biz.sales_examples == null && biz.document_text == null, 'nada más cargado (sin web, horario, ejemplos ni documento)');
  assert(biz.response_mode === 'texto' && biz.voice_id == null, 'audio desactivado (solo texto, sin voz)');
  assert(biz.catalog_guard_enabled === 0 && biz.claims_check_enabled === 0, 'controles extra apagados en esta prueba (DEMO_GUARDS=off)');
  const days = (Date.parse(biz.demo_expires_at) - Date.now()) / 86400000;
  assert(days > 20.9 && days <= 21, 'vence a los 21 días');
  for (const miss of ['Salto', 'cargador', 'tipo de cambio', 'PS5', 'Xiaomi', 'iPhone 17', 'iPhone X ']) assert(!(biz.business_context + biz.pricing_info).includes(miss), `no se cargó nada sobre "${miss.trim()}"`);
  // El test no espera los 5 s de demora por respuesta (ajuste del panel, no del motor).
  db.prepare('UPDATE businesses SET response_delay = 0 WHERE id = ?').run(biz.id);
  db.close();

  serverProc = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
  serverProc.stderr.on('data', d => { const s = String(d); if (/Error|throw/.test(s) && !/migration/.test(s)) process.stderr.write('[srv] ' + s.slice(0, 300)); });
  for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(500); }
  const base = `/api/demo-chat/${slug}`;

  // ── (2) Chat ──
  console.log('\nSuite (2): chat de texto con contexto por visitante');
  const page = await req('GET', `/demo/${slug}`);
  assert(page.status === 200 && /Simulación: no está conectada a tu Instagram/.test(page.raw), 'GET /demo/<slug> sirve la página con el cartel');
  assert(/noindex/.test(page.headers['x-robots-tag'] || ''), 'la página no se indexa en buscadores');
  assert((await req('GET', '/demo/no-existe')).status === 404 && (await req('GET', '/api/demo-chat/no-existe/state')).status === 404, 'slug equivocado → 404');
  const st0 = await req('GET', `${base}/state`);
  const A = cookieOf(st0);
  assert(st0.status === 200 && st0.body.business === 'Tecnoventas' && st0.body.expired === false && st0.body.max_chars === 500 && st0.body.left === 30 && !!A, 'estado inicial: Tecnoventas, 30 mensajes disponibles, visitante con cookie');
  assert(st0.body.suggestions.length === 4, '4 preguntas sugeridas (fuera del chat)');
  let m = await req('POST', `${base}/message`, { message: 'hola' }, A);
  assert(m.status === 200 && m.body.replies.length === 1 && /iPhone y Samsung/.test(m.body.replies[0]) && m.body.notices.length === 0 && m.body.left === 29, 'responde con texto', J(m.body));
  assert(Object.keys(m.body).sort().join() === 'left,notices,replies', 'la respuesta solo trae texto, avisos y mensajes restantes (sin botones ni datos de uso)');
  const demoCall = aiCalls[aiCalls.length - 1];
  m = await req('POST', `${base}/message`, { message: '¿y qué garantía tienen?' }, A);
  const ctxCall = aiCalls[aiCalls.length - 1];
  assert(ctxCall.messages.length === 3 && ctxCall.messages[0].role === 'user' && /hola/.test(J(ctxCall.messages[0])) && ctxCall.messages[1].role === 'assistant', 'el segundo mensaje viaja con el contexto de la conversación');
  const stB = await req('GET', `${base}/state`);
  const B = cookieOf(stB);
  assert(stB.body.messages.length === 0 && B !== A, 'otro visitante empieza con el chat vacío');
  await req('POST', `${base}/message`, { message: 'apple watch' }, B);
  assert(aiCalls[aiCalls.length - 1].messages.length === 1, 'otro visitante no hereda el contexto del primero');
  const stA = await req('GET', `${base}/state`, null, A);
  assert(stA.body.messages.length === 4 && stA.body.messages[0].role === 'user' && stA.body.messages[0].text === 'hola', 'al volver, el visitante ve su conversación');

  // ── (1) Mismo motor que WhatsApp ──
  console.log('\nSuite (1): mismo pedido al modelo que un negocio normal por WhatsApp');
  const reg = await req('POST', '/auth/register', { email: 'real@t.com', password: 'Passw0rd!test' });
  const rc = reg.headers['set-cookie'][0].split(';')[0];
  await req('PUT', '/api/business', { name: data.NAME, business_context: data.BUSINESS_CONTEXT, pricing_info: data.PRICING_INFO, owner_rules: data.OWNER_RULES, response_delay: 0 }, rc);
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  const realId = db.prepare("SELECT business_id FROM users WHERE email = 'real@t.com'").get().business_id;
  db.prepare("UPDATE businesses SET phone_number_id='pn-real', wa_provider='meta', wa_access_token='t', wa_connected_at=datetime('now'), plan_cortesia=1, response_delay=0 WHERE id=?").run(realId);
  db.close();
  await sleep(500);
  const before = aiCalls.length;
  await req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: 'pn-real' }, contacts: [{ wa_id: '59899000010', profile: { name: 'X' } }],
    messages: [{ id: 'wamid.real.1', from: '59899000010', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hola' } }] } }] }] });
  // (Guardar reglas en el panel dispara además un chequeo de contradicciones con otro modelo:
  //  no es una respuesta del bot, se descarta.)
  const isBotCall = (c) => c.model !== 'claude-haiku-4-5-20251001';
  for (let i = 0; i < 40 && !aiCalls.slice(before).some(isBotCall); i++) await sleep(150);
  await sleep(300);
  const realCall = aiCalls.slice(before).find(isBotCall);
  assert(!!realCall, 'el negocio normal recibió el mensaje por WhatsApp (Meta) y llamó al modelo');
  if (realCall) {
    const params = (c) => { const o = { ...c }; delete o.system; delete o.messages; return J(o); };
    assert(params(realCall) === params(demoCall), 'mismo modelo y mismos parámetros', `${params(realCall)} vs ${params(demoCall)}`);
    assert(realCall.model === 'claude-sonnet-4-6', 'modelo del bot de producción');
    assert(systemText(realCall) === systemText(demoCall), 'mismo prompt de sistema, letra por letra', (() => { const a = systemText(realCall), b = systemText(demoCall); let i = 0; while (i < a.length && a[i] === b[i]) i++; return `difiere en ${i}: «${a.slice(i, i + 80)}» vs «${b.slice(i, i + 80)}»`; })());
    assert(J(realCall.messages) === J(demoCall.messages), 'mismos mensajes enviados al modelo');
    assert(/REGLA PRINCIPAL — LO QUE NO ESTÁ CARGADO NO SE AFIRMA/.test(systemText(demoCall)) && systemText(demoCall).includes('iPhone 18 Pro Max 256GB'), 'el prompt de la demo lleva las reglas del motor y el catálogo cargado');
  }
  assert(metaCalls.some(c => /pn-real\/messages/.test(c.url)), 'el negocio normal sí respondió por WhatsApp (Meta)');
  const metaBefore = metaCalls.length;

  // ── (3) Verificador anti-invención ──
  console.log('\nSuite (3): el verificador (enforce) frena un precio inventado');
  const n0 = aiCalls.length;
  m = await req('POST', `${base}/message`, { message: '¿tienen Xiaomi?' }, B);
  assert(aiCalls.length === n0 + 2, 'precio inventado → el motor regenera una vez');
  assert(m.body.replies.length === 1 && !/99\.999/.test(J(m.body.replies)) && /Lo confirmo con el equipo/.test(m.body.replies[0]), 'el invento no llega al visitante: respuesta fija de derivación', J(m.body.replies));
  assert(m.body.notices.length === 1 && /— Tecnoventas\n/.test(m.body.notices[0]) && /Mensaje: ¿tienen Xiaomi\?/.test(m.body.notices[0]), 'aviso real al dueño por el dato pendiente', J(m.body.notices));
  m = await req('POST', `${base}/message`, { message: 'apple watch' }, B);
  assert(/USD 250/.test(m.body.replies[0]) && /\$950/.test(m.body.replies[0]), 'un precio que SÍ está cargado pasa sin tocarse', J(m.body.replies));

  // ── (4) Avisos al dueño ──
  console.log('\nSuite (4): avisos al dueño — texto real, nada sale por WhatsApp ni mail');
  const stC = await req('GET', `${base}/state`); const C = cookieOf(stC);
  m = await req('POST', `${base}/message`, { message: 'lo quiero comprar' }, C);
  assert(m.body.replies.length === 1 && !/INTERES_COMPRA/.test(m.body.replies[0]), 'la marca interna no se le muestra al visitante');
  assert(m.body.notices.length === 1 && /^🛒 Tecnoventas: visitante de la demo quiere comprar\. Abrir: /.test(m.body.notices[0]) && !/demo-[a-f0-9]{10}/.test(m.body.notices[0]), 'aviso de intención de compra: el texto del motor, con el cliente como "visitante de la demo"', J(m.body.notices));
  m = await req('POST', `${base}/message`, { message: '¿cuál es la dirección?' }, C);
  assert(!/DATO_PENDIENTE/.test(J(m.body.replies)) && /te la confirma alguien del equipo/.test(m.body.replies[0]), 'dato no cargado → deriva al equipo');
  assert(m.body.notices.length === 1 && /Cliente: visitante de la demo\n/.test(m.body.notices[0]) && /Abrir la conversación: /.test(m.body.notices[0]), 'aviso de dato pendiente con su texto real', J(m.body.notices));
  await sleep(400);
  assert(metaCalls.length === metaBefore, 'cero llamadas a WhatsApp (Meta) desde la demo', J(metaCalls.slice(metaBefore).map(c => c.url)));
  // El único mail permitido es el aviso de registro del negocio NORMAL de la suite 1 (no es de la demo).
  const demoMails = mailCalls.filter(b => !/real@t\.com/.test(b));
  assert(demoMails.length === 0, 'cero mails enviados desde la demo', demoMails.map(b => { try { return JSON.parse(b).subject; } catch { return b.slice(0, 80); } }).join(' | '));

  // ── (5) Topes ──
  console.log('\nSuite (5): topes');
  m = await req('POST', `${base}/message`, { message: 'x'.repeat(501) }, A);
  assert(m.status === 400 && /muy largo/.test(m.body.error), '501 caracteres → rechazo amable');
  m = await req('POST', `${base}/message`, { message: 'x'.repeat(500) }, A);
  assert(m.status === 200, '500 caracteres → pasa');
  assert((await req('POST', `${base}/message`, { message: '   ' }, A)).status === 400, 'mensaje vacío → rechazo');
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  const convA = db.prepare("SELECT c.id FROM conversations c WHERE c.business_id = ? AND c.customer_id = ?").get(biz.id, 'demo-' + require('crypto').createHash('sha256').update(A.split('=')[1].split('.')[0]).digest('hex').slice(0, 10) + '-1');
  const ins = db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', 'relleno')");
  const mine = db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id = ? AND role = 'user'").get(convA.id).n;
  for (let i = mine; i < 30; i++) ins.run(convA.id);
  db.close();
  const callsBefore = aiCalls.length;
  m = await req('POST', `${base}/message`, { message: 'uno más' }, A);
  assert(m.status === 429 && m.body.limit === true && /máximo de mensajes de esta demo por hoy/.test(m.body.error) && aiCalls.length === callsBefore, '31º mensaje del visitante en el día → mensaje amable, sin llamar al modelo', J(m.body));
  assert((await req('GET', `${base}/state`, null, A)).body.left === 0, 'estado: 0 mensajes disponibles');
  await req('POST', `${base}/new`, null, A);
  assert((await req('POST', `${base}/message`, { message: 'hola' }, A)).status === 429, '"Empezar de nuevo" no saltea el tope del día');
  assert((await req('POST', `${base}/message`, { message: 'hola' }, B)).status === 200, 'el tope de un visitante no frena a otro');
  // Mensajes de ayer no cuentan.
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare("UPDATE messages SET created_at = datetime('now', '-2 days') WHERE conversation_id = ?").run(convA.id);
  db.close();
  assert((await req('GET', `${base}/state`, null, A)).body.left > 0, 'al día siguiente vuelve a tener mensajes');
  // 300 por demo por día.
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  const other = db.prepare("INSERT INTO conversations (business_id, customer_id) VALUES (?, 'demo-ffffffffff-1')").run(biz.id).lastInsertRowid;
  const today = db.prepare("SELECT COUNT(*) n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ? AND m.role = 'user' AND m.created_at >= datetime('now', '-3 hours', 'start of day', '+3 hours')").get(biz.id).n;
  const ins2 = db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', 'relleno')");
  for (let i = today; i < 300; i++) ins2.run(other);
  db.close();
  const stD = await req('GET', `${base}/state`); const D = cookieOf(stD);
  m = await req('POST', `${base}/message`, { message: 'hola' }, D);
  assert(m.status === 429 && /recibió muchas consultas hoy/.test(m.body.error), '301º mensaje del día en la demo → mensaje amable', J(m.body));
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(other);
  db.close();
  assert((await req('POST', `${base}/message`, { message: 'hola' }, D)).status === 200, 'con lugar otra vez, responde');

  // ── (6) Aislamiento ──
  console.log('\nSuite (6): fuera de métricas, pruebas y crons; conversaciones guardadas');
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  const nowBiz = db.prepare('SELECT * FROM businesses WHERE id = ?').get(biz.id);
  assert(nowBiz.phone_number_id == null && nowBiz.wa_provider !== 'demo' && nowBiz.trial_starts_at == null, 'en la base el negocio demo sigue sin WhatsApp ni prueba');
  assert(db.prepare("SELECT COUNT(*) n FROM businesses WHERE phone_number_id IS NOT NULL AND is_demo = 1").get().n === 0, 'fuera de los crons de conexión (salud, silencio, resumen semanal)');
  assert(db.prepare("SELECT COUNT(*) n FROM businesses WHERE plan = 'arranque' AND plan_cortesia = 0 AND plan_paid_at IS NULL AND trial_starts_at IS NOT NULL AND is_demo = 1").get().n === 0, 'fuera de los mails de prueba');
  assert(db.prepare('SELECT COUNT(*) n FROM payments WHERE business_id = ?').get(biz.id).n === 0, 'sin cobros');
  const saved = db.prepare("SELECT COUNT(*) n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ? AND c.customer_id LIKE 'demo-%'").get(biz.id).n;
  assert(saved >= 10, `conversaciones guardadas y marcadas como demo (${saved} mensajes)`);
  db.close();
  const stats = spawnSync('node', ['-e', "const d=require('./src/db');console.log(JSON.stringify({s:d.getGlobalStats(),p:d.getPlanCounts(),t:d.getTrialBusinesses().length,c:d.getConnectedBusinesses().map(b=>b.id)}));"], { cwd: ROOT, env, encoding: 'utf8' });
  const st = JSON.parse(stats.stdout.trim().split('\n').pop());
  assert(st.s.totalBusinesses === 1 && st.s.cortesiaCount === 1, 'métricas: cuenta solo el negocio normal, no la demo', J(st.s));
  assert(st.s.totalMessages === 2 && st.s.aiRepliesThisMonth === 1, 'métricas: los mensajes de la demo no suman', J(st.s));
  assert(st.p.reduce((n, r) => n + r.count, 0) === 1 && st.t === 0 && st.c.join() === String(realId), 'planes, pruebas y negocios conectados: sin la demo', J(st));
  assert((await req('GET', `/admin/demo/${slug}`)).status === 403, 'las conversaciones de la demo solo las ve el admin');
  const exposed = J([st0.body, stA.body, m.body]) + page.raw;
  assert(!/token|usd\s*\d*\s*de uso|costo|cost\b|\busage\b/i.test(exposed.replace(/costo de env[ií]o/gi, '')), 'ninguna pantalla ni respuesta muestra costos, tokens ni uso');

  // ── (7) Página en celular ──
  console.log('\nSuite (7): página en celular');
  let chromium = null; try { ({ chromium } = require('playwright')); } catch (_) {}
  if (!chromium) assert(false, 'playwright disponible');
  else {
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      const pg = await ctx.newPage();
      const errs = []; pg.on('pageerror', e => errs.push(e.message));
      await pg.goto(`http://localhost:${PORT}/demo/${slug}`, { waitUntil: 'networkidle' });
      await pg.waitForFunction(() => /para Tecnoventas/.test(document.getElementById('banner').textContent));
      assert((await pg.textContent('#banner')).trim() === 'Demo de Daxos para Tecnoventas. Simulación: no está conectada a tu Instagram.', 'cartel exacto');
      const sug = pg.locator('#sugg button');
      assert(await sug.count() === 4, '4 sugerencias fuera del chat');
      const callsB = aiCalls.length;
      await sug.nth(1).click();
      await sleep(300);
      assert(await pg.inputValue('#input') === '¿Cómo puedo pagar?' && aiCalls.length === callsB && await pg.locator('.bub').count() === 0, 'tocar una sugerencia solo rellena el campo (no manda nada)');
      await pg.click('#send');
      await pg.waitForSelector('.bub.bot', { timeout: 10000 });
      assert(/transferencia o efectivo sin recargo/.test(await pg.textContent('.bub.bot')), 'respuesta del bot como texto');
      await pg.fill('#input', 'me interesa el apple watch'); await pg.click('#send');
      await pg.waitForFunction(() => document.querySelectorAll('.bub.bot').length === 2, null, { timeout: 10000 });
      assert(await pg.locator('#msgs button, #msgs a, #msgs select, #msgs input').count() === 0, 'dentro de la conversación no hay botones, links ni listas tocables');
      assert(await pg.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'sin scroll horizontal en celular');
      assert(await pg.evaluate(() => { const b = document.getElementById('banner').getBoundingClientRect(); return b.top === 0 && b.height > 0; }), 'cartel fijo arriba');
      await pg.screenshot({ path: path.join(SHOTS_DIR, 'demo-390-chat.png') });
      console.log(`  📸 ${path.join(SHOTS_DIR, 'demo-390-chat.png')}`);
      await pg.fill('#input', 'lo quiero comprar'); await pg.click('#send');
      await pg.waitForSelector('.notice', { timeout: 10000 });
      assert(/^Aviso que te llegaría a vos/.test((await pg.textContent('.notice')).trim()) && /visitante de la demo quiere comprar/.test(await pg.textContent('.notice')), 'bloque "Aviso que te llegaría a vos" con el texto real');
      assert(await pg.locator('.notice a').count() === 0 && await pg.evaluate(() => getComputedStyle(document.querySelector('.notice div')).pointerEvents === 'none'), 'el link del aviso no se puede tocar');
      await pg.screenshot({ path: path.join(SHOTS_DIR, 'demo-390-aviso.png') });
      console.log(`  📸 ${path.join(SHOTS_DIR, 'demo-390-aviso.png')}`);
      await pg.fill('#input', 'x'.repeat(501));
      assert(await pg.isDisabled('#send') && /501 \/ 500/.test(await pg.textContent('#count')), 'más de 500 caracteres: no deja enviar');
      await pg.reload({ waitUntil: 'networkidle' });
      await pg.waitForFunction(() => document.querySelectorAll('.bub').length >= 6, null, { timeout: 8000 });
      assert(true, 'al recargar, la conversación sigue ahí');
      assert(!errs.length, 'sin errores de JavaScript', J(errs));
      await ctx.close();
    } finally { await browser.close(); }
  }

  // ── Vencimiento ──
  console.log('\nSuite (8): vencimiento');
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare("UPDATE businesses SET demo_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 60000).toISOString(), biz.id);
  db.close();
  const callsE = aiCalls.length;
  m = await req('POST', `${base}/message`, { message: 'hola' }, B);
  assert(m.status === 410 && m.body.expired === true && /ya venció/.test(m.body.error) && aiCalls.length === callsE, 'demo vencida → mensaje amable, sin llamar al modelo');
  const stE = await req('GET', `${base}/state`, null, B);
  assert(stE.body.expired === true && stE.body.left === 0 && /ya venció/.test(stE.body.notice), 'estado: vencida');
  const s3 = spawnSync('node', ['scripts/seed-demo-tecnoventas.js', '--renovar'], { cwd: ROOT, env, encoding: 'utf8' });
  assert((/Link: \/demo\/(\S+)/.exec(s3.stdout) || [])[1] === slug && (await req('GET', `${base}/state`, null, B)).body.expired === false, '--renovar la vuelve a abrir con el mismo link');

  console.log(`\nDemo pública — ${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); cleanup(); process.exit(1); });
