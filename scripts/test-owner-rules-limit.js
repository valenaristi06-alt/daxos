'use strict';
/**
 * Owner rules limit (6000 characters): over the limit the save is refused with a clear
 * message. Nothing is cut in silence.
 *
 * Run: node scripts/test-owner-rules-limit.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');

const DB_DIR = '/tmp/test-owner-rules-limit';
const PORT = 3441;
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });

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
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  const ta = html.match(/<textarea id="owner_rules"[^>]*>/);
  ok('panel: the rules box no longer cuts the text by itself (no maxlength)', !!ta && !/maxlength/i.test(ta[0]));
  ok('panel: shows the message when over the limit', html.includes('Las reglas superan los 6.000 caracteres, acortalas'));

  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 'rules-secret', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
      ANTHROPIC_BASE_URL: 'http://localhost:1', ANTHROPIC_API_KEY: 'test-key-not-real', RESEND_API_KEY: '', BAILEYS_ENABLED: '' },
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
      const reg = await req('POST', '/auth/register', { email: `r-${Date.now()}@t.com`, password: 'R1Pass1!x' });
      const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
      const Database = require('better-sqlite3');
      const sql = new Database(path.join(DB_DIR, 'daxos.db'));
      const rule = n => 'Regla. '.repeat(Math.ceil(n / 7)).slice(0, n - 1) + 'X';
      const storedRules = (id) => sql.prepare('SELECT owner_rules AS r, name FROM businesses WHERE id = ?').get(id);

      let r = await req('PUT', '/api/business', { name: 'Reglas', owner_rules: 'Regla corta.' }, cookie);
      const id = r.body?.id;
      ok('short rules are saved', r.status === 200 && storedRules(id).r === 'Regla corta.');

      const exact = rule(6000);
      r = await req('PUT', '/api/business', { name: 'Reglas', owner_rules: exact }, cookie);
      ok('exactly 6000 characters are saved whole', r.status === 200 && storedRules(id).r === exact && storedRules(id).r.length === 6000);

      const over = rule(6001);
      r = await req('PUT', '/api/business', { name: 'Nombre nuevo', owner_rules: over }, cookie);
      ok('6001 characters → refused with 400', r.status === 400, `status=${r.status}`);
      ok('the message says what to do', r.body?.error === 'Las reglas superan los 6.000 caracteres, acortalas' && r.body?.field === 'owner_rules', JSON.stringify(r.body));
      ok('nothing was saved: rules stay as they were, not cut', storedRules(id).r === exact);
      ok('nothing was saved: the other fields of that request neither', storedRules(id).name === 'Reglas');

      r = await req('PUT', '/api/business', { name: 'Reglas', owner_rules: '   ' + exact + '   ' }, cookie);
      ok('spaces around do not count towards the limit', r.status === 200 && storedRules(id).r === exact);

      // Rules stored over the limit by other means are not cut and do not block other changes.
      const legacy = rule(6500);
      sql.prepare('UPDATE businesses SET owner_rules = ? WHERE id = ?').run(legacy, id);
      sql.pragma('wal_checkpoint(FULL)');
      r = await req('PUT', '/api/business', { name: 'Reglas 2', owner_rules: legacy }, cookie);
      ok('long rules already stored, sent back untouched → the other change is saved', r.status === 200 && storedRules(id).name === 'Reglas 2');
      ok('…and the stored rules are not cut', storedRules(id).r === legacy);
      r = await req('PUT', '/api/business', { name: 'Reglas 2', owner_rules: legacy + ' más' }, cookie);
      ok('editing them while still over the limit → refused', r.status === 400 && storedRules(id).r === legacy);
      r = await req('PUT', '/api/business', { name: 'Reglas 2', owner_rules: 'Ahora cortas.' }, cookie);
      ok('shortening them → saved', r.status === 200 && storedRules(id).r === 'Ahora cortas.');
      r = await req('PUT', '/api/business', { name: 'Reglas 2', owner_rules: '' }, cookie);
      ok('empty rules → cleared', r.status === 200 && storedRules(id).r === null);
      sql.close();
    } catch (e) {
      ok('ran without throwing', false, e.stack || e.message);
    }
  }
  server.kill();
  await sleep(200);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
