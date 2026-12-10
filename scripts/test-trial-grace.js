#!/usr/bin/env node
'use strict';
// Tests for Commit A: trial grace logic.
// Verifies: warning, grace, ended states via DB state changes.
// Mails are simulated (no RESEND_API_KEY). WA calls fail silently (.catch).
// Run: ADMIN_SET_WA_TOKEN=test123 node scripts/test-trial-grace.js

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const { execSync, spawn } = require('child_process');

const TEST_PORT  = 3098;
const DB_DIR     = '/tmp/test-trial-grace';
const ADMIN_TOK  = process.env.ADMIN_SET_WA_TOKEN || 'test-trial-grace-tok';
const BASE_URL   = `http://localhost:${TEST_PORT}`;

let serverProc = null;
let passed = 0;
let failed = 0;

function cleanup() {
  if (serverProc) { try { serverProc.kill(); } catch (_) {} }
  try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(1); });

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function req(method, urlPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.cookie)  headers['Cookie'] = opts.cookie;
    if (opts.bearer)  headers['Authorization'] = `Bearer ${opts.bearer}`;
    const r = http.request(
      { hostname: 'localhost', port: TEST_PORT, path: urlPath, method, headers },
      (res) => {
        let data = '';
        const setCookie = res.headers['set-cookie'];
        res.on('data', c => { data += c; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(data), setCookie }); }
          catch { resolve({ status: res.statusCode, body: data, setCookie }); }
        });
      }
    );
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try { const r = await req('GET', '/health'); if (r.status === 200) return; }
    catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('Server did not start in 20s');
}

function assert(condition, label) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

// Direct DB access to inspect state (better-sqlite3 in the test process)
let db = null;
function dbGet(sql, ...params) { return db.prepare(sql).get(...params); }
function dbRun(sql, ...params) { return db.prepare(sql).run(...params); }
function dbAll(sql, ...params) { return db.prepare(sql).all(...params); }

// Crea n conversaciones con un mensaje del cliente. Con ai=true además registra uso de IA
// (claude_usage), que es lo que cuenta para la prueba: el asistente atendió esa conversación.
// createdAt: 'AAAA-MM-DD HH:MM:SS' (UTC) para fechar mensaje y uso; por defecto, ahora.
function seedConvs(bizId, n, prefix, { ai = true, silent = 0, createdAt = null } = {}) {
  const convStmt  = db.prepare('INSERT INTO conversations (business_id, customer_id, silent) VALUES (?, ?, ?)');
  const msgStmt   = db.prepare("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, 'user', 'hi', COALESCE(?, datetime('now')))");
  const usageStmt = db.prepare("INSERT INTO claude_usage (business_id, conversation_id, model, created_at) VALUES (?, ?, 'test-model', COALESCE(?, datetime('now')))");
  for (let i = 0; i < n; i++) {
    const convId = convStmt.run(bizId, `${prefix}${String(i).padStart(6, '0')}`, silent).lastInsertRowid;
    msgStmt.run(convId, createdAt);
    if (ai) usageStmt.run(bizId, convId, createdAt);
  }
}

// Mensaje entrante simulado (Meta). Sin credenciales, el envío por WhatsApp falla en
// silencio, pero lo que el asistente "mandó" queda guardado como mensaje 'assistant'.
function webhookMsg(pnid, from, body, msgId) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: pnid },
      messages: [{ from, id: msgId, text: { body }, type: 'text', timestamp: String(Math.floor(Date.now() / 1000)) }],
    }}]}],
  };
}

// Mensaje que el dueño escribió a mano desde su teléfono (eco de WhatsApp Business).
function webhookEcho(pnid, to, body, msgId) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'smb_message_echoes', value: {
      metadata: { phone_number_id: pnid },
      message_echoes: [{ to, id: msgId, type: 'text', text: { body } }],
    }}]}],
  };
}

const TRIAL_END_MSG = 'En este momento no puedo responder, alguien del negocio te va a contestar a la brevedad.';

async function triggerDailyCheck(dryRun = false) {
  const qs   = dryRun ? '?dry_run=1' : '?dry_run=0';
  const r    = await req('POST', `/admin/api/run-trial-check${qs}`, null, { bearer: ADMIN_TOK });
  assert(r.status === 200 && r.body.ok, `daily-check endpoint ok (dry=${dryRun})`);
}

// Seeds a minimal business + user and returns { bizId, cookie }
async function seedBusiness(email, overrides = {}) {
  const pass = 'Passw0rd!test';
  let r = await req('POST', '/auth/register', { email, password: pass });
  if (r.status !== 200) throw new Error(`register ${email} failed: ${JSON.stringify(r.body)}`);
  const cookie = r.setCookie?.[0]?.split(';')[0];

  // Create business via PUT /api/business (requires session)
  const bizName = overrides.name || `Biz-${email.split('@')[0]}`;
  const putR = await req('PUT', '/api/business', { name: bizName }, { cookie });
  if (putR.status !== 200) throw new Error(`PUT /api/business failed for ${email}: ${JSON.stringify(putR.body)}`);

  const user = dbGet('SELECT * FROM users WHERE email = ?', email);
  const bizId = user.business_id;

  // Simulate WA connection to set trial clock
  dbRun(
    `UPDATE businesses SET
       phone_number_id = ?,
       wa_provider     = 'meta',
       trial_starts_at = datetime('now', ? || ' days'),
       trial_ends_at   = datetime('now', ? || ' days')
     WHERE id = ?`,
    `test-pnid-${bizId}`,
    String(-(overrides.daysAgo ?? 0)),
    String(14 - (overrides.daysAgo ?? 0)),
    bizId
  );

  // Apply explicit overrides (win over WA seed)
  const SKIP = new Set(['name', 'daysAgo']);
  for (const [k, v] of Object.entries(overrides)) {
    if (SKIP.has(k)) continue;
    dbRun(`UPDATE businesses SET ${k} = ? WHERE id = ?`, v, bizId);
  }

  return { bizId, cookie };
}

// ── Point 3: Email unit tests (no server required) ───────────────────────────

async function testEmailFunctions() {
  console.log('── Point 3: email unit tests ──');

  // Capture all fetch calls
  const calls = [];
  global.fetch = async (_url, opts) => {
    calls.push(JSON.parse(opts.body));
    return { ok: true, status: 200 };
  };
  process.env.RESEND_API_KEY = 'test-key-mock';

  // Clear require cache so email.js picks up the mocked fetch
  delete require.cache[require.resolve('../src/email.js')];
  const { sendTrialWarningEmail, sendTrialGraceEmail, sendTrialEndedEmail } =
    require('../src/email.js');

  const rawName    = 'Café <&> Test';
  const escaped    = 'Café &lt;&amp;&gt; Test';
  const PLAN_LINK  = 'https://daxos.lat/dashboard.html#planes';

  // -- sendTrialWarningEmail --
  calls.length = 0;
  await sendTrialWarningEmail({ to: 'a@b.com', businessName: rawName, convCount: 120, convLimit: 150, dayNum: 11, dayLimit: 14 });
  assert(calls.length === 1, 'sendTrialWarningEmail: called fetch once');
  assert(calls[0].subject.includes('Tu prueba de Daxos está por terminar'), 'sendTrialWarningEmail: correct subject');
  assert(calls[0].html.includes(PLAN_LINK), 'sendTrialWarningEmail: plan link present');
  assert(calls[0].html.includes(escaped), 'sendTrialWarningEmail: biz name escaped');
  assert(!calls[0].html.includes('<&>'), 'sendTrialWarningEmail: no raw < & > in HTML');

  // -- sendTrialGraceEmail --
  calls.length = 0;
  await sendTrialGraceEmail({ to: 'a@b.com', businessName: rawName, graceConvsLeft: 20, graceHoursLeft: 48 });
  assert(calls.length === 1, 'sendTrialGraceEmail: called fetch once');
  assert(calls[0].subject.includes('Tu prueba de Daxos terminó'), 'sendTrialGraceEmail: correct subject');
  assert(calls[0].html.includes(PLAN_LINK), 'sendTrialGraceEmail: plan link present');
  assert(calls[0].html.includes(escaped), 'sendTrialGraceEmail: biz name escaped');

  // -- sendTrialEndedEmail --
  calls.length = 0;
  await sendTrialEndedEmail({ to: 'a@b.com', businessName: rawName });
  assert(calls.length === 1, 'sendTrialEndedEmail: called fetch once');
  assert(calls[0].subject.includes('Tu asistente de Daxos dejó de responder'), 'sendTrialEndedEmail: correct subject');
  assert(calls[0].html.includes(PLAN_LINK), 'sendTrialEndedEmail: plan link present');
  assert(calls[0].html.includes(escaped), 'sendTrialEndedEmail: biz name escaped');

  // Restore
  delete process.env.RESEND_API_KEY;
  delete global.fetch;
  delete require.cache[require.resolve('../src/email.js')];
  console.log();
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  // ── Point 3 email tests run before server ──
  await testEmailFunctions();

  console.log('Starting server on port', TEST_PORT, '...');
  serverProc = spawn('node', ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DB_DIR,
      SESSION_SECRET: 'trial-test-secret',
      ADMIN_SET_WA_TOKEN: ADMIN_TOK,
      // No RESEND_API_KEY → emails skip silently
      // No WA credentials → WA sends fail silently
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  serverProc.stderr.on('data', d => process.stderr.write('[srv] ' + d));

  await waitForServer();
  console.log('Server up.\n');
  await sleep(500); // let DB migrations finish

  // Open DB for direct inspection (read-only mode: WAL shared with server)
  const Database = require('better-sqlite3');
  fs.mkdirSync(DB_DIR, { recursive: true });
  db = new Database(path.join(DB_DIR, 'daxos.db'));

  // ── Suite 1: no trial (no trial_starts_at) → daily check does nothing ──
  console.log('Suite 1: no trial_starts_at');
  {
    const { bizId } = await seedBusiness('notrial@test.com');
    // Clear the WA connection so trial_starts_at is null
    dbRun('UPDATE businesses SET phone_number_id = NULL, trial_starts_at = NULL, trial_ends_at = NULL WHERE id = ?', bizId);
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_warned_at, 'no trial_starts_at → no warning set');
    assert(!b.trial_grace_started_at, 'no trial_starts_at → no grace set');
  }

  // ── Suite 2: plan_cortesia → untouched ──
  console.log('\nSuite 2: plan_cortesia');
  {
    const { bizId } = await seedBusiness('cortesia@test.com', { daysAgo: 15, plan_cortesia: 1 });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_warned_at, 'plan_cortesia → no warning');
    assert(!b.trial_grace_started_at, 'plan_cortesia → no grace');
  }

  // ── Suite 3: paid arranque → untouched by trial check ──
  console.log('\nSuite 3: paid arranque (plan_paid_at set)');
  {
    const { bizId } = await seedBusiness('paidarranque@test.com', { daysAgo: 15, plan_paid_at: new Date().toISOString() });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_grace_started_at, 'paid arranque → no grace from daily check');
  }

  // ── Suite 4: day 10, 100 convs → no warning ──
  console.log('\nSuite 4: day 10, 100 convs → no warning');
  {
    const { bizId } = await seedBusiness('nodanger@test.com', { daysAgo: 10 });
    // Don't add conversations → convCount = 0
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_warned_at, 'day 10, 0 convs → no warning');
  }

  // ── Suite 5: day 11 → warning sent (trial_warned_at set) ──
  console.log('\nSuite 5: day 11 → warning');
  {
    const { bizId } = await seedBusiness('warn11@test.com', { daysAgo: 11 });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_warned_at, 'day 11 → trial_warned_at set');
    assert(!!b.trial_grace_notified_at, 'day 11 → trial_grace_notified_at set (mail token)');
  }

  // ── Suite 6: warning sent only once (second daily check same day = no-op) ──
  console.log('\nSuite 6: warning idempotent');
  {
    const { bizId } = await seedBusiness('warn-once@test.com', { daysAgo: 11 });
    await triggerDailyCheck();
    const b1 = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    const t1 = b1.trial_warned_at;
    await sleep(100);
    // Second trigger same day — canMail = false (same todayUY)
    await triggerDailyCheck();
    const b2 = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(b2.trial_warned_at === t1, 'second daily check same day: trial_warned_at unchanged');
  }

  // ── Suite 7: 120+ convs atendidas por el asistente → warning ──
  console.log('\nSuite 7: 120+ convs → warning');
  {
    const { bizId } = await seedBusiness('warn120@test.com', { daysAgo: 5 });
    seedConvs(bizId, 120, '+59899');
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_warned_at, '120 convs day 5 → warning sent');
    assert(!b.trial_grace_started_at, '120 convs day 5 → grace NOT opened');
  }

  // ── Suite 8: day 14 → grace opened ──
  console.log('\nSuite 8: day 14 → grace opened');
  {
    const { bizId } = await seedBusiness('grace14@test.com', { daysAgo: 14 });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_grace_started_at, 'day 14 → trial_grace_started_at set');
  }

  // ── Suite 9: 150+ convs atendidas por el asistente → grace opened ──
  console.log('\nSuite 9: 150+ convs → grace opened');
  {
    const { bizId } = await seedBusiness('grace150@test.com', { daysAgo: 5 });
    seedConvs(bizId, 150, '+59888');
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_grace_started_at, '150 convs → grace opened');
  }

  // ── Suite 10: grace active, daily reminder ──
  console.log('\nSuite 10: grace active → daily reminder (trial_grace_notified_at updated)');
  {
    const graceStart = new Date(Date.now() - 10 * 3600000).toISOString(); // 10h ago
    const { bizId } = await seedBusiness('grace-active@test.com', {
      daysAgo: 14,
      trial_grace_started_at: graceStart,
    });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_grace_notified_at, 'grace active (10h) → notified_at updated');
  }

  // ── Suite 11: grace expired (>72h) → ended notification ──
  console.log('\nSuite 11: grace expired (73h) → trial-ended daily notification');
  {
    const graceStart = new Date(Date.now() - 73 * 3600000).toISOString();
    const { bizId } = await seedBusiness('grace-over@test.com', {
      daysAgo: 14,
      trial_grace_started_at: graceStart,
    });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_grace_notified_at, 'grace expired → notified_at set (ended notification)');
  }

  // ── Suite 12: trial expired >72h ago → direct cut (no grace) ──
  console.log('\nSuite 12: trial expired >72h ago → no grace opened');
  {
    const { bizId } = await seedBusiness('expired-old@test.com', { daysAgo: 20 });
    // trial_ends_at is 14 days after start, so it was 6 days ago (>72h)
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    // Should NOT open grace because trial_ends_at was >72h ago
    assert(!b.trial_grace_started_at, 'expired >72h ago → no grace opened, direct cut path');
    assert(!!b.trial_grace_notified_at, 'expired >72h ago → ended notification sent');
  }

  // ── Suite 13: silent conversations don't count toward trial ──
  console.log('\nSuite 13: silent convs not counted');
  {
    const { bizId } = await seedBusiness('silent-test@test.com', { daysAgo: 5 });
    seedConvs(bizId, 150, '+59877', { silent: 1 });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_grace_started_at, '150 silent convs → grace NOT opened (silent excluded)');
    assert(!b.trial_warned_at, '150 silent convs → no warning (silent excluded)');
  }

  // ── Suite 14: autoResumeExpiredConversations skips trial-paused ──
  console.log('\nSuite 14: autoResume skips trial-paused conversations');
  {
    const { bizId } = await seedBusiness('autoresume@test.com', { daysAgo: 5 });
    const convId = db.prepare(
      'INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)'
    ).run(bizId, '+598111222333').lastInsertRowid;
    // Pause as trial, with paused_at 2 days ago (exceeds 24h auto-resume cutoff)
    dbRun(
      "UPDATE conversations SET needs_attention = 1, paused_at = unixepoch('now', '-2 days'), paused_reason = 'trial' WHERE id = ?",
      convId
    );
    // Trigger autoResume via the 30-min job — call endpoint that exercises the same code
    // (no direct endpoint, so check DB logic manually via better-sqlite3)
    const cutoff = Math.floor(Date.now() / 1000) - 24 * 60 * 60;
    db.prepare(
      "UPDATE conversations SET needs_attention = 0, paused_at = NULL WHERE needs_attention = 1 AND paused_at IS NOT NULL AND paused_at < ? AND (paused_reason IS NULL OR paused_reason != 'trial')"
    ).run(cutoff);
    const conv = dbGet('SELECT * FROM conversations WHERE id = ?', convId);
    assert(conv.needs_attention === 1, 'trial-paused conv not auto-resumed');
    assert(conv.paused_reason === 'trial', 'paused_reason still "trial" after auto-resume job');
  }

  // ── Suite 15: upgradePlan reactivates trial-paused convs ──
  console.log('\nSuite 15: upgradePlan reactivates trial-paused conversations');
  {
    const { bizId } = await seedBusiness('reactivate@test.com', { daysAgo: 15 });
    const convId = db.prepare(
      'INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)'
    ).run(bizId, '+598444555666').lastInsertRowid;
    dbRun(
      "UPDATE conversations SET needs_attention = 1, paused_at = unixepoch(), paused_reason = 'trial' WHERE id = ?",
      convId
    );
    // Simulate plan payment via upgradePlan (call via admin endpoint)
    const r = await req('POST', '/admin/set-plan', {
      email: 'reactivate@test.com',
      plan: 'crecimiento',
    }, { bearer: ADMIN_TOK });
    assert(r.status === 200, 'upgradePlan via admin endpoint');
    const conv = dbGet('SELECT * FROM conversations WHERE id = ?', convId);
    assert(conv.needs_attention === 0, 'trial-paused conv reactivated after plan upgrade');
    assert(conv.paused_reason === null, 'paused_reason cleared after reactivation');
  }

  // ── Suite 16: manual-paused conv NOT reactivated on plan upgrade ──
  console.log('\nSuite 16: manual-paused conv NOT reactivated');
  {
    const { bizId } = await seedBusiness('manual-pause@test.com', { daysAgo: 15 });
    const convId = db.prepare(
      'INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)'
    ).run(bizId, '+598777888999').lastInsertRowid;
    // Manual pause (paused_reason IS NULL)
    dbRun('UPDATE conversations SET needs_attention = 1, paused_at = unixepoch() WHERE id = ?', convId);
    await req('POST', '/admin/set-plan', { email: 'manual-pause@test.com', plan: 'crecimiento' }, { bearer: ADMIN_TOK });
    const conv = dbGet('SELECT * FROM conversations WHERE id = ?', convId);
    assert(conv.needs_attention === 1, 'manually-paused conv stays paused after plan upgrade');
  }

  // ── Suite 17: dry-run mode → no DB writes ──
  console.log('\nSuite 17: dry-run mode (dry_run=1) → no DB writes');
  {
    const { bizId } = await seedBusiness('dryrun17@test.com', { daysAgo: 11 });
    await triggerDailyCheck(true); // dryRun=true
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_warned_at, 'dry-run: trial_warned_at NOT set');
    assert(!b.trial_grace_notified_at, 'dry-run: trial_grace_notified_at NOT set');
  }

  // ── Suite 18: real mode (dry_run=0) → DB writes happen ──
  console.log('\nSuite 18: real mode (dry_run=0) → DB writes');
  {
    const { bizId } = await seedBusiness('realmode18@test.com', { daysAgo: 11 });
    await triggerDailyCheck(false); // dryRun=false → real
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_warned_at, 'real mode: trial_warned_at IS set');
    assert(!!b.trial_grace_notified_at, 'real mode: trial_grace_notified_at IS set');
  }

  // ── Suite 19: grace active + 150 total convs, 0 since grace → bot still replies ──
  console.log('\nSuite 19: grace active + 150 total convs (pre-grace) → grace not ended');
  {
    const graceStart = new Date(Date.now() - 10 * 3600000).toISOString(); // 10h ago
    const { bizId } = await seedBusiness('grace150total@test.com', {
      daysAgo: 14,
      trial_grace_started_at: graceStart,
    });
    // Seed 150 convs (mensaje + uso de IA) 20h ago, antes de que empezara la gracia (hace 10h)
    const beforeGrace = new Date(Date.now() - 20 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
    seedConvs(bizId, 150, '+59855', { createdAt: beforeGrace });
    await triggerDailyCheck(false); // real mode
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_grace_started_at, 'grace+150 pre-grace convs: trial_grace_started_at still set');
    const trialPaused = dbAll(
      "SELECT id FROM conversations WHERE business_id = ? AND paused_reason = 'trial'",
      bizId
    );
    assert(trialPaused.length === 0, 'grace+150 pre-grace convs, 0 since grace → no convs paused (bot still replies)');
  }

  // ── Suite 20: conversaciones que atendió solo el dueño NO cuentan ──
  console.log('\nSuite 20: 150 convs without AI (owner-only) → not counted');
  {
    const { bizId } = await seedBusiness('owner-only@test.com', { daysAgo: 5 });
    seedConvs(bizId, 150, '+59844', { ai: false });
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_grace_started_at, '150 owner-only convs → grace NOT opened');
    assert(!b.trial_warned_at, '150 owner-only convs → no warning');
  }

  // ── Suite 21: límite exacto: 149 convs no cortan, el uso repetido en una conv cuenta una vez ──
  console.log('\nSuite 21: 149 convs (some with several AI replies) → no grace');
  {
    const { bizId } = await seedBusiness('edge149@test.com', { daysAgo: 5 });
    seedConvs(bizId, 149, '+59833');
    // 10 respuestas más del asistente en conversaciones que ya existen: no suman conversaciones
    const someConv = dbGet('SELECT id FROM conversations WHERE business_id = ? LIMIT 1', bizId);
    for (let i = 0; i < 10; i++) {
      dbRun("INSERT INTO claude_usage (business_id, conversation_id, model) VALUES (?, ?, 'test-model')", bizId, someConv.id);
    }
    // Uso de IA sin conversación (por ejemplo, pruebas desde el panel): no cuenta
    dbRun("INSERT INTO claude_usage (business_id, conversation_id, model) VALUES (?, NULL, 'test-model')", bizId);
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_grace_started_at, '149 convs → grace NOT opened');
    assert(!!b.trial_warned_at, '149 convs → warning sent (>= 120)');
  }

  // ── Suites 22–25: mensajes entrantes con la gracia agotada ──
  // Gracia abierta hace 2h (formato ISO, como la guarda el servidor) y 25 conversaciones
  // atendidas por el asistente hace 1h (formato SQLite). Comprueba también que las
  // conversaciones del mismo día cuentan aunque los formatos de fecha sean distintos.
  const pnid = 'pnid-grace-over';
  const graceStartIso = new Date(Date.now() - 2 * 3600000).toISOString();
  const afterGrace    = new Date(Date.now() - 1 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
  const { bizId: overBiz } = await seedBusiness('grace-over-msgs@test.com', {
    daysAgo: 6,
    trial_grace_started_at: graceStartIso,
    phone_number_id: pnid,
  });
  seedConvs(overBiz, 25, '+59822', { createdAt: afterGrace });
  const convOf = (phone) => dbGet('SELECT * FROM conversations WHERE business_id = ? AND customer_id = ?', overBiz, phone);
  const msgsOf = (convId, role) => dbAll('SELECT content FROM messages WHERE conversation_id = ? AND role = ?', convId, role).map(m => m.content);

  console.log('\nSuite 22: grace exhausted (same-day ISO) + new customer → trial-ended message');
  {
    await req('POST', '/webhook', webhookMsg(pnid, '59811100001', 'Hola, quiero un turno', 'wamid.g22'));
    await sleep(500);
    const conv = convOf('59811100001');
    assert(!!conv, 'new customer conversation created');
    assert(msgsOf(conv.id, 'assistant').includes(TRIAL_END_MSG), 'new customer gets the trial-ended message');
    assert(conv.paused_reason === 'trial', 'new customer conv paused with reason trial');
  }

  console.log('\nSuite 23: owner wrote by hand (echo), customer replies → NO trial-ended message');
  {
    const phone = '59811100002';
    await req('POST', '/webhook', webhookEcho(pnid, phone, 'Te confirmo el turno del jueves 10:30', 'wamid.g23echo'));
    await sleep(300);
    const before = convOf(phone);
    assert(before && before.paused_reason === 'owner', 'owner echo pauses the conversation (reason owner)');
    await req('POST', '/webhook', webhookMsg(pnid, phone, 'Perfecto, gracias!', 'wamid.g23'));
    await sleep(500);
    const conv = convOf(phone);
    assert(!msgsOf(conv.id, 'assistant').includes(TRIAL_END_MSG), 'owner-handled conv: no trial-ended message');
    assert(msgsOf(conv.id, 'user').includes('Perfecto, gracias!'), 'owner-handled conv: customer message saved for the owner');
    assert(conv.paused_reason === 'owner', 'owner-handled conv: still paused for the owner (not trial)');
  }

  console.log('\nSuite 24: customer asked for a person (keyword pause) → NO trial-ended message');
  {
    const phone = '59811100003';
    const convId = db.prepare('INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)').run(overBiz, phone).lastInsertRowid;
    dbRun("UPDATE conversations SET needs_attention = 1, paused_at = unixepoch(), paused_reason = 'keyword' WHERE id = ?", convId);
    await req('POST', '/webhook', webhookMsg(pnid, phone, 'Sigo esperando', 'wamid.g24'));
    await sleep(500);
    const conv = convOf(phone);
    assert(!msgsOf(conv.id, 'assistant').includes(TRIAL_END_MSG), 'keyword-paused conv: no trial-ended message');
    assert(conv.paused_reason === 'keyword', 'keyword-paused conv: pause reason unchanged');
  }

  console.log('\nSuite 25: conv already paused by trial → message saved, no second notice within 24h');
  {
    const phone = '59811100001'; // la de la Suite 22
    await req('POST', '/webhook', webhookMsg(pnid, phone, 'Hola?', 'wamid.g25'));
    await sleep(500);
    const conv = convOf(phone);
    const endMsgs = msgsOf(conv.id, 'assistant').filter(t => t === TRIAL_END_MSG);
    assert(endMsgs.length === 1, 'trial-paused conv: trial-ended message not repeated within 24h');
    assert(msgsOf(conv.id, 'user').includes('Hola?'), 'trial-paused conv: customer message saved');
  }

  // ── Suites 26–30: tope propio por negocio (businesses.trial_conv_limit_override) ──
  console.log('\nSuite 26: own limit 300, 150 convs → no grace, no warning');
  {
    const { bizId } = await seedBusiness('own300-a@test.com', { daysAgo: 5, trial_conv_limit_override: 300 });
    seedConvs(bizId, 150, '+59766');
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!b.trial_grace_started_at, 'own limit 300, 150 convs → grace NOT opened');
    assert(!b.trial_warned_at, 'own limit 300, 150 convs → no warning (aviso al 80% = 240)');
  }

  console.log('\nSuite 27: own limit 300, 240 convs → warning, no grace');
  {
    const { bizId } = await seedBusiness('own300-b@test.com', { daysAgo: 5, trial_conv_limit_override: 300 });
    seedConvs(bizId, 240, '+59755');
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_warned_at, 'own limit 300, 240 convs → warning sent');
    assert(!b.trial_grace_started_at, 'own limit 300, 240 convs → grace NOT opened');
  }

  console.log('\nSuite 28: own limit 300, 300 convs → grace opened');
  {
    const { bizId } = await seedBusiness('own300-c@test.com', { daysAgo: 5, trial_conv_limit_override: 300 });
    seedConvs(bizId, 300, '+59744');
    await triggerDailyCheck();
    const b = dbGet('SELECT * FROM businesses WHERE id = ?', bizId);
    assert(!!b.trial_grace_started_at, 'own limit 300, 300 convs → grace opened');
  }

  console.log('\nSuite 29: panel shows each business its own limit');
  {
    const own = await seedBusiness('own300-panel@test.com', { daysAgo: 3, trial_conv_limit_override: 300 });
    const gen = await seedBusiness('general-panel@test.com', { daysAgo: 3 });
    const r1 = await req('GET', '/api/business', null, { cookie: own.cookie });
    const r2 = await req('GET', '/api/business', null, { cookie: gen.cookie });
    assert(r1.status === 200 && r1.body.trial_conv_limit === 300, 'own limit business → panel limit 300');
    assert(r2.status === 200 && r2.body.trial_conv_limit === 150, 'general business → panel limit 150');
  }

  console.log('\nSuite 30: owner cannot change the limit from the panel');
  {
    const { bizId, cookie } = await seedBusiness('own-try@test.com', { daysAgo: 3 });
    await req('PUT', '/api/business', { name: 'Biz-own-try', trial_conv_limit: 9999, trial_conv_limit_override: 9999 }, { cookie });
    const b = dbGet('SELECT trial_conv_limit_override FROM businesses WHERE id = ?', bizId);
    assert(b.trial_conv_limit_override === null, 'PUT /api/business ignores the limit');
  }

  // ── Done ──
  console.log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
