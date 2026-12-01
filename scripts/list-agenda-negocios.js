#!/usr/bin/env node
'use strict';
// Lista (solo lectura) los negocios que YA tienen la agenda activada y cómo quedó su opción
// "Confirmar turnos automáticamente", si sus servicios tienen duración cargada y el máximo de
// turnos simultáneos que tuvieron en los últimos 60 días. No muestra datos de clientes. A los que ya la tenían antes de que existiera la opción
// no se les prende nada: siguen con el flujo anterior hasta que alguien elija.
//
// Uso:  node scripts/list-agenda-negocios.js        (usa la base de $DB_DIR, igual que el servidor)
//       En Railway:  cd /app && DB_DIR="${DB_DIR:-/app/data}" /mise/shims/node scripts/list-agenda-negocios.js

const path = require('path');
const Database = require('better-sqlite3');

const file = path.join(process.env.DB_DIR || path.join(__dirname, '..', 'data'), 'daxos.db');
const db = new Database(file, { readonly: true, fileMustExist: true });
const cols = db.prepare('PRAGMA table_info(businesses)').all().map((c) => c.name);
const has = (c) => cols.includes(c);
const now = new Date().toISOString();

const rows = db.prepare(`
  SELECT b.id, b.name, b.plan, b.booking_enabled, b.agenda_enabled,
         ${has('is_demo') ? 'b.is_demo' : '0'} AS is_demo,
         ${has('agenda_auto_confirm') ? 'b.agenda_auto_confirm' : 'NULL'} AS auto_confirm,
         ${has('agenda_legacy') ? 'b.agenda_legacy' : 'b.agenda_enabled'} AS legacy,
         ${has('agenda_capacity') ? 'b.agenda_capacity' : '1'} AS capacity,
         (SELECT COUNT(*) FROM agenda_services s WHERE s.business_id = b.id AND s.active = 1) AS servicios,
         (SELECT COUNT(*) FROM agenda_appointments a WHERE a.business_id = b.id AND a.status = 'confirmed' AND a.starts_at > ?) AS turnos_proximos,
         (SELECT COUNT(*) FROM agenda_appointments a WHERE a.business_id = b.id) AS turnos_total
  FROM businesses b
  WHERE b.agenda_enabled = 1 OR b.booking_enabled = 1
  ORDER BY b.agenda_enabled DESC, b.id
`).all(now);

// Maximum number of appointments that overlapped at the same moment over the last 60 days
// (confirmed ones, plus the ones cancelled later — they did take the place at the time).
// Only times are read: no names, no phones.
const since = new Date(Date.now() - 60 * 86400000).toISOString();
const aptStmt = db.prepare(`SELECT starts_at, ends_at FROM agenda_appointments
  WHERE business_id = ? AND starts_at >= ? AND (status = 'confirmed' OR (status = 'cancelled' AND cancel_reason IS NOT 'rescheduled'))`);
function maxSimultaneous(bizId) {
  const ev = [];
  for (const a of aptStmt.all(bizId, since)) { ev.push([a.starts_at, 1]); ev.push([a.ends_at, -1]); }
  ev.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1])); // an end before a start at the same moment
  let cur = 0, max = 0;
  for (const [, d] of ev) { cur += d; if (cur > max) max = cur; }
  return max;
}
const confirmedOnlyStmt = db.prepare(`SELECT starts_at, ends_at FROM agenda_appointments
  WHERE business_id = ? AND starts_at >= ? AND status = 'confirmed'`);
function maxSimultaneousConfirmed(bizId) {
  const ev = [];
  for (const a of confirmedOnlyStmt.all(bizId, since)) { ev.push([a.starts_at, 1]); ev.push([a.ends_at, -1]); }
  ev.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]));
  let cur = 0, max = 0;
  for (const [, d] of ev) { cur += d; if (cur > max) max = cur; }
  return max;
}
const svcStmt = db.prepare('SELECT name, duration_min FROM agenda_services WHERE business_id = ? AND active = 1 ORDER BY sort_order, id');

const estado = (r) => (r.auto_confirm === 1 ? 'PRENDIDA (confirma solo, modo nuevo)'
  : r.auto_confirm === 0 ? 'APAGADA (deja el pedido pendiente, confirma el dueño)'
  : r.legacy ? 'SIN ELEGIR — sigue con el flujo anterior, sin cambios'
  : 'SIN ELEGIR — deja el pedido pendiente');

const conAgenda = rows.filter((r) => r.agenda_enabled);
console.log(`Negocios con la AGENDA activada: ${conAgenda.length}`);
for (const r of conAgenda) {
  console.log(`  id=${r.id}  ${JSON.stringify(r.name)}${r.is_demo ? ' (demo)' : ''}  plan=${r.plan}  servicios=${r.servicios}  turnos próximos=${r.turnos_proximos}  turnos en total=${r.turnos_total}  turnos a la vez=${r.capacity}`);
  console.log(`      Confirmar turnos automáticamente: ${estado(r)}`);
  const svcs = svcStmt.all(r.id);
  const sinDuracion = svcs.filter((x) => !(Number(x.duration_min) > 0));
  console.log(`      Servicios con duración cargada: ${svcs.length ? (sinDuracion.length ? `NO — ${sinDuracion.length} de ${svcs.length} sin duración` : 'sí') : 'NO — no tiene servicios'}${svcs.length ? ` (${svcs.map((x) => `${x.name} ${x.duration_min || '?'} min`).join(', ')})` : ''}`);
  const maxAll = maxSimultaneous(r.id), maxConf = maxSimultaneousConfirmed(r.id);
  console.log(`      Máximo de turnos a la vez en los últimos 60 días: ${maxConf} confirmados${maxAll !== maxConf ? ` (${maxAll} contando los que después se cancelaron)` : ''}${maxConf > r.capacity ? `  ⚠ más que "turnos a la vez" (${r.capacity}): conviene subirlo antes de prender la opción` : ''}`);
}
const soloPedidos = rows.filter((r) => !r.agenda_enabled && r.booking_enabled);
console.log(`\nNegocios SIN agenda pero con "pedidos de turno por WhatsApp" (Nivel 1, confirma el dueño): ${soloPedidos.length}`);
for (const r of soloPedidos) console.log(`  id=${r.id}  ${JSON.stringify(r.name)}  plan=${r.plan}`);
console.log('\nPara prenderle la opción a uno: desde su Configuración, o');
console.log('  node -e "require(\'./src/db\').setAgendaAutoConfirm(ID, true)"');
db.close();
