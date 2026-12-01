#!/usr/bin/env node
'use strict';
// Garantía: un negocio normal (no demo) NUNCA cae en el canal "demo" de whatsapp.js ni en la
// captura de mails de email.js. Sin red: Meta y Resend son mocks locales.
// Run: node scripts/test-demo-aislamiento.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync } = require('child_process');

const META_PORT = 3296, MAIL_PORT = 3297, DB_DIR = '/tmp/test-demo-aislamiento';
execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
Object.assign(process.env, { DB_DIR, NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '', META_GRAPH_BASE_URL: `http://localhost:${META_PORT}`,
  RESEND_API_KEY: 'x', RESEND_BASE_URL: `http://localhost:${MAIL_PORT}` });

let passed = 0, failed = 0;
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 300) : ''}`); failed++; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const meta = [], mails = [];
const s1 = http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => { meta.push({ url: q.url, body: b }); s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"messages":[{"id":"w"}]}'); }); }).listen(META_PORT);
const s2 = http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => { mails.push(b); s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"id":"e"}'); }); }).listen(MAIL_PORT);

(async () => {
  const demoTransport = require('../src/demo-transport');
  const wa = require('../src/whatsapp');
  const email = require('../src/email');
  const NORMAL = { id: 7, is_demo: 0, name: 'Negocio normal' };
  const DEMO = { id: 9, is_demo: 1, name: 'Demo' };
  const metaCreds = { provider: 'meta', phoneNumberId: 'pn-normal', accessToken: 't' };
  const mail = () => email.sendPauseEmail({ to: 'dueno@test.invalid', businessName: 'N', contactId: '598', messageText: 'hola', conversationId: 1, convUrl: 'http://x' });

  console.log('Suite (a): la captura solo se abre para un negocio marcado demo');
  for (const [label, b] of [['negocio normal', NORMAL], ['is_demo = 0 como texto', { id: 1, is_demo: '0' }], ['sin la marca', { id: 1 }], ['null', null]]) {
    let threw = false, ran = false;
    try { await demoTransport.runCaptured(b, async () => { ran = true; }); } catch (_) { threw = true; }
    assert(threw && !ran, `runCaptured rechaza: ${label} (ni siquiera ejecuta)`);
  }
  const src = path.join(__dirname, '..', 'src');
  const callers = fs.readdirSync(src).filter((f) => f.endsWith('.js') && f !== 'demo-transport.js' && /runCaptured\(/.test(fs.readFileSync(path.join(src, f), 'utf8')));
  assert(callers.join() === 'demo-public.js', 'el único que abre la captura es la ruta de la demo', callers.join());
  const pub = fs.readFileSync(path.join(src, 'demo-public.js'), 'utf8');
  assert(/runCaptured\(row, /.test(pub) && /const row = getDemoBusinessBySlug\(/.test(pub), 'y la abre con el negocio que salió de getDemoBusinessBySlug');
  assert(/WHERE demo_slug = \? AND is_demo = 1/.test(fs.readFileSync(path.join(src, 'db.js'), 'utf8')), 'getDemoBusinessBySlug solo devuelve negocios con is_demo = 1');
  const writers = fs.readdirSync(src).filter((f) => f.endsWith('.js') && !/^demo-(public|transport)\.js$/.test(f))
    // (whatsapp.js devuelve { provider: 'demo', to } como acuse del canal demo: eso no asigna nada)
    .filter((f) => /wa_provider[^\n]{0,40}['"]demo['"]|provider:\s*['"]demo['"]/.test(fs.readFileSync(path.join(src, f), 'utf8').replace(/return \{ provider: 'demo', to \};?/g, '')));
  assert(writers.length === 0, 'ningún otro archivo asigna el canal "demo" a un negocio', writers.join());

  console.log('\nSuite (b): fuera de una demo, todo sale por el camino de siempre');
  await wa.sendWhatsAppMessage('59899000001', 'hola normal', metaCreds);
  assert(meta.length === 1 && /pn-normal\/messages/.test(meta[0].url) && /hola normal/.test(meta[0].body), 'WhatsApp de un negocio normal → Meta');
  await mail();
  assert(mails.length === 1, 'mail de un negocio normal → Resend');
  assert(demoTransport.isDemoCreds({ provider: 'demo' }) === false, 'credenciales "demo" fuera de una demo NO son canal demo');
  assert(demoTransport.captureEmail({ body: '{}' }) === null, 'fuera de una demo no se captura ningún mail');
  const before = meta.length;
  await wa.sendWhatsAppMessage('59899000002', 'no se pierde', { provider: 'demo', phoneNumberId: 'pn-x', accessToken: 't' }).catch(() => {});
  assert(meta.length === before + 1, 'un negocio con provider "demo" por error NO pierde el mensaje en silencio: sigue el camino normal');

  console.log('\nSuite (c): con una demo en curso al mismo tiempo, el negocio normal no se mezcla');
  let release; const gate = new Promise((r) => { release = r; });
  const m0 = meta.length, e0 = mails.length;
  const demoRun = demoTransport.runCaptured(DEMO, async () => {
    await wa.sendWhatsAppMessage('demo-abc-1', 'respuesta demo', { provider: 'demo', phoneNumberId: 'demo:9' });
    await mail();
    await gate; // la demo queda abierta mientras el negocio normal trabaja
    await wa.sendWhatsAppMessage('59890000000', 'aviso al dueño demo', { provider: 'demo', phoneNumberId: 'demo:9' });
  });
  await sleep(50);
  // Negocio normal, en paralelo, mientras la demo sigue abierta:
  await wa.sendWhatsAppMessage('59899000003', 'normal en paralelo', metaCreds);
  await mail();
  assert(meta.length === m0 + 1 && /normal en paralelo/.test(meta[meta.length - 1].body), 'su WhatsApp sale por Meta aunque haya una demo abierta');
  assert(mails.length === e0 + 1, 'su mail sale por Resend aunque haya una demo abierta');
  release();
  const cap = await demoRun;
  assert(cap.messages.length === 2 && cap.messages.every((m) => /demo/.test(m.text)) && cap.emails.length === 1, 'la demo capturó solo lo suyo (2 mensajes, 1 mail)', JSON.stringify(cap.messages));
  assert(!JSON.stringify(cap).includes('normal en paralelo'), 'nada del negocio normal quedó en la captura de la demo');
  assert(meta.length === m0 + 1 && mails.length === e0 + 1, 'y nada de la demo salió a Meta ni a Resend');

  console.log('\nSuite (d): dentro de una demo, unas credenciales normales siguen siendo normales');
  const m1 = meta.length;
  await demoTransport.runCaptured(DEMO, async () => { await wa.sendWhatsAppMessage('59899000004', 'meta dentro', metaCreds); }, { settleMs: 0 });
  assert(meta.length === m1 + 1, 'provider "meta" nunca se desvía al canal demo');

  console.log(`\nDemo aislamiento — ${passed} passed, ${failed} failed`);
  s1.close(); s2.close();
  try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
