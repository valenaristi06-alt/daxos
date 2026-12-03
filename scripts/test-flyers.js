'use strict';
const mockRelevance = require('./fixtures/mock-relevance');
/**
 * Flyers (businesses.flyers_enabled, off by default).
 *
 *  A. Unit: tag reader (pickFlyers) and ad referral parser.
 *  B. Prompt: with the switch off the prompt is the one from before; with it on, the
 *     multi-image instructions, the already-sent list and the ad text appear.
 *  C. Real server (/webhook) with mock Graph and Anthropic servers:
 *     - switch OFF: one image per reply as always, nothing recorded, ad referral ignored;
 *     - switch ON: up to 3 images after the text, never the same image twice in a
 *       conversation, ad text reaches the model.
 *
 * Run: node scripts/test-flyers.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');

const DB_DIR = '/tmp/test-flyers';
const PORT = 3421, META_PORT = 3422, AI_PORT = 3423;
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
delete process.env.RAILWAY_ENVIRONMENT;
process.env.NODE_ENV = 'test';

const { pickFlyers, parseAdReferral, FLYERS_MAX_PER_REPLY } = require('../src/flyers');
const { buildSystemPrompt } = require('../src/claude');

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

(async () => {
  // ══ A. Unit ════════════════════════════════════════════════════════════════
  console.log('\n--- A. Tag reader and ad referral ---');
  const imgs = [{ id: 1, label: 'Uno' }, { id: 2, label: 'Dos' }, { id: 3, label: 'Tres' }, { id: 4, label: 'Cuatro' }];
  let p = pickFlyers('Sale tanto.\n\n[ENVIAR_IMAGEN: Uno]\n[ENVIAR_IMAGEN: dos]', imgs, []);
  ok('two tags → two images, in order', p.images.map(i => i.id).join() === '1,2');
  ok('tags removed from the text', p.text === 'Sale tanto.');
  p = pickFlyers('[ENVIAR_IMAGEN: Uno][ENVIAR_IMAGEN: Dos][ENVIAR_IMAGEN: Tres][ENVIAR_IMAGEN: Cuatro] hola', imgs, []);
  ok(`at most ${FLYERS_MAX_PER_REPLY} images`, p.images.length === 3 && p.overLimit.join() === 'Cuatro');
  p = pickFlyers('a [ENVIAR_IMAGEN: Uno] [ENVIAR_IMAGEN: Dos]', imgs, [1]);
  ok('already sent in this conversation → skipped', p.images.map(i => i.id).join() === '2' && p.repeated.join() === 'Uno');
  p = pickFlyers('a [ENVIAR_IMAGEN: Uno] [ENVIAR_IMAGEN: Uno]', imgs, []);
  ok('same tag twice → one image', p.images.length === 1);
  p = pickFlyers('a [ENVIAR_IMAGEN: No existe] b', imgs, []);
  ok('unknown label → no image, tag still removed', p.images.length === 0 && p.unknown.join() === 'No existe' && !/ENVIAR_IMAGEN/.test(p.text));
  p = pickFlyers('a\n[ENVIAR_IMAGEN: [Tres]]', imgs, []);
  ok('label written with brackets is understood', p.images.map(i => i.id).join() === '3' && p.text === 'a');
  p = pickFlyers('solo texto', imgs, []);
  ok('no tag → text untouched', p.text === 'solo texto' && p.images.length === 0);

  ok('referral: headline and body kept', JSON.stringify(parseAdReferral({ referral: { headline: ' Brackets ', body: 'Tu sonrisa', source_id: '99', source_url: 'https://x' } })) === JSON.stringify({ headline: 'Brackets', body: 'Tu sonrisa' }));
  ok('referral: none → null', parseAdReferral({ type: 'text' }) === null && parseAdReferral({ referral: {} }) === null && parseAdReferral(null) === null);
  const long = parseAdReferral({ referral: { headline: 'x'.repeat(1000), body: 'a\nb «c»' } });
  ok('referral: trimmed and cleaned', long.headline.length === 300 && long.body === 'a b c');

  // ══ B. Prompt ══════════════════════════════════════════════════════════════
  console.log('\n--- B. Prompt ---');
  const biz = { id: 1, name: 'Negocio', business_context: 'Algo', pricing_info: 'Cosa $100', sales_examples: [], survey_answers: {}, style_profile: {} };
  const images = [{ id: 1, label: 'Uno' }, { id: 2, label: 'Dos' }];
  const off = buildSystemPrompt(biz, null, null, { images });
  const offNull = buildSystemPrompt(biz, null, null, { images, flyers: null });
  ok('switch off: prompt identical with or without the flyers field', off.staticText === offNull.staticText && off.dynamicText === offNull.dynamicText);
  ok('switch off: one image per reply, as always', /Solo podés enviar UNA imagen por respuesta/.test(off.staticText) && !/YA ENVIADAS|ORIGEN DEL MENSAJE/.test(off.dynamicText));
  const on = buildSystemPrompt(biz, null, null, { images, flyers: { max: 3, sentLabels: ['Dos'], ad: { headline: 'Promo Uno', body: 'Vení' } } });
  ok('switch on: multi-image instructions', /Como MÁXIMO 3 imágenes por respuesta/.test(on.staticText) && !/Solo podés enviar UNA imagen/.test(on.staticText));
  ok('switch on: already-sent list goes in the dynamic part', /IMÁGENES YA ENVIADAS[^\n]*\[Dos\]/.test(on.dynamicText) && !/YA ENVIADAS/.test(on.staticText));
  ok('switch on: ad text goes in the dynamic part', /ORIGEN DEL MENSAJE[^\n]*Promo Uno[^\n]*Vení/.test(on.dynamicText));
  const onClean = buildSystemPrompt(biz, null, null, { images, flyers: { max: 3, sentLabels: [], ad: null } });
  ok('switch on, nothing sent, no ad: no dynamic notes', !/YA ENVIADAS|ORIGEN DEL MENSAJE/.test(onClean.dynamicText));
  const noImgs = buildSystemPrompt(biz, null, null, { images: [], flyers: { max: 3, sentLabels: [], ad: { headline: 'x', body: 'y' } } });
  ok('no images loaded: no flyer text at all', !/IMÁGENES|ORIGEN DEL MENSAJE/.test(noImgs.staticText + noImgs.dynamicText));

  // ══ C. Real server ═════════════════════════════════════════════════════════
  console.log('\n--- C. Real /webhook with mock Meta and model ---');
  const sent = [];        // { to, type, text|file }
  const mediaNames = {};  // media id → uploaded file name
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
          if (b.type === 'image') sent.push({ to: b.to, type: 'image', file: mediaNames[b.image.id] });
        } catch (_) {}
        return res.end(JSON.stringify({ messages: [{ id: `wamid.out${++mseq}` }] }));
      }
      res.end('{}');
    });
  }).listen(META_PORT);

  const replies = [];     // queued model replies
  const systems = [];     // system prompt of each model call (as text)
  const lastUser = [];    // last user message of each model call (as text)
  const aiSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      let b = null; try { b = JSON.parse(body); } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (b && mockRelevance.isJudge(b)) return res.end(mockRelevance.okVerdict(b));
      if (b) { systems.push(JSON.stringify(b.system || '')); lastUser.push(JSON.stringify(b.messages[b.messages.length - 1].content)); }
      const text = replies.length ? replies.shift() : 'Recibido, gracias.';
      res.end(JSON.stringify({ id: 'msg_t', type: 'message', role: 'assistant', content: [{ type: 'text', text }], model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  }).listen(AI_PORT);

  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 'flyers-secret', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
      ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'test-key-not-real', RESEND_API_KEY: '',
      META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`, WHATSAPP_VERIFY_TOKEN: 'test-verify-token', WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '' },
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
      const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(64, 1)]);
      const labels = ['Uno', 'Dos', 'Tres', 'Cuatro'];
      async function makeBiz(tag, flyersOn) {
        const reg = await req('POST', '/auth/register', { email: `f-${tag}-${Date.now()}@t.com`, password: 'F1Pass1!x' });
        const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
        await req('PUT', '/api/business', { name: `Flyers ${tag}` }, cookie);
        const id = (await req('GET', '/api/business', null, cookie)).body?.id;
        sql.prepare(`UPDATE businesses SET phone_number_id=?, wa_provider='meta', wa_access_token='fake', wa_connected_at=datetime('now'),
          plan='crecimiento', plan_paid_at=datetime('now'), response_delay=0, flyers_enabled=? WHERE id=?`).run(`pnid-${tag}`, flyersOn ? 1 : 0, id);
        for (const l of labels) {
          const file = path.join(DB_DIR, `${tag}-${l}.jpg`);
          fs.writeFileSync(file, JPEG);
          sql.prepare('INSERT INTO business_images (business_id, label, file_path) VALUES (?, ?, ?)').run(id, l, file);
        }
        return id;
      }
      const offId = await makeBiz('off', false);
      const onId = await makeBiz('on', true);
      sql.pragma('wal_checkpoint(FULL)');
      ok('new businesses start with the switch off', sql.prepare('SELECT flyers_enabled AS f FROM businesses WHERE id = ?').get(offId).f === 0);

      let seq = 0;
      const post = (tag, from, text, extra = {}) => req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: `pnid-${tag}` },
        messages: [{ id: `wamid.F${Date.now()}${++seq}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text }, ...extra }],
      } }] }] });
      const to = phone => sent.filter(s => s.to === phone);
      const run = async (tag, phone, text, reply, extra) => {
        const before = to(phone).length, sysBefore = systems.length;
        replies.push(reply);
        await post(tag, phone, text, extra);
        await waitFor(() => to(phone).slice(before).some(s => s.type === 'text'));
        await sleep(700); // images go out after the text
        return { msgs: to(phone).slice(before), system: systems[sysBefore] || '', user: lastUser[sysBefore] || '' };
      };
      const sentRows = (bizId) => sql.prepare(`SELECT s.label FROM conversation_sent_images s JOIN conversations c ON c.id = s.conversation_id
        WHERE c.business_id = ? ORDER BY s.rowid`).all(bizId).map(r => r.label);

      // Switch OFF — behaviour from before.
      let r = await run('off', '59891110001', 'hola', 'Te muestro.\n[ENVIAR_IMAGEN: Uno]\n[ENVIAR_IMAGEN: Dos]', { referral: { headline: 'Aviso secreto', body: 'cuerpo' } });
      ok('off: only one image goes out', r.msgs.filter(m => m.type === 'image').length === 1, JSON.stringify(r.msgs));
      ok('off: nothing recorded as sent', sentRows(offId).length === 0);
      ok('off: prompt is the one-image prompt', /Solo pod\\u00e9s enviar UNA imagen|Solo podés enviar UNA imagen/.test(r.system) && !/Como M[ÁA\\u00c1]+XIMO/.test(r.system));
      ok('off: ad referral never reaches the model', !/Aviso secreto/.test(r.system) && !/Aviso secreto|anuncio/.test(r.user));
      r = await run('off', '59891110001', 'otra vez', 'De nuevo.\n[ENVIAR_IMAGEN: Uno]');
      ok('off: the same image can go out again (as always)', r.msgs.filter(m => m.type === 'image').length === 1);

      // Switch ON.
      r = await run('on', '59892220001', 'info', 'Acá va la info.\n\n[ENVIAR_IMAGEN: Uno]\n[ENVIAR_IMAGEN: Dos]\n[ENVIAR_IMAGEN: Inventada]\n[ENVIAR_IMAGEN: Tres]\n[ENVIAR_IMAGEN: Cuatro]');
      const first = r.msgs;
      ok('on: text first, without tags', first[0]?.type === 'text' && first[0].text === 'Acá va la info.', JSON.stringify(first[0]));
      ok('on: three images after the text, in order', first.filter(m => m.type === 'image').map(m => m.file).join() === 'on-Uno.jpg,on-Dos.jpg,on-Tres.jpg', JSON.stringify(first));
      ok('on: the three are recorded', sentRows(onId).join() === 'Uno,Dos,Tres');
      const stored = sql.prepare(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ? AND m.role = 'assistant' ORDER BY m.id`).all(onId);
      ok('on: stored reply has no tags', stored.length === 1 && !/ENVIAR_IMAGEN/.test(stored[0].content));

      r = await run('on', '59892220001', 'de nuevo', 'Te repito.\n[ENVIAR_IMAGEN: Uno]\n[ENVIAR_IMAGEN: Cuatro]');
      ok('on: an image already sent is not sent again; the new one is', r.msgs.filter(m => m.type === 'image').map(m => m.file).join() === 'on-Cuatro.jpg', JSON.stringify(r.msgs));
      ok('on: the model is told which images were already sent', /YA ENVIADAS[^"]*\[Uno\][^"]*\[Dos\][^"]*\[Tres\]/.test(r.system));
      r = await run('on', '59892220001', 'otra', 'Nada nuevo.\n[ENVIAR_IMAGEN: Dos]');
      ok('on: nothing left to send → text only', r.msgs.length === 1 && r.msgs[0].type === 'text' && r.msgs[0].text === 'Nada nuevo.');

      r = await run('on', '59892220002', 'hola', 'Hola.\n[ENVIAR_IMAGEN: Uno]');
      ok('on: another conversation gets the image again', r.msgs.filter(m => m.type === 'image').length === 1);

      r = await run('on', '59892220003', 'Quiero más información', 'Contame.', { referral: { source_type: 'ad', source_id: '1', headline: 'Promo Tres', body: 'Vení a conocernos' } });
      ok('on: ad text reaches the model', /ORIGEN DEL MENSAJE[^"]*Promo Tres[^"]*Vení a conocernos|ORIGEN DEL MENSAJE[^"]*Promo Tres/.test(r.system), r.system.slice(-400));
      ok('on: the ad text goes next to the message the model reads', /Quiero más información/.test(r.user) && /Promo Tres/.test(r.user), r.user);
      const adStored = sql.prepare(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ? AND c.customer_id = ? AND m.role = 'user'`).all(onId, '59892220003');
      ok('on: the stored message is only what the person wrote', adStored.length === 1 && adStored[0].content === 'Quiero más información', JSON.stringify(adStored));
      r = await run('on', '59892220003', 'y?', 'Decime.');
      ok('on: next message without referral → no ad note', !/ORIGEN DEL MENSAJE/.test(r.system) && !/Promo Tres/.test(r.user));

      // Conversation reset clears the sent list.
      const conv = sql.prepare(`SELECT id FROM conversations WHERE business_id = ? AND customer_id = ?`).get(onId, '59892220002');
      const dbMod = require('../src/db');
      dbMod.resetConversation(conv.id, onId, null);
      ok('reset conversation clears its sent images', sql.prepare('SELECT COUNT(*) AS n FROM conversation_sent_images WHERE conversation_id = ?').get(conv.id).n === 0);
      sql.close();
    } catch (e) {
      ok('integration ran without throwing', false, e.stack || e.message);
    }
  }
  server.kill();
  metaSrv.close(); aiSrv.close();
  await sleep(200);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
