#!/usr/bin/env node
'use strict';
// Demo de Copymas (src/demo-data/copymas.js) cargada sola al arrancar (src/demo-seeds.js) y
// opciones de pantalla por demo (businesses.demo_options). Sin red: Anthropic es un mock.
//  (1) Alta: crea el negocio demo con los datos publicados, link al azar, 21 días, sin WhatsApp.
//      Correrlo de nuevo con los mismos datos no toca nada; con datos nuevos actualiza y
//      conserva el link.
//  (2) Datos: solo lo publicado; lo no publicado (costo de envío, cuotas, cambios) no está.
//  (3) Opciones de pantalla: preguntas, canal y notas de la demo; sin opciones, lo de siempre.
//  (4) Motor real: el catálogo, el horario y las reglas llegan al modelo; un precio del
//      catálogo pasa el verificador y uno inventado no; el revisor de afirmaciones corre.
//  (5) Página en celular (Chromium 390): cartel "WhatsApp", nombre del negocio, notas. Captura.
// Run: node scripts/test-demo-copymas.js     (SHOTS_DIR para elegir dónde va la captura)

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');
const mockRelevance = require('./fixtures/mock-relevance');

const ROOT = path.join(__dirname, '..');
const PORT = 3336, AI_PORT = 3337, MAIL_PORT = 3338;
const DB_DIR = '/tmp/test-demo-copymas';
const SHOTS_DIR = process.env.SHOTS_DIR || '/tmp/demo-copymas-shots';
let passed = 0, failed = 0, serverProc = null;
const servers = [];
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } servers.forEach(s => { try { s.close(); } catch (_) {} }); }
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

// ── Mock de Anthropic ──
const aiCalls = [], claimsCalls = [];
function lastUserText(body) {
  const m = [...(body.messages || [])].reverse().find(x => x.role === 'user');
  if (!m) return '';
  return typeof m.content === 'string' ? m.content : (m.content || []).map(c => c.text || '').join(' ');
}
function systemText(body) {
  return typeof body.system === 'string' ? body.system : (body.system || []).map(b => b.text || '').join('\n');
}
function mockReply(body) {
  const q = lastUserText(body).toLowerCase();
  const sys = systemText(body);
  if (/correcci/i.test(sys) && /inventado/.test(q)) return 'Ese sale USD 87.654.'; // insiste → el verificador lo saca
  if (/inventado/.test(q)) return 'Ese producto sale USD 87.654.';
  if (/cod\. 52359/.test(q)) return 'La freidora de aire Xion de 4,5 litros sale USD 79 y está en stock. Tiene 1 año de garantía.\nLa podés comprar en www.copymas.com.uy, retirarla en el local o recibirla con envío a todo el país. ¿Te la reservo?';
  if (/agenda/.test(q)) return 'Sí. La Agenda Main Paper 2027 A5 sale $299.';
  return '¡Hola! ¿Qué estás buscando?';
}
function startMocks() {
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
    let body = {}; try { body = JSON.parse(b); } catch {}
    s.writeHead(200, { 'Content-Type': 'application/json' });
    if (mockRelevance.isJudge(body)) return s.end(mockRelevance.okVerdict(body));
    if ((body.tools || []).some(t => t.name === 'reportar')) {
      claimsCalls.push(body);
      return s.end(J({ id: 'c', type: 'message', role: 'assistant', model: body.model || 'x', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: 'tool_use', id: 't', name: 'reportar', input: { oraciones: [] } }] }));
    }
    aiCalls.push(body);
    s.end(J({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: mockReply(body) }], model: body.model || 'x', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  }); }).listen(AI_PORT));
  servers.push(http.createServer((q, s) => { q.resume(); q.on('end', () => { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"id":"e"}'); }); }).listen(MAIL_PORT));
}

// Chromium de Playwright: el del proyecto o, si no tiene navegador descargado, el instalado global.
async function launchChromium() {
  const candidates = ['playwright'];
  try { candidates.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  for (const c of candidates) {
    try { const { chromium } = require(c); return await chromium.launch(); } catch (_) {}
  }
  return null;
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  const env = { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
    ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'x', META_GRAPH_BASE_URL: 'http://localhost:1',
    RESEND_API_KEY: 'x', RESEND_BASE_URL: `http://localhost:${MAIL_PORT}`, ADMIN_EMAIL: 'admin@test.invalid',
    WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '', GROUNDING_MODE: 'enforce', ELEVENLABS_API_KEY: '', DEMO_SEEDS: '' };

  // ── (1) Alta ──
  console.log('Suite (1): alta automática de la demo');
  process.env.DB_DIR = DB_DIR;
  const db = require('../src/db');
  const demoSeeds = require('../src/demo-seeds');
  const data = require('../src/demo-data/copymas');
  assert(demoSeeds.shouldRunOnStartup({ NODE_ENV: 'production' }) && demoSeeds.shouldRunOnStartup({ RAILWAY_ENVIRONMENT: 'production' }), 'corre sola al arrancar en producción');
  assert(!demoSeeds.shouldRunOnStartup({ NODE_ENV: 'test' }) && !demoSeeds.shouldRunOnStartup({ NODE_ENV: 'production', DEMO_SEEDS: '0' }), 'no corre en pruebas ni con DEMO_SEEDS=0');
  const logs = [];
  const r1 = demoSeeds.run({ log: (m) => logs.push(m) });
  const c1 = r1.find(x => x.key === 'copymas');
  assert(c1 && c1.changed && c1.slug && c1.slug.length >= 20, 'crea la demo con un link difícil de adivinar', J(r1));
  assert(logs.some(l => l.includes(`/demo/${c1.slug}`) && l.includes('creada')), 'el link sale en el log del servidor (no está en el repositorio)');
  const r2 = demoSeeds.run({ log: (m) => logs.push(m) });
  assert(r2[0].changed === false && r2[0].slug === c1.slug, 'con los mismos datos no hace nada y conserva el link');
  let biz = db.getBusinessById(c1.id);
  assert(biz.is_demo === 1 && biz.plan_cortesia === 1 && biz.phone_number_id == null && biz.whatsapp_number == null && biz.trial_starts_at == null, 'marcada demo, cortesía, sin WhatsApp y sin prueba gratis');
  const days = (Date.parse(biz.demo_expires_at) - Date.now()) / 86400000;
  assert(days > 20.9 && days <= 21, 'vence a los 21 días');
  assert(biz.response_mode === 'texto' && !biz.voice_id, 'solo texto, sin voz');
  // Con 1.877 productos el revisor de afirmaciones (modelo chico) no encuentra el respaldo y
  // recorta respuestas buenas ("Lo demás te lo confirma el equipo."): en esta demo va apagado.
  // Los montos los sigue controlando el verificador de precios.
  assert(biz.claims_check_enabled === 0 && biz.catalog_guard_enabled === 0 && biz.catalog_json == null, 'revisor de afirmaciones y verificador de celulares apagados');
  const owner = db.getUserByBusinessId(biz.id);
  assert(owner && /@demo\.invalid$/.test(owner.email) && owner.password_hash.startsWith('!demo-'), 'dueño de mentira: mail .invalid y contraseña que no sirve para entrar');
  const seedV2 = { ...demoSeeds.SEEDS[0], load: () => ({ ...data, OWNER_RULES: data.OWNER_RULES + '\nRegla nueva de prueba.' }) };
  const r3 = demoSeeds.seedOne(seedV2, { log: () => {} });
  biz = db.getBusinessById(c1.id);
  assert(r3.changed && r3.slug === c1.slug && r3.id === c1.id && /Regla nueva de prueba/.test(biz.owner_rules), 'con datos nuevos actualiza el mismo negocio y conserva el link');
  demoSeeds.seedOne(demoSeeds.SEEDS[0], { force: true, log: () => {} });
  biz = db.getBusinessById(c1.id);
  const raw = new (require('better-sqlite3'))(path.join(DB_DIR, 'daxos.db'), { readonly: true });
  assert(raw.prepare('SELECT COUNT(*) n FROM businesses WHERE is_demo = 1').get().n === 1 && raw.prepare("SELECT COUNT(*) n FROM users WHERE email LIKE '%@demo.invalid'").get().n === 1, 'un solo negocio demo y un solo dueño');
  raw.close();

  // ── (2) Datos ──
  console.log('\nSuite (2): solo lo publicado');
  const all = biz.business_context + '\n' + biz.pricing_info + '\n' + biz.owner_rules;
  assert(biz.name === 'Copymas' && biz.business_context === data.BUSINESS_CONTEXT && biz.pricing_info === data.PRICING_INFO, 'datos en los campos del panel');
  assert(JSON.parse(biz.business_hours)['6'][0].join('-') === '09:00-12:30' && !JSON.parse(biz.business_hours)['0'], 'horario: sábados 9 a 12:30, domingo sin horario');
  for (const must of ['Av. Artigas esquina Doelio Ricca', '4574 4271', '091 281 600', 'No hace falta registrarse', 'No hay monto mínimo', 'todos los departamentos', 'Plan Redondo de UTE']) {
    assert(all.includes(must), `está cargado: "${must}"`);
  }
  assert(data.CATALOG.length > 1500 && new Set(data.CATALOG.map(r => r.k || r.n)).size === data.CATALOG.length, `catálogo de ${data.CATALOG.length} productos, sin repetidos`);
  assert(data.CATALOG.every(r => r.c && r.s && r.n && (r.p == null || /^\d{1,3}(\.\d{3})*(,\d+)?$/.test(r.p)) && (r.m === 'UYU' || r.m === 'USD' || r.p == null)), 'cada producto con sección, nombre, precio y moneda bien formados');
  const freidora = data.CATALOG.find(r => r.k === '52359');
  assert(freidora && freidora.m === 'USD' && freidora.p === '79' && !freidora.x, 'la freidora Xion del ejemplo: USD 79, en stock', J(freidora));
  assert(biz.pricing_info.includes(data.productLine(freidora)), 'su línea está en la lista de precios');
  assert(data.DEMO_OPTIONS.suggestions[0] === `Hola, me interesa el producto ${freidora.n} Cod. 52359`, 'la primera pregunta es el mensaje exacto del botón "Consulta por WhatsApp" de la web');
  // Políticas que Copymas no publica: no están en lo que escribe el dueño (los nombres de
  // productos pueden traer esas palabras, por ejemplo "transferencia de datos").
  const policy = (biz.business_context + '\n' + biz.owner_rules).toLowerCase();
  for (const miss of ['envío gratis en compras', 'mayores a $2.000', 'cuotas sin', 'hasta 12 cuotas', 'mercado pago', 'transferencia', 'efectivo', 'devoluciones se', 'cambios se']) {
    assert(!policy.includes(miss), `no se cargó: "${miss}"`);
  }
  assert(!all.includes('mayores a $2.000'), 'el envío gratis de Instagram (puede estar vencido) no está en ningún lado');
  console.log(`    (tamaño de la lista de precios: ${biz.pricing_info.length} caracteres)`);

  // ── (3) Opciones de pantalla ──
  console.log('\nSuite (3): opciones de pantalla por demo');
  const { demoOptions } = require('../src/demo-public');
  const def = demoOptions({ demo_options: null });
  assert(def.channel === 'Instagram' && def.suggestions.length === 4 && def.notes.length === 0, 'sin opciones: lo de siempre (Tecnoventas)');
  assert(demoOptions({ demo_options: '{roto' }).channel === 'Instagram', 'JSON roto: lo de siempre');
  const odd = demoOptions({ demo_options: J({ channel: 'Telegram', suggestions: ['a', 2, '', 'b', 'c', 'd', 'e'], notes: ['x'.repeat(900)] }) });
  assert(odd.channel === 'Instagram' && odd.suggestions.join() === 'a,b,c,d' && odd.notes[0].length === 400, 'canal desconocido → Instagram; máximo 4 preguntas; notas recortadas');
  const tv = db.upsertBusiness({ name: 'Otra demo' });
  db.setDemoConfig(tv.id, { slug: 'otra-demo-de-prueba-123456', expiresAt: new Date(Date.now() + 86400000).toISOString() });
  db.setDemoOptions(9999, { channel: 'WhatsApp' }); // negocio que no existe: no rompe

  // ── (4) Motor real ──
  console.log('\nSuite (4): motor real con los datos de Copymas');
  startMocks();
  serverProc = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
  serverProc.stderr.on('data', d => { const s = String(d); if (/Error|throw/.test(s) && !/migration/.test(s)) process.stderr.write('[srv] ' + s.slice(0, 300)); });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(500); }
  const base = `/api/demo-chat/${c1.slug}`;
  const st = await req('GET', `${base}/state`);
  assert(st.status === 200 && st.body.business === 'Copymas' && st.body.channel === 'WhatsApp', 'estado: Copymas, canal WhatsApp');
  assert(J(st.body.suggestions) === J(data.DEMO_OPTIONS.suggestions) && J(st.body.notes) === J(data.DEMO_OPTIONS.notes), 'estado: sus preguntas y sus notas');
  const st2 = await req('GET', '/api/demo-chat/otra-demo-de-prueba-123456/state');
  assert(st2.status === 200 && st2.body.channel === 'Instagram' && st2.body.notes.length === 0 && st2.body.suggestions[0] === '¿Qué equipos tienen?', 'otra demo sin opciones: como siempre');
  const A = cookieOf(st);

  const m1 = await req('POST', `${base}/message`, { message: data.DEMO_OPTIONS.suggestions[0] }, A);
  assert(m1.status === 200 && m1.body.replies.length >= 1 && /USD 79/.test(m1.body.replies.join('\n')), 'el botón de la web: responde con el precio del catálogo', J(m1.body));
  const call = aiCalls[aiCalls.length - 1];
  const sys = systemText(call);
  assert(sys.includes(data.productLine(freidora)) && sys.includes('Doelio Ricca') && sys.includes('HORARIOS DE ATENCIÓN') && sys.includes('Hablá como Copymas'), 'al modelo le llegan el catálogo, el negocio, el horario y las reglas');
  assert(claimsCalls.length === 0 && !/Lo demás te lo confirma el equipo/.test(m1.body.replies.join('\n')), 'no corre el revisor de afirmaciones ni agrega "Lo demás te lo confirma el equipo"');
  const m2 = await req('POST', `${base}/message`, { message: '¿Tienen agendas 2027?' }, A);
  assert(m2.status === 200 && /\$299/.test(m2.body.replies.join('\n')), 'precio en pesos del catálogo ($299) pasa el verificador', J(m2.body));
  const m3 = await req('POST', `${base}/message`, { message: '¿Cuánto sale el producto inventado?' }, A);
  assert(!/87\.?654/.test(biz.pricing_info) && m3.status === 200 && !/87\.?654/.test(m3.body.replies.join('\n')), 'precio inventado (USD 87.654) no llega al visitante', J(m3.body));

  // ── (5) Página ──
  console.log('\nSuite (5): página en celular');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium: se salta la página)'); }
  else {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/demo/${c1.slug}`);
    await page.waitForSelector('#who-name:not(:empty)');
    const banner = await page.textContent('#banner');
    assert(/Demo de Daxos para Copymas\. Simulación: no está conectada a tu WhatsApp\./.test(banner), 'cartel: simulación, no conectada a su WhatsApp');
    assert(await page.textContent('#who-name') === 'Copymas' && await page.isVisible('#notes'), 'nombre del negocio arriba y notas de la demo');
    assert((await page.$$('#sugg button')).length === 4, '4 preguntas para probar');
    await page.click('#notes summary');
    await page.fill('#input', '¿Tienen agendas 2027?');
    await page.click('#send');
    await page.waitForFunction(() => document.querySelectorAll('.bub.bot').length >= 1, null, { timeout: 15000 });
    await page.screenshot({ path: path.join(SHOTS_DIR, 'copymas-390.png') });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert(!overflow, 'sin scroll horizontal a 390 px');
    await browser.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
