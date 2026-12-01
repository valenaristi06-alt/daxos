#!/usr/bin/env node
'use strict';
// Capturas de las pantallas que usan el color de resaltado: aviso "Guardé…"
// y campos llenados por el chat configurador, conversaciones (etiqueta "Prospecto") y las dos
// páginas de ayuda. Computadora (1440) y celular (390). Sin red: el modelo es una respuesta fija.
// Uso: SHOTS_DIR=/ruta node scripts/screenshot-colores.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');
const Database = require('better-sqlite3');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PORT = 3301, DB_DIR = '/tmp/screenshot-colores';
const BASE = `http://localhost:${PORT}`;
const OUT = process.env.SHOTS_DIR || '/tmp/colores-shots';
const DENTAL = fs.readFileSync(path.join(__dirname, 'fixtures', 'dental-center-texto.txt'), 'utf8').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let srv = null;
process.on('exit', () => { if (srv) { try { srv.kill(); } catch (_) {} } try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} });

function get(p) { return new Promise((res, rej) => { http.get(BASE + p, (x) => { x.resume(); x.on('end', () => res(x.statusCode)); }).on('error', rej); }); }
const chip = (page, label) => page.locator('#config-chat .cfg-chip', { hasText: label }).first().click();
const waitBot = (page, re) => page.waitForFunction((src) => { const b = [...document.querySelectorAll('#cfg-chat-msgs .cfg-bub--bot')].pop(); return b && new RegExp(src).test(b.textContent); }, re.source, { timeout: 8000 });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', RAILWAY_ENVIRONMENT: '',
    CONFIG_CHAT_FAKE_EXTRACT: path.join(__dirname, 'fixtures', 'dental-center-extract.json'), BAILEYS_ENABLED: '', RESEND_API_KEY: '' } });
  for (let i = 0; i < 40; i++) { try { if ((await get('/health')) === 200) break; } catch (_) {} await sleep(500); }
  const browser = await chromium.launch({ headless: true });
  for (const vp of [{ name: 'computadora', w: 1440, h: 900, dpr: 1 }, { name: 'celular', w: 390, h: 844, dpr: 2 }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: vp.dpr });
    const page = await ctx.newPage();
    const shot = async (name, el) => {
      const file = path.join(OUT, `${name}-${vp.name}.png`);
      if (el) await (await page.$(el)).screenshot({ path: file }); else await page.screenshot({ path: file });
      console.log(file);
    };
    const email = `col-${vp.name}@t.com`;
    await page.goto(`${BASE}/register.html`);
    await page.fill('#email', email); await page.fill('#password', 'Passw0rd!test');
    await Promise.all([page.waitForURL(/inicio\.html/, { timeout: 8000 }).catch(() => {}), page.click('#btn')]);
    await page.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#config-chat .cfg-ta', { timeout: 8000 });
    // Contar el negocio: los campos se llenan resaltados, "sin guardar".
    await page.fill('#config-chat .cfg-ta', DENTAL);
    await page.click('#config-chat .cfg-send');
    await page.waitForSelector('#cfg-done-note', { state: 'visible', timeout: 10000 });
    await waitBot(page, /Entendí estos precios/);
    await page.evaluate(() => document.getElementById('config-chat').scrollIntoView({ block: 'start' }));
    await shot('1-chat-complete-sin-guardar');
    await page.evaluate(() => document.getElementById('card-negocio').scrollIntoView({ block: 'start' }));
    await shot('2-campos-resaltados');
    // Confirmar y aplicar → aviso "Guardé…".
    await chip(page, 'Sí, están bien');
    for (let i = 0; i < 3; i++) { await waitBot(page, /marcaste para confirmar/); await chip(page, 'Sí, está bien'); await sleep(250); }
    await waitBot(page, /precio de: «Placas para bruxismo»/);
    await chip(page, 'Sacarlo');
    await waitBot(page, /celular/);
    await page.fill('#config-chat .cfg-qinput .cfg-ta', '+59899123456');
    await page.click('#config-chat .cfg-qinput .cfg-send');
    await page.waitForSelector('#config-chat .cfg-apply', { timeout: 8000 });
    await page.click('#config-chat .cfg-apply');
    await page.waitForFunction(() => /^Guardé:/.test(document.getElementById('cfg-done-note').textContent), null, { timeout: 8000 });
    await page.evaluate(() => document.getElementById('config-chat').scrollIntoView({ block: 'start' }));
    await shot('3-aviso-guarde');
    await shot('3b-aviso-guarde-solo', '#config-chat');
    // Un cambio a mano: "Tenés cambios sin guardar".
    await page.evaluate(() => { document.getElementById('body-reglas').hidden = false; });
    await page.fill('#urgent_phone', '099 000 111').catch(() => {});
    await page.evaluate(() => document.getElementById('actions-bar').scrollIntoView({ block: 'end' }));
    await shot('4-cambios-sin-guardar');
    // Conversaciones: etiqueta "Prospecto".
    const db = new Database(path.join(DB_DIR, 'daxos.db'));
    const biz = db.prepare('SELECT business_id b FROM users WHERE email = ?').get(email).b;
    const c1 = db.prepare("INSERT INTO conversations (business_id, customer_id, label) VALUES (?, '59899111222', 'prospecto')").run(biz).lastInsertRowid;
    const c2 = db.prepare("INSERT INTO conversations (business_id, customer_id, label) VALUES (?, '59899333444', 'cliente')").run(biz).lastInsertRowid;
    for (const c of [c1, c2]) { db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', 'Hola, quería consultar por una limpieza')").run(c); db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', 'Hola. La limpieza de sarro sale $2.000.')").run(c); }
    db.close();
    page.on('dialog', (d) => d.accept().catch(() => {}));
    await page.goto(`${BASE}/conversations.html`, { waitUntil: 'networkidle' });
    await sleep(600);
    await shot('5-conversaciones-etiquetas');
    // Ayuda: antes de conectar (con un aviso abierto) y errores al conectar.
    await page.goto(`${BASE}/antes-de-conectar.html`, { waitUntil: 'networkidle' });
    await page.click('#lbl-1-no').catch(() => {});
    await sleep(300);
    await page.evaluate(() => { const a = document.getElementById('alert-1'); if (a) a.scrollIntoView({ block: 'center' }); });
    await shot('6-antes-de-conectar');
    await page.goto(`${BASE}/ayuda/conectar-whatsapp`, { waitUntil: 'networkidle' });
    await shot('7-ayuda-conectar');
    await ctx.close();
  }
  await browser.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
