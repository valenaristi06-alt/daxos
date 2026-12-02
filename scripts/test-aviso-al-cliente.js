#!/usr/bin/env node
'use strict';
const mockRelevance = require('./fixtures/mock-relevance');
// Bug real (Dental Center): el asistente le mandó AL CLIENTE un aviso dirigido al equipo:
//   "Te aviso que un cliente quiere saber el estado del trabajo de prótesis de cromo superior de
//    su madre, Rosana Machado. Apenas el equipo pueda, le confirman."
// Freno de salida en código (src/outbound-guard.js), en todos los caminos de envío al cliente.
//  (1) Reglas: el caso exacto y variantes se frenan; frases normales pasan.
//  (2) Motor real con modelo de prueba: al cliente no le llega; conversación queda para una
//      persona; el dueño recibe el aviso por su canal; queda registrado. Texto, partes
//      divididas e imagen + texto.
//  (3) El prompt prohíbe ofrecer "dejar un mensaje" y escribir mensajes para el equipo.
//  (4) El script de búsqueda encuentra el caso en una base.
// Run: node scripts/test-aviso-al-cliente.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const guard = require('../src/outbound-guard');

const ROOT = path.join(__dirname, '..');
const PORT = 3305, AI_PORT = 3306, WA_PORT = 3307;
const DB_DIR = '/tmp/test-aviso-al-cliente';
let passed = 0, failed = 0, srv = null; const servers = [];
function cleanup() { if (srv) { try { srv.kill(); } catch (_) {} } servers.forEach((s) => { try { s.close(); } catch (_) {} }); try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 400) : ''}`); failed++; } }
const J = JSON.stringify;

const REAL = 'Te aviso que un cliente quiere saber el estado del trabajo de prótesis de cromo superior de su madre, Rosana Machado. Apenas el equipo pueda, le confirman.';
const FALLBACK = 'Listo, ya le avisé al equipo. Te escriben apenas puedan.';

function unit() {
  console.log('Suite (1): reglas del freno de salida');
  let r = guard.check(REAL);
  assert(r.text === '' && r.empty && r.blocked.length === 2, 'caso real de Dental Center: se frena entero (no queda nada para mandar)', J(r));
  const BAD = [
    'Aviso para el equipo: el cliente pregunta por el estado de su prótesis.',
    'Nota para el dueño: un paciente necesita turno urgente.',
    'Hola equipo, un cliente quiere saber si hay stock del iPhone 13.',
    'Cliente: Rosana Machado\nConsulta: estado de la prótesis de cromo superior',
    'El cliente quiere saber cuándo está listo su trabajo. Por favor respondanle.',
    'Les paso el mensaje: un cliente está esperando respuesta sobre su pedido.',
    '[Para el equipo] La clienta pide que la llamen.',
    'Mensaje para la doctora: la paciente pregunta si puede adelantar el turno.',
    'Te informo que una clienta consulta por el presupuesto de ortodoncia de su hijo.',
    'Hay un cliente que necesita que lo llamen por una urgencia.',
  ];
  for (const t of BAD) { r = guard.check(t); assert(r.blocked.length > 0 && r.text === '', `frena: «${t.replace(/\n/g, ' / ').slice(0, 60)}…»`, J(r)); }
  r = guard.check('Perfecto, ya queda anotado.\n\nTe aviso que una paciente consulta por el presupuesto de ortodoncia de su hijo.\n\n¿Necesitás algo más?');
  assert(r.text === 'Perfecto, ya queda anotado.\n\n¿Necesitás algo más?' && r.blocked.length === 1, 'mensaje mixto: se quita solo la parte para el equipo', J(r));
  r = guard.check('Dale.\n\nTe aviso que un cliente quiere saber el estado de su pedido.');
  assert(r.text === '' && r.empty, 'si lo que queda es solo "Dale." no se manda suelto', J(r));
  const GOOD = [
    FALLBACK,
    'Ya le avisé al equipo, te escriben apenas puedan.',
    'Ya le avisé al equipo que querés saber el estado de la prótesis de tu madre. Te escriben apenas puedan.',
    'Eso te lo confirma alguien del equipo.',
    'Envío a todo Uruguay por la agencia que prefiera el cliente.',
    'Si el cliente quiere, puede retirar en Montevideo.',
    'Cuando el cliente pide factura, la hacemos con RUT.',
    'El equipo le confirma el turno a la brevedad. ¿Le puedo ayudar con algo más?',
    'El paciente tiene que venir en ayunas a la consulta.',
    'Atendemos a cada cliente con turno previo.',
    'La prótesis de cromo superior sale $29.800. ¿Querés coordinar una evaluación?',
    'Tu turno quedó confirmado:\nLimpieza, martes 14 a las 10:00.\nSi no podés venir, avisanos por acá.',
  ];
  for (const t of GOOD) { r = guard.check(t); assert(r.blocked.length === 0 && r.text === t, `pasa: «${t.replace(/\n/g, ' / ').slice(0, 60)}…»`, J(r.blocked)); }
  r = guard.checkSplit(`Listo, lo dejo anotado. ||| ${REAL} ||| ¿Algo más?`);
  assert(r.text === 'Listo, lo dejo anotado. ||| ¿Algo más?' && r.blocked.length === 2, 'partes divididas: se quita la parte para el equipo', J(r));
  r = guard.checkSplit(`${REAL} ||| Aviso para el equipo: el cliente pregunta por su prótesis.`);
  assert(r.text === '' && r.empty, 'partes divididas: si todas eran para el equipo, no queda nada');
  assert(guard.check('').blocked.length === 0 && guard.check(null).blocked.length === 0, 'vacío o nulo no rompe');
}

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null; const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie; if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers }, (x) => { let raw = ''; x.on('data', (c) => raw += c); x.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch {} resolve({ status: x.statusCode, body: b, headers: x.headers }); }); });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}

async function integration() {
  console.log('\nSuite (2): motor real — al cliente no le llega; el aviso va al dueño');
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  const aiCalls = [], sends = [];
  const lastUser = (b) => { const m = [...(b.messages || [])].reverse().find((x) => x.role === 'user'); return !m ? '' : typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || '').join(' '); };
  const sysText = (b) => (typeof b.system === 'string' ? b.system : (b.system || []).map((x) => x.text || '').join('\n'));
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
    const body = JSON.parse(b || '{}');
    if (mockRelevance.isJudge(body)) { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end(mockRelevance.okVerdict(body)); }
    aiCalls.push(body);
    const q2 = lastUser(body).toLowerCase();
    let text = 'Hola, ¿en qué te ayudo?';
    if (/dale si/.test(q2)) text = REAL;
    else if (/mixto/.test(q2)) text = `Perfecto, ya queda anotado.\n\nAviso para el equipo: el cliente pregunta por el estado de su prótesis.\n\n¿Necesitás algo más?`;
    else if (/partes/.test(q2)) text = `Listo, lo dejo anotado. ||| ${REAL} ||| ¿Algo más?`;
    else if (/foto/.test(q2)) text = `Te mando la foto del consultorio.\n[ENVIAR_IMAGEN: consultorio]\nTe aviso que un cliente quiere ver el consultorio antes de ir.`;
    s.writeHead(200, { 'Content-Type': 'application/json' });
    s.end(J({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text }], model: body.model, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  }); }).listen(AI_PORT));
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
    if (q.method === 'POST' && /\/messages/.test(q.url)) { try { const m = JSON.parse(b); if (m.type === 'text') sends.push({ to: String(m.to), text: m.text.body }); if (m.type === 'image') sends.push({ to: String(m.to), image: true }); } catch (_) {} }
    s.writeHead(200, { 'Content-Type': 'application/json' }); s.end(q.url.includes('/media') ? '{"id":"media1"}' : '{"messages":[{"id":"w"}]}');
  }); }).listen(WA_PORT));
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
    ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'x', META_GRAPH_BASE_URL: `http://localhost:${WA_PORT}`, WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '', RESEND_API_KEY: '', GROUNDING_MODE: 'enforce', GROUNDING_NAMES: 'off' } });
  for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch (_) {} await sleep(500); }

  const reg = await req('POST', '/auth/register', { email: 'dental@t.com', password: 'Passw0rd!test' });
  const cookie = reg.headers['set-cookie'][0].split(';')[0];
  await req('PUT', '/api/business', { name: 'Dental Center', business_context: 'Consultorio odontológico. Prótesis de cromo superior.', response_delay: 0 }, cookie);
  await req('PUT', '/auth/me', { phone: '+59891000000' }, cookie);
  let db = new Database(path.join(DB_DIR, 'daxos.db'));
  const biz = db.prepare("SELECT business_id b FROM users WHERE email = 'dental@t.com'").get().b;
  db.prepare("UPDATE businesses SET phone_number_id='pn-dental', wa_provider='meta', wa_access_token='t', whatsapp_number='59890000009', wa_connected_at=datetime('now','-1 day'), plan_cortesia=1, response_delay=0 WHERE id=?").run(biz);
  db.close();
  const OWNER = '59891000000';
  let n = 0;
  const hook = async (from, body, expectToClient = 1) => {
    const before = sends.length, ai = aiCalls.length;
    await req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'pn-dental' }, contacts: [{ wa_id: from, profile: { name: 'Cliente' } }],
      messages: [{ id: `wamid.t${++n}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } }] } }] }] });
    for (let i = 0; i < 40 && aiCalls.length === ai; i++) await sleep(150);
    await sleep(900);
    // Las partes divididas salen con una pausa entre una y otra: se espera a que lleguen.
    for (let i = 0; i < 60 && sends.slice(before).filter((m) => m.to === from).length < expectToClient; i++) await sleep(250);
    const mine = sends.slice(before);
    return { toClient: mine.filter((m) => m.to === from), toOwner: mine.filter((m) => m.to === OWNER) };
  };
  const conv = (from) => { const d = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true }); const c = d.prepare('SELECT * FROM conversations WHERE business_id = ? AND customer_id = ?').get(biz, from); const msgs = d.prepare("SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id").all(c.id); d.close(); return { c, msgs }; };

  // Caso exacto: "Dale si" → el modelo escribe el aviso para el equipo.
  let r = await hook('59899000001', 'Dale si');
  assert(r.toClient.length === 1 && r.toClient[0].text === FALLBACK, 'caso real: al cliente le llega solo "Listo, ya le avisé al equipo. Te escriben apenas puedan."', J(r.toClient));
  assert(!r.toClient.some((m) => /Te aviso que un cliente|Rosana Machado|le confirman/.test(m.text || '')), 'caso real: el aviso para el equipo NO le llega al cliente');
  assert(r.toOwner.length === 1 && /Mensaje para el equipo/.test(r.toOwner[0].text) && /prótesis de cromo superior de su madre, Rosana Machado/.test(r.toOwner[0].text), 'caso real: el dueño recibe el aviso, con lo que el cliente pidió', J(r.toOwner));
  let cv = conv('59899000001');
  assert(cv.c.needs_human === 1, 'caso real: la conversación queda marcada para atención humana');
  assert(cv.msgs.filter((m) => m.role === 'assistant').every((m) => m.content === FALLBACK), 'caso real: en la conversación queda guardado lo que el cliente recibió', J(cv.msgs));
  db = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true });
  const logs = db.prepare("SELECT message FROM error_log WHERE context = 'outbound-guard'").all().map((x) => x.message);
  db.close();
  assert(logs.length === 1 && /blocked biz=\d+ conv=\d+ sentences=2 rules=\[te_aviso_cliente,le_confirman\]/.test(logs[0]) && /fallback=true/.test(logs[0]) && !/Rosana/.test(logs[0]), 'caso real: el bloqueo queda registrado (sin datos del cliente)', J(logs));

  r = await hook('59899000002', 'mixto');
  assert(r.toClient.length === 1 && r.toClient[0].text === 'Perfecto, ya queda anotado.\n\n¿Necesitás algo más?', 'mensaje mixto: al cliente le llega solo su parte', J(r.toClient));
  assert(r.toOwner.length === 1 && /el cliente pregunta por el estado de su prótesis/.test(r.toOwner[0].text), 'mensaje mixto: la parte para el equipo va al dueño');

  // Partes divididas (opción "mensajes separados" del negocio).
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare("UPDATE businesses SET style_profile = ? WHERE id = ?").run(J({ mensajes_separados: true }), biz);
  db.close();
  r = await hook('59899000003', 'partes', 2);
  assert(r.toClient.length === 2 && r.toClient[0].text === 'Listo, lo dejo anotado.' && r.toClient[1].text === '¿Algo más?', 'partes divididas: se mandan solo las partes para el cliente', J(r.toClient));
  assert(r.toOwner.length === 1 && conv('59899000003').c.needs_human === 1, 'partes divididas: aviso al dueño y atención humana');
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare("UPDATE businesses SET style_profile = NULL WHERE id = ?").run(biz);
  const imgDir = path.join(DB_DIR, 'img'); fs.mkdirSync(imgDir, { recursive: true });
  const imgFile = path.join(imgDir, 'c.jpg'); fs.writeFileSync(imgFile, Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(64, 1)]));
  db.prepare('INSERT INTO business_images (business_id, label, file_path) VALUES (?, ?, ?)').run(biz, 'consultorio', imgFile);
  db.close();
  // Imagen + texto: el texto de después de la imagen era para el equipo.
  r = await hook('59899000004', 'foto');
  assert(r.toClient.some((m) => m.text === 'Te mando la foto del consultorio.') && !r.toClient.some((m) => /Te aviso que un cliente/.test(m.text || '')), 'imagen + texto: el texto para el equipo no se manda', J(r.toClient));
  assert(r.toOwner.length === 1 && /quiere ver el consultorio/.test(r.toOwner[0].text), 'imagen + texto: aviso al dueño');

  // Un mensaje normal no cambia.
  r = await hook('59899000005', 'hola');
  assert(r.toClient.length === 1 && r.toClient[0].text === 'Hola, ¿en qué te ayudo?' && r.toOwner.length === 0 && conv('59899000005').c.needs_human !== 1, 'mensaje normal: pasa igual, sin avisos');

  // Vista previa del panel ("Probá tu asistente").
  const pv = await req('POST', '/api/business/preview-chat', { message: 'Dale si', history: [] }, cookie);
  assert(pv.status === 200 && pv.body.reply === FALLBACK && pv.body.needs_human === true, 'vista previa del panel: mismo freno', J(pv.body));

  console.log('\nSuite (3): prompt');
  const sys = sysText(aiCalls[aiCalls.length - 1]);
  assert(/AVISOS AL EQUIPO: avisarle al equipo es automático/.test(sys), 'el prompt explica que el aviso al equipo es automático');
  assert(/Nunca le ofrezcas al cliente como pregunta dejar un mensaje, pasar el mensaje o avisarle a alguien/.test(sys), 'prohíbe ofrecer "dejar un mensaje" como pregunta');
  assert(/Ya le avisé al equipo, te escriben apenas puedan/.test(sys) && /Nunca escribas en el chat un mensaje dirigido al equipo o al dueño/.test(sys), 'indica la frase a usar y prohíbe escribir mensajes para el equipo');

  console.log('\nSuite (4): script de búsqueda');
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  const c9 = db.prepare("INSERT INTO conversations (business_id, customer_id) VALUES (?, '59899123456')").run(biz).lastInsertRowid;
  db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', ?)").run(c9, REAL);
  db.prepare("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, 'assistant', ?, datetime('now', '-45 days'))").run(c9, 'Aviso para el equipo: el cliente pregunta algo viejo.');
  db.close();
  const out = spawnSync('node', ['scripts/buscar-avisos-al-cliente.js', '30', path.join(DB_DIR, 'daxos.db')], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, DB_DIR } }).stdout;
  assert(/Mensajes al cliente que eran para el equipo: 1\b/.test(out) && /Dental Center: 1 mensaje\(s\) en 1 conversación\(es\)/.test(out), 'encuentra el caso (solo últimos 30 días) y lo agrupa por negocio', out);
  assert(/cliente \*\*\*\*3456/.test(out) && !/59899123456/.test(out), 'el teléfono sale tapado');
}

// Si el freno mismo falla, la respuesta se envía igual y el error queda registrado.
async function failOpen() {
  console.log('\nSuite (5): si el freno falla, el bot no se queda mudo');
  if (srv) { try { srv.kill(); } catch (_) {} srv = null; }
  servers.forEach((s) => { try { s.close(); } catch (_) {} }); servers.length = 0;
  await sleep(500);
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  const sends = [];
  servers.push(http.createServer((q, s) => { q.on('data', () => {}); q.on('end', () => { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end(J({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hola, ¿en qué te ayudo?' }], model: 'x', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })); }); }).listen(AI_PORT));
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => { try { const m = JSON.parse(b); if (m.type === 'text') sends.push({ to: String(m.to), text: m.text.body }); } catch (_) {} s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"messages":[{"id":"w"}]}'); }); }).listen(WA_PORT));
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
    ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'x', META_GRAPH_BASE_URL: `http://localhost:${WA_PORT}`, WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '', RESEND_API_KEY: '', GROUNDING_MODE: 'enforce', GROUNDING_NAMES: 'off',
    OUTBOUND_GUARD_TEST_THROW: '1' } });
  for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch (_) {} await sleep(500); }
  const reg = await req('POST', '/auth/register', { email: 'falla@t.com', password: 'Passw0rd!test' });
  const cookie = reg.headers['set-cookie'][0].split(';')[0];
  await req('PUT', '/api/business', { name: 'Negocio', business_context: 'Consultorio', response_delay: 0 }, cookie);
  let db = new Database(path.join(DB_DIR, 'daxos.db'));
  const biz = db.prepare("SELECT business_id b FROM users WHERE email = 'falla@t.com'").get().b;
  db.prepare("UPDATE businesses SET phone_number_id='pn-falla', wa_provider='meta', wa_access_token='t', whatsapp_number='59890000008', wa_connected_at=datetime('now','-1 day'), plan_cortesia=1, response_delay=0 WHERE id=?").run(biz);
  db.close();
  await req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'pn-falla' }, contacts: [{ wa_id: '59899000099', profile: { name: 'C' } }],
    messages: [{ id: 'wamid.falla1', from: '59899000099', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hola' } }] } }] }] });
  for (let i = 0; i < 40 && sends.length === 0; i++) await sleep(200);
  await sleep(500);
  assert(sends.length === 1 && sends[0].to === '59899000099' && sends[0].text === 'Hola, ¿en qué te ayudo?', 'el freno tira una excepción → la respuesta se envía igual', J(sends));
  db = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true });
  const errs = db.prepare("SELECT message FROM error_log WHERE context = 'outbound-guard-error'").all().map((x) => x.message);
  const saved = db.prepare("SELECT COUNT(*) n FROM messages WHERE role = 'assistant' AND content = 'Hola, ¿en qué te ayudo?'").get().n;
  db.close();
  assert(errs.length === 1 && /biz=\d+ conv=\d+ falla forzada del freno/.test(errs[0]), 'el error queda registrado en logError (outbound-guard-error)', J(errs));
  assert(saved === 1, 'la respuesta también queda guardada en la conversación');
  const pv = await req('POST', '/api/business/preview-chat', { message: 'hola', history: [] }, cookie);
  assert(pv.status === 200 && pv.body.reply === 'Hola, ¿en qué te ayudo?', 'vista previa del panel: también responde aunque el freno falle', J(pv.body));
}

(async () => {
  unit();
  await integration();
  await failOpen();
  console.log(`\nAviso al cliente — ${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
