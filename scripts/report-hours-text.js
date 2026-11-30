#!/usr/bin/env node
'use strict';
// Lista los negocios cuyo horario NO está en el formato del panel (JSON por día).
// Solo lee. Uso: node scripts/report-hours-text.js [ruta/a/daxos.db]
// (por defecto $DB_DIR/daxos.db o ./data/daxos.db). Dice cuáles se convertirían solos
// (migración 038) y cuáles hay que revisar a mano.
const path = require('path');
const Database = require('better-sqlite3');
const hours = require('../src/hours');

const file = process.argv[2] || path.join(process.env.DB_DIR || path.join(__dirname, '..', 'data'), 'daxos.db');
const db = new Database(file, { readonly: true, fileMustExist: true });
const rows = db.prepare("SELECT id, name, business_hours FROM businesses WHERE business_hours IS NOT NULL AND TRIM(business_hours) != ''").all();
let ok = 0; const convertible = [], review = [];
for (const r of rows) {
  if (hours.isValidHoursJSON(r.business_hours)) { ok++; continue; }
  const p = hours.parseHoursText(r.business_hours);
  (p.ok ? convertible : review).push({ ...r, to: p.ok ? hours.describeHours(p.value) : p.reason });
}
console.log(`Base: ${file}`);
console.log(`Horarios en formato correcto: ${ok}`);
console.log(`Texto que se convierte solo (${convertible.length}):`);
for (const r of convertible) console.log(`  id=${r.id}  ${r.name}  «${r.business_hours}» → ${r.to}`);
console.log(`Para revisar a mano (${review.length}):`);
for (const r of review) console.log(`  id=${r.id}  ${r.name}  «${r.business_hours}»  (${r.to})`);
db.close();
