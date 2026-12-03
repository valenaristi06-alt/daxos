#!/usr/bin/env node
'use strict';
// Vigilancia de un negocio (src/watch.js) + derivar sin prometer plazos (src/reply-guards.js).
//  (1) WhatsApp desconectado → aviso al admin (al momento si pide QR; a la 2ª pasada si no),
//      recordatorio cada 6 h, aviso al volver. Negocio no vigilado o vencido → nada.
//  (2) Respuestas de la última hora: una con un dato que no está cargado o una afirmación sin
//      respaldo → aviso sin datos del cliente; todo bien → sin aviso; no se revisa dos veces.
//  (3) Mensajes sin responder → aviso; contactos excluidos y bot pausado no cuentan.
//  (4) softenDeferralPromises: saca "ahora / en breve / enseguida" solo de las derivaciones.
//  (5) Una derivación en cualquier orden no es una afirmación sin respaldo; no se repite.
// Run: node scripts/test-watch.js

process.env.DB_DIR = '/tmp/test-watch';
require('child_process').execSync('rm -rf /tmp/test-watch');
const _log = console.log;
console.log = (...a) => { if (!String(a[0]).startsWith('[migration')) _log(...a); };

const db = require('../src/db');
const { createWatch } = require('../src/watch');
const guards = require('../src/reply-guards');

let passed = 0, failed = 0;
function assert(c, l, x = '') { if (c) { _log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 300) : ''}`); failed++; } }

const raw = require('better-sqlite3')('/tmp/test-watch/daxos.db');
raw.pragma('foreign_keys = OFF');
const bizId = raw.prepare("INSERT INTO businesses (name, whatsapp_number, plan, pricing_info) VALUES ('Vigilado', '+59800000001', 'a_medida', 'Carga mínima $500. Retiro mínimo $1.000.')").run().lastInsertRowid;
const otherId = raw.prepare("INSERT INTO businesses (name, whatsapp_number, plan) VALUES ('Otro', '+59800000002', 'arranque')").run().lastInsertRowid;
let convSeq = 0;
function conv(business, phone = `5989${String(++convSeq).padStart(7, '0')}`) {
  return raw.prepare('INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)').run(business, phone).lastInsertRowid;
}
function msg(c, role, content, minutesAgo = 5) {
  return raw.prepare("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, datetime('now', ?))").run(c, role, content, `-${minutesAgo} minutes`).lastInsertRowid;
}

function make({ state = { connected: true, state: 'CONNECTED', needsQr: false }, claims = async () => [], clock = { t: Date.now() } } = {}) {
  const alerts = [];
  const box = { state };
  const w = createWatch({
    getBusinessById: db.getBusinessById, getRuntimeConfig: db.getRuntimeConfig, setRuntimeConfig: db.setRuntimeConfig,
    logError: () => {}, notifyAdmin: async (event, data) => { alerts.push({ event, data }); },
    getRepliesForAudit: db.getRepliesForAudit, getMessagesBefore: db.getMessagesBefore,
    getUnansweredConversations: db.getUnansweredConversations, isPhoneExcluded: db.isPhoneExcluded,
    connectionState: () => box.state, claimsJudge: claims, now: () => clock.t,
  });
  return { w, alerts, box, clock };
}
const watchList = (v) => db.setRuntimeConfig('watch_businesses', JSON.stringify(v));

(async () => {
  _log('\n(1) Conexión de WhatsApp');
  {
    watchList([]);
    const a = make({ state: { connected: false, state: 'QR', needsQr: true } });
    await a.w.checkConnections();
    assert(a.alerts.length === 0, 'sin negocios vigilados no avisa nada');
    watchList([{ id: bizId, until: '2020-01-01' }]);
    await a.w.checkConnections();
    assert(a.alerts.length === 0, 'vigilancia vencida no avisa nada');

    watchList([{ id: bizId, until: '2999-01-01' }]);
    const b = make({ state: { connected: false, state: 'QR', needsQr: true } });
    await b.w.checkConnections();
    assert(b.alerts.length === 1 && b.alerts[0].event === 'watch_wa_down' && b.alerts[0].data.negocio === 'Vigilado' && /QR/.test(b.alerts[0].data.que_hacer), 'pide QR → aviso al momento con qué hacer', JSON.stringify(b.alerts));
    await b.w.checkConnections();
    assert(b.alerts.length === 1, 'sigue caído → no repite el aviso enseguida');
    b.clock.t += 6 * 3600 * 1000 + 1000;
    await b.w.checkConnections();
    assert(b.alerts.length === 2 && b.alerts[1].event === 'watch_wa_down', 'a las 6 h sigue caído → recordatorio');
    b.box.state = { connected: true, state: 'CONNECTED', needsQr: false };
    await b.w.checkConnections();
    assert(b.alerts.length === 3 && b.alerts[2].event === 'watch_wa_up', 'vuelve → aviso de que está conectado');
    await b.w.checkConnections();
    assert(b.alerts.length === 3, 'conectado → silencio');

    const c = make({ state: { connected: false, state: 'DISCONNECTED', needsQr: false } });
    await c.w.checkConnections();
    assert(c.alerts.length === 0, 'un corte sin QR en una sola pasada no avisa (se reconecta solo en segundos)');
    await c.w.checkConnections();
    assert(c.alerts.length === 1 && c.alerts[0].event === 'watch_wa_down', 'segunda pasada caído → aviso');
    c.box.state = { connected: true, state: 'CONNECTED', needsQr: false };
    await c.w.checkConnections();
  }

  _log('\n(2) Respuestas de la última hora');
  {
    const c1 = conv(bizId);
    msg(c1, 'user', 'cuánto es la carga mínima?', 30);
    msg(c1, 'assistant', 'la carga mínima es de $500 crack', 29);
    const c2 = conv(bizId);
    msg(c2, 'user', 'cuánto es el bono?', 20);
    msg(c2, 'assistant', 'te damos un bono de $3.000 de bienvenida', 19);
    const c3 = conv(otherId);
    msg(c3, 'user', 'precio?', 20);
    msg(c3, 'assistant', 'sale $99.999', 19);
    const old = conv(bizId);
    msg(old, 'user', 'hola', 300);
    msg(old, 'assistant', 'sale $77.777', 299);

    const a = make();
    const out = await a.w.checkReplies();
    assert(out.length === 1 && out[0].id === bizId && out[0].replies === 2 && out[0].flagged === 1, 'revisa solo el negocio vigilado y solo la última hora', JSON.stringify(out));
    const d = a.alerts[0]?.data || {};
    assert(a.alerts.length === 1 && a.alerts[0].event === 'watch_replies' && /1 de 2 respuestas/.test(d.resumen) && new RegExp(`conversación #${c2}`).test(d.respuesta_1) && /3\.000/.test(d.respuesta_1), 'avisa cuál respuesta y qué dato no está cargado', JSON.stringify(d));
    assert(!JSON.stringify(a.alerts).includes('5989'), 'el aviso no lleva el teléfono del cliente');
    const again = await a.w.checkReplies();
    assert(a.alerts.length === 1 && again[0].replies === 0, 'la misma respuesta no se revisa dos veces');

    const c4 = conv(bizId);
    msg(c4, 'user', 'tienen local?', 10);
    msg(c4, 'assistant', 'no tenemos local físico', 9);
    msg(c4, 'user', 'y el link?', 8);
    msg(c4, 'assistant', 'el equipo te confirma el link', 7);
    const b = make({ claims: async ({ reply }) => (/local físico/.test(reply) ? [{ segment: 'no tenemos local físico', detail: 'x' }] : [{ segment: 'el equipo te confirma el link', detail: 'x' }]) });
    await b.w.checkReplies();
    assert(b.alerts.length === 1 && /1 de 2 respuestas/.test(b.alerts[0].data.resumen) && /afirmación sin respaldo: "no tenemos local físico"/.test(b.alerts[0].data.respuesta_1), 'afirmación sin respaldo → aviso; una derivación al equipo no cuenta', JSON.stringify(b.alerts));

    const c5 = conv(bizId);
    msg(c5, 'user', 'mínimo de retiro?', 4);
    msg(c5, 'assistant', 'el retiro mínimo es de $1.000', 3);
    const ok = make({ claims: async () => { throw new Error('down'); } });
    const r = await ok.w.checkReplies();
    assert(ok.alerts.length === 0 && r[0].replies === 1 && r[0].flagged === 0, 'respuesta respaldada (y revisor caído) → sin aviso');
  }

  _log('\n(3) Mensajes sin responder');
  {
    raw.prepare('DELETE FROM messages').run();
    const u1 = conv(bizId); msg(u1, 'user', 'hola?', 30);
    const u2 = conv(bizId); msg(u2, 'user', 'recién', 3);
    const u3 = conv(bizId); msg(u3, 'user', 'viejo', 200);
    const u4 = conv(bizId); msg(u4, 'user', 'pausada', 30); raw.prepare('UPDATE conversations SET needs_human = 1 WHERE id = ?').run(u4);
    const u5 = conv(bizId, '59899000111'); msg(u5, 'user', 'excluido', 30);
    raw.prepare("INSERT INTO excluded_contacts (business_id, phone, source) VALUES (?, '59899000111', 'test')").run(bizId);
    const u6 = conv(bizId); msg(u6, 'user', 'contestado', 30); msg(u6, 'assistant', 'el retiro mínimo es de $1.000', 29);
    raw.prepare("UPDATE messages SET created_at = datetime('now', '-200 minutes') WHERE role = 'assistant'").run();
    const a = make();
    const out = await a.w.checkReplies();
    assert(out[0].unanswered === 1 && a.alerts.length === 1 && a.alerts[0].data.sin_responder === `#${u1}`, 'solo cuenta la conversación que el bot debía contestar (15–75 min, sin pausa, no excluida)', JSON.stringify(a.alerts));
    raw.prepare('UPDATE businesses SET bot_paused = 1 WHERE id = ?').run(bizId);
    const b = make();
    await b.w.checkReplies();
    assert(b.alerts.length === 0, 'bot pausado por el dueño → no avisa');
  }

  _log('\n(4) Derivar sin prometer plazos');
  {
    const S = guards.softenDeferralPromises;
    const cases = [
      ['perfecto crack, los datos para transferir te los pasa el equipo ahora', 'perfecto crack, los datos para transferir te los pasa el equipo'],
      ['ya le avisé al equipo, te escriben ahora mismo', 'ya le avisé al equipo, te escriben'],
      ['eso te lo confirma el equipo amigo, enseguida te pasan los métodos disponibles', 'eso te lo confirma el equipo amigo, te pasan los métodos disponibles'],
      ['Ahora el equipo te confirma cómo seguir.', 'El equipo te confirma cómo seguir.'],
      ['el equipo te crea el usuario y te avisa por acá enseguida\n[DATO_PENDIENTE]', 'el equipo te crea el usuario y te avisa por acá\n[DATO_PENDIENTE]'],
      ['la carga mínima es $500. En breve te llega la info', 'la carga mínima es $500. Te llega la info'],
    ];
    assert(cases.every(([i, o]) => S(i) === o), 'saca la promesa de tiempo y deja la derivación', cases.filter(([i, o]) => S(i) !== o).map(([i]) => `${i} → ${S(i)}`).join(' // '));
    const same = ['Ahora abrimos de 9 a 18.', 'por ahora no tengo ese dato, te lo confirma el equipo', 'te escriben por acá en cuanto puedan', 'te creamos el usuario ya mismo', 'El envío llega en breve a tu casa.', 'Enseguida.', ''];
    assert(same.every((t) => S(t) === t), 'no toca lo que no es una derivación con plazo', same.filter((t) => S(t) !== t).map((t) => `${t} → ${S(t)}`).join(' // '));
    assert(S(null) === null && S(undefined) === undefined, 'entrada vacía no rompe');
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert((src.match(/replyGuards\.softenDeferralPromises\(rawReply\)/g) || []).length === 2, 'se aplica en el bot y en la vista previa');
  }

  _log('\n(5) Control de afirmaciones: derivar no es una falla');
  {
    const business = { name: 'X', claims_check_enabled: 1, pricing_info: 'Carga mínima $500.' };
    const run = async (reply, verdicts, regen) => guards.apply({
      business, reply, userText: 'hola', runtimeCtx: {},
      regenerate: async () => regen, groundCheck: () => [],
      claimsJudge: async ({ reply: r }) => verdicts(r),
    });
    const a = await run('el equipo te confirma los medios de pago por acá', () => [{ type: 'afirmacion', value: 'x', segment: 'el equipo te confirma los medios de pago por acá', detail: 'promete' }], 'no se usa');
    assert(a.reply === 'el equipo te confirma los medios de pago por acá' && !a.deferred && a.regenerations === 0, '"el equipo te confirma…" (en ese orden) no se toma como afirmación sin respaldo', JSON.stringify(a.reply));
    const b = await run('no tenemos local físico', (r) => (/local/.test(r) ? [{ type: 'afirmacion', value: 'x', segment: 'no tenemos local físico', detail: 'niega' }] : (/trabajar/.test(r) ? [{ type: 'afirmacion', value: 'x', segment: 'podés venir a trabajar', detail: 'x' }] : [])), 'eso te lo confirma el equipo\npodés venir a trabajar');
    assert(b.reply === 'eso te lo confirma el equipo' && b.deferred, 'si lo que queda ya deriva, no se repite "Lo demás te lo confirma el equipo."', JSON.stringify(b.reply));
  }

  _log('\n(5b) Respuesta rehecha por el revisor: vuelve a pasar por el control');
  {
    const business = { name: 'X', claims_check_enabled: 1, pricing_info: 'Carga mínima $500.' };
    const r = await guards.apply({
      business, reply: 'no tenemos sistema de fiado\nla carga mínima es $500', userText: 'me fiás?', runtimeCtx: {},
      regenerate: async () => null, groundCheck: () => [],
      claimsJudge: async ({ reply }) => (/fiado/.test(reply) ? [{ type: 'afirmacion', value: 'x', segment: 'no tenemos sistema de fiado', detail: 'niega' }] : []),
    });
    assert(r.deferred && !/fiado/.test(r.reply) && /carga mínima es \$500/.test(r.reply), 'sin regeneración disponible, saca la afirmación sin respaldo y deja lo cargado', JSON.stringify(r.reply));
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert(/_rel\.action === 'regenerated'\) \{\s+const _re = await replyGuards\.apply\(/.test(src), 'el bot repite el control después de una regeneración del revisor');
  }

  _log('\n(6) "Mayores de edad" respalda decir 18');
  {
    const g = require('../src/grounding');
    const src = g.buildSources({ business: { name: 'X', pricing_info: 'Servicio solo para mayores de edad. Carga mínima $500.' } });
    assert(['tenés que tener 18 años para jugar', 'volvé cuando cumplas los 18'].every((t) => g.findUngrounded(t, src).length === 0), 'con "mayores de edad" cargado, "18 años" no es un dato inventado');
    assert(g.findUngrounded('tenés que tener 21 años', src).length === 1, 'otra edad sigue siendo un dato no cargado');
    const src2 = g.buildSources({ business: { name: 'X', pricing_info: 'Carga mínima $500.' } });
    assert(g.findUngrounded('tenés que tener 18 años', src2).length === 1, 'sin esa frase cargada, "18 años" se sigue marcando');
  }

  _log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
