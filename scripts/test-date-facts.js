#!/usr/bin/env node
'use strict';
// Fechas que el asistente no calcula (src/date-facts.js) y que llegan al prompt.
// Caso real (Dental Center, domingo 20/12/2026 19:31): el bot dijo "reabrimos el lunes 22 de
// diciembre" (el lunes era 21) y "estamos cerrados esta semana" (la semana tenía horario).
// Run: node scripts/test-date-facts.js
const fs = require('fs');
process.env.DB_DIR = '/tmp/test-date-facts';
fs.rmSync(process.env.DB_DIR, { recursive: true, force: true });
fs.mkdirSync(process.env.DB_DIR, { recursive: true });
const { calendarLines, fixWeekdayDates } = require('../src/date-facts');
const { buildSystemPrompt } = require('../src/claude');

let passed = 0, failed = 0;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + x : '')); failed++; } };
const NOW = new Date('2026-12-20T19:31:00-03:00').getTime();
const HOURS = JSON.stringify({ 1: [['10:00', '12:30'], ['15:00', '20:30']], 2: [['10:00', '12:30'], ['15:00', '20:30']], 3: [['10:00', '12:30'], ['15:00', '20:30']], 4: [['10:00', '12:15'], ['14:30', '19:15']], 5: [['14:30', '20:30']] });
const fx = (t, now = NOW) => fixWeekdayDates(t, now).text;

console.log('\n--- Calendario ---');
const cal = calendarLines(HOURS, NOW, 14);
ok('14 días desde hoy', cal.length === 14 && cal[0] === 'hoy domingo 20/12: cerrado', cal[0]);
ok('mañana lunes 21/12 con su horario', cal[1] === 'mañana lunes 21/12: 10:00–12:30 y 15:00–20:30', cal[1]);
ok('cambio de año bien', cal.includes('viernes 01/01: 14:30–20:30') && cal[13] === 'sábado 02/01: cerrado', cal.slice(10).join(' | '));
ok('sin horario cargado → solo las fechas', calendarLines(null, NOW, 2).join('|') === 'hoy domingo 20/12|mañana lunes 21/12');

console.log('\n--- Corrección de fechas ---');
ok('el caso real: lunes 22 de diciembre → lunes 21', fx('Estamos cerrados esta semana y reabrimos el lunes 22 de diciembre en Salinas') === 'Estamos cerrados esta semana y reabrimos el lunes 21 de diciembre en Salinas');
ok('con barra', fx('lunes 22/12') === 'lunes 21/12' && fx('Lunes 22/12/2026') === 'Lunes 21/12/2026');
ok('sin mes', fx('el lunes 22, a las 10') === 'el lunes 21, a las 10');
ok('cruzando de año', fx('el lunes 2 de enero') === 'el lunes 4 de enero');
ok('fechas correctas no se tocan', fx('martes 22/12, jueves 24 de diciembre, viernes 1 de enero, martes 5/1') === 'martes 22/12, jueves 24 de diciembre, viernes 1 de enero, martes 5/1');
ok('horas no se confunden con fechas', fx('el lunes 22:30') === 'el lunes 22:30' && fx('el lunes 22.30 hs') === 'el lunes 22.30 hs');
ok('fechas lejanas no se tocan', fx('el lunes 22 de junio') === 'el lunes 22 de junio');
ok('nunca corrige a un día que ya pasó', fx('el sábado 20') === 'el sábado 20', fx('el sábado 20'));
ok('cuenta lo que corrigió', fixWeekdayDates('lunes 22', NOW).fixes.length === 1 && fixWeekdayDates('martes 22', NOW).fixes.length === 0);

console.log('\n--- Prompt ---');
const biz = { id: 1, name: 'Dental', business_hours: HOURS, business_context: 'x' };
const p = buildSystemPrompt(biz, null, null, { now: new Date(NOW - 3 * 3600000), isOpenResult: { open: false, closesAt: null, nextOpen: { day: 1, time: '10:00', today: false } } });
const text = typeof p === 'string' ? p : JSON.stringify(p);
ok('el prompt trae el calendario con fechas', /mañana lunes 21\/12: 10:00–12:30 y 15:00–20:30/.test(text) && /nunca las calcules/.test(text));
ok('el prompt prohíbe inventar cierres', /No digas que el negocio está cerrado un día, una semana o hasta una fecha/.test(text));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
