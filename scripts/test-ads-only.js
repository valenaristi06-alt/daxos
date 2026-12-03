'use strict';
const mockRelevance = require('./fixtures/mock-relevance');
/**
 * "Solo anuncios" (businesses.ads_only_mode: off | registro | on; off by default).
 *
 *  A. Unit: mode, ad data detection, decision table.
 *  B. Real server (/webhook) with mock Graph and Anthropic servers:
 *     - off: everything is answered, nothing is recorded;
 *     - registro: everything is answered; new contacts are logged with/without ad data;
 *     - on: only contacts whose first message carried ad data are answered; the rest get
 *       no reply, no read mark and no owner notice; later messages of an ad contact are
 *       answered; a hand-written owner message pauses as always.
 *
 * Run: node scripts/test-ads-only.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');

const DB_DIR = '/tmp/test-ads-only';
const PORT = 3431, META_PORT = 3432, AI_PORT = 3433;
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
delete process.env.RAILWAY_ENVIRONMENT;
process.env.NODE_ENV = 'test';

const { modeOf, hasAdData, decide } = require('../src/ads-only');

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
  console.log('\n--- A. Mode, ad data and decision ---');
  ok('mode: default is off', modeOf({}) === 'off' && modeOf(null) === 'off' && modeOf({ ads_only_mode: 'cualquiera' }) === 'off');
  ok('mode: registro and on are read', modeOf({ ads_only_mode: 'registro' }) === 'registro' && modeOf({ ads_only_mode: 'ON' }) === 'on');
  ok('ad data: referral with source id', hasAdData({ referral: { source_type: 'ad', source_id: '1' } }));
  ok('ad data: referral with headline only', hasAdData({ referral: { headline: 'Promo' } }));
  ok('ad data: none', !hasAdData({ type: 'text' }) && !hasAdData({ referral: {} }) && !hasAdData({ referral: { source_id: ' ' } }) && !hasAdData(null));

  const d = (mode, firstContact, adData, marked) => decide({ mode, firstContact, adData, marked });
  ok('off: always answers, never records, never logs', [0, 1].every(f => [0, 1].every(a => { const r = d('off', !!f, !!a, false); return r.answer && !r.mark && r.log === null; })));
  ok('registro: first message with ad data → answers, records, logs', (() => { const r = d('registro', true, true, false); return r.answer && r.mark && /new_contact=1 ad_data=1/.test(r.log); })());
  ok('registro: first message without ad data → answers, logs, no record', (() => { const r = d('registro', true, false, false); return r.answer && !r.mark && /new_contact=1 ad_data=0/.test(r.log); })());
  ok('on: first message with ad data → answers and records', (() => { const r = d('on', true, true, false); return r.answer && r.mark; })());
  ok('on: first message without ad data → no answer', (() => { const r = d('on', true, false, false); return !r.answer && !r.mark; })());
  ok('on: later message of a recorded contact → answers', (() => { const r = d('on', false, false, true); return r.answer && !r.mark; })());
  ok('on: known contact, never recorded → no answer', !d('on', false, false, false).answer);
  ok('on: ad data on a message that is not the first → not counted', (() => { const r = d('on', false, true, false); return !r.answer && !r.mark && /not_first_message/.test(r.log); })());

  // ══ B. Real server ═════════════════════════════════════════════════════════
  console.log('\n--- B. Real /webhook with mock Meta and model ---');
  const metaCalls = [];   // every call the server makes to Meta: { to, type, text, status }
  const metaSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d2 => { body += d2; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'POST' && req.url.includes('/messages')) {
        try {
          const b = JSON.parse(body);
          metaCalls.push({ to: b.to || null, type: b.type || null, text: b.text?.body || null, status: b.status || null, message_id: b.message_id || null });
        } catch (_) {}
        return res.end(JSON.stringify({ messages: [{ id: `wamid.out${metaCalls.length}` }] }));
      }
      res.end('{}');
    });
  }).listen(META_PORT);
  let aiCalls = 0;
  const aiSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d2 => { body += d2; });
    req.on('end', () => {
      let b = null; try { b = JSON.parse(body); } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (b && mockRelevance.isJudge(b)) return res.end(mockRelevance.okVerdict(b));
      aiCalls++;
      res.end(JSON.stringify({ id: 'msg_t', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Recibido, gracias.' }], model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  }).listen(AI_PORT);

  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 'ads-secret', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
      ANTHROPIC_BASE_URL: `http://localhost:${AI_PORT}`, ANTHROPIC_API_KEY: 'test-key-not-real', RESEND_API_KEY: '',
      META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`, WHATSAPP_VERIFY_TOKEN: 'test-verify-token', WEBHOOK_SIG_MODE: 'off', BAILEYS_ENABLED: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  server.stdout.on('data', d2 => { out += String(d2); });
  server.stderr.on('data', d2 => { out += String(d2); });
  const up = await waitFor(() => out.includes('Server running'), 15000);
  ok('server started', up, out.slice(-300));

  function req(method, urlPath, body, cookie) {
    return new Promise((resolve, reject) => {
      const headers = { 'Content-Type': 'application/json' };
      if (cookie) headers.Cookie = cookie;
      const data = body ? JSON.stringify(body) : null;
      if (data) headers['Content-Length'] = Buffer.byteLength(data);
      const r = http.request({ hostname: 'localhost', port: PORT, path: urlPath, method, headers }, res => {
        let d2 = ''; res.on('data', c => d2 += c);
        res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d2), headers: res.headers }); } catch { resolve({ status: res.statusCode, body: d2, headers: res.headers }); } });
      });
      r.on('error', reject); if (data) r.write(data); r.end();
    });
  }

  if (up) {
    try {
      await sleep(300);
      const Database = require('better-sqlite3');
      const sql = new Database(path.join(DB_DIR, 'daxos.db'));
      const OWNER = { off: '59890000001', registro: '59890000002', on: '59890000003' };
      const ids = {};
      for (const tag of ['off', 'registro', 'on']) {
        const reg = await req('POST', '/auth/register', { email: `a-${tag}-${Date.now()}@t.com`, password: 'A1Pass1!x' });
        const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
        await req('PUT', '/api/business', { name: `Ads ${tag}` }, cookie);
        ids[tag] = (await req('GET', '/api/business', null, cookie)).body?.id;
        sql.prepare(`UPDATE businesses SET phone_number_id=?, wa_provider='meta', wa_access_token='fake', wa_connected_at=datetime('now'),
          plan='crecimiento', plan_paid_at=datetime('now'), response_delay=0 WHERE id=?`).run(`pnid-${tag}`, ids[tag]);
        sql.prepare('UPDATE users SET phone = ? WHERE business_id = ?').run(OWNER[tag], ids[tag]);
      }
      ok('new businesses start in off', ['off', 'registro', 'on'].every(t => sql.prepare('SELECT ads_only_mode AS m FROM businesses WHERE id = ?').get(ids[t]).m === 'off'));
      sql.prepare(`UPDATE businesses SET ads_only_mode='registro' WHERE id=?`).run(ids.registro);
      sql.prepare(`UPDATE businesses SET ads_only_mode='on' WHERE id=?`).run(ids.on);
      sql.pragma('wal_checkpoint(FULL)');

      let seq = 0;
      const AD = { referral: { source_type: 'ad', source_id: '120200', source_url: 'https://fb.me/abc', headline: 'Promo', body: 'Texto del anuncio' } };
      const post = (tag, from, text, extra = {}) => req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: `pnid-${tag}` },
        messages: [{ id: `wamid.A${Date.now()}${++seq}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text }, ...extra }],
      } }] }] });
      const echo = (tag, to, text) => req('POST', '/webhook', { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'smb_message_echoes', value: {
        metadata: { phone_number_id: `pnid-${tag}` },
        message_echoes: [{ id: `wamid.E${Date.now()}${++seq}`, to, type: 'text', text: { body: text } }],
      } }] }] });
      const repliesTo = phone => metaCalls.filter(c => c.to === phone && c.type === 'text');
      // Sends a message; returns whether a reply went out, and everything the server sent to Meta meanwhile.
      const run = async (tag, phone, text, extra) => {
        const before = metaCalls.length, repBefore = repliesTo(phone).length, aiBefore = aiCalls;
        await post(tag, phone, text, extra);
        const replied = await waitFor(() => repliesTo(phone).length > repBefore, 2500);
        await sleep(300);
        return { replied, calls: metaCalls.slice(before), ai: aiCalls - aiBefore };
      };
      const marked = (tag, phone) => !!sql.prepare('SELECT 1 FROM ad_contacts WHERE business_id = ? AND customer_id = ?').get(ids[tag], phone);
      const logs = (tag) => sql.prepare(`SELECT context, message FROM error_log WHERE context LIKE 'ads-only%' AND message LIKE ?`).all(`biz=${ids[tag]} %`);
      const stored = (tag, phone) => sql.prepare(`SELECT m.role, m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.business_id = ? AND c.customer_id = ? ORDER BY m.id`).all(ids[tag], phone);
      const conv = (tag, phone) => sql.prepare('SELECT * FROM conversations WHERE business_id = ? AND customer_id = ?').get(ids[tag], phone);

      // ── off: other businesses are not affected ──
      let r = await run('off', '59891000001', 'hola');
      ok('off: message without ad data is answered', r.replied);
      r = await run('off', '59891000002', 'hola', AD);
      ok('off: message with ad data is answered', r.replied);
      ok('off: nothing recorded, nothing logged', !marked('off', '59891000002') && logs('off').length === 0);

      // ── registro ──
      r = await run('registro', '59892000001', 'hola');
      ok('registro: without ad data → answered', r.replied);
      ok('registro: not recorded as ad contact', !marked('registro', '59892000001'));
      r = await run('registro', '59892000002', 'quiero info', AD);
      ok('registro: with ad data → answered', r.replied);
      ok('registro: recorded as ad contact', marked('registro', '59892000002'));
      const lg = logs('registro').map(l => l.message);
      ok('registro: new contact without ad data is logged', lg.some(m => /new_contact=1 ad_data=0/.test(m)), JSON.stringify(lg));
      ok('registro: new contact with ad data is logged', lg.some(m => /new_contact=1 ad_data=1/.test(m)), JSON.stringify(lg));
      ok('registro: log has no phone and no ad text', lg.every(m => !/5989|Promo|Texto del anuncio/.test(m)), JSON.stringify(lg));
      r = await run('registro', '59892000001', 'otra cosa');
      ok('registro: second message → answered, no new log line', r.replied && logs('registro').length === lg.length);

      // ── on ──
      r = await run('on', '59893000001', 'quiero info', AD);
      ok('on: first message with ad data → answered', r.replied);
      ok('on: contact recorded for good', marked('on', '59893000001'));
      r = await run('on', '59893000001', 'y cuánto sale?');
      ok('on: second message of that contact, without ad data → answered', r.replied);

      r = await run('on', '59893000002', 'hola doctora, llego tarde');
      ok('on: first message without ad data → no reply', !r.replied);
      ok('on: the model is not called', r.ai === 0);
      ok('on: nothing at all is sent to Meta (no reply, no read mark, no owner notice)', r.calls.length === 0, JSON.stringify(r.calls));
      ok('on: the message is kept in the panel', stored('on', '59893000002').length === 1 && stored('on', '59893000002')[0].role === 'user');
      ok('on: the conversation is not flagged for attention', !conv('on', '59893000002').needs_human && !conv('on', '59893000002').needs_attention);
      ok('on: contact not recorded', !marked('on', '59893000002'));
      r = await run('on', '59893000002', 'me contestás?');
      ok('on: that contact keeps getting no reply', !r.replied && r.calls.length === 0);
      r = await run('on', '59893000002', 'vi el anuncio', AD);
      ok('on: ad data on a later message of a known contact → still no reply', !r.replied && !marked('on', '59893000002'));

      // The owner wrote first by hand; the contact answers → known contact, no reply.
      await echo('on', '59893000003', 'Hola, te confirmo el turno de mañana');
      await sleep(300);
      r = await run('on', '59893000003', 'sí, voy', AD);
      ok('on: contact the owner wrote to first is not an ad contact', !r.replied && !marked('on', '59893000003'));

      // Hand-written owner message pauses an ad conversation, as always.
      await echo('on', '59893000001', 'Hola, soy la doctora, te escribo yo');
      await waitFor(() => conv('on', '59893000001').paused_reason === 'owner', 3000);
      const c1 = conv('on', '59893000001');
      ok('on: hand-written owner message pauses the conversation as always', c1.paused_reason === 'owner' && c1.needs_attention === 1 && c1.owner_paused_at != null);
      r = await run('on', '59893000001', 'gracias doctora');
      ok('on: while paused by the owner, the bot does not reply', !r.replied);
      ok('on: the contact stays recorded after the pause', marked('on', '59893000001'));

      // Same for the other modes: the echo pause does not depend on the switch.
      await echo('registro', '59892000002', 'te escribo yo');
      await waitFor(() => conv('registro', '59892000002').paused_reason === 'owner', 3000);
      ok('registro: hand-written owner message pauses as always', conv('registro', '59892000002').paused_reason === 'owner');
      await echo('off', '59891000001', 'te escribo yo');
      await waitFor(() => conv('off', '59891000001').paused_reason === 'owner', 3000);
      ok('off: hand-written owner message pauses as always', conv('off', '59891000001').paused_reason === 'owner');

      // The record belongs to the contact, not to the conversation.
      const dbMod = require('../src/db');
      const cAd = conv('on', '59893000001');
      dbMod.resetConversation(cAd.id, ids.on, null);
      ok('reset conversation keeps the ad contact record', marked('on', '59893000001'));
      r = await run('on', '59893000001', 'hola de nuevo');
      ok('on: after a reset the ad contact is still answered', r.replied);

      // Switching back to off answers everybody again.
      sql.prepare(`UPDATE businesses SET ads_only_mode='off' WHERE id=?`).run(ids.on);
      sql.pragma('wal_checkpoint(FULL)');
      r = await run('on', '59893000002', 'hola?');
      ok('back to off: the contact that was ignored is answered again', r.replied);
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
