#!/usr/bin/env node
'use strict';
// "Olvidé mi contraseña" de punta a punta, en un Chromium real (sin red: el mail es un mock).
// Antes, el link del login llevaba a /reset-password sin enlace y decía "Enlace inválido".
//  1. Desde el login, "Olvidé mi contraseña" pide el mail (no muestra un error).
//  2. Manda el enlace por mail (mismo mensaje exista o no la cuenta).
//  3. El enlace del mail deja crear la contraseña nueva; entra con la nueva y no con la vieja.
//  4. Un enlace roto sigue diciendo que no sirve.
// Run: node scripts/test-olvide-contrasena.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3341, MAIL_PORT = 3342;
const DB_DIR = '/tmp/test-olvide-contrasena';
let passed = 0, failed = 0, srv = null;
const servers = [];
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 300) : '')); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} servers.forEach((s) => { try { s.close(); } catch (_) {} }); });

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d);
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => {
      let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}

async function launchChromium() {
  const c = ['playwright'];
  try { c.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  for (const m of c) { try { return await require(m).chromium.launch(); } catch (_) {} }
  return null;
}

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  const mails = [];
  servers.push(http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
    try { mails.push(JSON.parse(b)); } catch (_) {}
    s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"id":"m"}');
  }); }).listen(MAIL_PORT));
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', RESEND_API_KEY: 'x', RESEND_BASE_URL: `http://localhost:${MAIL_PORT}`, APP_URL: `http://localhost:${PORT}`,
    ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', BAILEYS_ENABLED: '', ADMIN_EMAIL: 'admin@test.invalid' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }
  const r0 = await req('POST', '/auth/register', { email: 'cliente@test.com', password: 'Vieja1234!' });
  ok('cuenta creada', r0.status === 200, JSON.stringify(r0.body));

  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });

  console.log('Paso 1: desde el login');
  await page.goto(`http://localhost:${PORT}/login`);
  await page.click('text=Olvidé mi contraseña');
  await page.waitForSelector('#card-forgot', { state: 'visible' });
  ok('pide el mail, sin "Enlace inválido"', await page.isVisible('#email') && !(await page.textContent('body')).includes('Enlace inválido'));

  console.log('Paso 2: pedir el enlace');
  const before = mails.length;
  await page.fill('#email', 'nadie@test.com');
  await page.click('#btn-forgot');
  await page.waitForSelector('#msg-forgot.ok');
  const generic = await page.textContent('#msg-forgot');
  await sleep(500);
  ok('mail sin cuenta: mismo mensaje y no manda nada', /Si ese mail tiene cuenta/.test(generic) && mails.length === before);
  await page.goto(`http://localhost:${PORT}/reset-password`);
  await page.fill('#email', 'Cliente@Test.com');
  await page.click('#btn-forgot');
  await page.waitForSelector('#msg-forgot.ok');
  for (let i = 0; i < 20 && mails.length === before; i++) await sleep(200);
  const mail = mails[mails.length - 1] || {};
  const to = [].concat(mail.to || [])[0];
  const link = (String(mail.html || '').match(/href="([^"]*reset-password[^"]*token=[^"]+)"/) || [])[1];
  ok('le llega el mail con el enlace', to === 'cliente@test.com' && !!link, JSON.stringify({ to, link }));

  console.log('Paso 3: crear la contraseña nueva');
  await page.goto(link.replace(/&amp;/g, '&'));
  ok('el enlace muestra "Nueva contraseña"', await page.isVisible('#pw') && !(await page.isVisible('#card-forgot')));
  await page.fill('#pw', 'Nueva5678!');
  await page.fill('#pw2', 'Nueva5678!');
  await page.click('#btn');
  await page.waitForSelector('#msg.ok');
  ok('confirma que quedó', /Contraseña actualizada/.test(await page.textContent('#msg')));
  ok('entra con la nueva', (await req('POST', '/auth/login', { email: 'cliente@test.com', password: 'Nueva5678!' })).status === 200);
  ok('la vieja ya no sirve', (await req('POST', '/auth/login', { email: 'cliente@test.com', password: 'Vieja1234!' })).status !== 200);

  console.log('Paso 4: enlace roto');
  await page.goto(`http://localhost:${PORT}/reset-password.html?token=abc`);
  await page.fill('#pw', 'Otra91011!');
  await page.fill('#pw2', 'Otra91011!');
  await page.click('#btn');
  await page.waitForSelector('#msg.err');
  ok('dice que el enlace no sirve', (await page.textContent('#msg')).length > 0, await page.textContent('#msg'));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  ok('sin scroll horizontal en el celular', !overflow);

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
