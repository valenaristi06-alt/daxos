#!/usr/bin/env node
'use strict';
// Busca mensajes que el asistente le mandó AL CLIENTE pero estaban dirigidos al equipo
// ("Te aviso que un cliente quiere…", "el cliente pregunta…"). Solo lee: no cambia nada.
// Usa las mismas reglas que el freno de salida (src/outbound-guard.js).
//
// Uso (en la consola de Railway, parado en la carpeta de la app):
//   /mise/shims/node scripts/buscar-avisos-al-cliente.js            → últimos 30 días
//   /mise/shims/node scripts/buscar-avisos-al-cliente.js 90         → últimos 90 días
// Local:  node scripts/buscar-avisos-al-cliente.js [días] [ruta/a/daxos.db]
// Los teléfonos salen tapados (solo los últimos 4 dígitos).

const path = require('path');
const Database = require('better-sqlite3');
const guard = require('../src/outbound-guard');

const days = parseInt(process.argv[2], 10) || 30;
const file = process.argv[3] || path.join(process.env.DB_DIR || path.join(__dirname, '..', 'data'), 'daxos.db');
const db = new Database(file, { readonly: true, fileMustExist: true });

const rows = db.prepare(`
  SELECT m.id, m.content, m.created_at, c.id AS conv_id, c.customer_id, b.id AS biz_id, b.name AS biz_name
  FROM messages m
  JOIN conversations c ON c.id = m.conversation_id
  JOIN businesses b ON b.id = c.business_id
  WHERE m.role = 'assistant' AND m.created_at >= datetime('now', ?)
  ORDER BY m.id
`).all(`-${days} days`);

const mask = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 4 ? `****${d.slice(-4)}` : '****'; };
const hits = [];
for (const r of rows) {
  const res = guard.checkSplit(r.content);
  if (res.blocked.length) hits.push({ ...r, rules: [...new Set(res.blocked.map((b) => b.rule))], first: res.blocked[0].text });
}

console.log(`Base: ${file}`);
console.log(`Mensajes del asistente revisados (últimos ${days} días): ${rows.length}`);
console.log(`Mensajes al cliente que eran para el equipo: ${hits.length}`);
const byBiz = new Map();
for (const h of hits) {
  if (!byBiz.has(h.biz_id)) byBiz.set(h.biz_id, { name: h.biz_name, msgs: 0, convs: new Set() });
  const b = byBiz.get(h.biz_id); b.msgs++; b.convs.add(h.conv_id);
}
console.log('');
console.log('Por negocio:');
if (!byBiz.size) console.log('  (ninguno)');
for (const [id, b] of byBiz) console.log(`  negocio ${id} — ${b.name}: ${b.msgs} mensaje(s) en ${b.convs.size} conversación(es)`);
console.log('');
console.log('Detalle:');
for (const h of hits) {
  console.log(`  ${h.created_at} · negocio ${h.biz_id} · conversación ${h.conv_id} · cliente ${mask(h.customer_id)} · regla ${h.rules.join(',')}`);
  console.log(`      «${h.first.replace(/\s+/g, ' ').slice(0, 110)}${h.first.length > 110 ? '…' : ''}»`);
}
console.log('');
console.log('Nota: también aparecen acá los mensajes que el dueño escribió desde su celular (se guardan como del asistente).');
db.close();
