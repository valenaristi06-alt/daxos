#!/usr/bin/env node
'use strict';
// Mercado Pago: qué hace un pago aprobado, llegue por webhook o lo encuentre el sondeo.
//  (1) Monto del plan Negocio + email registrado → plan a_medida activado y aviso al admin.
//  (2) Email no registrado / sin email / monto desconocido / referencia que no coincide →
//      NO se activa, queda retenido y el admin recibe el aviso con el motivo.
//  (3) Mismo pago dos veces (webhook + sondeo) → se aplica una sola vez.
//  (4) Suscripción autorizada → un solo aviso al admin.
//  (5) Sondeo: encuentra pagos y suscripciones que el webhook no avisó.
// Sin red: Mercado Pago simulado. Run: node scripts/test-mp-payments.js

process.env.DB_DIR = '/tmp/test-mp-payments';
require('child_process').execSync('rm -rf /tmp/test-mp-payments');
const _log = console.log;
console.log = (...a) => { const s = String(a[0]); if (!s.startsWith('[migration') && !s.startsWith('[upgradePlan')) _log(...a); };

const db = require('../src/db');
const { createMpPayments } = require('../src/mp-payments');

let passed = 0, failed = 0;
function assert(c, l, x = '') { if (c) { _log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 300) : ''}`); failed++; } }

const raw = require('better-sqlite3')('/tmp/test-mp-payments/daxos.db');
function seedBusiness(email, name, plan = 'arranque') {
  const b = raw.prepare("INSERT INTO businesses (name, whatsapp_number, plan) VALUES (?, ?, ?)").run(name, `+598${Math.floor(Math.random() * 1e8)}`, plan);
  raw.prepare("INSERT INTO users (business_id, email, password_hash) VALUES (?, ?, 'x')").run(b.lastInsertRowid, email);
  return b.lastInsertRowid;
}
const bizRow = (id) => raw.prepare('SELECT plan, plan_paid_at, plan_expires_at, subscription_status FROM businesses WHERE id = ?').get(id);

function make({ remote = {} } = {}) {
  const alerts = [];
  const calls = [];
  const mp = createMpPayments({
    getUserByEmail: db.getUserByEmail, getBusinessById: db.getBusinessById, upgradePlan: db.upgradePlan,
    savePayment: db.savePayment, savePendingPayment: db.savePendingPayment, isPaymentKnown: db.isPaymentKnown,
    getRuntimeConfig: db.getRuntimeConfig, setRuntimeConfig: db.setRuntimeConfig,
    logError: () => {}, notifyAdmin: async (event, data) => { alerts.push({ event, data }); },
    token: () => 'TEST',
    fetch: async (url) => {
      calls.push(url);
      const key = Object.keys(remote).find((k) => url.includes(k));
      if (!key) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => remote[key] };
    },
  });
  return { mp, alerts, calls };
}
const pay = (o) => ({ id: 1000, status: 'approved', transaction_amount: 12990, currency_id: 'UYU', date_approved: '2026-12-03T12:00:00.000-03:00', external_reference: 'negocio', payer: { email: 'dueno@colbet.test' }, ...o });

(async () => {
  const bizId = seedBusiness('dueno@colbet.test', 'COLBET');

  _log('\n(1) Pago del plan Negocio con el email registrado');
  {
    const { mp, alerts } = make();
    const r = await mp.processPayment(pay({ id: 1001 }), 'webhook');
    const b = bizRow(bizId);
    assert(r.outcome === 'upgraded' && r.plan === 'a_medida', '$12.990 se reconoce como plan Negocio (a_medida)', JSON.stringify(r));
    assert(b.plan === 'a_medida' && !!b.plan_paid_at && !!b.plan_expires_at && b.subscription_status === 'active', 'el negocio queda en a_medida, pago y activo', JSON.stringify(b));
    assert(alerts.length === 1 && alerts[0].event === 'mp_payment_ok' && alerts[0].data.negocio === 'COLBET' && alerts[0].data.plan === 'Negocio', 'el admin recibe "pago recibido y plan activado"', JSON.stringify(alerts));
    assert(db.isPaymentKnown('1001') && db.isPaymentProcessed('1001'), 'el pago queda registrado');
  }

  _log('\n(2) Pagos que NO se pueden activar solos');
  {
    const other = seedBusiness('otro@negocio.test', 'Otro');
    const cases = [
      ['email que no está registrado', pay({ id: 2001, payer: { email: 'tarjeta.de.otro@mail.test' } }), 'pending_no_business_for_email'],
      ['pago sin email del pagador', pay({ id: 2002, payer: {} }), 'pending_no_payer_email'],
      ['monto que no es de ningún plan', pay({ id: 2003, transaction_amount: 9990, payer: { email: 'otro@negocio.test' } }), 'pending_unknown_amount'],
      ['monto y referencia que no coinciden', pay({ id: 2004, external_reference: 'arranque', payer: { email: 'otro@negocio.test' } }), 'pending_amount_ref_mismatch'],
    ];
    for (const [label, p, expected] of cases) {
      const { mp, alerts } = make();
      const r = await mp.processPayment(p, 'webhook');
      assert(r.outcome === expected, `${label} → retenido (${expected})`, r.outcome);
      assert(alerts.length === 1 && alerts[0].event === 'mp_payment_manual_review' && /NO se activó/.test(alerts[0].data.que_hacer), `${label} → el admin recibe el aviso para activarlo a mano`, JSON.stringify(alerts));
      assert(db.isPaymentKnown(String(p.id)) && !db.isPaymentProcessed(String(p.id)), `${label} → queda en pagos pendientes`);
    }
    assert(bizRow(other).plan === 'arranque', 'ningún negocio cambia de plan por un pago retenido');
    const { mp, alerts } = make();
    const r = await mp.processPayment(pay({ id: 2005, status: 'pending' }), 'webhook');
    assert(r.outcome === 'ignored' && alerts.length === 0 && !db.isPaymentKnown('2005'), 'un pago no aprobado no hace nada');
  }

  _log('\n(3) Sin email en el pago: se busca en la suscripción');
  {
    const id3 = seedBusiness('sub@negocio.test', 'ConSub');
    const { mp, alerts } = make({ remote: { '/preapproval/SUB1': { id: 'SUB1', payer_email: 'Sub@Negocio.test' } } });
    const r = await mp.processPayment(pay({ id: 3001, transaction_amount: 5990, external_reference: 'crecimiento', payer: { email: null }, metadata: { preapproval_id: 'SUB1' } }), 'webhook');
    assert(r.outcome === 'upgraded' && bizRow(id3).plan === 'crecimiento', 'toma el email de la suscripción y activa el plan', JSON.stringify(r));
    assert(alerts[0]?.event === 'mp_payment_ok', 'y avisa al admin');
  }

  _log('\n(4) El mismo pago dos veces');
  {
    const { mp, alerts } = make();
    const r = await mp.processPayment(pay({ id: 1001 }), 'poll');
    assert(r.outcome === 'duplicate' && alerts.length === 0, 'ya aplicado → no se repite ni se avisa de nuevo');
    const r2 = await mp.processPayment(pay({ id: 2001, payer: { email: 'tarjeta.de.otro@mail.test' } }), 'poll');
    assert(r2.outcome === 'duplicate' && alerts.length === 0, 'ya retenido → no se vuelve a avisar en cada sondeo');
  }

  _log('\n(5) Suscripción autorizada');
  {
    const { mp, alerts } = make();
    const sub = { id: 'PRE1', status: 'authorized', reason: 'Plan Negocio - Daxos', payer_email: 'dueno@colbet.test', auto_recurring: { transaction_amount: 12990, currency_id: 'UYU' } };
    const r = await mp.noteSubscription(sub, 'webhook');
    assert(r.outcome === 'notified' && alerts.length === 1 && alerts[0].event === 'mp_subscription_authorized' && alerts[0].data.negocio === 'COLBET', 'aviso al admin con el negocio que coincide', JSON.stringify(alerts));
    const r2 = await mp.noteSubscription(sub, 'poll');
    assert(r2.outcome === 'duplicate' && alerts.length === 1, 'una sola vez por suscripción');
    const r3 = await mp.noteSubscription({ id: 'PRE2', status: 'authorized', reason: 'Plan Negocio - Daxos', payer_email: '', auto_recurring: { transaction_amount: 12990 } }, 'poll');
    assert(r3.outcome === 'notified' && alerts[1].data.negocio === 'ninguno con ese email' && /a mano/.test(alerts[1].data.que_hacer), 'sin email que coincida → avisa que va a haber que activarlo a mano');
    const r4 = await mp.noteSubscription({ id: 'PRE3', status: 'pending' }, 'poll');
    assert(r4.outcome === 'ignored' && alerts.length === 2, 'una suscripción no autorizada no avisa');
  }

  _log('\n(6) Sondeo de respaldo');
  {
    const id6 = seedBusiness('poll@negocio.test', 'PorSondeo');
    const { mp, alerts, calls } = make({ remote: {
      '/v1/payments/search': { results: [pay({ id: 1001 }), pay({ id: 6001, payer: { email: 'poll@negocio.test' } })] },
      '/preapproval/search': { results: [{ id: 'PRE1', status: 'authorized' }, { id: 'PRE9', status: 'authorized', reason: 'Plan Negocio - Daxos', payer_email: 'poll@negocio.test', auto_recurring: { transaction_amount: 12990, currency_id: 'UYU' } }] },
    } });
    const out = await mp.reconcile();
    assert(out.payments.length === 1 && out.payments[0].id === '6001' && out.payments[0].outcome === 'upgraded' && bizRow(id6).plan === 'a_medida', 'activa el pago que el webhook no avisó y saltea el ya aplicado', JSON.stringify(out.payments));
    assert(out.subscriptions.length === 1 && out.subscriptions[0].id === 'PRE9', 'avisa solo la suscripción nueva', JSON.stringify(out.subscriptions));
    assert(alerts.map((a) => a.event).join() === 'mp_payment_ok,mp_subscription_authorized', 'el admin recibe los dos avisos', alerts.map((a) => a.event).join());
    assert(calls.some((u) => u.includes('status=approved') && u.includes('NOW-3DAYS')), 'pide solo pagos aprobados de los últimos días');
    const again = await mp.reconcile();
    assert(again.payments.length === 0 && again.subscriptions.length === 0 && alerts.length === 2, 'la segunda pasada no repite nada');
    const { mp: noTok } = make(); 
    const skipped = await createMpPayments({ ...{}, getUserByEmail: db.getUserByEmail, getBusinessById: db.getBusinessById, upgradePlan: db.upgradePlan, savePayment: db.savePayment, savePendingPayment: db.savePendingPayment, isPaymentKnown: db.isPaymentKnown, getRuntimeConfig: db.getRuntimeConfig, setRuntimeConfig: db.setRuntimeConfig, logError: () => {}, notifyAdmin: async () => {}, token: () => '' }).reconcile();
    assert(skipped.skipped === 'no_token' && !!noTok, 'sin token configurado no hace nada');
  }

  _log('\n(7) El webhook usa el mismo camino');
  {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const hook = src.slice(src.indexOf("app.post('/webhook/mercadopago'"), src.indexOf('// ─── Demo generator'));
    assert(/mpPayments\.processPayment\(payment, 'webhook'\)/.test(hook) && /mpPayments\.noteSubscription\(sub, 'webhook'\)/.test(hook), 'el webhook pasa por processPayment y noteSubscription');
    assert(/createHmac\('sha256', webhookSecret\)/.test(hook) && /timingSafeEqual/.test(hook), 'la firma del webhook se sigue validando');
    assert(/mpPayments\.reconcile\(\)/.test(src), 'el sondeo de respaldo está programado');
  }

  _log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
