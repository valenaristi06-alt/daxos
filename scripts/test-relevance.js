#!/usr/bin/env node
'use strict';
// "Respondé lo que te preguntaron" — sin modelo (revisor y regeneración simulados).
//  (1) Verificador de datos: "10.15" escrito por el dueño cuenta como horario; la nota de
//      corrección lleva el mensaje del cliente (causa del caso Dental Center 2026-12-02).
//  (2) relevance.apply: no contesta → una regeneración → si sigue, deriva + [DATO_PENDIENTE];
//      datos no pedidos → regeneración → si siguen, se quitan esas oraciones; el revisor caído
//      no frena la respuesta; pedidos que solo sabe el equipo tienen que derivar.
//  (3) Historial: el modelo recibe los ÚLTIMOS mensajes, no los primeros.
//  (4) Prompt: la regla nueva está en todos los negocios.
// Run: node scripts/test-relevance.js

process.env.DB_DIR = '/tmp/test-relevance';
require('child_process').execSync('rm -rf /tmp/test-relevance');
const _log = console.log;
console.log = (...a) => { if (!String(a[0]).startsWith('[migration')) _log(...a); };

const g = require('../src/grounding');
const rel = require('../src/relevance');
const db = require('../src/db');
const { buildSystemPrompt } = require('../src/claude');

let passed = 0, failed = 0;
function assert(c, l, x = '') { if (c) { _log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 300) : ''}`); failed++; } }

(async () => {
  _log('\n(1) Verificador de datos');
  {
    const src = g.buildSources({ history: [{ role: 'assistant', content: 'mañana podes en salinas 10.15??' }] });
    assert(g.findUngrounded('Te esperamos a las 10:15 en Salinas', src).length === 0, '"10.15" del dueño respalda "10:15"');
    assert(g.findUngrounded('Te esperamos a las 11:15', src).length === 1, '"11:15" sigue siendo inventado');
    const src2 = g.buildSources({ business: { pricing_info: 'Prótesis $27.500, Limpieza 1.500' } });
    assert(![...src2.times].length, 'precios "$27.500" / "1.500" no se leen como horario', [...src2.times]);
    const note = g.buildCorrectionNote([{ type: 'horario', value: '10:15' }], 'me pasas presupuesto de lo de hoy?');
    assert(note.includes('«me pasas presupuesto de lo de hoy?»') && /no hables del dato quitado ni de otro tema/.test(note), 'la nota de corrección lleva el mensaje del cliente');
    let seen = null;
    await g.groundReply({ reply: 'a las 11:15', sources: src, regenerate: async (n) => { seen = n; return 'ok'; }, userText: 'hola?' });
    assert(seen && seen.includes('«hola?»'), 'groundReply pasa el mensaje del cliente a la nota');
  }

  _log('\n(2) relevance.apply');
  const V = (o) => ({ pedido: 'x', frase_que_contesta: '', responde: true, datos_no_pedidos: [], ...o });
  const run = async ({ reply, userText = '¿cuánto sale la limpieza?', verdicts, regen = [], groundCheck, mode = 'enforce', judgeThrows = false }) => {
    const calls = { judge: 0, regen: 0, notes: [] };
    const out = await rel.apply({
      reply, userText, history: [], mode,
      judge: async () => { calls.judge++; if (judgeThrows) throw new Error('boom'); return verdicts.shift(); },
      regenerate: async (n) => { calls.regen++; calls.notes.push(n); return regen.shift(); },
      groundCheck,
    });
    return { out, calls };
  };
  {
    const { out, calls } = await run({ reply: 'La limpieza sale $2.000.', verdicts: [V({ frase_que_contesta: 'La limpieza sale $2.000.' })] });
    assert(out.action === 'ok' && out.reply === 'La limpieza sale $2.000.' && calls.regen === 0, 'contesta → sale igual, sin regenerar', out.action);
  }
  {
    const { out, calls } = await run({
      reply: 'Los horarios para mañana te los confirma el equipo. La dirección es Gualconda 123.',
      userText: 'me pasas presupuesto de lo de hoy?',
      verdicts: [V({ responde: false }), V({ frase_que_contesta: 'Le aviso al equipo para que te pase el presupuesto.' })],
      regen: ['Le aviso al equipo para que te pase el presupuesto.\n[DATO_PENDIENTE]'],
    });
    assert(out.action === 'regenerated' && /presupuesto/.test(out.reply) && calls.regen === 1, 'no contesta → regenera una vez', out.action);
    assert(calls.notes[0].includes('«me pasas presupuesto de lo de hoy?»') && /NO contestaba/.test(calls.notes[0]), 'la nota dice qué preguntó el cliente y que no contestaba');
  }
  {
    const { out, calls } = await run({ reply: 'Otra cosa.', verdicts: [V({ responde: false }), V({ responde: false })], regen: ['Sigue otra cosa.'] });
    assert(out.action === 'deferred' && out.reply === `${rel.FALLBACK}\n[DATO_PENDIENTE]` && calls.regen === 1, 'sigue sin contestar → deriva al equipo y avisa al dueño', out.reply);
  }
  {
    const r1 = 'La limpieza sale $2.000. Estamos en Ruta 48 km 13.';
    const r2 = 'La limpieza sale $2.000. Atendemos de lunes a viernes.';
    const { out } = await run({
      reply: r1,
      verdicts: [V({ frase_que_contesta: 'La limpieza sale $2.000.', datos_no_pedidos: ['Estamos en Ruta 48 km 13.'] }), V({ frase_que_contesta: 'La limpieza sale $2.000.', datos_no_pedidos: ['Atendemos de lunes a viernes.'] })],
      regen: [r2],
    });
    assert(out.action === 'trimmed' && out.reply === 'La limpieza sale $2.000.', 'datos no pedidos que siguen → se quitan esas oraciones, sin derivar', out.reply);
  }
  {
    const r = 'La limpieza sale $2.000. ¿Querés agendar? La primera consulta es sin costo.';
    const { out, calls } = await run({ reply: r, verdicts: [V({ responde: false, frase_que_contesta: 'La limpieza sale $2.000.', datos_no_pedidos: ['La limpieza sale $2.000.', '¿Querés agendar?', 'Bárbaro'] })] });
    assert(out.action === 'ok' && calls.regen === 0, 'revisor que marca de más (cita la respuesta, lista preguntas o lo pedido) no cambia nada', out.action);
  }
  {
    // Caso visto en vivo: 1ª pasada "contesta + un dato extra", 2ª pasada se contradice ("no contesta").
    const r1 = 'El blanqueamiento sale $12.500. Son 3 sesiones de 20 minutos.';
    const { out } = await run({
      reply: r1,
      verdicts: [V({ frase_que_contesta: 'El blanqueamiento sale $12.500.', datos_no_pedidos: ['Son 3 sesiones de 20 minutos.'] }), V({ responde: false })],
      regen: ['El blanqueamiento sale $12.500.'],
    });
    assert(out.action === 'trimmed' && out.reply === 'El blanqueamiento sale $12.500.', 'si solo sobraban datos, nunca termina en derivación (se quitan o sale igual)', `${out.action}: ${out.reply}`);
  }
  {
    // Caso visto en vivo (demo Copymas): el revisor marcó como "no pedidas" las opciones que el
    // cliente sí pidió y el recorte dejaba "Tenés tres opciones:" colgando.
    const r1 = 'Tenés tres opciones:\nComprarla en www.copymas.com.uy.\nRetirarla en el local de Tarariras.\nPedirla con envío a todo el país.\n\nSi querés coordinar por acá, decime y le aviso al equipo.';
    const extras = ['Comprarla en www.copymas.com.uy.', 'Retirarla en el local de Tarariras.', 'Pedirla con envío a todo el país.'];
    const { out } = await run({
      reply: r1,
      verdicts: [V({ frase_que_contesta: 'Tenés tres opciones:', datos_no_pedidos: extras }), V({ frase_que_contesta: 'Tenés tres opciones:', datos_no_pedidos: extras })],
      regen: [r1],
    });
    assert(out.reply === r1 && out.action === 'kept', 'no deja un anuncio con ":" sin lo anunciado (sale la respuesta entera)', `${out.action}: ${out.reply}`);
    assert(rel.trimExtras('Te paso dos:\nA sale $1.\nB sale $2.', ['B sale $2.']) === null, 'tampoco si se va solo una parte de lo anunciado');
    assert(rel.trimExtras('Las opciones son estas:\nA sale $1.\n\nAbrimos a las 9.', ['Abrimos a las 9.']) === 'Las opciones son estas:\nA sale $1.', 'sí recorta lo que está fuera de lo anunciado');
    assert(rel.trimExtras('El blanqueamiento sale $12.500. Son 3 sesiones.', ['Son 3 sesiones.']) === 'El blanqueamiento sale $12.500.', 'sin ":" recorta como siempre');
  }
  {
    const { out } = await run({ reply: 'Hola!', judgeThrows: true, verdicts: [] });
    assert(out.action === 'error' && out.reply === 'Hola!', 'revisor caído → la respuesta sale como estaba');
  }
  {
    const { out, calls } = await run({
      reply: 'Nada, la consulta es sin costo.', userText: 'cuánto te debo?',
      verdicts: [V({ frase_que_contesta: 'Nada, la consulta es sin costo.' }), V({ frase_que_contesta: 'Ya le avisé al equipo' })],
      regen: ['Ya le avisé al equipo, te escriben apenas puedan.'],
    });
    assert(out.action === 'regenerated' && calls.regen === 1, '"cuánto te debo" sin derivar → regenera aunque el revisor diga que contesta', out.action);
  }
  {
    const { out, calls } = await run({ reply: 'Ya le avisé al equipo, te escriben.', userText: 'me mandás la factura?', verdicts: [V({ frase_que_contesta: 'Ya le avisé al equipo' })] });
    assert(out.action === 'ok' && calls.regen === 0, 'pedido del equipo que deriva → sale igual');
  }
  {
    const { out } = await run({
      reply: 'Si te lo dijo alguien del equipo, avisales.', userText: 'lo que hablamos sigue en pie?',
      verdicts: [V({}), V({})], regen: ['Sigue: si te lo dijo el equipo consultalo con ellos.'],
    });
    assert(out.action === 'deferred', '"avisales vos" no cuenta como derivar', out.action);
  }
  {
    const { out } = await run({ reply: 'Otra cosa.', verdicts: [V({ responde: false })], regen: ['Sale $9.999'], groundCheck: (r) => (/9\.999/.test(r) ? [{ type: 'precio', value: '$9.999' }] : []) });
    assert(out.action === 'deferred', 'regeneración con un dato inventado → no se usa');
  }
  {
    const { out, calls } = await run({ reply: 'Otra cosa.', mode: 'off', verdicts: [] });
    assert(out.action === 'skipped' && calls.judge === 0, 'RELEVANCE_MODE=off → no se llama al revisor');
  }
  {
    const { out, calls } = await run({ reply: 'Otra cosa.', mode: 'log', verdicts: [V({ responde: false })] });
    assert(out.action === 'logged' && out.reply === 'Otra cosa.' && calls.regen === 0, 'RELEVANCE_MODE=log → solo registra');
  }
  {
    const yes = ['cuánto te debo?', 'me mandás la factura?', 'lo de hoy cuánto salió?', 'lo que hablamos sigue?', 'el descuento que me dijiste', 'ya está lo mío?', 'el número de seguimiento', 'cuánto me queda de saldo'];
    const no = ['¿Cuánto sale la limpieza?', 'me pasás un presupuesto de prótesis?', '¿hacen factura con RUT?', 'hola', '¿Abren el sábado?'];
    assert(yes.every(rel.isOwnerOnlyRequest), 'detecta pedidos que solo sabe el equipo', yes.filter((t) => !rel.isOwnerOnlyRequest(t)));
    assert(!no.some(rel.isOwnerOnlyRequest), 'no confunde preguntas comunes', no.filter(rel.isOwnerOnlyRequest));
  }

  _log('\n(3) Historial');
  {
    const raw = require('better-sqlite3')('/tmp/test-relevance/daxos.db');
    raw.pragma('foreign_keys = OFF');
    raw.prepare("INSERT INTO conversations (id, business_id, customer_id) VALUES (777, 1, 'x')").run();
    const ins = raw.prepare("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (777, ?, ?, datetime('now', ?))");
    for (let i = 1; i <= 80; i++) ins.run(i % 2 ? 'user' : 'assistant', `m${i}`, `-${(80 - i) * 60} seconds`);
    const h = db.getRecentConversationHistory(777, 60);
    assert(h.length === 60 && h[0].content === 'm21' && h[59].content === 'm80', 'devuelve los últimos 60, del más viejo al más nuevo', `${h[0]?.content}..${h[59]?.content}`);
  }
  {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert(/const history = getRecentConversationHistory\(conversation\.id, 60\)/.test(src), 'el bot usa el historial reciente');
    assert(/relevance\.apply\(/.test(src.slice(src.indexOf('async function processIncomingMessage'))), 'el bot pasa por el revisor de relevancia');
  }

  _log('\n(4) Prompt');
  {
    const { staticText } = buildSystemPrompt({ name: 'X' }, null, null, null);
    assert(/RESPONDÉ LO QUE TE PREGUNTARON/.test(staticText) && /\[DATO_PENDIENTE\]/.test(staticText), 'regla nueva en el prompt de todos los negocios');
  }

  _log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
