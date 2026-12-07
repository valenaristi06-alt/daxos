'use strict';
const mockRelevance = require('./fixtures/mock-relevance');
/**
 * Tarjetas del socio (src/partner-catalog.js, 2026-12-07): las propiedades que devuelve Pupi salen por
 * WhatsApp como foto de portada con su texto abajo (título, zona, dormitorios, metros, precio y link).
 * El modelo solo pone [ENVIAR_PROPIEDAD: ref]; el texto de cada tarjeta es el que armó el socio.
 *
 *  A. Unit: leer el pedido de tarjetas, leer las etiquetas, instrucciones, ventana de 24 h, bajar la foto.
 *  B. Servidor real (/webhook) con Meta, el modelo, Pupi y el sitio de fotos de mentira:
 *     - el texto primero y sin etiquetas; después cada propiedad como foto con el texto exacto de Pupi;
 *     - foto que no baja → la tarjeta sale como texto; ref que Pupi no devolvió → no sale;
 *     - una propiedad ya mandada no se repite y el modelo sabe cuáles se mandaron;
 *     - como mucho 5 por respuesta; sin coincidencias, solo texto;
 *     - un negocio que no es del socio no consulta nada y nunca le llega una etiqueta al cliente;
 *     - Pupi caído → la respuesta sale igual.
 * Sin red real, sin mensajes reales, sin llamadas pagas.
 *
 * Run: node scripts/test-partner-cards.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');

const DB_DIR = '/tmp/test-partner-cards';
const PORT = 3431, META_PORT = 3432, AI_PORT = 3433, PUPI_PORT = 3434;
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
delete process.env.RAILWAY_ENVIRONMENT;
process.env.NODE_ENV = 'test';

const pc = require('../src/partner-catalog');

let passed = 0, failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(60); }
  return false;
}

const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(2048, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(512, 3)]);
const FOTOS = `http://localhost:${PUPI_PORT}/fotos`;
const card = (ref, titulo, foto) => ({
  ref,
  foto,
  texto: `*${titulo}*\nApartamento en Mansa, Punta del Este\n2 dormitorios · 53 m²\nVenta USD ${(200000 + ref).toLocaleString('es-UY')}\nhttps://inmo.example.uy/propiedad/${ref}/apartamento/x`,
});

(async () => {
  // ══ A. Unit ═══════════════════════════════════════════════════════════════════
  console.log('\n--- A. Unit ---');
  {
    const cards = pc.parseCards([
      { ref: 1, foto: 'https://fotos.example/1.jpg', texto: ' *Uno*\nA ' },
      { ref: 2, foto: 'http://inseguro.example/2.jpg', texto: '*Dos*' },
      { ref: 3, foto: null, texto: '' },
      { ref: 'x', texto: 'nada' },
      { ref: 1, texto: 'repetida' },
      { ref: 4, texto: 'y'.repeat(3000) },
    ]);
    ok('parseCards: solo refs válidas con texto, sin repetir', cards.map(c => c.ref).join() === '1,2,4');
    ok('parseCards: una foto sin https no vale (sale como texto)', cards[1].foto === null && cards[0].foto === 'https://fotos.example/1.jpg');
    ok('parseCards: el texto entra en una foto de WhatsApp (1.024)', cards[2].texto.length === 1024 && cards[0].texto === '*Uno*\nA');
    ok('parseCards: lo que no es lista → nada', pc.parseCards(null).length === 0 && pc.parseCards({}).length === 0);

    const five = [1, 2, 3, 4, 5, 6, 7].map(n => ({ ref: n, texto: `*P${n}*`, foto: null }));
    let p = pc.pickCards('Te paso estas:\n[ENVIAR_PROPIEDAD: 1]\n[ENVIAR_PROPIEDAD: Ref. 2]\n[ENVIAR_PROPIEDAD: [3]]\n[ENVIAR_PROPIEDAD: 99]', five, []);
    ok('pickCards: en orden, también "Ref. 2" y "[3]"', p.cards.map(c => c.ref).join() === '1,2,3');
    ok('pickCards: una ref que Pupi no devolvió no sale', p.unknown.join() === '99');
    ok('pickCards: el texto queda sin etiquetas', p.text === 'Te paso estas:');
    p = pc.pickCards('a [ENVIAR_PROPIEDAD: 1] [ENVIAR_PROPIEDAD: 2] [ENVIAR_PROPIEDAD: 2]', five, [1]);
    ok('pickCards: ya mandada o repetida → no sale', p.cards.map(c => c.ref).join() === '2' && p.repeated.join() === '1,2');
    p = pc.pickCards([1, 2, 3, 4, 5, 6, 7].map(n => `[ENVIAR_PROPIEDAD: ${n}]`).join('\n'), five, []);
    ok(`pickCards: como mucho ${pc.CARDS_MAX_PER_REPLY}`, p.cards.length === pc.CARDS_MAX_PER_REPLY && p.overLimit.join() === '6,7');
    p = pc.pickCards('Hola [ENVIAR_PROPIEDAD: 1] chau', [], []);
    ok('pickCards: sin tarjetas, la etiqueta se saca igual', p.text === 'Hola  chau'.replace('  ', ' ') || p.text === 'Hola chau' || !/ENVIAR_PROPIEDAD/.test(p.text));
    ok('pickCards: sin etiquetas, el texto no cambia', pc.pickCards('solo texto', five, []).text === 'solo texto');

    const note = pc.cardsNote(five.slice(0, 2), [{ ref: 9, title: 'Apto Nueve' }], 5);
    ok('cardsNote: explica la etiqueta con una ref real y que no escriba los datos', /\[ENVIAR_PROPIEDAD: 1\]/.test(note) && /vos no escribas esos datos/.test(note));
    ok('cardsNote: tope, sin coincidencias y ya mandadas', /como mucho 5/.test(note) && /qué puede ajustar/.test(note) && /YA MANDADAS[^\n]*1\) Ref\. 9 — Apto Nueve/.test(note));
    ok('cardsNote: sin tarjetas no dice nada', pc.cardsNote([], [], 5) === '');
    ok('cardTitle: primera línea sin formato', pc.cardTitle('*Apto en la Mansa*\nx') === 'Apto en la Mansa');

    const now = Date.UTC(2026, 11, 7, 18, 0, 0);
    ok('ventana: mensaje de recién → se puede mandar', pc.withinServiceWindow(now / 1000 - 60, now) === true);
    ok('ventana: mensaje de hace 23 h → se puede', pc.withinServiceWindow(now / 1000 - 23 * 3600, now) === true);
    ok('ventana: mensaje de hace 24 h → NO (fuera de la ventana de WhatsApp)', pc.withinServiceWindow(now / 1000 - 24 * 3600, now) === false);
    ok('ventana: sin hora del mensaje → se está contestando ahora', pc.withinServiceWindow(null, now) === true);

    const res = (status, body, headers = {}) => ({ ok: status < 300, status, headers: { get: k => headers[k.toLowerCase()] ?? null }, arrayBuffer: async () => body });
    let f = await pc.fetchPhoto('https://fotos.example/a.jpg', { fetchImpl: async () => res(200, JPEG) });
    ok('fetchPhoto: JPG', f && f.mime === 'image/jpeg' && f.ext === 'jpg' && f.buffer.length === JPEG.length);
    f = await pc.fetchPhoto('https://fotos.example/a.png', { fetchImpl: async () => res(200, PNG) });
    ok('fetchPhoto: PNG', f && f.mime === 'image/png');
    ok('fetchPhoto: una página en vez de una foto → null', (await pc.fetchPhoto('https://x.example/a.jpg', { fetchImpl: async () => res(200, Buffer.from('<html>')) })) === null);
    ok('fetchPhoto: 404 → null', (await pc.fetchPhoto('https://x.example/a.jpg', { fetchImpl: async () => res(404, Buffer.alloc(0)) })) === null);
    ok('fetchPhoto: más de 5 MB → null', (await pc.fetchPhoto('https://x.example/a.jpg', { fetchImpl: async () => res(200, JPEG, { 'content-length': String(6 * 1024 * 1024) }) })) === null);
    ok('fetchPhoto: sin https → null, sin pedir nada', (await pc.fetchPhoto('http://x.example/a.jpg', { fetchImpl: async () => { throw new Error('no debía pedir'); } })) === null);
    // El revisor "respondé lo que te preguntaron" tiene que saber que las propiedades salen aparte.
    const relevance = require('../src/relevance');
    let seen = '';
    const rel = await relevance.apply({
      reply: 'Tengo estas opciones en la Mansa:\n[ENVIAR_PROPIEDAD: 31180]\n[ENVIAR_PROPIEDAD: 5658]',
      userText: 'busco algo en la Mansa', history: [], mode: 'enforce',
      judge: async ({ reply }) => { seen = reply; const has = /ficha de la propiedad Ref\. 31180/.test(reply);
        return { pedido: 'propiedades en la Mansa', frase_que_contesta: '', responde: has, datos_no_pedidos: has ? ['precio y link'] : [] }; },
      regenerate: async () => { throw new Error('no debía regenerar'); },
    });
    ok('revisor: ve que cada propiedad sale aparte con su ficha y no cambia la respuesta', rel.action === 'ok' && /Ref\. 5658/.test(seen) && rel.reply.includes('[ENVIAR_PROPIEDAD: 31180]'), `${rel.action} ${seen}`);
    ok('fetchPhoto: el sitio no responde → null', (await pc.fetchPhoto('https://x.example/a.jpg', { fetchImpl: async () => { throw new Error('ECONNRESET'); } })) === null);
  }

  // ══ B. Servidor real ═══════════════════════════════════════════════════════
  console.log('\n--- B. /webhook real con Meta, el modelo, Pupi y las fotos de mentira ---');
  const sent = [];          // { to, type, text|caption|file }
  const mediaNames = {};
  let mseq = 0;
  const metaSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const url = req.url.split('?')[0];
      if (req.method === 'POST' && /\/media$/.test(url)) {
        const m = raw.toString('latin1').match(/filename="([^"]+)"/);
        const id = `media-${++mseq}`; mediaNames[id] = m ? m[1] : '?';
        return res.end(JSON.stringify({ id }));
      }
      if (req.method === 'POST' && /\/messages$/.test(url)) {
        try {
          const b = JSON.parse(raw.toString('utf8'));
          if (b.type === 'text') sent.push({ to: b.to, type: 'text', text: b.text.body });
          if (b.type === 'image') sent.push({ to: b.to, type: 'image', file: mediaNames[b.image.id], caption: b.image.caption });
        } catch (_) {}
        return res.end(JSON.stringify({ messages: [{ id: `wamid.out${++mseq}` }] }));
      }
      res.end('{}');
    });
  }).listen(META_PORT);

  const replies = [];
  const systems = [];
  const aiSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      let b = null; try { b = JSON.parse(body); } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (b && mockRelevance.isJudge(b)) return res.end(mockRelevance.okVerdict(b));
      if (b) systems.push(JSON.stringify(b.system || ''));
      const text = replies.length ? replies.shift() : 'Recibido, gracias.';
      res.end(JSON.stringify({ id: 'msg_t', type: 'message', role: 'assistant', content: [{ type: 'text', text }], model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  }).listen(AI_PORT);

  // Pupi (catálogo) y el sitio de las fotos, en el mismo servidor de mentira.
  const pupiCalls = [];
  let pupiDown = false;
  const SIETE = [101, 102, 103, 104, 105, 106, 107].map(r => card(r, `Propiedad ${r}`, `${FOTOS}/ok.jpg`));
  const pupiSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/fotos/ok.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(JPEG); }
      if (req.method === 'GET') { res.writeHead(404); return res.end('no'); }
      const b = JSON.parse(body || '{}');
      pupiCalls.push({ auth: req.headers.authorization, body: b });
      if (pupiDown) { res.writeHead(500); return res.end('{}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const last = String((b.mensajes || []).slice(-1)[0] || '');
      if (/mansa/i.test(last)) {
        const cards = [card(31180, 'Primera línea Playa Mansa', `${FOTOS}/ok.jpg`), card(5658, 'Oportunidad sobre el mar', `${FOTOS}/rota.jpg`), card(777, 'Sin foto', null)];
        return res.end(JSON.stringify({ catalogo: true, total: 23, refs: cards.map(c => c.ref), texto: 'PROPIEDADES DEL NEGOCIO\n- Ref. 31180 | Primera línea Playa Mansa | Venta USD 231.180 | https://inmo.example.uy/propiedad/31180/apartamento/x', tarjetas: cards }));
      }
      if (/otra/i.test(last)) {
        const cards = [card(31180, 'Primera línea Playa Mansa', `${FOTOS}/ok.jpg`), card(888, 'Otra en la Mansa', `${FOTOS}/ok.jpg`)];
        return res.end(JSON.stringify({ catalogo: true, total: 2, refs: [31180, 888], texto: 'PROPIEDADES DEL NEGOCIO\n- Ref. 888 | Otra en la Mansa', tarjetas: cards }));
      }
      if (/muchas/i.test(last)) return res.end(JSON.stringify({ catalogo: true, total: 7, refs: SIETE.map(c => c.ref), texto: 'PROPIEDADES DEL NEGOCIO\n(siete)', tarjetas: SIETE }));
      if (/castillo/i.test(last)) return res.end(JSON.stringify({ catalogo: true, total: 0, refs: [], texto: 'PROPIEDADES DEL NEGOCIO\nEl cliente busca castillo y HOY NO HAY ninguna publicada así.', tarjetas: [] }));
      return res.end(JSON.stringify({ catalogo: true, total: 0, refs: [], texto: 'PROPIEDADES DEL NEGOCIO (del sistema, al día): 1108 publicadas.', tarjetas: [] }));
    });
  }).listen(PUPI_PORT);

  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 'cards-secret', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
      ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'test-key-not-real', RESEND_API_KEY: '',
      META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`, WHATSAPP_VERIFY_TOKEN: 'test-verify-token', WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '',
      PARTNER_CATALOG_URL: `http://localhost:${PUPI_PORT}/api/daxos/propiedades`, PARTNER_CRM_KEY: 'clave-socio-de-prueba' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  server.stdout.on('data', d => { out += String(d); });
  server.stderr.on('data', d => { out += String(d); });
  const up = await waitFor(() => out.includes('Server running'), 15000);
  ok('server started', up, out.slice(-300));

  function req(method, urlPath, body, cookie) {
    return new Promise((resolve, reject) => {
      const headers = { 'Content-Type': 'application/json' };
      if (cookie) headers.Cookie = cookie;
      const data = body ? JSON.stringify(body) : null;
      if (data) headers['Content-Length'] = Buffer.byteLength(data);
      const r = http.request({ hostname: 'localhost', port: PORT, path: urlPath, method, headers }, res => {
        let d = ''; res.on('data', c => d += c);
        res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d), headers: res.headers }); } catch { resolve({ status: res.statusCode, body: d, headers: res.headers }); } });
      });
      r.on('error', reject); if (data) r.write(data); r.end();
    });
  }

  if (up) {
    try {
      await sleep(300);
      const Database = require('better-sqlite3');
      const sql = new Database(path.join(DB_DIR, 'daxos.db'));
      async function makeBiz(tag, crmUserId) {
        const email = `c-${tag}-${Date.now()}@inmo.uy`;
        const reg = await req('POST', '/auth/register', { email, password: 'C1Pass1!x' });
        const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
        await req('PUT', '/api/business', { name: `Inmo ${tag}` }, cookie);
        const id = (await req('GET', '/api/business', null, cookie)).body?.id;
        sql.prepare(`UPDATE businesses SET phone_number_id=?, wa_provider='meta', wa_access_token='fake', wa_connected_at=datetime('now'),
          plan='crecimiento', plan_paid_at=datetime('now'), response_delay=0, crm_user_id=? WHERE id=?`).run(`pnid-${tag}`, crmUserId, id);
        return { id, email };
      }
      const socio = await makeBiz('socio', 'pupi-user-1');
      const comun = await makeBiz('comun', null);
      sql.pragma('wal_checkpoint(FULL)');

      let seq = 0;
      const post = (tag, from, text) => req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: `pnid-${tag}` },
        messages: [{ id: `wamid.C${Date.now()}${++seq}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
      } }] }] });
      const to = phone => sent.filter(s => s.to === phone);
      const run = async (tag, phone, text, reply, expectOut = 1) => {
        const before = to(phone).length, sysBefore = systems.length, pupiBefore = pupiCalls.length;
        replies.push(reply);
        await post(tag, phone, text);
        await waitFor(() => to(phone).length - before >= expectOut);
        await sleep(600);
        return { msgs: to(phone).slice(before), system: systems[sysBefore] || '', pupi: pupiCalls.slice(pupiBefore) };
      };
      const sentRows = (phone) => sql.prepare(`SELECT s.ref, s.title FROM conversation_sent_partner_cards s JOIN conversations c ON c.id = s.conversation_id
        WHERE c.customer_id = ? ORDER BY s.rowid`).all(phone);

      // 1. Pide en la Mansa: texto, foto, texto (foto rota), texto (sin foto); una ref inventada no sale.
      const C1 = '59893330001';
      let r = await run('socio', C1, 'Hola, busco algo en la Mansa', 'Tengo estas opciones en la Mansa:\n[ENVIAR_PROPIEDAD: 31180]\n[ENVIAR_PROPIEDAD: 5658]\n[ENVIAR_PROPIEDAD: 777]\n[ENVIAR_PROPIEDAD: 4242]', 4);
      ok('le pregunta a Pupi con la clave, el mail del dueño, el mensaje y pide tarjetas',
        r.pupi.length === 1 && r.pupi[0].auth === 'Bearer clave-socio-de-prueba' && r.pupi[0].body.email === socio.email && r.pupi[0].body.formato === 'tarjetas' && r.pupi[0].body.mensajes.slice(-1)[0] === 'Hola, busco algo en la Mansa', JSON.stringify(r.pupi));
      ok('el modelo recibe las propiedades y cómo mostrarlas', /PROPIEDADES DEL NEGOCIO/.test(r.system) && /CÓMO MOSTRAR PROPIEDADES EN WHATSAPP/.test(r.system) && /ENVIAR_PROPIEDAD: 31180/.test(r.system));
      ok('primero el texto, sin etiquetas', r.msgs[0]?.type === 'text' && r.msgs[0].text === 'Tengo estas opciones en la Mansa:', JSON.stringify(r.msgs[0]));
      const c31180 = card(31180, 'Primera línea Playa Mansa', '').texto, c5658 = card(5658, 'Oportunidad sobre el mar', '').texto, c777 = card(777, 'Sin foto', null).texto;
      ok('después la foto de portada con el texto EXACTO de Pupi abajo', r.msgs[1]?.type === 'image' && r.msgs[1].caption === c31180 && r.msgs[1].file === 'propiedad-31180.jpg', JSON.stringify(r.msgs[1]));
      ok('la foto que no baja → la tarjeta sale como texto, igual de exacta', r.msgs[2]?.type === 'text' && r.msgs[2].text === c5658, JSON.stringify(r.msgs[2]));
      ok('sin foto → texto', r.msgs[3]?.type === 'text' && r.msgs[3].text === c777);
      ok('una ref que Pupi no devolvió no sale (nada inventado)', r.msgs.length === 4 && !JSON.stringify(r.msgs).includes('4242'), JSON.stringify(r.msgs));
      ok('quedan anotadas las tres, en orden', sentRows(C1).map(x => x.ref).join() === '31180,5658,777' && sentRows(C1)[0].title === 'Primera línea Playa Mansa');
      const stored = sql.prepare(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.customer_id = ? AND m.role = 'assistant' ORDER BY m.id`).all(C1);
      ok('el mensaje guardado tiene el texto y las tarjetas, sin etiquetas (se ve en Conversaciones)',
        stored.length === 1 && stored[0].content.startsWith('Tengo estas opciones en la Mansa:') && stored[0].content.includes('[Propiedades enviadas con foto]') && stored[0].content.includes(c31180) && !/ENVIAR_PROPIEDAD/.test(stored[0].content), JSON.stringify(stored));

      // 2. Pide otra: la ya mandada no se repite; la nueva sí; el modelo sabe cuáles se mandaron.
      r = await run('socio', C1, 'tenés otra?', 'Sí, mirá esta otra:\n[ENVIAR_PROPIEDAD: 31180]\n[ENVIAR_PROPIEDAD: 888]', 2);
      ok('la ya mandada no se repite; la nueva sí', r.msgs.filter(m => m.type === 'image').map(m => m.file).join() === 'propiedad-888.jpg' && r.msgs.length === 2, JSON.stringify(r.msgs));
      ok('el modelo sabe cuáles se mandaron, en orden', /YA MANDADAS[^"]*1\) Ref\. 31180 — Primera línea Playa Mansa[^"]*2\) Ref\. 5658/.test(r.system), r.system.slice(-600));
      ok('Pupi recibe los mensajes anteriores del cliente también', r.pupi[0].body.mensajes.length === 2 && r.pupi[0].body.mensajes[0] === 'Hola, busco algo en la Mansa');

      // 3. Como mucho 5.
      const C2 = '59893330002';
      r = await run('socio', C2, 'quiero ver muchas', 'Acá van:\n' + [101, 102, 103, 104, 105, 106, 107].map(n => `[ENVIAR_PROPIEDAD: ${n}]`).join('\n'), 6);
      ok(`como mucho ${pc.CARDS_MAX_PER_REPLY} por respuesta`, r.msgs.filter(m => m.type === 'image').length === pc.CARDS_MAX_PER_REPLY && r.msgs.length === 6, `${r.msgs.length} mensajes`);

      // 4. Sin coincidencias: solo texto, sin instrucciones de tarjetas.
      const C3 = '59893330003';
      r = await run('socio', C3, 'busco un castillo', 'Hoy no tengo castillos publicados. ¿Te sirve otra zona o un presupuesto distinto?');
      ok('sin coincidencias: solo el texto', r.msgs.length === 1 && r.msgs[0].type === 'text');
      ok('sin coincidencias: el modelo no recibe instrucciones de tarjetas', !/CÓMO MOSTRAR PROPIEDADES/.test(r.system) && /HOY NO HAY/.test(r.system));

      // 5. Un negocio que no es del socio: no consulta y la etiqueta nunca llega al cliente.
      const C4 = '59894440001';
      r = await run('comun', C4, 'hola', 'Hola, te muestro.\n[ENVIAR_PROPIEDAD: 31180]');
      ok('negocio común: no le pregunta a Pupi', r.pupi.length === 0);
      ok('negocio común: la etiqueta no le llega al cliente y no sale ninguna tarjeta', r.msgs.length === 1 && r.msgs[0].text === 'Hola, te muestro.', JSON.stringify(r.msgs));

      // 6. Pupi caído: la respuesta sale igual.
      pupiDown = true;
      const C5 = '59893330005';
      r = await run('socio', C5, 'busco en la mansa', 'Dame un segundo que lo reviso.');
      ok('Pupi caído: la respuesta sale igual, sin tarjetas', r.msgs.length === 1 && r.msgs[0].text === 'Dame un segundo que lo reviso.' && r.pupi.length === 1);
      pupiDown = false;

      // 7. Reiniciar la conversación borra lo mandado.
      const conv = sql.prepare('SELECT id FROM conversations WHERE customer_id = ?').get(C1);
      require('../src/db').resetConversation(conv.id, socio.id, null);
      ok('reiniciar la conversación borra las tarjetas mandadas', sql.prepare('SELECT COUNT(*) AS n FROM conversation_sent_partner_cards WHERE conversation_id = ?').get(conv.id).n === 0);
      sql.close();
    } catch (e) {
      ok('integration ran without throwing', false, e.stack || e.message);
    }
  }
  server.kill();
  metaSrv.close(); aiSrv.close(); pupiSrv.close();
  await sleep(200);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
