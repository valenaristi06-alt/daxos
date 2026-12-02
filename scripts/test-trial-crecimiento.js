'use strict';
/**
 * Free trial on the Crecimiento plan (sales can move a trial up a plan without giving it away).
 * Same rule as Arranque: not paid, not cortesía, not demo, with a trial start date.
 *
 *  1. isOnFreeTrial: arranque and crecimiento only; never crm, a_medida, cortesía, demo or paid.
 *  2. Crecimiento in trial: listed for the trial emails; trial ends → grace opens (grace
 *     email) and the bot keeps answering; grace runs out → the bot stops (end message) and the
 *     ended email goes out once.
 *  3. Paid Crecimiento with old trial dates: no email, bot keeps answering.
 *  4. crm (partner) and a_medida with expired trial dates: no email, bot keeps answering.
 *  5. Panel (/api/business) shows the trial counter for a Crecimiento trial.
 *  6. Browser: inicio.html and dashboard.html show the trial notice for a Crecimiento trial
 *     (same text as Arranque); paid Crecimiento, crm and a_medida show none.
 * Run: node scripts/test-trial-crecimiento.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');
const Database = require('better-sqlite3');

const DB_DIR = '/tmp/test-trial-crecimiento';
const PORT = 3287, MAIL_PORT = 3288;
const TOKEN = 'test-trial-crecimiento-token';
const ADMIN = 'admin@trial-crec.com';
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });

let passed = 0, failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const mails = [];           // { to, subject, html }
let failFor = null;         // recipient the mock rejects (provider failure)
const mailSrv = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    let m = null;
    try { m = JSON.parse(body); } catch (_) {}
    if (m && failFor && m.to[0] === failFor) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"message":"provider down"}'); }
    // The server sends other emails through the same provider (signup notices, send
    // failures). Only the three trial emails are counted here.
    if (m && stageOf(m) !== 'other') mails.push({ to: m.to[0], subject: m.subject, html: m.html });
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"mock"}');
  });
});
const mailsTo = to => mails.filter(m => m.to === to);
const stageOf = m => /está por terminar/.test(m.subject) ? 'warning' : /sigue respondiendo/.test(m.subject) ? 'grace' : /dejó de responder/.test(m.subject) ? 'ended' : 'other';

function req(method, urlPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    if (opts.testToken) headers['X-Test-Token'] = opts.testToken;
    const data = body ? JSON.stringify(body) : null;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ hostname: 'localhost', port: PORT, path: urlPath, method, headers }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d), headers: res.headers }); } catch { resolve({ status: res.statusCode, body: d, headers: res.headers }); } });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}

(async () => {
  console.log('\n--- 1. isOnFreeTrial ---');
  {
    process.env.DB_DIR = DB_DIR + '-unit';
    try { execSync(`rm -rf ${process.env.DB_DIR}`); } catch (_) {}
    const _l = console.log; console.log = () => {};
    const { isOnFreeTrial } = require('../src/db');
    console.log = _l;
    const base = { plan_cortesia: 0, plan_paid_at: null, trial_starts_at: '2026-12-01 14:42:34', is_demo: 0 };
    ok('arranque in trial', isOnFreeTrial({ ...base, plan: 'arranque' }));
    ok('crecimiento in trial', isOnFreeTrial({ ...base, plan: 'crecimiento' }));
    for (const plan of ['crm', 'a_medida', 'negocio']) ok(`${plan}: never a trial`, !isOnFreeTrial({ ...base, plan }));
    ok('cortesía: not a trial', !isOnFreeTrial({ ...base, plan: 'crecimiento', plan_cortesia: 1 }));
    ok('demo: not a trial', !isOnFreeTrial({ ...base, plan: 'crecimiento', is_demo: 1 }));
    ok('paid: not a trial', !isOnFreeTrial({ ...base, plan: 'crecimiento', plan_paid_at: '2026-12-02' }));
    ok('no trial start date: not a trial', !isOnFreeTrial({ ...base, plan: 'crecimiento', trial_starts_at: null }));
  }

  // ── Server ─────────────────────────────────────────────────────────────────
  await new Promise(r => mailSrv.listen(MAIL_PORT, r));
  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 'trial-emails-secret', NODE_ENV: 'test', DAXOS_TEST_HARNESS: '1',
      RAILWAY_ENVIRONMENT: '', ADMIN_SET_WA_TOKEN: TOKEN, ADMIN_EMAIL: ADMIN, RESEND_API_KEY: 'test-key-not-real',
      RESEND_BASE_URL: `http://localhost:${MAIL_PORT}`, TRIAL_CHECK_DRY_RUN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', harnessToken = '';
  const ready = await new Promise(resolve => {
    const to = setTimeout(() => resolve(false), 15000);
    const onData = d => {
      out += String(d);
      const m = out.match(/\[test-harness\] token=([0-9a-f]{64})/);
      if (m) harnessToken = m[1];
      if (out.includes('Server running')) { clearTimeout(to); resolve(true); }
    };
    server.stdout.on('data', onData); server.stderr.on('data', onData);
  });
  ok('server started', ready, out.slice(-300));
  if (!ready) { server.kill('SIGTERM'); mailSrv.close(); process.exit(1); }
  await sleep(300);

  const sql = new Database(path.join(DB_DIR, 'daxos.db'));
  const flush = () => sql.pragma('wal_checkpoint(FULL)');

  // Registers an owner + business in trial. daysAgo = days since the trial started.
  async function seed(tag, { daysAgo = 0, set = {} } = {}) {
    const email = `${tag}@trial-test.com`;
    const reg = await req('POST', '/auth/register', { email, password: 'Passw0rd!test' });
    const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
    await req('PUT', '/api/business', { name: `Negocio ${tag}` }, { cookie });
    const id = sql.prepare('SELECT business_id FROM users WHERE email = ?').get(email).business_id;
    sql.prepare(`UPDATE businesses SET phone_number_id = ?, wa_provider = 'meta', response_delay = 0,
      trial_starts_at = datetime('now', ? || ' days'), trial_ends_at = datetime('now', ? || ' days') WHERE id = ?`)
      .run(`pnid-${id}`, String(-daysAgo), String(14 - daysAgo), id);
    for (const [k, v] of Object.entries(set)) sql.prepare(`UPDATE businesses SET ${k} = ? WHERE id = ?`).run(v, id);
    flush();
    return { id, email, name: `Negocio ${tag}` };
  }
  async function seed(tag, { daysAgo = 0, set = {} } = {}) {
    const email = `${tag}@trial-crec.com`;
    const reg = await req('POST', '/auth/register', { email, password: 'Passw0rd!test' });
    const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
    await req('PUT', '/api/business', { name: `Negocio ${tag}` }, { cookie });
    const id = sql.prepare('SELECT business_id FROM users WHERE email = ?').get(email).business_id;
    sql.prepare(`UPDATE businesses SET phone_number_id = ?, wa_provider = 'meta', response_delay = 0,
      trial_starts_at = datetime('now', ? || ' days'), trial_ends_at = datetime('now', ? || ' days') WHERE id = ?`)
      .run(`pnid-${id}`, String(-daysAgo), String(14 - daysAgo), id);
    for (const [k, v] of Object.entries(set)) sql.prepare(`UPDATE businesses SET ${k} = ? WHERE id = ?`).run(v, id);
    flush();
    return { id, email, cookie, name: `Negocio ${tag}` };
  }
  const hoursAgo = h => new Date(Date.now() - h * 3_600_000).toISOString();
  const runJob = async (qs = '') => { const r = await req('POST', `/admin/api/run-trial-check${qs}`, null, { bearer: TOKEN }); await sleep(350); return r; };
  const preview = () => req('GET', '/admin/api/trial-emails/preview', null, { bearer: TOKEN });
  const biz = id => sql.prepare('SELECT * FROM businesses WHERE id = ?').get(id);
  const REPLY = 'Hola, ¿en qué te ayudo?';
  const END = 'En este momento no puedo responder';
  let phoneN = 0;
  // A client writes; returns the assistant text stored for that conversation.
  async function clientWrites(b) {
    const phone = `5989188${String(++phoneN).padStart(4, '0')}`;
    await req('POST', '/test/mock-reply', { reply: REPLY }, { testToken: harnessToken });
    await req('POST', '/test/inject-message', { businessId: b.id, customerPhone: phone, text: 'hola' }, { testToken: harnessToken });
    await sleep(300);
    const row = sql.prepare(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.business_id = ? AND c.customer_id = ? AND m.role = 'assistant' ORDER BY m.id DESC LIMIT 1`).get(b.id, phone);
    return row ? row.content : null;
  }

  try {
    const trial   = await seed('crec-prueba', { daysAgo: 14, set: { plan: 'crecimiento' } });
    const fresh   = await seed('crec-recien', { daysAgo: 2, set: { plan: 'crecimiento' } });
    const paid    = await seed('crec-pago', { daysAgo: 25, set: { plan: 'crecimiento', plan_paid_at: new Date().toISOString() } });
    const crm     = await seed('socio-crm', { daysAgo: 25, set: { plan: 'crm' } });
    const medida  = await seed('a-medida', { daysAgo: 25, set: { plan: 'a_medida' } });
    const demo    = await seed('crec-demo', { daysAgo: 25, set: { plan: 'crecimiento', is_demo: 1 } });

    console.log('\n--- 2. Crecimiento in trial ---');
    const pv = await preview();
    const ids = (pv.body.businesses || []).map(b => b.id);
    ok('preview: the expired Crecimiento trial is due an email', ids.includes(trial.id), JSON.stringify(pv.body));
    ok('preview: paid Crecimiento, crm, a_medida, demo and early trial are not listed', ![paid, crm, medida, demo, fresh].some(b => ids.includes(b.id)));

    const api = await req('GET', '/api/business', null, { cookie: fresh.cookie });
    ok('panel: trial counter shown for a Crecimiento trial', api.status === 200 && typeof api.body.trial_conv_count === 'number' && api.body.trial_conv_limit > 0, JSON.stringify(api.body).slice(0, 200));

    await runJob('?dry_run=0');
    ok('trial ended → grace opens and the grace email goes out', mailsTo(trial.email).map(stageOf).join() === 'grace' && !!biz(trial.id).trial_grace_started_at, mailsTo(trial.email).map(stageOf).join());
    ok('during grace the bot keeps answering', (await clientWrites(trial)) === REPLY);

    sql.prepare('UPDATE businesses SET trial_grace_started_at = ? WHERE id = ?').run(hoursAgo(80), trial.id); flush();
    const afterGrace = await clientWrites(trial);
    ok('grace over → the bot stops (end message to the client)', !!afterGrace && afterGrace.startsWith(END), afterGrace);
    await sleep(300);
    ok('grace over → the ended email goes out once', mailsTo(trial.email).map(stageOf).join() === 'grace,ended', mailsTo(trial.email).map(stageOf).join());
    await runJob('?dry_run=0'); await runJob('?dry_run=0');
    ok('daily job afterwards sends nothing more', mailsTo(trial.email).length === 2);
    const again = await clientWrites(trial);
    ok('still cut for the next client', !!again && again.startsWith(END), again);

    console.log('\n--- 3/4. Accounts that are not on a free trial ---');
    for (const [label, b] of [['paid Crecimiento', paid], ['crm (partner)', crm], ['a_medida', medida], ['demo', demo]]) {
      ok(`${label}: no trial email`, mailsTo(b.email).length === 0);
      ok(`${label}: bot keeps answering`, (await clientWrites(b)) === REPLY);
      ok(`${label}: no grace opened`, !biz(b.id).trial_grace_started_at);
    }

    console.log('\n--- 6. Panel trial notice (browser) ---');
    const arr     = await seed('arr-prueba', { daysAgo: 2 });
    const crecGr  = await seed('crec-gracia', { daysAgo: 15, set: { plan: 'crecimiento', trial_grace_started_at: hoursAgo(10) } });
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const bannerOf = async (b, page) => {
      const ctx = await browser.newContext();
      const [name, value] = b.cookie.split('=');
      await ctx.addCookies([{ name, value: b.cookie.slice(name.length + 1), domain: 'localhost', path: '/' }]);
      const pg = await ctx.newPage();
      await pg.goto(`http://localhost:${PORT}/${page}`, { waitUntil: 'networkidle' });
      await pg.waitForTimeout(800);
      const r = await pg.evaluate(() => { const el = document.getElementById('trial-banner'); return el ? { shown: getComputedStyle(el).display !== 'none', text: el.textContent.trim().replace(/\s+/g, ' ') } : null; });
      await ctx.close();
      void value;
      return r || { shown: false, text: '' };
    };
    try {
      for (const page of ['inicio.html', 'dashboard.html']) {
        const a = await bannerOf(arr, page);
        const c = await bannerOf(fresh, page);
        ok(`${page}: Arranque trial shows "Prueba: día 3 de 14"`, a.shown && /Prueba: día 3 de 14 · 0 de 150 conversaciones/.test(a.text), a.text);
        ok(`${page}: Crecimiento trial shows the same notice`, c.shown && c.text === a.text, `${c.text} | ${a.text}`);
        const g = await bannerOf(crecGr, page);
        ok(`${page}: Crecimiento in grace shows the grace notice`, g.shown && /modo de gracia/.test(g.text), g.text);
        for (const [label, b] of [['paid Crecimiento', paid], ['crm', crm], ['a_medida', medida]]) {
          const r = await bannerOf(b, page);
          ok(`${page}: ${label} shows no trial notice`, !/Prueba|prueba|gracia/.test(r.shown ? r.text : ''), r.text);
        }
      }
    } finally { await browser.close(); }
  } catch (e) {
    ok('run', false, e.stack || e.message);
  }

  sql.close(); server.kill('SIGTERM'); mailSrv.close();
  console.log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
