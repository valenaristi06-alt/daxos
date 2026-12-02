#!/usr/bin/env node
'use strict';
const mockRelevance = require('./fixtures/mock-relevance');
// Controles extra de respuesta (por negocio, apagados por defecto): verificador de productos
// contra el catálogo estructurado, resumen calculado y control de afirmaciones no cargadas.
//  (1) Verificador: caza los errores reales que dio el bot y no marca respuestas correctas.
//  (2) Resumen: calculado por código (modelos, cantidades, extremos, ofertas).
//  (3) Mecanismo: una regeneración; si insiste, solo lo seguro + derivación; fallas del
//      revisor no frenan la respuesta.
//  (4) Servidor con modelo de prueba: un negocio normal no recibe NADA de esto (ni resumen
//      en el prompt ni llamada al revisor); el negocio con la opción sí.
// Run: node scripts/test-reply-guards.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const cat = require('../src/catalog');
const guards = require('../src/reply-guards');
const data = require('./demo/tecnoventas-data');

const ROOT = path.join(__dirname, '..');
const PORT = 3298, AI_PORT = 3299, DB_DIR = '/tmp/test-reply-guards';
let passed = 0, failed = 0, serverProc = null; const servers = [];
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } servers.forEach((s) => { try { s.close(); } catch (_) {} }); try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 400) : ''}`); failed++; } }
const J = JSON.stringify;
const idx = cat.parseCatalog(data.CATALOG_ROWS);
const types = (r) => cat.checkReply(r, idx).map((v) => v.type).sort().join();

function unit() {
  console.log('Suite (1): verificador de productos — errores reales del bot');
  const BAD = [
    ['precio de otro modelo', 'iPhone 16 Pro Max 256GB Blanco: USD 1640', 'precio'],
    ['modelo que no existe', 'Sí, tenemos un iPhone 15 Pro Max seminuevo disponible:\niPhone 15 Pro Max 256GB, color Negro, batería 89%, estética 9/10 — $36.690. En 12 cuotas de $3.390.', 'modelo,modelo'],
    ['capacidad equivocada (arrastrada del título)', 'Tenemos dos iPhone 14 Pro Max 128GB seminuevo color Púrpura disponibles:\nUno a $19.390 con batería al 86%, pantalla 10/10 y estética 10/10.\nEl otro a $26.790 con batería al 88%, pantalla 10/10 y estética 10/10.', 'bateria,precio'],
    ['atributo sin dato', 'También tenemos un iPhone 11 64GB Negro a $6990, batería 99%, pantalla y estética 10/10.', 'estetica'],
    ['batería de otra unidad', 'El iPhone 12 64GB Negro sale $11290 y tiene batería 100%.', 'bateria'],
    ['garantía no publicada', 'Los AirPods Pro 2 tienen garantía de 12 meses.', 'garantia'],
    ['garantía de otra línea', 'El Samsung S26 Ultra 512GB tiene 12 meses de garantía.', 'garantia'],
    ['el más barato equivocado', 'El más barato que tenemos es el iPhone XS 256GB seminuevo en dorado, a $7190 (batería 76%, estética 10/10).', 'extremo'],
    ['el celular más barato en dólares (compara iPhone y Samsung)', 'Si buscás el celular más barato, en pesos es el iPhone 11 64GB seminuevo a $6990, y en dólares el iPhone 18 Pro Max 256GB nuevo sellado a USD 1640.', 'extremo'],
    ['color de otra unidad (precio y cuota son del Azul)', 'iPhone 13 128GB seminuevo Negro — $14190 (12 cuotas de $1310). Batería 100%, pantalla 8/10, estética 8/10.', 'color'],
    ['atributos sueltos debajo de la unidad equivocada', 'iPhone 13 128GB seminuevo Negro — $13590 (12 cuotas de $1260).\nBatería 100%, pantalla 8/10, estética 8/10.', 'estetica,pantalla'],
    ['"desde el 11 en adelante" (hay XS)', 'Tenemos modelos desde el iPhone 11 en adelante, tanto nuevos como seminuevos.', 'rango'],
    ['forma corta: "desde el 11"', 'Sí tenemos varios iPhones seminuevos desde el 11 en adelante, y también nuevos sellados.', 'rango'],
    ['rubro que no vende', 'Tecnoventas es una tienda de celulares, tablets y accesorios Apple y Samsung.', 'rubro'],
    ['capacidad que ese modelo no tiene', 'Tenemos el iPhone 12 128GB en negro.', 'capacidad'],
    ['cuota de otro equipo', 'El iPhone 13 Pro 128GB Dorado sale $20190, en 12 cuotas de $2170.', 'precio'],
  ];
  for (const [label, text, expected] of BAD) assert(types(text) === expected, `caza: ${label}`, types(text) + ' :: ' + J(cat.checkReply(text, idx).map((v) => v.detail)));

  console.log('\nSuite (1b): respuestas correctas reales — no marca nada');
  const GOOD = [
    'Buenas tardes! El iPhone 18 Pro Max nuevo sellado está disponible en estas opciones:\n\niPhone 18 Pro Max 256GB Blanco: USD 1640 (12 cuotas de $6250)\niPhone 18 Pro Max 256GB Bordo: USD 1690 (12 cuotas de $6440)\niPhone 18 Pro Max 256GB Negro: USD 1690 (12 cuotas de $6440)\n\nTodos con garantía de 12 meses. ¿Alguno te interesa?',
    'El iPhone 18 Pro Max nuevo sellado está en dólares.\n\nLo que sí te puedo decir es que tenés tres opciones:\n\n256GB Blanco: USD 1640\n256GB Bordo: USD 1690\n256GB Negro: USD 1690\n\nTambién podés pagarlo en 12 cuotas por Mercado Pago (el Blanco en 12 cuotas de $6250, los otros dos en $6440 cada cuota). ¿Cuál color te interesa?',
    'Para el iPhone 15 Pro tenemos estas opciones seminuevas:\n\niPhone 15 Pro 128GB Natural — $27.790. Batería 84%, pantalla 10/10, estética 10/10.\n\niPhone 15 Pro 128GB Negro — $28.390. Batería 87%, pantalla sin dato, estética 9/10.\n\niPhone 15 Pro 256GB Azul — $28.390 (12 cuotas de $2.630). Batería 87%, pantalla 10/10, estética 10/10.\n\nTodos tienen garantía de 3 meses.',
    'El Samsung S26 Ultra 512GB nuevo sellado en Negro sale USD 1390. Tiene garantía de 6 meses por defectos de fabricación o fallas de hardware.\n\nSi lo pagás con Mercado Pago, podés hacerlo en 12 cuotas de $5300.',
    'En seminuevos hay desde iPhone XS hasta iPhone 16 Pro Max, pasando por modelos como el 11, 12, 13, 13 Pro, 13 Pro Max, 14 Pro, 14 Pro Max, 15, 15 Pro y 16 Pro, entre otros.',
    'El más barato es el iPhone 11 64GB seminuevo color Negro a $6990, con batería 99% y pantalla 10/10.',
    'Con Visa podés pagar en hasta 10 cuotas por Mercado Pago. Tené en cuenta que esa modalidad tiene un recargo del 11% sobre el total.',
    'No tenemos el iPhone 17 en el catálogo actual. Contamos con iPhone 16 y 16 Pro en seminuevos, y el iPhone 18 Pro Max nuevo sellado, entre otros modelos.',
    'El iPhone X no figura entre los equipos publicados. Lo más parecido es el iPhone XS 256GB seminuevo color Dorado a $7190.',
    'No manejamos Xiaomi. Solo trabajamos con equipos originales Apple (iPhone, Apple Watch, MacBook y AirPods) y Samsung.',
    'Sí, aceptamos iPhone como parte de pago. Para darte una cotización estimada necesito que me mandes:\n\nModelo exacto (ej: iPhone 12, 12 Pro, etc.)\nAlmacenamiento (64GB, 128GB, 256GB)\nPorcentaje de batería',
    'MacBook Air M1 256GB seminueva en color Gris, en oferta a USD 770 (antes USD 780), con batería al 94%, pantalla 10/10 y estética 9/10.\n\nMacBook Air M5 512GB nueva sellada, en color Celeste o Dorado, a USD 1450 (o 12 cuotas de $5530).',
    'El Samsung S24 Ultra 256GB seminuevo en color Gris está a USD 695. Pantalla y estética 10/10, con 3 meses de garantía.',
    'iPhone 16 128GB Verde — OFERTA $27.890 antes $28.390 (batería 91%, pantalla 8/10, estética 10/10)',
    'El iPhone 16 Pro Max seminuevo 256GB en Negro está en $36.690. Si querés pagarlo en cuotas, son 12 cuotas de $3.390.',
    '[INTERES_COMPRA]\nBuenas tardes. Para avanzar con ese iPhone 14 Pro 128GB Negro (oferta $19890), el proceso es sencillo.',
    'La garantía de los AirPods Pro 2 no está publicada. Eso te lo confirma alguien del equipo.',
    'Los iPhone sellados tienen 12 meses de garantía, los Samsung 6 meses y los seminuevos 3 meses.',
  ];
  for (const g of GOOD) { const v = cat.checkReply(g, idx); assert(v.length === 0, `ok: «${g.replace(/\n/g, ' ').slice(0, 60)}…»`, J(v.map((x) => x.detail))); }
  assert(cat.checkReply('cualquier cosa iPhone 99 a $1', null).length === 0, 'sin catálogo no verifica nada');

  console.log('\nSuite (2): resumen calculado por código');
  const sum = cat.buildSummary(idx);
  assert(/52 unidades en total/.test(sum), 'cuenta las unidades');
  assert(/iPhone: iPhone XS \(1 unidad, seminuevo\); iPhone 11 \(3 unidades, seminuevo\); iPhone 12 \(1 unidad, seminuevo\); iPhone 13 \(4 unidades/.test(sum), 'lista exacta de modelos, del más viejo al más nuevo (XS primero)', sum.split('\n').find((l) => l.startsWith('iPhone:')));
  assert(/iPhone 18 Pro Max \(3 unidades, nuevo sellado\)\./.test(sum), 'el iPhone 18 Pro Max figura como nuevo sellado');
  assert(/iPhone en pesos: el más barato es iPhone 11 64GB seminuevo color Negro a \$6990; el más caro es iPhone 16 Pro Max 256GB seminuevo color Negro a \$36690\./.test(sum), 'más barato y más caro de iPhone en pesos');
  assert(/Samsung en dólares: el más barato es Samsung S23 Ultra 256GB seminuevo color Verde a USD 575; el más caro es Samsung S26 Ultra 512GB nuevo sellado color Negro a USD 1390\./.test(sum), 'extremos de Samsung');
  assert(/Celulares \(iPhone y Samsung juntos\) en dólares: el más barato es Samsung S23 Ultra 256GB seminuevo color Verde a USD 575/.test(sum), 'extremos de celulares (iPhone y Samsung juntos)');
  assert(/Apple Watch en dólares: el más barato es Apple Watch SE 40mm/.test(sum) && /MacBook en dólares: el más barato es MacBook Air M1 256GB/.test(sum), 'extremos de Watch y MacBook');
  assert(/OFERTAS \(6\):/.test(sum) && /MacBook Air M1 256GB seminuevo color Gris: USD 770 \(antes USD 780\)\./.test(sum), 'ofertas');
  const sumAmounts = cat.findMoney(sum).map((a) => a.key);
  assert(sumAmounts.every((k) => data.allowedAmounts().has(k)), 'todos los montos del resumen salen de los datos');
  const tiny = cat.parseCatalog([{ model: 'Remera', price: '$500', condition: null }, { model: 'Remera', price: '$700', before: '$900' }]);
  assert(/Otros: Remera \(2 unidades\)\./.test(cat.buildSummary(tiny)) && /OFERTAS \(1\)/.test(cat.buildSummary(tiny)), 'sirve para cualquier catálogo, no solo este');
  assert(cat.catalogFor({ catalog_guard_enabled: 0, catalog_json: J(data.CATALOG_ROWS) }) === null && cat.catalogFor({ catalog_guard_enabled: 1, catalog_json: null }) === null, 'opción apagada o sin catálogo → nada');
}

async function mechanism() {
  console.log('\nSuite (3): mecanismo — una regeneración; si insiste, solo lo seguro');
  const biz = { id: 1, name: 'T', catalog_guard_enabled: 1, claims_check_enabled: 1, catalog_json: J(data.CATALOG_ROWS), pricing_info: 'x' };
  const bad = 'Tenemos el iPhone 16 Pro Max 256GB Negro a $36.690.\nTambién un iPhone 15 Pro Max 256GB a $36.690.\n¿Te interesa?';
  const good = 'Tenemos el iPhone 16 Pro Max 256GB Negro a $36.690.\n¿Te interesa?';
  let notes = [];
  let r = await guards.apply({ business: biz, reply: bad, userText: 'x', runtimeCtx: {}, regenerate: async (n) => { notes.push(n); return good; }, groundCheck: () => [], claimsJudge: async () => [] });
  assert(r.reply === good && r.regenerations === 1 && !r.deferred && /iphone 15 pro max.*no está en el catálogo/i.test(notes[0]), 'error de producto → regenera diciendo qué estuvo mal → pasa');
  r = await guards.apply({ business: biz, reply: bad, userText: 'x', runtimeCtx: {}, regenerate: async () => bad, groundCheck: () => [], claimsJudge: async () => [] });
  assert(r.regenerations === 1 && r.deferred && !/15 Pro Max/.test(r.reply) && /iPhone 16 Pro Max 256GB Negro a \$36\.690/.test(r.reply) && /Lo demás te lo confirma el equipo\.\n\n¿Te interesa\?$/.test(r.reply), 'insiste → queda solo lo seguro + derivación (antes de la pregunta final)', r.reply);
  r = await guards.apply({ business: biz, reply: bad, userText: 'x', runtimeCtx: {}, regenerate: async () => 'Sale $99.999', groundCheck: () => [{ type: 'precio', value: '$99.999' }], claimsJudge: async () => [] });
  assert(r.deferred && !/99\.999/.test(r.reply) && !/15 Pro Max/.test(r.reply), 'la regeneración inventa un monto → se descarta y queda lo seguro del original');
  r = await guards.apply({ business: biz, reply: 'Tenemos un iPhone 15 Pro Max a $36.690.', userText: 'x', runtimeCtx: {}, regenerate: async () => null, groundCheck: () => [], claimsJudge: async () => [] });
  assert(r.reply === 'Eso te lo confirma el equipo.' && r.deferred, 'si no queda nada seguro → deriva');
  // Afirmaciones
  const claim = 'Los AirPods Pro 2 son originales. Al ser sellados, vienen con su caja original.';
  const judge = async ({ reply }) => (/caja original/.test(reply) ? [{ type: 'afirmacion', value: 'caja', detail: 'la caja no está cargada', segment: 'Al ser sellados, vienen con su caja original.' }] : []);
  notes = [];
  r = await guards.apply({ business: biz, reply: claim, userText: 'trae caja?', runtimeCtx: {}, regenerate: async (n) => { notes.push(n); return 'Los AirPods Pro 2 son originales. Si traen caja te lo confirma el equipo.'; }, groundCheck: () => [], claimsJudge: judge });
  assert(!r.deferred && r.regenerations === 1 && /caja original/.test(notes[0]) && /confirma el equipo/.test(r.reply), 'afirmación no cargada → regenera → pasa');
  r = await guards.apply({ business: biz, reply: claim, userText: 'trae caja?', runtimeCtx: {}, regenerate: async () => claim, groundCheck: () => [], claimsJudge: judge });
  assert(r.deferred && r.reply === 'Los AirPods Pro 2 son originales.\n\nLo demás te lo confirma el equipo.', 'insiste → se quita esa frase y se deriva', J(r.reply));
  r = await guards.apply({ business: biz, reply: claim, userText: 'x', runtimeCtx: {}, regenerate: async () => claim, groundCheck: () => [], claimsJudge: async () => { throw new Error('timeout'); } });
  assert(r.reply === claim && !r.deferred && r.regenerations === 0, 'si el revisor falla, la respuesta sale igual (no frena al bot)');
  r = await guards.apply({ business: { ...biz, claims_check_enabled: 0 }, reply: claim, userText: 'x', runtimeCtx: {}, regenerate: async () => claim, groundCheck: () => [], claimsJudge: async () => { throw new Error('no debería llamarse'); } });
  assert(r.reply === claim, 'control de afirmaciones apagado → no se llama al revisor');
  // Autocorrecciones a la vista
  const rambling = 'Sí, tenemos iPhone 13 en negro. Hay dos opciones:\niPhone 13 128GB seminuevo color Negro: $13590.\nEn realidad el único iPhone 13 en negro es el de 128GB a $13590. ¿Te interesa?';
  r = await guards.apply({ business: biz, reply: rambling, userText: 'x', runtimeCtx: {}, regenerate: async (n) => { notes = [n]; return 'Sí, hay un iPhone 13 128GB seminuevo color Negro a $13590. ¿Te interesa?'; }, groundCheck: () => [], claimsJudge: async () => [] });
  assert(!/En realidad/.test(r.reply) && r.regenerations === 1 && /te corregiste a la vista/.test(notes[0]), 'autocorrección a la vista ("en realidad…") → regenera');
  r = await guards.apply({ business: biz, reply: rambling, userText: 'x', runtimeCtx: {}, regenerate: async () => rambling, groundCheck: () => [], claimsJudge: async () => [] });
  assert(!/En realidad/.test(r.reply) && /iPhone 13 128GB seminuevo color Negro: \$13590/.test(r.reply), 'si insiste → se quita esa oración');
  assert(guards.checkSelfCorrections('Perdón, ese es el iPhone 16 Pro Max.\n---\nEspera, déjame ordenarte bien el listado:').length === 3 && guards.checkSelfCorrections('El iPhone 11 64GB sale $6990. ¿Te interesa?').length === 0, 'detecta "perdón", "---", "espera"; no marca una respuesta normal');
  // Rescate cuando el verificador de montos iba a reemplazar todo
  const calc = 'El iPhone 16 Pro Max 256GB está en $36.690. Con Mercado Pago serían $40.726 en total. También podés pagarlo en 12 cuotas de $3.390.';
  assert(guards.rescueUngrounded(calc, [{ type: 'precio', value: '$40.726' }]) === 'El iPhone 16 Pro Max 256GB está en $36.690. También podés pagarlo en 12 cuotas de $3.390.\n\nLo demás te lo confirma el equipo.', 'monto calculado: se quita esa oración y queda lo cargado (en vez de reemplazar todo)');
  assert(guards.rescueUngrounded('Sale $40.726.', [{ type: 'precio', value: '$40.726' }]) === null && guards.rescueUngrounded(calc, [{ type: 'precio', value: 'otra cosa' }]) === null, 'si no queda nada seguro o no se ubica el dato → reemplazo completo de siempre');
  // Filtros por código sobre lo que marca el revisor
  const noisy = async () => [
    { type: 'afirmacion', value: 'x', detail: '', segment: 'No tenemos un tipo de cambio fijo publicado.' },
    { type: 'afirmacion', value: 'x', detail: '', segment: 'El tiempo de demora te lo confirma el equipo.' },
    { type: 'afirmacion', value: 'x', detail: '', segment: 'iPhone 11 128GB Negro seminuevo — $10290' },
  ];
  const fine = 'No tenemos un tipo de cambio fijo publicado. El tiempo de demora te lo confirma el equipo.\niPhone 11 128GB Negro seminuevo — $10290';
  r = await guards.apply({ business: biz, reply: fine, userText: 'x', runtimeCtx: {}, regenerate: async () => { throw new Error('no debería regenerar'); }, groundCheck: () => [], claimsJudge: noisy });
  assert(r.reply === fine && r.regenerations === 0 && !r.deferred, 'el revisor marca de más (derivaciones, "no está publicado", un renglón del catálogo) → se descarta por código');
  assert(cat.safeReply('El iPhone 16 Pro Max está en $36690.\n\nLo demás te lo confirma el equipo.\n\nSale $40.000 con recargo.\n\n¿Querés avanzar?', [{ segment: 'Sale $40.000 con recargo.' }]).text === 'El iPhone 16 Pro Max está en $36690.\n\nLo demás te lo confirma el equipo.\n\n¿Querés avanzar?', 'una sola línea de derivación, antes de la pregunta final');
  assert(cat.safeReply('Enviamos a todo Uruguay. El tiempo depende de la agencia. ¿Tenés algún equipo en mente?\n[INTERES_COMPRA]', [{ segment: 'El tiempo depende de la agencia.' }]).text === 'Enviamos a todo Uruguay.\n\nLo demás te lo confirma el equipo.\n\n¿Tenés algún equipo en mente?\n[INTERES_COMPRA]', 'la derivación va antes de la pregunta aunque haya una marca interna al final');
  assert(cat.safeReply('Los seminuevos no traen cargador. ¿Te cuento los precios?', [{ segment: 'Los seminuevos no traen cargador.' }]).text === 'Eso te lo confirma el equipo.\n\n¿Te cuento los precios?', 'si solo queda una pregunta, la derivación va primero');
  // La regeneración trae un monto no cargado: se rescata lo demás en vez de descartarla.
  r = await guards.apply({ business: biz, reply: 'Tenemos un iPhone 15 Pro Max a $36.690.', userText: 'x', runtimeCtx: {},
    regenerate: async () => 'El iPhone 15 Pro Max no figura. Hay iPhone 11 64GB seminuevo color Negro a $6990. Queda bajo tus $9.999.',
    groundCheck: (t) => (/9\.999/.test(t) ? [{ type: 'precio', value: '$9.999' }] : []), claimsJudge: async () => [] });
  assert(/iPhone 11 64GB seminuevo color Negro a \$6990/.test(r.reply) && !/9\.999/.test(r.reply) && r.deferred, 'regeneración con un monto no cargado → se usa sin esa oración', r.reply);
  // Una cuota correcta que el revisor marca: el catálogo manda.
  const cuota = 'El iPhone 16 Pro Max 256GB seminuevo color Negro está a $36.690.\nPodés pagarlo en 12 cuotas de $3.390 con Mercado Pago.';
  r = await guards.apply({ business: biz, reply: cuota, userText: 'x', runtimeCtx: {}, regenerate: async () => { throw new Error('no'); }, groundCheck: () => [],
    claimsJudge: async () => [{ type: 'afirmacion', value: 'x', detail: '', segment: 'Podés pagarlo en 12 cuotas de $3.390 con Mercado Pago.' }] });
  assert(r.reply === cuota && r.regenerations === 0, 'cuota correcta sin nombrar el modelo en la oración → no se toca');
  assert(guards.spelledAmounts('tenes algun iphone x menos de 10 mil pesos') === '$10.000' && guards.spelledAmounts('hola') === '', '"10 mil pesos" del cliente = "$10.000"');
  assert(guards.enabledFor({ catalog_guard_enabled: 0, claims_check_enabled: 0 }) === false && guards.enabledFor({}) === false && guards.enabledFor(null) === false, 'negocio sin opciones → los controles ni se ejecutan');
}

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null; const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie; if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers }, (x) => { let raw = ''; x.on('data', (c) => raw += c); x.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch {} resolve({ status: x.statusCode, body: b, headers: x.headers }); }); });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}
const sysText = (b) => (typeof b.system === 'string' ? b.system : (b.system || []).map((x) => x.text || '').join('\n'));
const lastUser = (b) => { const m = [...(b.messages || [])].reverse().find((x) => x.role === 'user'); return !m ? '' : typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || '').join(' '); };

async function integration() {
  console.log('\nSuite (4): en el servidor — solo el negocio con la opción recibe los controles');
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  const calls = [];
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
    const body = JSON.parse(b || '{}');
    if (mockRelevance.isJudge(body)) { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end(mockRelevance.okVerdict(body)); }
    calls.push(body);
    s.writeHead(200, { 'Content-Type': 'application/json' });
    if (body.tools) { // revisor de afirmaciones
      const reply = (/<respuesta>\n([\s\S]*?)\n<\/respuesta>/.exec(lastUser(body)) || [])[1] || '';
      const hit = /Vienen con su caja original\./.exec(reply);
      return s.end(J({ id: 'j', type: 'message', role: 'assistant', model: body.model, stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: 'tool_use', id: 't', name: 'reportar', input: { oraciones: hit ? [{ oracion: hit[0], cita: '', respaldada: false, motivo: 'la caja no está cargada' }, { oracion: 'Los AirPods Pro 2 salen $1490.', cita: 'AirPods Pro 2 nuevo sellado, color Blanco: $1490', respaldada: true }] : [] } }] }));
    }
    const q2 = lastUser(body).toLowerCase(); const corrected = /CORRECCIÓN OBLIGATORIA/.test(sysText(body));
    let text = 'Hola. ¿Qué equipo buscás?';
    if (/15 pro max/.test(q2)) text = corrected ? 'El iPhone 15 Pro Max no figura entre los equipos publicados. Hay iPhone 15 Pro 256GB seminuevo color Azul a $28390.' : 'Sí, tenemos un iPhone 15 Pro Max 256GB a $36.690.';
    else if (/mas barato/.test(q2)) text = 'El más barato es el iPhone XS 256GB seminuevo a $7190.\n¿Te sirve?'; // insiste aunque lo corrijan
    else if (/caja/.test(q2)) text = corrected ? 'Los AirPods Pro 2 salen $1490. Si traen caja te lo confirma el equipo.' : 'Los AirPods Pro 2 salen $1490. Vienen con su caja original.';
    s.end(J({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text }], model: body.model, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  }); }).listen(AI_PORT));
  const env = { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '', ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'x',
    RESEND_API_KEY: '', BAILEYS_ENABLED: '', GROUNDING_MODE: 'enforce', META_GRAPH_BASE_URL: 'http://localhost:1', WEBHOOK_SIG_MODE: 'off', DEMO_GUARDS: 'todo' };
  const seed = spawnSync('node', ['scripts/seed-demo-tecnoventas.js'], { cwd: ROOT, env, encoding: 'utf8' });
  const slug = (/Link: \/demo\/(\S+)/.exec(seed.stdout) || [])[1];
  let db = new Database(path.join(DB_DIR, 'daxos.db'));
  const demo = db.prepare('SELECT * FROM businesses WHERE demo_slug = ?').get(slug);
  assert(demo.catalog_guard_enabled === 1 && demo.claims_check_enabled === 1 && JSON.parse(demo.catalog_json).length === 52, 'el script de alta prende las dos opciones y guarda 52 filas, solo en el negocio demo');
  db.prepare('UPDATE businesses SET response_delay = 0').run();
  db.close();
  serverProc = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'ignore'] });
  for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(500); }

  // Negocio normal con los mismos datos: opciones en 0 por defecto, sin resumen, sin revisor.
  const reg = await req('POST', '/auth/register', { email: 'n@t.com', password: 'Passw0rd!test' });
  const rc = reg.headers['set-cookie'][0].split(';')[0];
  await req('PUT', '/api/business', { name: 'Normal', business_context: data.BUSINESS_CONTEXT, pricing_info: data.PRICING_INFO, response_delay: 0 }, rc);
  db = new Database(path.join(DB_DIR, 'daxos.db'));
  const normal = db.prepare("SELECT b.* FROM businesses b JOIN users u ON u.business_id = b.id WHERE u.email = 'n@t.com'").get();
  db.close();
  assert(normal.catalog_guard_enabled === 0 && normal.claims_check_enabled === 0 && normal.catalog_json == null, 'negocio nuevo: opciones apagadas por defecto');
  let n0 = calls.length;
  const pv = await req('POST', '/api/business/preview-chat', { message: 'tienen iphone 15 pro max?', history: [] }, rc);
  const mine = calls.slice(n0);
  assert(pv.status === 200 && /15 Pro Max 256GB a \$36\.690/.test(pv.body.reply), 'negocio normal: la respuesta sale como hoy (sin verificador de productos)', J(pv.body));
  assert(mine.length === 1 && !mine.some((c) => c.tools) && !/RESUMEN DEL CATÁLOGO/.test(sysText(mine[0])), 'negocio normal: una sola llamada al modelo, sin resumen y sin revisor');

  // Negocio demo con las opciones prendidas.
  const base = `/api/demo-chat/${slug}`;
  const visitor = async () => (await req('GET', `${base}/state`)).headers['set-cookie'].map((c) => c.split(';')[0]).find((c) => c.startsWith('dx_demo='));
  n0 = calls.length;
  let m = await req('POST', `${base}/message`, { message: 'tienen iphone 15 pro max?' }, await visitor());
  let cs = calls.slice(n0);
  assert(/RESUMEN DEL CATÁLOGO/.test(sysText(cs[0])) && /iPhone XS \(1 unidad, seminuevo\)/.test(sysText(cs[0])), 'demo: el prompt lleva el resumen calculado');
  assert(cs.filter((c) => !c.tools).length === 2 && /"iphone 15 pro max" no está en el catálogo/.test(sysText(cs.filter((c) => !c.tools)[1])), 'demo: modelo inexistente → una regeneración con la corrección');
  assert(m.body.replies.length === 1 && /no figura entre los equipos publicados/.test(m.body.replies[0]) && !/36\.690/.test(m.body.replies[0]), 'demo: al visitante le llega la respuesta corregida', J(m.body.replies));
  assert(cs.some((c) => c.tools && c.model === 'claude-haiku-4-5-20251001'), 'demo: después pasa el revisor de afirmaciones');
  m = await req('POST', `${base}/message`, { message: 'cual es el mas barato' }, await visitor());
  assert(m.body.replies.length === 1 && !/7190/.test(m.body.replies[0]) && /confirma el equipo/.test(m.body.replies[0]), 'demo: si el modelo insiste con el error, se quita y se deriva', J(m.body.replies));
  assert(m.body.notices.length === 1 && /Dato sin cargar/.test(m.body.notices[0]), 'demo: esa derivación avisa al dueño');
  m = await req('POST', `${base}/message`, { message: 'el airpods trae caja?' }, await visitor());
  assert(/te lo confirma el equipo/.test(m.body.replies[0]) && !/caja original/.test(m.body.replies[0]) && /\$1490/.test(m.body.replies[0]), 'demo: afirmación no cargada → corregida, y lo cargado (precio) se mantiene', J(m.body.replies));
}

(async () => {
  unit();
  await mechanism();
  await integration();
  console.log(`\nReply guards — ${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
