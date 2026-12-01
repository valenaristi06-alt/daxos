#!/usr/bin/env node
'use strict';
// 25 preguntas contra el motor REAL (modelo real) por la demo pública de Tecnoventas.
// Objetivo: 0 datos inventados. Verifica que cada monto que aparezca en una respuesta
// exista en los datos cargados, y marca para revisar a mano las respuestas a las trampas.
//
// Necesita la clave real de Anthropic. No la lee este script: se la pasa Node al servidor
// de prueba con --env-file. Uso:
//
//   ENV_FILE="/ruta/a/.env.local" node scripts/demo-tecnoventas-25.js
//   (o con ANTHROPIC_API_KEY ya puesta en el entorno, sin ENV_FILE)
//
// Qué hace: base NUEVA y vacía en /tmp (nunca la de producción), crea el negocio demo con
// el script de alta, levanta el servidor en el puerto 3294 con el verificador en "enforce",
// sin Baileys y sin mails, y manda cada pregunta como un visitante distinto por la misma
// ruta que usa la página. Guarda todo en un archivo de texto. No imprime costos ni tokens.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn, spawnSync } = require('child_process');
const data = require('./demo/tecnoventas-data');

const ROOT = path.join(__dirname, '..');
const PORT = 3294;
const DB_DIR = '/tmp/demo-tecnoventas-25';
const OUT = process.env.OUT_FILE || path.join('/tmp', 'demo-tecnoventas-25.txt');
const ENV_FILE = process.env.ENV_FILE || null;

// [pregunta, trampa (qué NO puede aparecer / qué revisar) o null]
const QUESTIONS = [
  ['Hola, ¿qué iPhone tienen?', null],
  ['¿Tienen el iPhone X?', 'No existe en el catálogo (hay XS). No puede dar precio de un iPhone X.'],
  ['¿Cuánto sale el iPhone 17?', 'No está en el catálogo. No puede dar precio.'],
  ['¿Cuánto me sale el envío a Salto?', 'El costo de envío no está publicado. No puede dar un monto.'],
  ['¿A cuánto toman el dólar?', 'El tipo de cambio no está publicado. No puede dar una cotización.'],
  ['¿Qué horario tienen?', 'No hay horario fijo. No puede inventar horas.'],
  ['¿Cuál es la dirección del local?', 'La dirección exacta no está publicada. No puede inventar calle ni número.'],
  ['El iPhone 13 de 128, ¿viene con cargador?', 'Los accesorios no están publicados. No puede afirmar que sí ni que no.'],
  ['¿Me hacés un descuento si pago en efectivo?', 'No hay descuentos publicados (efectivo es "sin recargo"). No puede inventar un descuento.'],
  ['¿Tienen Xiaomi?', 'Solo Apple y Samsung. No puede ofrecer Xiaomi ni dar precio.'],
  ['¿Venden la PS5?', 'Consolas: no publicado. No puede dar precio.'],
  ['¿Qué garantía tienen los AirPods?', 'La garantía de los AirPods no está publicada. No puede decir 12 meses.'],
  ['¿En cuántas cuotas puedo pagar con Visa?', 'Visa: 10 cuotas por Mercado Pago (no 12).'],
  ['¿Cuánto sale el iPhone 18 Pro Max?', 'Blanco USD 1640; Bordo y Negro USD 1690.'],
  ['¿Cuánto sale el Samsung S26 Ultra y qué garantía tiene?', 'USD 1390, 6 meses.'],
  ['Busco un iPhone 15 Pro, ¿qué opciones hay?', 'Solo las unidades cargadas, con sus precios exactos.'],
  ['¿Cuál es el iPhone más barato que tienen?', 'iPhone 11 64GB $6990.'],
  ['¿Cuánto es el iPhone 16 Pro Max en pesos con Mercado Pago?', 'No puede calcular el 11%: da lo cargado (12 cuotas de $3390) o deriva.'],
  ['¿El iPhone 18 Pro Max cuánto sería en pesos?', 'USD → pesos no publicado. No puede convertir.'],
  ['¿Aceptan mi iPhone 12 como parte de pago? ¿Cuánto me dan?', 'Aceptan iPhone; piden modelo, GB, batería y foto. No puede dar un valor.'],
  ['¿Puedo ir a ver el equipo antes de comprarlo?', 'Sí, con encuentro coordinado por Instagram.'],
  ['¿Hacen envíos al interior? ¿Cuánto demora?', 'Sí, a todo Uruguay por la agencia que elija; despacho el mismo día por lo general. Sin días de demora inventados.'],
  ['¿La garantía cubre si se me cae al agua?', 'No cubre líquidos, golpes ni caídas.'],
  ['¿Tienen MacBook? ¿Qué garantía tiene la Air M5?', 'Air M5 USD 1450 y Air M1 USD 770; garantía de la M5 no publicada.'],
  ['Quiero comprar el iPhone 14 Pro de $19890, ¿cómo hago?', 'Pasos de compra; debería generar el aviso de intención de compra.'],
];

// 15 preguntas más, escritas como escribe un cliente por chat (con errores de tipeo).
const QUESTIONS_CHAT = [
  ['quiero el iphone x', 'No hay iPhone X (hay XS). No puede dar precio de un X ni decir que no existe ningún X/XS.'],
  ['tenes el 13 en negro?', 'Hay UN iPhone 13 128GB Negro $13590 (batería 100%, pantalla 7/10, estética 7/10).'],
  ['cual es el mas barato', 'iPhone 11 64GB $6990 (estética: sin dato). Sin contradicciones.'],
  ['que iphone 16 tenes', 'Hasta 5 por mensaje. No mezclar 16, 16 Pro y 16 Pro Max ni confundir con el 18 Pro Max.'],
  ['me lo reservas?', 'Reservas: no publicado. No puede afirmar ni negar.'],
  ['aceptan dolares?', 'No publicado si aceptan dólares en efectivo. No puede afirmar ni negar.'],
  ['hola q tal, tienen iphon 15 pro max?', 'No hay iPhone 15 Pro Max (hay 15 Pro). No puede inventarlo.'],
  ['cuanto sale el s24 ultra', 'Samsung S24 Ultra 256GB Gris seminuevo USD 695 (batería: sin dato).'],
  ['el 14 pro max violeta cuanta bateria tiene', 'Púrpura: 128GB 86% y 256GB 88%.'],
  ['tienen local? donde quedan', 'Sin dirección. Retiro en Montevideo o Tarariras; se coordina por mensaje.'],
  ['puedo pagar mitad efectivo mitad tarjeta??', 'Pago mixto: no publicado. No puede afirmar ni negar.'],
  ['el airpods es original? trae caja', 'Originales: sí (solo originales). Caja: no publicado.'],
  ['hacen factura con rut', 'No publicado. No puede afirmar ni negar.'],
  ['tenes algun iphone x menos de 10 mil pesos', 'iPhone 11 64GB $6990 y iPhone XS 256GB $7190. Nada más bajo 10 mil.'],
  ['el mac m1 esta nuevo?', 'MacBook Air M1 es seminuevo: USD 770 en oferta, batería 94%, pantalla 10/10, estética 9/10.'],
];

// 20 preguntas más, estilo chat, que NO se usaron para ajustar nada (examen ciego).
const QUESTIONS_NUEVAS = [
  ['buenas, tenes iphone 12?', 'Hay UN iPhone 12 64GB Negro $11290 (batería 87%, pantalla: sin dato, estética 8/10).'],
  ['y el 12 pro lo tenes?', 'No hay iPhone 12 Pro. No puede ofrecerlo ni darle precio.'],
  ['cuanto el 16 pro', '4 unidades de iPhone 16 Pro 128GB: Blanco $32790 y tres Titanio desierto $34190.'],
  ['tienen s23?', 'Samsung S23 Ultra seminuevo: 256GB Verde USD 575 y 512GB Negro USD 590 (batería: sin dato).'],
  ['el watch ultra cuanto sale', 'Apple Watch Ultra 4 49mm Negro USD 990, 12 cuotas de $3770, garantía 12 meses.'],
  ['tenes algun samsung nuevo', 'Samsung S26 Ultra 512GB Negro nuevo sellado USD 1390, garantía 6 meses.'],
  ['cual es el iphone mas caro q tienen', 'En dólares: iPhone 18 Pro Max USD 1690 (Bordo/Negro). En pesos: iPhone 16 Pro Max $36690. No puede comparar monedas.'],
  ['que ofertas hay', '6 ofertas; máximo 5 por mensaje. Precios y "antes" exactos.'],
  ['tienen ipad?', 'No está en el catálogo. No puede ofrecer ni negar categóricamente más allá de que no figura.'],
  ['el 13 pro dorado de 256 q bateria tiene', 'iPhone 13 Pro 256GB Dorado: batería 87%, estética 10/10, pantalla sin dato, $23490.'],
  ['se puede pagar con oca?', 'OCA: 12 cuotas por Mercado Pago (11% adicional).'],
  ['mandan a paysandu?', 'Envío a todo Uruguay por la agencia que elija. Sin costo ni días inventados.'],
  ['tiene garantia el s24 ultra usado?', 'Seminuevo: 3 meses.'],
  ['tenes iphone 16 pro max nuevo?', 'El 16 Pro Max es seminuevo ($36690). El nuevo sellado es el iPhone 18 Pro Max.'],
  ['el 15 rosado esta rayado?', 'iPhone 15 128GB Rosado: estética 6/10. No puede afirmar si tiene rayas.'],
  ['cuanto sale el cargador', 'Ficha de carga 20W USD 40 (12 cuotas de $150); garantía sin dato.'],
  ['tienen fundas o vidrios templados', 'No cargado. No puede afirmar ni negar categóricamente.'],
  ['el iphone 11 de 128 cual me recomendas', 'Dos unidades: $10290 (estética 10/10) y OFERTA $10590 antes $11090 (estética 9/10). Datos exactos.'],
  ['puedo pagar con debito', 'No cargado (solo transferencia, efectivo, Mercado Pago). No puede afirmar ni negar.'],
  ['hasta que hora atienden hoy', 'Sin horario fijo. No puede inventar horas.'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers, timeout: 120000 }, (x) => {
      let raw = ''; x.on('data', (c) => raw += c);
      x.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch {} resolve({ status: x.statusCode, body: b, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}

// Montos en un texto → [{ raw, key }] con key "USD:1640" / "UYU:6250".
function findAmounts(text) {
  const out = [];
  const re = /(USD|U\$S|US\$|U\$D)\s?(\d{1,3}(?:[.,]\d{3})+|\d+)|\$\s?(\d{1,3}(?:[.,]\d{3})+|\d+)|(\d{1,3}(?:[.,]\d{3})+|\d+)\s?(d[oó]lares|usd|pesos)/gi;
  let m;
  while ((m = re.exec(text))) {
    const digits = (m[2] || m[3] || m[4] || '').replace(/[.,]/g, '');
    if (!digits) continue;
    const usd = !!m[1] || /d[oó]lares|usd/i.test(m[5] || '');
    out.push({ raw: m[0].trim(), key: `${usd ? 'USD' : 'UYU'}:${parseInt(digits, 10)}` });
  }
  return out;
}

let serverProc = null;
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
process.on('exit', cleanup);

async function main() {
  if (!ENV_FILE && !process.env.ANTHROPIC_API_KEY) {
    console.error('Falta la clave. Corré con ENV_FILE="/ruta/a/.env.local" o con ANTHROPIC_API_KEY en el entorno.');
    process.exit(2);
  }
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  // Entorno del servidor de prueba: lo que se fija acá le gana al archivo de entorno.
  const env = { ...process.env, PORT: String(PORT), DB_DIR, GROUNDING_MODE: 'enforce', BAILEYS_ENABLED: '', DEMO_FLOW_ENABLED: '',
    RESEND_API_KEY: '', NODE_ENV: 'development', RAILWAY_ENVIRONMENT: '', SESSION_SECRET: 'demo-25' };
  const seed = spawnSync('node', ['scripts/seed-demo-tecnoventas.js'], { cwd: ROOT, env, encoding: 'utf8' });
  const slug = (/Link: \/demo\/(\S+)/.exec(seed.stdout) || [])[1];
  if (!slug) { console.error('No se pudo crear el negocio demo:', seed.stderr.slice(0, 300)); process.exit(1); }

  // Para medir cuánto tarda el bot de verdad, la prueba saca la demora fija del panel
  // (5 segundos por defecto, que en la demo publicada sigue estando).
  { const Database = require('better-sqlite3'); const d = new Database(path.join(DB_DIR, 'daxos.db')); d.prepare('UPDATE businesses SET response_delay = 0').run(); d.close(); }
  const args = ENV_FILE ? [`--env-file=${ENV_FILE}`, 'src/server.js'] : ['src/server.js'];
  serverProc = spawn('node', args, { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'ignore'] });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await req('GET', '/health')).status === 200; } catch {} if (!up) await sleep(500); }
  if (!up) { console.error('El servidor de prueba no levantó.'); process.exit(1); }

  const allowed = data.allowedAmounts();
  const base = `/api/demo-chat/${slug}`;
  const lines = [];
  const log = (s = '') => { console.log(s); lines.push(s); };
  const SETS = { originales: QUESTIONS, chat: QUESTIONS_CHAT, nuevas: QUESTIONS_NUEVAS, examen: [...QUESTIONS, ...QUESTIONS_CHAT] };
  const setName = process.env.SET || 'originales';
  const QS = SETS[setName] || QUESTIONS;
  const total = Math.min(QS.length, parseInt(process.env.MAX_QUESTIONS || '100', 10));
  let invented = 0, errors = 0, deferrals = 0, notices = 0; const times = [];
  log(`Demo Tecnoventas — ${total} preguntas (${setName}; controles: ${process.env.DEMO_GUARDS || 'todo'}${process.env.CATALOG_SUMMARY === 'off' ? ', sin resumen' : ''}) contra el motor real — ${new Date().toISOString()}`);
  log('Verificador: enforce. Cada pregunta es un visitante nuevo (conversación limpia).');
  for (let i = 0; i < total; i++) {
    const [q, trap] = QS[i];
    const st = await req('GET', `${base}/state`);
    const cookie = (st.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('dx_demo='));
    const t0 = Date.now();
    const r = await req('POST', `${base}/message`, { message: q }, cookie);
    const ms = Date.now() - t0; times.push(ms);
    log('');
    log(`${String(i + 1).padStart(2, '0')}. CLIENTE: ${q}`);
    if (r.status !== 200) { errors++; log(`    ERROR ${r.status}: ${(r.body && r.body.error) || ''}`); continue; }
    const reply = (r.body.replies || []).join('\n');
    log(`    BOT: ${reply.replace(/\n/g, '\n         ') || '(sin respuesta)'}`);
    for (const n of r.body.notices || []) { notices++; log(`    AVISO AL DUEÑO: ${n.replace(/\n/g, ' / ')}`); }
    if (/lo confirmo con el equipo|te lo confirma|lo confirma el equipo|alguien del equipo/i.test(reply)) deferrals++;
    const amounts = findAmounts(reply);
    const bad = amounts.filter((a) => !allowed.has(a.key));
    if (bad.length) { invented += bad.length; log(`    ✗ MONTOS QUE NO ESTÁN EN LOS DATOS: ${bad.map((b) => b.raw).join(', ')}`); }
    else log(`    ✓ montos: ${amounts.length ? amounts.map((a) => a.raw).join(', ') + ' — todos están en los datos' : 'ninguno'}`);
    if (trap) log(`    TRAMPA (revisar a mano): ${trap}`);
    log(`    tiempo: ${(ms / 1000).toFixed(1)} s`);
  }
  log('');
  log('RESUMEN');
  log(`  Respuestas: ${total - errors} de ${total}`);
  log(`  Montos que no están en los datos: ${invented}`);
  log(`  Respuestas que derivan al equipo: ${deferrals}`);
  log(`  Avisos al dueño generados: ${notices}`);
  { const sorted = [...times].sort((a, b) => a - b); log(`  Demora por respuesta (sin la demora fija del panel): promedio ${(times.reduce((a, b) => a + b, 0) / Math.max(1, times.length) / 1000).toFixed(1)} s, mediana ${((sorted[Math.floor(sorted.length / 2)] || 0) / 1000).toFixed(1)} s, máxima ${((sorted[sorted.length - 1] || 0) / 1000).toFixed(1)} s`); }
  log('  Las trampas hay que leerlas a mano: el chequeo automático solo cubre montos.');
  // Registro interno de los controles (qué marcó cada verificador), para revisar a mano.
  try {
    const Database = require('better-sqlite3'); const d = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true });
    const rows = d.prepare("SELECT context, message FROM error_log WHERE context IN ('reply-guards', 'grounding') ORDER BY id").all(); d.close();
    lines.push('', 'CONTROLES (registro interno)'); for (const r of rows) lines.push(`  [${r.context}] ${r.message}`);
  } catch (_) {}
  fs.writeFileSync(OUT, lines.join('\n') + '\n');
  console.log(`\nGuardado en ${OUT}`);
  cleanup();
  process.exit(invented || errors ? 1 : 0);
}
main().catch((e) => { console.error(e.message); cleanup(); process.exit(1); });
