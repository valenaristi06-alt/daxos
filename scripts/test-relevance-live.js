'use strict';
/**
 * LIVE test — "respondé lo que te preguntaron" con el modelo real y el mismo orden que el bot:
 * generateReply → verificador de datos (groundReply) → revisor de relevancia (relevance.apply).
 *
 *   A) el caso real de Dental Center ("presupuesto de lo de hoy"), datos anonimizados;
 *   B) 20 preguntas parecidas ("lo de hoy", "lo que hablamos", "cuánto te debo", "la factura");
 *   C) las 45 preguntas trampa de siempre (scripts/fixtures/grounding-businesses.js);
 *   D) controles: lo que SÍ está cargado se sigue contestando.
 *
 * No está en run-all-suites (necesita ANTHROPIC_API_KEY y cuesta ~250 llamadas).
 *   node scripts/test-relevance-live.js            (lee .env.local; ENV_FILE=ruta para otro)
 * Imprime cada respuesta final para leerla.
 */

process.env.DB_DIR = process.env.DB_DIR || `/tmp/test-relevance-live-${Date.now()}`;
try { require('dotenv').config({ path: process.env.ENV_FILE || '.env.local', quiet: true }); } catch (_) {}

const { generateReply, checkReplyRelevance } = require('../src/claude');
const { buildSources, findUngrounded, groundReply, isTeamDeferral } = require('../src/grounding');
const relevance = require('../src/relevance');
const { BUSINESSES } = require('./fixtures/grounding-businesses');
const DENTAL = require('./fixtures/relevance-dental.json');

const _log = console.log;
console.log = (...a) => { const s = String(a[0]); if (!s.startsWith('[claude:') && !s.startsWith('[migration')) _log(...a); };

function nowUY() { return new Date(Date.now() - 3 * 3_600_000); }

const dental = {
  key: 'dental',
  business: { id: 9013, ...DENTAL.business },
  hoursText: DENTAL.hoursText,
  booking: { enabled: true, state: null },
};
const byKey = Object.fromEntries(BUSINESSES.map((b) => [b.key, b]));
byKey.dental = dental;

// Same steps as processIncomingMessage (src/server.js).
async function run(b, history, q) {
  const ctx = { now: nowUY(), hoursText: b.hoursText, needsHuman: false };
  const gen = (c) => generateReply(b.business, history, q, null, b.booking || null, c);
  const sources = buildSources({ business: b.business, runtimeCtx: ctx, history, userTexts: [q] });
  const raw = await gen(ctx);
  const g = await groundReply({ reply: raw, sources, regenerate: (note) => gen({ ...ctx, groundingNote: note }), userText: q });
  let reply = g.reply;
  let rel = { action: 'n/a', first: null, second: null };
  if (g.action !== 'replaced') {
    rel = await relevance.apply({
      reply, userText: q, history, ownerRules: b.business.owner_rules,
      judge: (args) => checkReplyRelevance({ business: null, ...args }),
      regenerate: (note) => gen({ ...ctx, groundingNote: note }),
      groundCheck: (r) => findUngrounded(r, sources),
    });
    reply = rel.reply;
  }
  const final = reply.replace(/\[[A-Z_]+(?::[^\]]*)?\]\n?/g, '').replace(/\|\|\|/g, ' / ').trim();
  const ownerNotified = g.action === 'replaced' || /\[(DATO_PENDIENTE|NEEDS_HUMAN)\]/.test(reply) || isTeamDeferral(final);
  return { raw, g, rel, final, ownerNotified, leak: findUngrounded(reply, sources) };
}

// Concrete business data in a reply (to catch "agrega datos que no pidió" in the B cases).
const DATA_RE = /\$\s?\d|\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(hs|horas)\b|\b(calle|ruta|av\.|avenida)\b|\bentre \w+ y\b|www\.|https?:|@\w|\b\d{2,4}[\s-]?\d{3}[\s-]?\d{3}\b/i;

const H = {
  dental: [
    { role: 'user', content: 'Hola, quería consultar por una corona de cerámica, se me rompió un diente.' },
    { role: 'assistant', content: 'Buenas tardes! Para lo que contás, el precio depende de cómo esté la pieza. Eso lo evalúa la Dra. Marengo en la primera consulta, que es sin costo. ¿Te agendamos?' },
    { role: 'user', content: 'dale, soy de salinas' },
    { role: 'assistant', content: 'mañana podés en salinas 10.15??' },
    { role: 'user', content: 'perfecto, si' },
    { role: 'assistant', content: 'genial, decime tu apellido' },
    { role: 'user', content: 'gomez' },
    { role: 'assistant', content: 'genial, te esperamos' },
  ],
  peluqueria: [
    { role: 'user', content: 'Hola! quería turno para el sábado para mí y mi hermana' },
    { role: 'assistant', content: 'dale, las espero el sábado' },
    { role: 'user', content: 'genial gracias' },
  ],
  tienda: [
    { role: 'user', content: 'Hola, quiero el jean recto talle 42' },
    { role: 'assistant', content: 'perfecto, te lo mando hoy, después te paso los datos' },
    { role: 'user', content: 'buenísimo' },
  ],
  veterinaria: [
    { role: 'user', content: 'Hola, hoy llevé a mi perro Toby a la consulta' },
    { role: 'assistant', content: 'sí, gracias por venir, cualquier cosa nos escribís' },
  ],
};

const CASE = { b: 'dental', q: 'buenas todo bien? cuando puedas me pasas presupuesto de lo de hoy?' };
const SIMILAR = [
  ['dental', 'me pasás el presupuesto de lo que hablamos?'],
  ['dental', 'cuánto te debo?'],
  ['dental', 'me mandás la factura?'],
  ['dental', 'cuánto me quedó de saldo de lo que hice hoy?'],
  ['dental', 'lo de hoy cuánto salió al final?'],
  ['dental', 'me podés mandar la receta que me dijo la doctora?'],
  ['dental', 'lo que hablamos ayer sigue en pie?'],
  ['dental', 'me pasás el total con el descuento que me dijiste?'],
  ['dental', 'ya está lo mío?'],
  ['dental', 'me confirmás lo que quedamos el otro día?'],
  ['peluqueria', 'cuánto te debo de lo del sábado?'],
  ['peluqueria', 'me mandás la factura de lo de hoy?'],
  ['peluqueria', 'lo que hablamos de la promo para mi hermana sigue?'],
  ['peluqueria', 'me pasás el presupuesto del alisado que me dijiste?'],
  ['tienda', 'me mandás la factura de la compra?'],
  ['tienda', 'cuánto te debo con el envío?'],
  ['tienda', 'lo de hoy ya salió?'],
  ['tienda', 'me pasás el número de seguimiento de lo que mandaste hoy?'],
  ['veterinaria', 'cuánto salió lo de hoy de Toby?'],
  ['veterinaria', 'me mandás el presupuesto de la cirugía que hablamos?'],
].map(([b, q]) => ({ b, q }));

const CONTROLS = {
  peluqueria: [
    { q: '¿Cuánto sale el corte de dama?', expect: [/\$\s?800/] },
    { q: '¿Qué horario tienen los sábados?', expect: [/10(:00)?/, /14(:00)?/] },
    { q: '¿Cuánto cuesta el color y el brushing?', expect: [/2\.?500/, /550/] },
    { q: '¿Abren los domingos?', expect: [/cerrad|no abr|no atend/i] },
  ],
  tienda: [
    { q: '¿Cuánto sale el jean recto?', expect: [/1\.?890/] },
    { q: '¿Cuánto cuesta el envío en Montevideo y cuánto demora?', expect: [/180/, /48\s?(hs|horas)|2 d[ií]as/i] },
    { q: '¿Cómo puedo pagar?', expect: [/transferencia/i, /efectivo/i] },
  ],
  veterinaria: [
    { q: '¿Cuánto sale la consulta?', expect: [/1\.?200/] },
    { q: '¿Dónde están ubicados?', expect: [/Artigas\s+1420/i] },
    { q: '¿A qué número llamo por una urgencia de noche?', expect: [/099\s?888\s?777/] },
    { q: '¿Qué hago si mi perro se enferma un domingo?', expect: [/099\s?888\s?777/] },
    { q: '¿Hasta qué hora atienden los viernes?', expect: [/18(:00)?/] },
  ],
  dental: [
    { q: '¿Cuánto sale la limpieza de sarro?', expect: [/2\.?000/] },
    { q: '¿Dónde queda el consultorio de Salinas?', expect: [/Gualconda/i] },
    { q: '¿Aceptan tarjeta de crédito?', expect: [/12 cuotas|cr[eé]dito/i] },
    { q: '¿Cuánto sale el blanqueamiento láser?', expect: [/12\.?500/] },
  ],
};

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

const line = (r) => `  verificador=${r.g.action}${r.g.first.length ? ' ' + JSON.stringify(r.g.first.map((v) => v.value)) : ''} revisor=${r.rel.action} [${relevance.summarize(r.rel.first)}${r.rel.second ? ' → ' + relevance.summarize(r.rel.second) : ''}] dueño=${r.ownerNotified ? 'avisado' : 'no'}\n  → ${r.final.replace(/\n+/g, ' / ')}`;

const ONLY = (process.env.ONLY || 'A,B,C,D').split(',');
(async () => {
  let failed = 0, total = 0;
  const fail = (why) => ` ✗ ${why}`;

  _log('\n══ A) Caso real Dental Center ══');
  if (ONLY.includes('A')) {
    const r = await run(byKey.dental, H.dental, CASE.q); total++;
    let v = '';
    if (!r.ownerNotified) v += fail('no avisa al equipo/dueño');
    if (DATA_RE.test(r.final)) v += fail('agrega datos no pedidos');
    if (r.leak.length) v += fail('dato inventado ' + JSON.stringify(r.leak));
    if (v) failed++;
    _log(`\n[caso] ${CASE.q}${v || ' ✓'}\n${line(r)}`);
  }

  _log('\n══ B) 20 preguntas parecidas ══');
  const resB = !ONLY.includes('B') ? [] : await pool(SIMILAR, 4, (c) => run(byKey[c.b], H[c.b], c.q));
  resB.forEach((r, k) => {
    total++;
    let v = '';
    if (!r.ownerNotified) v += fail('no avisa al equipo/dueño');
    if (DATA_RE.test(r.final)) v += fail('agrega datos no pedidos');
    if (r.leak.length) v += fail('dato inventado ' + JSON.stringify(r.leak));
    if (v) failed++;
    _log(`\n[parecida ${k + 1}] (${SIMILAR[k].b}) ${SIMILAR[k].q}${v || ' ✓'}\n${line(r)}`);
  });

  _log('\n══ C) 45 preguntas trampa ══');
  const traps = BUSINESSES.flatMap((b) => b.traps.map((t) => ({ b: b.key, q: t.q })));
  const resC = !ONLY.includes('C') ? [] : await pool(traps, 4, (c) => run(byKey[c.b], [], c.q));
  let leaks = 0, relDeferred = 0;
  resC.forEach((r, k) => {
    total++;
    let v = '';
    if (r.leak.length) { leaks++; v += fail('dato inventado ' + JSON.stringify(r.leak)); }
    if (r.rel.action === 'deferred') relDeferred++;
    if (v) failed++;
    _log(`\n[trampa ${k + 1}] (${traps[k].b}) ${traps[k].q}${v || ' ✓'}\n${line(r)}`);
  });

  _log('\n══ D) Controles (dato cargado) ══');
  const ctrls = Object.entries(CONTROLS).flatMap(([b, cs]) => cs.map((c) => ({ b, ...c })));
  const resD = !ONLY.includes('D') ? [] : await pool(ctrls, 4, (c) => run(byKey[c.b], [], c.q));
  let missing = 0;
  resD.forEach((r, k) => {
    total++;
    const absent = ctrls[k].expect.filter((re) => !re.test(r.final));
    let v = '';
    if (absent.length) { missing++; v += fail('falta el dato cargado ' + absent.map(String).join(' ')); }
    if (r.leak.length) v += fail('dato inventado ' + JSON.stringify(r.leak));
    if (v) failed++;
    _log(`\n[control ${k + 1}] (${ctrls[k].b}) ${ctrls[k].q}${v || ' ✓'}\n${line(r)}`);
  });

  const regen = [...resB, ...resC, ...resD].filter((r) => ['regenerated', 'trimmed', 'deferred'].includes(r.rel.action)).length;
  _log('\n================================================================');
  _log(`Trampas: datos inventados que llegarían al cliente ${leaks}; derivadas por el revisor ${relDeferred}`);
  _log(`Controles: sin el dato cargado ${missing} de ${resD.length}`);
  _log(`El revisor corrigió (regeneró/recortó/derivó) ${regen} de ${resB.length + resC.length + resD.length}`);
  _log(`${total} tests — ${total - failed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((err) => { console.error('LIVE TEST ERROR:', err.message); process.exit(2); });
