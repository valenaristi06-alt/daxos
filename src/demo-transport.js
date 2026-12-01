'use strict';

// Canal "demo": el transporte que usa la demo pública en lugar de Meta/Kapso/Baileys.
// El motor (processIncomingMessage) no sabe que es una demo: recibe credenciales con
// provider 'demo' y manda como siempre. Este módulo captura lo que el motor intenta
// enviar (respuestas al cliente y avisos al dueño) para mostrarlo en la página, y
// captura los mails para que no salga ninguno. Nada de esto toca a Meta, Kapso,
// Baileys ni Resend. Fuera de una demo en curso (sin contexto) no hace nada.

const { AsyncLocalStorage } = require('async_hooks');

const _ctx = new AsyncLocalStorage();

// Corre fn dentro de un contexto de captura. Devuelve { result, messages, emails }.
// Los avisos que el motor dispara sin esperar (fire-and-forget) heredan el contexto,
// así que también quedan capturados; `settleMs` les da tiempo a terminar.
//
// GARANTÍA para los negocios normales: el canal demo y la captura de mails SOLO existen
// dentro de este contexto, y este contexto SOLO se abre para un negocio marcado is_demo.
// Fuera de acá, unas credenciales con provider 'demo' no son canal demo (siguen el camino
// de siempre) y ningún mail se captura. Ver scripts/test-demo-aislamiento.js.
async function runCaptured(business, fn, { settleMs = 150 } = {}) {
  if (!business || Number(business.is_demo) !== 1) throw new Error('demo-transport: el negocio no es demo');
  const store = { businessId: business.id, messages: [], emails: [] };
  const result = await _ctx.run(store, fn);
  if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
  return { result, messages: store.messages, emails: store.emails };
}

function isDemoCreds(creds) {
  return !!creds && creds.provider === 'demo' && !!_ctx.getStore();
}

// Envío por el canal demo: se guarda en el contexto; nunca sale a la red.
function deliver(to, text) {
  const store = _ctx.getStore();
  if (store) store.messages.push({ to: String(to), text: String(text == null ? '' : text) });
  return { provider: 'demo', to };
}

// Dentro de una demo, los mails se capturan en vez de enviarse.
function captureEmail(fetchOptions) {
  const store = _ctx.getStore();
  if (!store) return null;
  let subject = '';
  try { subject = JSON.parse(fetchOptions && fetchOptions.body).subject || ''; } catch (_) {}
  store.emails.push({ subject });
  return { ok: true, status: 200, text: async () => '', json: async () => ({ id: 'demo' }) };
}

module.exports = { runCaptured, isDemoCreds, deliver, captureEmail };
