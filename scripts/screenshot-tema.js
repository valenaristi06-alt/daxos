#!/usr/bin/env node
'use strict';
// Capturas del panel del dueño en pantalla oscura y clara, para revisar el tema a ojo y para
// comparar que la pantalla oscura no cambie. Levanta un servidor con datos de prueba.
//   SHOTS_DIR=/tmp/tema THEMES=dark,light node scripts/screenshot-tema.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3391;
const DB_DIR = '/tmp/shots-tema-db';
const SHOTS = process.env.SHOTS_DIR || '/tmp/shots-tema';
const THEMES = (process.env.THEMES || 'dark,light').split(',');
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
let srv = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { if (srv) try { srv.kill(); } catch (_) {} });

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const d = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json' };
    if (d) h['Content-Length'] = Buffer.byteLength(d);
    if (cookie) h.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: PORT, path: p, method, headers: h }, (x) => {
      let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => { let j = s; try { j = JSON.parse(s); } catch {} resolve({ status: x.statusCode, body: j, headers: x.headers }); });
    });
    r.on('error', reject); if (d) r.write(d); r.end();
  });
}
const cookieOf = (r) => ((r.headers['set-cookie'] || [])[0] || '').split(';')[0] || null;
async function launchChromium() {
  const c = ['playwright'];
  try { c.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'playwright')); } catch (_) {}
  for (const m of c) { try { return await require(m).chromium.launch(); } catch (_) {} }
  return null;
}
const mvd = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date(ms));
const D0 = mvd(Date.now()), D1 = mvd(Date.now() + 86_400_000);

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  const HOURS = JSON.stringify(Object.fromEntries([1, 2, 3, 4, 5, 6, 0].map((d) => [String(d), [['09:00', '13:00'], ['15:00', '20:00']]])));
  const owner = cookieOf(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' }));
  await req('PUT', '/api/business', { name: 'Consultorio de prueba', business_hours: HOURS,
    business_context: 'Consultorio odontológico con dos sedes. Ofrecemos prótesis, ortodoncia y limpiezas.',
    pricing_info: 'Limpieza: $2.000\nBlanqueamiento: $12.500\nPrimera consulta: sin costo',
    owner_rules: '- Hablá de vos, cercano.\n- No des diagnósticos.' }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), plan_expires_at = datetime('now', '+25 days'), subscription_status = 'active', agenda_enabled = 1,
    phone_number_id = '111', waba_id = '222', wa_access_token = 'tok', wa_provider = 'meta', wa_connected_at = datetime('now', '-9 days') WHERE id = ?`).run(id);
  await req('POST', '/auth/register', { email: 'admin@test.com', password: 'Passw0rd!admin' });
  const admin = cookieOf(await req('POST', '/admin/auth/login', { email: 'admin@test.com', password: 'Passw0rd!admin' }));
  await req('POST', `/admin/api/agenda-services/${id}`, { text: 'Ajuste: 15\nDiagnóstico: 15\nBlanqueamiento: 30' }, admin);
  const rows = (d) => [
    `${d}\t15:00\tGonzalo Arbiza\tResina\t099200001\t\t1`, `${d}\t15:30\tLudmila\tAjuste\t099200002\t\t1`, `${d}\t15:45\tIgnacio Alvarez\tAjuste\t099200003\t\t1`,
    `${d}\t16:00\tJessica Mazzeo\tEndodoncia\t099200004\tdebe $500\t1`, `${d}\t16:30\tAitana (maria b)\tAjuste\t099200005\t\t1`, `${d}\t17:00\tCorina (Bernardo)\tAjuste\t099200006\t\t1`,
    `${d}\t17:15\tThiago Martinez\tAjuste\t099200007\t\t1`, `${d}\t17:30\tLaura Miraballes\tResina\t099200008\t\t1`, `${d}\t17:45\tSandra Duarte\tAjuste\t099200009\t\t1`,
    `${d}\t18:00\tSandra y Fabri\tAjuste\t099200010\t\t2`, `${d}\t18:30\tJulia Sulivan\tAjuste\t099200011\t\t1`, `${d}\t18:45\tMaria Ferreria\tAjuste\t\t\t1`, `${d}\t19:00\tMiranda Casis\tControl\t099200012\t\t1`,
  ].join('\n');
  await req('POST', `/admin/api/agenda-import/${id}`, { text: rows(D0) + '\n' + rows(D1), apply: true }, admin);
  // Conversaciones de muestra.
  const cols = w.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  const mk = (phone, name, msgs, extra = {}) => {
    const cid = w.prepare('INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)').run(id, phone).lastInsertRowid;
    if (cols.includes('contact_name')) w.prepare('UPDATE conversations SET contact_name = ? WHERE id = ?').run(name, cid);
    for (const [k, v] of Object.entries(extra)) if (cols.includes(k)) w.prepare(`UPDATE conversations SET ${k} = ? WHERE id = ?`).run(v, cid);
    msgs.forEach(([role, content], i) => w.prepare(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, datetime('now', ?))`).run(cid, role, content, `-${(msgs.length - i) * 3} minutes`));
    return cid;
  };
  mk('59899300001', 'Lucía Pérez', [['user', 'Hola, ¿cuánto sale una limpieza?'], ['assistant', '¡Hola! La limpieza de sarro con profilaxis sale $2.000. ¿Querés coordinar una consulta?'], ['user', 'Sí, ¿tenés mañana de tarde?'], ['assistant', 'Para mañana tengo 15:00 y 16:30. ¿Cuál te queda mejor?']]);
  mk('59899300002', 'Martín Gómez', [['user', 'Me duele mucho una muela'], ['assistant', 'Ya le avisé al equipo, te escriben por acá.']], { needs_human: 1, label: 'cliente' });
  mk('59899300003', 'Carla', [['user', 'Gracias!'], ['assistant', '¡Gracias por escribirnos! Cuando quieras coordinar tu consulta, estamos para ayudarte.']], { label: 'prospecto' });
  w.close();

  const browser = await launchChromium();
  if (!browser) { console.error('sin Chromium'); process.exit(1); }
  const VPS = [{ name: 'pc', width: 1366, height: 850 }, { name: 'cel', width: 390, height: 800 }];
  for (const theme of THEMES) for (const vp of VPS) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, reducedMotion: 'reduce' });
    await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    await ctx.addInitScript((t) => { try { localStorage.setItem('daxos-theme', t); localStorage.setItem('daxos-agenda-view', 'day'); } catch (_) {} }, theme);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    const shot = async (name, opts = {}) => {
      if (ONLY.length && !ONLY.some((o) => name.includes(o))) return;
      await sleep(350);
      await page.screenshot({ path: path.join(SHOTS, `${theme}-${vp.name}-${name}.png`), fullPage: !!opts.full });
    };
    const go = async (url, sel) => { await page.goto(`http://localhost:${PORT}${url}`); if (sel) await page.waitForSelector(sel, { timeout: 10000 }).catch(() => {}); await sleep(900); };

    await go('/inicio.html', '#inicio-headline'); await shot('inicio', { full: true });
    await go('/dashboard.html', '.app-main'); await shot('config', { full: true });
    // Todas las tarjetas abiertas, para ver los formularios.
    for (const h of await page.$$('.cfg-card-header')) { await h.click().catch(() => {}); await sleep(80); }
    await page.evaluate(() => { if (window.toast) { window.toast('Cambios guardados', 'ok'); window.toast('No se pudo guardar', 'err'); } });
    await shot('config-abierta', { full: true });
    await go('/conversations.html', '.app-main'); await shot('conversaciones');
    const item = await page.$('.conv-item, .conv-list-item, [data-conv-id]');
    if (item) { await item.click().catch(() => {}); await sleep(700); await shot('conversacion-abierta');
      const tagBtn = await page.$('text=Etiquetas (para ordenar)'); if (tagBtn) { await tagBtn.click().catch(() => {}); await sleep(400); await shot('conversacion-etiquetas'); }
      await go('/conversations.html', '.app-main');
      const again = await page.$('.conv-item, .conv-list-item, [data-conv-id]'); if (again) { await again.click().catch(() => {}); await sleep(700); }
      const del = await page.$('.btn-reset-conv'); if (del) { await del.click().catch(() => {}); await sleep(400); await shot('conversacion-borrar'); }
      await page.evaluate(() => { if (window.toast) { window.toast('Cambios guardados', 'ok'); window.toast('No se pudo guardar', 'err'); } });
      await shot('conversacion-avisos'); }
    await go('/agenda.html', '#timeline .apt-block'); await shot('agenda-dia');
    await shot('agenda-dia-entera', { full: true });
    const blk = await page.$('#timeline .apt-block');
    if (blk) { await blk.click(); await sleep(500); await shot('agenda-detalle');
      const ed = await page.$(vp.width >= 1024 ? '#detail-panel-body #btn-detail-edit' : '#sheet-body #btn-detail-edit');
      if (ed) { await ed.click(); await sleep(300); await shot('agenda-editar'); }
      await page.click(vp.width >= 1024 ? '#detail-panel-close' : '#sheet-close').catch(() => {}); }
    const add = await page.$(vp.width >= 768 ? '#btn-add-apt-header' : '#btn-add-apt-fab');
    if (add) { await add.click().catch(() => {}); await sleep(900); await shot('agenda-agregar'); await page.click('#modal-close').catch(() => {}); }
    for (const v of ['week', 'month']) { const b = await page.$(`#btn-view-${v}`); if (b && await b.isVisible()) { await b.click(); await sleep(800); await shot(`agenda-${v === 'week' ? 'semana' : 'mes'}`); } }
    const cl = await page.$('#btn-clients'); if (cl && await cl.isVisible()) { await cl.click(); await sleep(700); await shot('agenda-clientes'); await page.click('#clients-close').catch(() => {}); }
    if (errors.length) console.log(`[${theme}-${vp.name}] errores de página:`, errors.join(' | '));
    await ctx.close();
  }
  await browser.close();
  console.log('listo:', fs.readdirSync(SHOTS).filter((f) => f.endsWith('.png')).length, 'capturas en', SHOTS);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
