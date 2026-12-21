'use strict';
// Mercado Pago: one place decides what an approved payment does, whether it arrives by webhook
// or is found by the reconciliation poll (the safety net if a webhook never arrives).
//
// Every outcome tells the admin right away: plan activated, or payment held with the reason
// (unknown amount, amount/reference mismatch, payer email not registered, no payer email).

const MP_AMOUNT_TO_PLAN = { 2990: 'arranque', 5990: 'crecimiento', 12990: 'a_medida' };
const MP_REF_TO_PLAN = { arranque: 'arranque', crecimiento: 'crecimiento', negocio: 'a_medida' };
const PLAN_LABEL = { arranque: 'Arranque', crecimiento: 'Crecimiento', a_medida: 'Negocio' };
const MP_API = 'https://api.mercadopago.com';
const SEEN_KEY = 'mp_seen_preapprovals';
const NO_EMAIL = '(sin email)';

function createMpPayments(deps) {
  const {
    getUserByEmail, getBusinessById, upgradePlan, savePayment, savePendingPayment,
    isPaymentKnown, notifyAdmin, logError, getRuntimeConfig, setRuntimeConfig,
  } = deps;
  const fetchFn = deps.fetch || ((...a) => fetch(...a));
  const token = deps.token || (() => process.env.MERCADOPAGO_ACCESS_TOKEN);
  const log = (ctx, message) => { try { logError(ctx, { message, stack: '' }); } catch (_) {} };
  const tell = (event, data) => { try { return Promise.resolve(notifyAdmin(event, data)).catch(() => {}); } catch (_) { return Promise.resolve(); } };

  async function api(pathAndQuery) {
    const res = await fetchFn(`${MP_API}${pathAndQuery}`, { headers: { Authorization: `Bearer ${token()}` } });
    if (!res.ok) throw new Error(`MP ${res.status} ${pathAndQuery.split('?')[0]}`);
    return res.json();
  }

  const cleanEmail = (e) => (typeof e === 'string' && e.includes('@') ? e.toLowerCase().trim() : null);

  // A subscription payment can come without the payer email: ask the subscription itself.
  async function resolvePayerEmail(payment) {
    const direct = cleanEmail(payment?.payer?.email);
    if (direct) return direct;
    const subId = payment?.metadata?.preapproval_id
      || payment?.point_of_interaction?.transaction_data?.subscription_id
      || null;
    if (!subId) return null;
    try { return cleanEmail((await api(`/preapproval/${encodeURIComponent(subId)}`)).payer_email); } catch (_) { return null; }
  }

  // payment: the object returned by GET /v1/payments/{id}. source: 'webhook' | 'poll'.
  async function processPayment(payment, source = 'webhook') {
    const id = String(payment?.id ?? '');
    if (!id) return { outcome: 'ignored' };
    if (payment.status !== 'approved') return { outcome: 'ignored' };
    if (isPaymentKnown(id)) return { outcome: 'duplicate' };

    const amount = payment.transaction_amount;
    const currency = payment.currency_id;
    const paidAt = payment.date_approved || payment.date_created || new Date().toISOString();
    const expiresAt = new Date(new Date(paidAt).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const rawRef = String(payment.external_reference || '').toLowerCase().trim();
    const rawJson = JSON.stringify(payment);
    const payerEmail = await resolvePayerEmail(payment);

    const planByAmount = MP_AMOUNT_TO_PLAN[Math.round(amount)];
    const planByRef = rawRef ? MP_REF_TO_PLAN[rawRef] : undefined;
    const mismatch = planByRef !== undefined && planByRef !== planByAmount;

    const hold = async (reason) => {
      savePendingPayment({ mpPaymentId: id, payerEmail: payerEmail || NO_EMAIL, amount, currency, paidAt, rawJson });
      log('mp-payment-pending', `payment=${id} source=${source} reason=${reason} amount=${amount} planByAmount=${planByAmount ?? 'none'} planByRef=${planByRef ?? 'none'} ref=${rawRef || 'empty'}`);
      await tell('mp_payment_manual_review', {
        motivo: reason, payment_id: id, email_del_pagador: payerEmail || NO_EMAIL,
        monto: `${amount} ${currency}`, plan_por_monto: PLAN_LABEL[planByAmount] ?? 'desconocido',
        referencia: rawRef || '(vacía)', origen: source,
        que_hacer: 'El plan NO se activó. Activarlo a mano para el negocio que corresponda.',
      });
      return { outcome: `pending_${reason}`, plan: planByAmount || null };
    };

    if (!planByAmount) return hold('unknown_amount');
    if (mismatch) return hold('amount_ref_mismatch');
    if (!payerEmail) return hold('no_payer_email');

    // El mail de la cuenta de Daxos, o uno de los mails de Mercado Pago anotados para el negocio.
    const user = getUserByEmail(payerEmail);
    const businessId = user?.business_id || (deps.getBusinessIdByPayerEmail ? deps.getBusinessIdByPayerEmail(payerEmail) : null);
    if (!businessId) return hold('no_business_for_email');

    upgradePlan(businessId, planByAmount, paidAt, expiresAt);
    savePayment({ businessId, mpPaymentId: id, amount, currency, paidAt, rawJson });
    const business = (() => { try { return getBusinessById(businessId); } catch (_) { return null; } })();
    log('mp-payment-ok', `payment=${id} source=${source} business=${businessId} plan=${planByAmount} amount=${amount}`);
    await tell('mp_payment_ok', {
      negocio: business?.name || `#${businessId}`, plan: PLAN_LABEL[planByAmount], monto: `${amount} ${currency}`,
      payment_id: id, origen: source,
    });
    return { outcome: 'upgraded', businessId, plan: planByAmount };
  }

  function seenSubs() {
    try { const v = JSON.parse(getRuntimeConfig(SEEN_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; }
  }

  // sub: the object returned by GET /preapproval/{id}. Tells the admin once per subscription.
  async function noteSubscription(sub, source = 'webhook') {
    const id = String(sub?.id ?? '');
    if (!id || sub.status !== 'authorized') return { outcome: 'ignored' };
    const seen = seenSubs();
    if (seen.includes(id)) return { outcome: 'duplicate' };
    setRuntimeConfig(SEEN_KEY, JSON.stringify([...seen, id].slice(-500)));
    const payerEmail = cleanEmail(sub.payer_email);
    const user = payerEmail ? getUserByEmail(payerEmail) : null;
    const business = user?.business_id ? (() => { try { return getBusinessById(user.business_id); } catch (_) { return null; } })() : null;
    const amount = sub.auto_recurring?.transaction_amount;
    log('mp-subscription', `preapproval=${id} source=${source} amount=${amount ?? '?'} matched_business=${business?.id ?? 'none'}`);
    await tell('mp_subscription_authorized', {
      suscripcion: sub.reason || '(sin nombre)', monto: `${amount ?? '?'} ${sub.auto_recurring?.currency_id ?? ''}`.trim(),
      email_del_pagador: payerEmail || NO_EMAIL,
      negocio: business ? business.name : 'ninguno con ese email',
      preapproval_id: id, origen: source,
      que_hacer: business
        ? 'El plan se activa solo cuando Mercado Pago cobra el primer pago. Si en 1 hora no llega el aviso de pago, activarlo a mano.'
        : 'El email no coincide con ningún negocio: cuando llegue el pago va a quedar retenido. Activarlo a mano.',
    });
    return { outcome: 'notified', businessId: business?.id ?? null };
  }

  // Safety net: look at Mercado Pago directly. Finds approved payments and new subscriptions
  // whose webhook never arrived (or was rejected) and runs them through the same steps.
  async function reconcile({ days = 3 } = {}) {
    if (!token()) return { skipped: 'no_token' };
    const out = { payments: [], subscriptions: [] };
    const q = new URLSearchParams({
      sort: 'date_created', criteria: 'desc', range: 'date_created',
      begin_date: `NOW-${days}DAYS`, end_date: 'NOW', status: 'approved', limit: '50',
    });
    const pays = await api(`/v1/payments/search?${q}`);
    for (const p of pays.results || []) {
      if (isPaymentKnown(String(p.id))) continue;
      try { out.payments.push({ id: String(p.id), ...(await processPayment(p, 'poll')) }); }
      catch (e) { log('mp-reconcile', `payment=${p.id} error=${e.message}`); }
    }
    const subs = await api('/preapproval/search?status=authorized&limit=50');
    const seen = seenSubs();
    for (const s of subs.results || []) {
      if (seen.includes(String(s.id))) continue;
      try { out.subscriptions.push({ id: String(s.id), ...(await noteSubscription(s, 'poll')) }); }
      catch (e) { log('mp-reconcile', `preapproval=${s.id} error=${e.message}`); }
    }
    return out;
  }

  return { processPayment, noteSubscription, reconcile, api };
}

module.exports = { createMpPayments, MP_AMOUNT_TO_PLAN, MP_REF_TO_PLAN, PLAN_LABEL };
