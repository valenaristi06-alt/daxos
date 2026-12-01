#!/usr/bin/env node
'use strict';
// Crea (o actualiza) el negocio demo "Tecnoventas" para la demo pública (la marca de demo
// va en la base: is_demo; el nombre es el del negocio, a secas).
// Idempotente: correrlo de nuevo actualiza los datos y conserva el mismo link y el mismo
// vencimiento. Con --renovar corre el vencimiento a 21 días desde hoy.
//
// Uso:  node scripts/seed-demo-tecnoventas.js [--renovar]
// (usa la base de $DB_DIR, igual que el servidor)
//
// Qué deja armado:
//  - Negocio marcado como demo (is_demo), sin WhatsApp conectado, cuenta de cortesía:
//    no entra en mails de prueba, cobros, crons de conexión ni métricas de clientes.
//  - Datos cargados en los MISMOS campos del panel (nombre, qué hacés, precios, reglas para el asistente), con la
//    misma función que usa "Guardar todo" (upsertBusiness). Sin sitio web: no se lee
//    nada de afuera, solo lo que está en scripts/demo/tecnoventas-data.js.
//  - Un dueño de mentira (mail .invalid, no recibe nada) para que el motor arme los
//    avisos al dueño igual que con un cliente real.

const crypto = require('crypto');
const db = require('../src/db');
const data = require('./demo/tecnoventas-data');

const OWNER_EMAIL = 'tecnoventas@demo.invalid';
const OWNER_PHONE = '59890000000';
const DAYS = 21;

function main() {
  const renew = process.argv.includes('--renovar');
  let user = db.getUserByEmail(OWNER_EMAIL);
  if (!user) {
    // Contraseña imposible de usar: nadie entra al panel con esta cuenta.
    user = db.createUser(OWNER_EMAIL, '!demo-' + crypto.randomBytes(24).toString('hex'));
  }
  db.setUserPhone(user.id, OWNER_PHONE);

  const existing = user.business_id ? db.getBusinessById(user.business_id) : null;
  const biz = db.upsertBusiness({
    ...(existing || {}),
    id: existing ? existing.id : undefined,
    name: data.NAME,
    business_context: data.BUSINESS_CONTEXT,
    pricing_info: data.PRICING_INFO,
    owner_rules: data.OWNER_RULES,
    website_url: null,
    response_mode: 'texto',
  });
  if (!existing) db.setUserBusiness(user.id, biz.id);
  db.setPlanCortesia(biz.id, 1);
  // Controles extra de respuesta, SOLO en este negocio: catálogo estructurado (verificador
  // de productos + resumen calculado) y control de afirmaciones no cargadas.
  // DEMO_GUARDS=off|catalogo|todo (por defecto: todo) — para medir cada parte por separado.
  const guards = process.env.DEMO_GUARDS || 'todo';
  db.setReplyGuards(biz.id, { catalogRows: data.CATALOG_ROWS, catalogGuard: guards !== 'off', claimsCheck: guards === 'todo' });

  const slug = (existing && existing.demo_slug) || crypto.randomBytes(18).toString('base64url');
  const expiresAt = (existing && existing.demo_expires_at && !renew)
    ? existing.demo_expires_at
    : new Date(Date.now() + DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.setDemoConfig(biz.id, { slug, expiresAt });

  console.log(`Negocio demo listo: id=${biz.id} "${data.NAME}"`);
  console.log(`Link: /demo/${slug}`);
  console.log(`Vence: ${expiresAt}`);
  console.log(`Controles extra: ${guards}`);
  console.log(`Conversaciones (admin): /admin/demo/${slug}`);
  if (db.closeDb) db.closeDb();
}

main();
