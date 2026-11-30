#!/usr/bin/env node
'use strict';
// Configurador ↔ panel: una sola fuente de verdad.
// (1) Unidad: horarios texto→JSON (y lo dudoso NO se convierte), formatos raros, tabla de
//     mapeo campo extraído → campo del panel (uno por uno), [CONFIRMAR] y precios como
//     preguntas, juntar mensajes sin perder nada, aplicar sin pisar.
// (2) Migración 038: horarios guardados como texto → JSON; los dudosos quedan y se listan.
// (3) API: PATCH /api/business guarda solo lo cambiado; si otro cambio llegó en el medio → 409.
// Run: node scripts/test-config-sync.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn, spawnSync } = require('child_process');

const hours = require('../src/hours');
const reader = require('../src/reader');
const cc = require('../src/config-chat');

const TEST_PORT = 3287;
const DB_DIR = '/tmp/test-config-sync';
const MIG_DIR = '/tmp/test-config-sync-mig';
let serverProc = null, passed = 0, failed = 0;
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } try { execSync(`rm -rf ${DB_DIR} ${MIG_DIR}`); } catch (_) {} }
process.on('exit', cleanup);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 300) : ''}`); failed++; } }
const J = (o) => JSON.stringify(o);

// ── (1a) Horarios ──
function hoursTests() {
  console.log('Suite (1a): horarios texto → formato del panel');
  const LV918 = J({ 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']] });
  const ok = [
    ['Lunes a viernes de 9 a 18 hs', LV918],
    ['Lun a vie 9 a 18', LV918],
    ['L a V 9:00-18:00', LV918],
    ['Lun-Vie 9-18', LV918],
    ['lunes a viernes de 9.00 a 18.00', LV918],
    ['Lunes a viernes 9 a 6 pm', LV918],
    ['Lunes a viernes de 9 a 13 y de 15 a 19', J({ 1: [['09:00', '13:00'], ['15:00', '19:00']], 2: [['09:00', '13:00'], ['15:00', '19:00']], 3: [['09:00', '13:00'], ['15:00', '19:00']], 4: [['09:00', '13:00'], ['15:00', '19:00']], 5: [['09:00', '13:00'], ['15:00', '19:00']] })],
    ['Lun a vie 9 a 18, sáb 9 a 13. Domingos cerrado', J({ 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']], 6: [['09:00', '13:00']] })],
    ['Martes y jueves de 14 a 20 hs', J({ 2: [['14:00', '20:00']], 4: [['14:00', '20:00']] })],
    ['lunes, miércoles y viernes 8.30 a 17hs', J({ 1: [['08:30', '17:00']], 3: [['08:30', '17:00']], 5: [['08:30', '17:00']] })],
    ['Todos los días 24 horas', J({ 0: [['00:00', '23:59']], 1: [['00:00', '23:59']], 2: [['00:00', '23:59']], 3: [['00:00', '23:59']], 4: [['00:00', '23:59']], 5: [['00:00', '23:59']], 6: [['00:00', '23:59']] })],
    ['Salinas: Lunes a miércoles de 10 a 13 hs. Atlántida: Jueves y viernes de 15:30 a 20:30 hs', J({ 1: [['10:00', '13:00']], 2: [['10:00', '13:00']], 3: [['10:00', '13:00']], 4: [['15:30', '20:30']], 5: [['15:30', '20:30']] })],
    ['{"5":[["09:00","18:00"]],"1":[["09:00","18:00"]]}', J({ 1: [['09:00', '18:00']], 5: [['09:00', '18:00']] })],
  ];
  for (const [t, exp] of ok) {
    const r = hours.parseHoursText(t);
    assert(r.ok && r.value === exp, `convierte: «${t}»`, J(r));
  }
  // Lo dudoso NO se convierte (se pregunta con botones).
  const doubt = [
    'de 9 a 18',                                   // sin días
    'Lunes a viernes de 9 a 18 (sábados con turno previo)', // día sin horario
    'Lunes a viernes 20 a 2',                      // nocturno
    'Abrimos de mañana',                           // nada
    'Lunes a viernes de 9 a 13 y 15',              // número suelto
    'Lunes a viernes 9 a 12, 13 a 15 y 16 a 19',   // 3 tramos: el panel admite 2
    'Lunes a viernes 9 a 14 y 13 a 18',            // tramos solapados
    '{"8":[["09:00","18:00"]]}',                   // JSON con día inválido
    '{"1":[["9","18"]]}',                          // JSON con horas inválidas
    '',
  ];
  for (const t of doubt) assert(!hours.parseHoursText(t).ok, `NO adivina: «${t}»`, J(hours.parseHoursText(t)));
  assert(!hours.parseHoursText(null).ok && !hours.parseHoursText({ a: 1 }).ok, 'null / objeto raro → no');
  assert(hours.validateHoursJSON('Lun a Vie 9 a 18') !== null, 'validador rechaza texto libre');
  assert(hours.validateHoursJSON('{"1":[["09:00","18:00"]]}') === null, 'validador acepta JSON del panel');
  assert(hours.describeHours(LV918) === 'Lun a Vie 09:00–18:00', 'describe para el chat');
  assert(hours.mergeHours(J({ 1: [['09:00', '12:00']] }), J({ 6: [['10:00', '13:00']] })) === J({ 1: [['09:00', '12:00']], 6: [['10:00', '13:00']] }), 'unir horarios por día');
}

// ── (1b) Tabla de mapeo: campo extraído → campo del panel ──
function mappingTests() {
  console.log('\nSuite (1b): todo lo que saca el lector llega a su campo del panel');
  const fill = (data) => cc.formFill(cc.mergeDraft([], reader.mapToDraft(data, 'web'))).fields;
  const has = (f, key, re) => f[key] && re.test(String(f[key].value));
  // [extraído, datos, clave del panel, qué tiene que contener]
  const TABLE = [
    ['nombre', { nombre: 'Dental Center' }, 'name', /^Dental Center$/],
    ['descripcion', { descripcion: 'Consultorio odontológico' }, 'business_context', /Consultorio odontológico/],
    ['rubro (sin descripción)', { rubro: 'Peluquería canina' }, 'business_context', /Peluquería canina/],
    ['servicios', { servicios: ['Prótesis', 'Ortodoncia'] }, 'business_context', /Servicios: Prótesis, Ortodoncia/],
    ['público', { publico: 'Jubilados' }, 'business_context', /Público: Jubilados/],
    ['dirección', { ubicacion: 'Av. Italia 123' }, 'business_context', /Dirección: Av\. Italia 123/],
    ['teléfono', { telefono: '099 111 222' }, 'business_context', /Teléfono: 099 111 222/],
    ['whatsapp', { whatsapp: '098 000 111' }, 'business_context', /WhatsApp: 098 000 111/],
    ['sedes (dirección)', { sedes: [{ nombre: 'Salinas', direccion: 'Gualconda' }, { nombre: 'Atlántida', direccion: 'Roger Balet' }] }, 'business_context', /Sedes: Salinas — Gualconda \| Atlántida — Roger Balet/],
    ['promos', { promos: ['2x1 en limpiezas'] }, 'business_context', /Promociones o novedades.*2x1 en limpiezas/],
    ['horarios', { horarios: 'Lunes a viernes 9 a 18' }, 'business_hours', /^\{"1":\[\["09:00","18:00"\]\]/],
    ['horarios → qué hacer cuando cerrados', { horarios: 'Lunes a viernes 9 a 18' }, 'after_hours_instructions', /Lun a Vie 09:00–18:00/],
    ['urgencias', { telefono: '099 555 666', es_urgencias: true }, 'urgent_phone', /099 555 666/],
    ['tono', { tono: 'informal' }, 'style_profile.tono', /^cercano$/],
    ['uso de emojis', { uso_emojis: 'moderado' }, 'style_profile.uso_emojis', /^moderado$/],
    ['largo de mensajes', { largo_mensajes: 'corto' }, 'survey_answers.largo_mensajes', /^corto$/],
    ['ejemplos de mensajes', { ejemplos_mensajes: ['Hola! ¿En qué te ayudo?', 'Te paso los precios'] }, 'sales_examples', /Hola! ¿En qué te ayudo\?\n\nTe paso los precios/],
    ['diferencial → qué decís cuando es caro', { diferencial: 'Hacemos todo el proceso' }, 'survey_answers.objeciones_precio', /Hacemos todo el proceso/],
    ['preguntas frecuentes', { preguntas_frecuentes: ['Radiografías: aparte'] }, 'owner_rules', /Preguntas frecuentes:\nRadiografías: aparte/],
    ['envíos', { envios: 'A todo el país' }, 'owner_rules', /Envíos: A todo el país/],
    ['medios de pago', { medios_pago: 'Tarjeta y transferencia' }, 'owner_rules', /Medios de pago: Tarjeta y transferencia/],
    ['cambios y devoluciones', { cambios_devoluciones: '7 días' }, 'owner_rules', /Cambios y devoluciones: 7 días/],
    ['a medida', { personalizados: 'Solo madera' }, 'owner_rules', /A medida \/ personalizados: Solo madera/],
    ['reglas para el asistente', { reglas_asistente: ['No diagnostiques'] }, 'owner_rules', /- No diagnostiques/],
  ];
  for (const [what, data, key, re] of TABLE) {
    const f = fill(data);
    assert(has(f, key, re), `${what} → ${key}`, J(f[key]));
  }
  // Turnos → interruptor de turnos (se guarda con Aplicar).
  assert(fill({ turnos: 'agenda' }).booking_enabled && fill({ turnos: 'agenda' }).booking_enabled.value === true, 'turnos "agenda" → booking_enabled');
  // Precios: van al campo SOLO después de confirmar.
  const priceRows = cc.mergeDraft([], reader.mapToDraft({ productos: [{ nombre: 'Limpieza', precio: '$2.000' }] }, 'web'));
  assert(!cc.formFill(priceRows).fields.pricing_info, 'precio sin confirmar → no se llena');
  const confirmed = cc.answer(priceRows, 'confirm:pricing_info', 'Sí, están bien').rows;
  assert(/Limpieza — \$2\.000/.test(cc.formFill(confirmed).fields.pricing_info.value), 'precio confirmado → Tus precios');
  // Origen.
  const g = cc.formFill(cc.mergeDraft([], reader.mapToDraft({ tono: 'formal', nombre: 'X Shop' }, 'audio'))).fields;
  assert(g.name.origin === 'de tu audio' && g['style_profile.tono'].origin === 'lo supuse', 'origen: "de tu audio" / "lo supuse"');
  assert(cc.formFill(cc.mergeDraft([], reader.mapToDraft({ nombre: 'Y Shop' }, 'web'))).fields.name.origin === 'de tu web', 'origen: "de tu web"');
}

// ── (1c) [CONFIRMAR], preguntas, juntar mensajes, aplicar sin pisar ──
function flowTests() {
  console.log('\nSuite (1c): [CONFIRMAR], preguntas de a una, nada se pierde');
  const sp = reader.splitConfirm('Horario: lunes a viernes 9 a 18 [CONFIRMAR]\nEnvíos gratis.\nLimpieza $2.000 (confirmar)');
  assert(sp.items.length === 2 && sp.items[0] === 'Horario: lunes a viernes 9 a 18' && sp.items[1] === 'Limpieza $2.000', 'marcas en varias líneas', J(sp));
  assert(sp.text.trim() === 'Envíos gratis.', 'lo marcado sale del texto que lee el modelo', sp.text);
  assert(reader.splitConfirm('Sin marcas acá.').items.length === 0, 'sin marcas → nada');

  let rows = cc.mergeDraft([], [
    { field: 'business_context', value: 'Consultorio', source: 'texto' },
    { field: 'pricing_info', value: 'Limpieza — $2.000', source: 'texto', needs_confirm: 1 },
    { field: 'confirmar.1', value: 'Horario: lunes a viernes 9 a 18', source: 'texto', needs_confirm: 1 },
    { field: 'confirmar.2', value: 'Ortodoncia — Metálicos: $13.800', source: 'texto', needs_confirm: 1 },
    { field: 'confirmar.3', value: 'Placas para bruxismo (precio a confirmar)', source: 'texto', needs_confirm: 1 },
    { field: 'confirmar.4', value: 'Cobramos seña', source: 'texto', needs_confirm: 1 },
  ]);
  let q = cc.nextQuestion(rows, {});
  assert(q.id === 'confirmar_precios' && q.options.includes('Sí, están bien'), '1º: confirmar precios (con botones)');
  rows = cc.answer(rows, q.field, 'Sí, están bien').rows;
  q = cc.nextQuestion(rows, {});
  assert(q.field === 'confirm:confirmar.1' && /lunes a viernes 9 a 18/.test(q.text) && q.options.includes('Sí, está bien'), '2º: primer [CONFIRMAR], de a uno');
  assert(!cc.formFill(rows).fields.business_hours, 'lo marcado no se aplica sin confirmar');
  rows = cc.answer(rows, q.field, 'Sí, está bien').rows;
  assert(cc.formFill(rows).fields.business_hours, 'confirmado → horario estructurado en el panel');
  q = cc.nextQuestion(rows, {});
  rows = cc.answer(rows, q.field, 'Ortodoncia — Metálicos: $14.000').rows; // corregido
  assert(/Metálicos: \$14\.000/.test(cc.formFill(rows).fields.pricing_info.value) && !/13\.800/.test(cc.formFill(rows).fields.pricing_info.value), 'corregido → va a precios con el valor nuevo');
  q = cc.nextQuestion(rows, {});
  assert(q.field === 'confirm:confirmar.3' && q.options.includes('Completar') && !q.options.includes('Sí, está bien') && /precio de: «Placas para bruxismo»/.test(q.text), '[CONFIRMAR precio] → pide completar el dato', J(q));
  rows = cc.answer(rows, q.field, 'Placas para bruxismo: $4.500').rows;
  assert(/Placas para bruxismo: \$4\.500/.test(cc.formFill(rows).fields.pricing_info.value), 'dato completado → precios');
  q = cc.nextQuestion(rows, {});
  rows = cc.answer(rows, q.field, 'Sacarlo').rows;
  assert(!/seña/.test(J(rows)), 'Sacarlo → no se guarda');
  assert(!rows.some(r => /^confirmar\./.test(r.field)), 'no quedan confirmaciones pendientes');

  // Juntar mensajes: las reglas se suman, los [CONFIRMAR] se renumeran, nada se pierde.
  let m = cc.mergeDraft([], [{ field: 'owner_rules', value: 'Envíos: gratis', source: 'texto' }, { field: 'confirmar.1', value: 'A', needs_confirm: 1 }]);
  m = cc.mergeDraft(m, [{ field: 'owner_rules', value: 'Medios de pago: efectivo', source: 'audio' }, { field: 'confirmar.1', value: 'B', needs_confirm: 1 }]);
  const rules = m.find(r => r.field === 'owner_rules').value;
  assert(/Envíos: gratis/.test(rules) && /Medios de pago: efectivo/.test(rules), 'segundo mensaje SUMA reglas (no reemplaza)');
  assert(m.filter(r => /^confirmar\./.test(r.field)).map(r => r.field).join() === 'confirmar.1,confirmar.2', 'confirmaciones de 2 mensajes no se pisan');
  // Horario de texto dudoso → no se guarda como texto: se pregunta con botones.
  const h = cc.mergeDraft([], [{ field: 'business_hours', value: 'De mañana y de tarde', source: 'audio' }]);
  assert(!h.find(r => r.field === 'business_hours') && h.find(r => r.field === 'business_hours_text'), 'horario dudoso → business_hours_text (no se aplica)');
  const hq = cc.nextQuestion([{ field: 'business_context', value: 'x' }, ...h], {});
  assert(hq.id === 'horario' && hq.type === 'hours' && /De mañana y de tarde/.test(hq.text), 'pregunta de horario con botones (días + desde/hasta)');
  assert(cc.answer(h, 'business_hours', 'Lun a Vie 9 a 18').error, 'respuesta de horario que no es JSON → error');
  const hOk = cc.answer(h, 'business_hours', J({ 1: [['09:00', '18:00']] })).rows;
  assert(hOk.find(r => r.field === 'business_hours').value === J({ 1: [['09:00', '18:00']] }) && !hOk.find(r => r.field === 'business_hours_text'), 'botones de horario → JSON');

  // Aplicar nunca escribe un horario que no sea JSON.
  const writes = [];
  cc.applyRows(1, [{ field: 'business_hours', value: 'Lun a Vie 9 a 18' }, { field: 'name', value: 'Z' }], [], {
    getBusinessById: () => ({ id: 1 }), upsertBusiness: (b) => writes.push(b), setUserPhone() {}, setBookingEnabled() {}, setStyleProfile() {} });
  assert(writes.length === 1 && writes[0].business_hours === undefined && writes[0].name === 'Z', 'aplicar nunca guarda horario en texto libre');
}

// ── (2) Migración 038 ──
function migrationTests() {
  console.log('\nSuite (2): migración de horarios guardados como texto');
  execSync(`rm -rf ${MIG_DIR}`); fs.mkdirSync(MIG_DIR, { recursive: true });
  const env = { ...process.env, DB_DIR: MIG_DIR, NODE_ENV: 'test' };
  const root = path.join(__dirname, '..');
  // 1) crear la base con el esquema, cargar horarios viejos y "des-aplicar" la 038.
  const seed = `
    const db = require('./src/db');
    const Database = require('better-sqlite3');
    db.closeDb && db.closeDb();
    const raw = new Database(process.env.DB_DIR + '/daxos.db');
    const ins = raw.prepare("INSERT INTO businesses (name, business_hours) VALUES (?, ?)");
    ins.run('Texto ok', 'Lunes a viernes de 9 a 18 hs');
    ins.run('Texto dudoso', 'De mañana, consultar');
    ins.run('Ya JSON', '{"1":[["09:00","18:00"]]}');
    ins.run('Sin horario', null);
    raw.prepare("DELETE FROM schema_migrations WHERE version = '038_business_hours_text_to_json'").run();
    raw.close();`;
  const r1 = spawnSync('node', ['-e', seed], { cwd: root, env, encoding: 'utf8' });
  assert(r1.status === 0, 'base de prueba con horarios viejos', r1.stderr);
  // 2) volver a abrir → corre la 038.
  const r2 = spawnSync('node', ['-e', "const db=require('./src/db'); db.closeDb && db.closeDb();"], { cwd: root, env, encoding: 'utf8' });
  const log = (r2.stdout || '') + (r2.stderr || '');
  assert(/\[migration 038\] business_hours texto → JSON: 1 convertido\(s\), 1 para revisar/.test(log), 'log: 1 convertido, 1 para revisar', log.slice(-400));
  assert(/REVISAR negocio id=\d+ nombre="Texto dudoso"/.test(log), 'lista el negocio a revisar (id y nombre)');
  const Database = require('better-sqlite3');
  const raw = new Database(path.join(MIG_DIR, 'daxos.db'), { readonly: true });
  const get = (n) => raw.prepare('SELECT business_hours FROM businesses WHERE name = ?').get(n).business_hours;
  assert(get('Texto ok') === J({ 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']] }), 'texto convertible → JSON');
  assert(get('Texto dudoso') === 'De mañana, consultar', 'texto dudoso → queda igual (no se pierde)');
  assert(get('Ya JSON') === '{"1":[["09:00","18:00"]]}', 'JSON ya correcto → intacto');
  raw.close();
  const rep = spawnSync('node', ['scripts/report-hours-text.js', path.join(MIG_DIR, 'daxos.db')], { cwd: root, env, encoding: 'utf8' });
  assert(/Para revisar a mano \(1\):[\s\S]*Texto dudoso/.test(rep.stdout), 'scripts/report-hours-text.js lista los que hay que revisar', rep.stdout);
}

// ── (3) API: guardar solo lo cambiado + conflicto ──
function req(method, p, body, cookie) {
  return new Promise((res, rej) => {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: TEST_PORT, path: p, method, headers }, (x) => {
      let d = ''; x.on('data', c => d += c);
      x.on('end', () => { let b; try { b = JSON.parse(d); } catch { b = d; } res({ status: x.statusCode, body: b, sc: x.headers['set-cookie'] }); });
    });
    r.on('error', rej);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}
async function apiTests() {
  console.log('\nSuite (3): "Guardar todo" guarda solo lo cambiado y no pisa');
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  serverProc = spawn('node', ['src/server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(TEST_PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', DAXOS_TEST_HARNESS: '1', RAILWAY_ENVIRONMENT: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
  for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(500); }
  const r = await req('POST', '/auth/register', { email: 'sync@t.com', password: 'Passw0rd!test' });
  const cookie = r.sc[0].split(';')[0];
  await req('PUT', '/api/business', { name: 'Biz', business_context: 'Vendo X', owner_rules: 'Regla 1', pricing_info: 'A $1', business_hours: J({ 1: [['09:00', '18:00']] }), survey_answers: { prioridad: 'equilibrado', objeciones_precio: 'Calidad' } }, cookie);

  // Solo cambia el nombre → lo demás intacto.
  let p = await req('PATCH', '/api/business', { changes: { name: 'Biz 2' }, base: { name: 'Biz' } }, cookie);
  assert(p.status === 200 && p.body.name === 'Biz 2', 'PATCH guarda el campo cambiado', J(p.body).slice(0, 200));
  assert(p.body.business_context === 'Vendo X' && p.body.owner_rules === 'Regla 1' && p.body.pricing_info === 'A $1' && p.body.business_hours === J({ 1: [['09:00', '18:00']] }), 'los demás campos quedan intactos');
  // survey por clave: cambiar prioridad no borra objeciones.
  p = await req('PATCH', '/api/business', { changes: { 'survey_answers.prioridad': 'cerrar_rapido' }, base: { 'survey_answers.prioridad': 'equilibrado' } }, cookie);
  assert(p.body.survey_answers.prioridad === 'cerrar_rapido' && p.body.survey_answers.objeciones_precio === 'Calidad', 'survey por clave: no pisa las otras respuestas');
  // El configurador (u otra pestaña) cambió las reglas en el medio → 409, no pisa.
  await req('PATCH', '/api/business', { changes: { owner_rules: 'Regla 1\nRegla del asistente' }, base: { owner_rules: 'Regla 1' } }, cookie);
  p = await req('PATCH', '/api/business', { changes: { owner_rules: 'Regla 1 editada a mano', name: 'Biz 3' }, base: { owner_rules: 'Regla 1', name: 'Biz 2' } }, cookie);
  assert(p.status === 409 && p.body.conflicts.length === 1 && p.body.conflicts[0].field === 'owner_rules' && p.body.conflicts[0].label === 'Reglas', '409 con el campo en conflicto', J(p.body).slice(0, 300));
  let biz = (await req('GET', '/api/business', null, cookie)).body;
  assert(biz.owner_rules === 'Regla 1\nRegla del asistente' && biz.name === 'Biz 2', '409 → no se guardó nada (ni lo que no chocaba)');
  // Mismo valor que ya está → no es conflicto.
  p = await req('PATCH', '/api/business', { changes: { owner_rules: 'Regla 1\nRegla del asistente' }, base: { owner_rules: 'Regla 1' } }, cookie);
  assert(p.status === 200, 'si la base ya tiene lo mismo → no es conflicto');
  // force → guarda.
  p = await req('PATCH', '/api/business', { changes: { owner_rules: 'Mía' }, base: { owner_rules: 'Regla 1' }, force: true }, cookie);
  assert(p.status === 200 && p.body.owner_rules === 'Mía', '"Guardar lo mío igual" (force) guarda');
  // Horario: texto libre → 400 (el formato es solo JSON).
  p = await req('PATCH', '/api/business', { changes: { business_hours: 'Lun a Vie 9 a 18' }, base: { business_hours: J({ 1: [['09:00', '18:00']] }) } }, cookie);
  assert(p.status === 400 && p.body.field === 'business_hours', 'horario en texto libre → rechazado');
  // Tono (Cómo habla) por PATCH.
  p = await req('PATCH', '/api/business', { changes: { 'style_profile.tono': 'cercano' }, base: { 'style_profile.tono': '' } }, cookie);
  assert(p.status === 200 && p.body.style_profile && p.body.style_profile.tono === 'cercano', 'tono se guarda por PATCH');
  // Sin cambios → no toca nada.
  p = await req('PATCH', '/api/business', { changes: {}, base: {} }, cookie);
  assert(p.status === 200 && p.body._unchanged === true, 'sin cambios → no escribe');
  // Un horario viejo en texto en la base no rompe GET (el panel lo muestra con aviso).
  const Database = require('better-sqlite3');
  const db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare("UPDATE businesses SET business_hours = 'de mañana' WHERE name = 'Biz 2'").run();
  db.close();
  biz = (await req('GET', '/api/business', null, cookie)).body;
  assert(biz && biz.business_hours === 'de mañana' && biz.name === 'Biz 2', 'GET con horario raro responde igual (el panel decide)');
  p = await req('PATCH', '/api/business', { changes: { name: 'Biz 4' }, base: { name: 'Biz 2' } }, cookie);
  assert(p.status === 200 && p.body.business_hours === 'de mañana', 'guardar otro campo NO borra el horario raro (se arregla a mano)');
}

(async () => {
  hoursTests();
  mappingTests();
  flowTests();
  migrationTests();
  await apiTests();
  console.log(`\nConfig sync — ${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); cleanup(); process.exit(1); });
