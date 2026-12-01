#!/usr/bin/env node
'use strict';
// Navegador, flujo completo con el caso real (Dental Center):
// contar (pegar el texto + Enviar) → campos llenos al instante sin recargar → confirmar en el
// chat → Aplicar → el panel muestra lo guardado sin recargar → Guardar todo no borra nada →
// recargar muestra exactamente lo mismo. Además: conflicto con otra pestaña (no pisa), aviso de
// cambios sin guardar, y un horario viejo en texto no rompe el panel.
// Sin red: la extracción del modelo sale de scripts/fixtures/dental-center-extract.json.
// Capturas en SHOTS_DIR (por defecto /tmp/config-panel-sync-shots).
// Run: node scripts/test-config-panel-sync.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');
const Database = require('better-sqlite3');

const TEST_PORT = 3288;
const BASE = `http://localhost:${TEST_PORT}`;
const DB_DIR = '/tmp/test-config-panel-sync';
const SHOTS_DIR = process.env.SHOTS_DIR || '/tmp/config-panel-sync-shots';
const ROOT = path.join(__dirname, '..');
const DENTAL = fs.readFileSync(path.join(__dirname, 'fixtures', 'dental-center-texto.txt'), 'utf8').trim();
const EXTRACT = path.join(__dirname, 'fixtures', 'dental-center-extract.json');
let serverProc = null, passed = 0, failed = 0;
function cleanup() { if (serverProc) { try { serverProc.kill(); } catch (_) {} } try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {} }
process.on('exit', cleanup);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function assert(c, l, x = '') { if (c) { console.log(`  ✓ ${l}`); passed++; } else { console.error(`  ✗ ${l}${x ? ' — ' + String(x).slice(0, 400) : ''}`); failed++; } }
const J = JSON.stringify;
const DENTAL_HOURS = J({ 1: [['10:00', '13:00']], 2: [['10:00', '13:00']], 3: [['10:00', '13:00']], 4: [['15:30', '20:30']], 5: [['15:30', '20:30']] });

function req(method, p, body, cookie) {
  return new Promise((res, rej) => {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const r = http.request({ hostname: 'localhost', port: TEST_PORT, path: p, method, headers }, (x) => {
      let d = ''; x.on('data', c => d += c);
      x.on('end', () => { let b; try { b = JSON.parse(d); } catch { b = d; } res({ status: x.statusCode, body: b, sc: x.headers['set-cookie'] }); });
    });
    r.on('error', rej);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

// Lo que muestra el panel (todas las claves sincronizadas + celular).
const panelValues = (page) => page.evaluate(() => {
  const keys = ['name', 'business_context', 'website_url', 'owner_rules', 'owner_pause_hours', 'sales_examples', 'pause_keywords',
    'pause_reply_text', 'urgent_keywords', 'urgent_alert_enabled', 'business_hours', 'after_hours_instructions', 'urgent_phone',
    'response_delay', 'response_mode', 'pricing_info', 'survey_answers.objeciones_precio', 'survey_answers.prioridad',
    'survey_answers.sin_respuesta', 'survey_answers.largo_mensajes', 'style_profile.tono', 'style_profile.uso_emojis', 'owner_phone'];
  const o = {}; for (const k of keys) o[k] = panelSync.norm(k, panelSync.get(k)); return o;
});
const dbBiz = (email) => {
  const db = new Database(path.join(DB_DIR, 'daxos.db'), { readonly: true });
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const b = u && u.business_id ? db.prepare('SELECT * FROM businesses WHERE id = ?').get(u.business_id) : null;
  db.close();
  return { u, b };
};

async function openCards(page) {
  await page.evaluate(() => {
    for (const id of ['body-negocio', 'body-horarios', 'body-habla', 'body-reglas']) {
      const body = document.getElementById(id); if (!body) continue;
      body.hidden = false;
      const h = document.querySelector(`.cfg-card-header[aria-controls="${id}"]`); if (h) h.setAttribute('aria-expanded', 'true');
    }
  });
}
async function shot(page, name) {
  // Sin scroll horizontal (en celular la página no puede ser más ancha que la pantalla).
  const ov = await page.evaluate(() => {
    const W = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= W) return null;
    const m = document.querySelector('.app-main'); const prev = m.style.minWidth; m.style.minWidth = '0';
    const out = []; document.querySelectorAll('.app-main *').forEach(e => { if (e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'visible') out.push((e.id || String(e.className).split(' ')[0] || e.tagName) + ' ' + e.scrollWidth + '>' + e.clientWidth); });
    m.style.minWidth = prev;
    const far = []; document.querySelectorAll('body *').forEach(e => { const r = e.getBoundingClientRect(); if (r.width > 0 && r.right > W + 1 && ![...e.children].some(c => c.getBoundingClientRect().right > W + 1)) far.push((e.id || String(e.className).split(' ')[0] || e.tagName) + '@' + Math.round(r.left) + '-' + Math.round(r.right)); });
    // Quién ensancha: ocultar de a un elemento y ver si se va el desborde (bajando por el árbol).
    let node = document.querySelector('.app-main'), trail = [];
    for (let depth = 0; depth < 12 && node; depth++) {
      let found = null;
      for (const c of node.children) {
        const d = c.style.display; c.style.display = 'none';
        const fixed = document.documentElement.scrollWidth <= W;
        c.style.display = d;
        if (fixed) { found = c; break; }
      }
      if (!found) break;
      trail.push(found.id || String(found.className).split(' ')[0] || found.tagName);
      node = found;
    }
    return { W, sw: document.documentElement.scrollWidth, out: out.slice(-6), trail };
  });
  assert(!ov, `${name}: sin scroll horizontal`, JSON.stringify(ov));
  const file = path.join(SHOTS_DIR, name);
  await page.screenshot({ path: file, fullPage: true });
  console.log(`  📸 ${file}`);
}
async function clickChip(page, label) {
  await page.locator('#config-chat .cfg-chip', { hasText: label }).first().click();
}
async function waitQuestion(page, re) {
  await page.waitForFunction((src) => {
    const b = [...document.querySelectorAll('#cfg-chat-msgs .cfg-bub--bot')].pop();
    return b && new RegExp(src).test(b.textContent);
  }, re.source, { timeout: 8000 });
}

async function flow(browser, vp) {
  console.log(`\n--- ${vp.name} (${vp.w}x${vp.h}) ---`);
  const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: vp.dpr || 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const email = `dental-${vp.name}@t.com`;
  await page.goto(`${BASE}/register.html`);
  await page.fill('#email', email);
  await page.fill('#password', 'Passw0rd!test');
  await Promise.all([page.waitForURL(/inicio\.html/, { timeout: 8000 }).catch(() => {}), page.click('#btn')]);
  await page.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#config-chat .cfg-ta', { timeout: 8000 });
  await openCards(page);
  const empty = await panelValues(page);
  assert(!empty.name && !empty.business_context && !empty.business_hours && !empty.owner_rules, `${vp.name}: antes — campos vacíos`);
  await shot(page, `1-antes-${vp.name}.png`);

  // ── Contar: pegar el texto y Enviar (nada más) ──
  await page.fill('#config-chat .cfg-ta', DENTAL);
  await page.click('#config-chat .cfg-send');
  await page.waitForSelector('#cfg-done-note', { state: 'visible', timeout: 10000 });
  await waitQuestion(page, /Entendí estos precios/);
  const live = await panelValues(page);
  assert(live.name === 'Dental Center', `${vp.name}: Tu negocio → nombre al instante`, live.name);
  assert(/Dra\. Marengo/.test(live.business_context) && /Sedes: Salinas — Gualconda/.test(live.business_context), `${vp.name}: Tu negocio → qué hacés + sedes`);
  assert(live.business_hours === DENTAL_HOURS, `${vp.name}: Horarios → días y horas en el editor`, live.business_hours);
  assert(/Lun a Mié 10:00–13:00/.test(live.after_hours_instructions), `${vp.name}: Horarios → qué hacer cuando cerrados`);
  assert(live['style_profile.tono'] === 'cercano' && live['survey_answers.largo_mensajes'] === 'corto' && live['style_profile.uso_emojis'] === 'moderado', `${vp.name}: Cómo habla → tono, largo, emojis`);
  assert(/No des turnos con día y hora/.test(live.owner_rules) && /Medios de pago:/.test(live.owner_rules) && /Preguntas frecuentes:/.test(live.owner_rules), `${vp.name}: Reglas → reglas + pagos + preguntas frecuentes`);
  assert(!live.pricing_info, `${vp.name}: precios NO se llenan sin confirmar`);
  assert(!/13\.800|15\.500|18\.500/.test(J(live)), `${vp.name}: lo marcado [CONFIRMAR] (precios de brackets) no se llenó en ningún campo`);
  const ui = await page.evaluate(() => ({
    note: document.getElementById('cfg-done-note').textContent,
    tags: [...document.querySelectorAll('.ai-tag')].map(t => t.textContent),
    styleVisible: getComputedStyle(document.getElementById('style-card')).display !== 'none',
    unsaved: getComputedStyle(document.getElementById('unsaved-note')).display !== 'none',
  }));
  assert(/^Completé: Tu negocio, Horarios, Cómo habla, Reglas/.test(ui.note), `${vp.name}: aviso "Completé: Tu negocio, Horarios, Cómo habla, Reglas…"`, ui.note);
  assert(ui.tags.length >= 5 && ui.tags.every(t => /^Completado por el asistente · (de lo que escribiste|lo supuse) · sin guardar$/.test(t)), `${vp.name}: campos marcados "Completado por el asistente · <origen> · sin guardar"`, J(ui.tags));
  assert(ui.tags.some(t => /lo supuse/.test(t)), `${vp.name}: lo deducido dice "lo supuse"`);
  assert(ui.styleVisible, `${vp.name}: tarjeta "Así hablás" visible con el tono`);
  assert(ui.unsaved, `${vp.name}: "Tenés cambios sin guardar" visible`);
  assert(!dbBiz(email).b.business_context, `${vp.name}: todavía no se guardó nada en la base`);
  await shot(page, `2-despues-de-enviar-${vp.name}.png`);

  // ── Chat: confirmar precios y lo marcado, de a uno ──
  await clickChip(page, 'Sí, están bien');
  await waitQuestion(page, /Metálicos/);
  assert(/^[\s\S]*pricing/.test('pricing') && (await panelValues(page)).pricing_info.includes('Limpieza de sarro'), `${vp.name}: precios confirmados → se llenan`);
  await clickChip(page, 'Sí, está bien');
  await waitQuestion(page, /Cerámicos/);
  await clickChip(page, 'Sí, está bien');
  await waitQuestion(page, /zafiro/);
  await clickChip(page, 'Corregir');
  const pre = await page.inputValue('#config-chat .cfg-qinput .cfg-ta');
  assert(/De zafiro: \$18\.500/.test(pre), `${vp.name}: "Corregir" trae el texto para editar`);
  await page.fill('#config-chat .cfg-qinput .cfg-ta', 'Ortodoncia (brackets) — De zafiro: $19.000 (1 persona) / $21.000 (2 personas)');
  await page.click('#config-chat .cfg-qinput .cfg-send');
  await waitQuestion(page, /precio de: «Placas para bruxismo»/);
  await clickChip(page, 'Completar');
  await page.fill('#config-chat .cfg-qinput .cfg-ta', 'Placas para bruxismo: $4.500');
  await page.click('#config-chat .cfg-qinput .cfg-send');
  await waitQuestion(page, /celular/);
  const asked = await page.evaluate(() => document.querySelector('#cfg-chat-msgs .cfg-bub--bot').textContent);
  assert(/celular/.test(asked), `${vp.name}: después solo pregunta lo que falta (celular)`);
  await page.fill('#config-chat .cfg-qinput .cfg-ta', '+59899123456');
  await page.click('#config-chat .cfg-qinput .cfg-send');
  await page.waitForSelector('#config-chat .cfg-apply', { timeout: 8000 });
  const beforeApply = await panelValues(page);
  assert(/Metálicos: \$13\.800/.test(beforeApply.pricing_info) && /De zafiro: \$19\.000/.test(beforeApply.pricing_info) && /Placas para bruxismo: \$4\.500/.test(beforeApply.pricing_info), `${vp.name}: confirmados/corregidos → Precios`);
  assert(beforeApply.owner_phone === '+59899123456', `${vp.name}: celular → Cuándo avisarte`);

  // ── Aplicar: base + panel, sin recargar ──
  await page.click('#config-chat .cfg-apply');
  await page.waitForFunction(() => /^Guardé:/.test(document.getElementById('cfg-done-note').textContent), null, { timeout: 8000 });
  const { b, u } = dbBiz(email);
  assert(b.name === 'Dental Center' && /Dra\. Marengo/.test(b.business_context), `${vp.name}: base — Tu negocio`);
  assert(b.business_hours === DENTAL_HOURS, `${vp.name}: base — horario en formato estructurado`, b.business_hours);
  assert(JSON.parse(b.style_profile).tono === 'cercano' && JSON.parse(b.survey_answers).largo_mensajes === 'corto', `${vp.name}: base — Cómo habla`);
  assert(/No des turnos/.test(b.owner_rules) && /Preguntas frecuentes/.test(b.owner_rules), `${vp.name}: base — Reglas`);
  assert(/Placas para bruxismo: \$4\.500/.test(b.pricing_info) && u.phone === '+59899123456', `${vp.name}: base — precios confirmados y celular`);
  const afterApply = await panelValues(page);
  assert(J(afterApply) === J(beforeApply), `${vp.name}: el panel muestra lo mismo que se guardó, sin recargar`, J(afterApply).slice(0, 300));
  const ui2 = await page.evaluate(() => ({
    tags: [...document.querySelectorAll('.ai-tag')].map(t => t.textContent),
    unsaved: getComputedStyle(document.getElementById('unsaved-note')).display !== 'none',
  }));
  assert(ui2.tags.length >= 5 && ui2.tags.every(t => !/sin guardar/.test(t)) && ui2.tags.some(t => /lo supuse/.test(t)), `${vp.name}: resaltado con origen ("de lo que escribiste" / "lo supuse"), ya guardado`, J(ui2.tags));
  assert(!ui2.unsaved, `${vp.name}: sin cambios pendientes después de aplicar`);
  assert(await page.evaluate(() => !/Información del negocio/.test(document.getElementById('activation-panel').textContent) || !!document.querySelector('#activation-panel .activation-step--done .step-label') && [...document.querySelectorAll('#activation-panel .activation-step--done .step-label')].some(e => /Información del negocio/.test(e.textContent))), `${vp.name}: pasos de activación al día sin recargar`);
  await shot(page, `3-despues-de-aplicar-${vp.name}.png`);

  // ── Guardar todo no borra nada ──
  const dbBefore = J(dbBiz(email).b);
  await page.click('#btn-save');
  await page.waitForSelector('#save-success-banner', { state: 'visible', timeout: 5000 });
  const dbAfter = J(dbBiz(email).b);
  assert(dbAfter === dbBefore, `${vp.name}: "Guardar todo" sin cambios → la base queda idéntica`);
  // Un cambio a mano: solo eso se guarda.
  await page.fill('#urgent_phone', '099 000 111');
  await page.click('#btn-save');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('unsaved-note')).display === 'none', null, { timeout: 5000 });
  const b2 = dbBiz(email).b;
  const strip = (x) => { const o = { ...x }; delete o.urgent_phone; delete o.updated_at; delete o.style_profile; return J(o); };
  assert(b2.urgent_phone === '099 000 111' && strip(b2) === strip(JSON.parse(dbBefore)), `${vp.name}: "Guardar todo" con un cambio → solo cambia ese campo`);

  // ── Recargar: exactamente lo mismo ──
  const beforeReload = await panelValues(page);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('name').value !== '', null, { timeout: 8000 });
  await sleep(500);
  const afterReload = await panelValues(page);
  assert(J(afterReload) === J(beforeReload), `${vp.name}: recargar muestra exactamente lo mismo`, J({ beforeReload, afterReload }).slice(0, 500));
  await openCards(page);
  await page.click('#btn-save');
  await page.waitForSelector('#save-success-banner', { state: 'visible', timeout: 5000 });
  assert(J(dbBiz(email).b) === J(b2) || strip(dbBiz(email).b) === strip(b2), `${vp.name}: "Guardar todo" después de recargar no borra nada`);

  // ── Otra pestaña cambió lo mismo → avisa, no pisa ──
  const cookie = (await ctx.cookies()).map(c => `${c.name}=${c.value}`).join('; ');
  const other = await req('PATCH', '/api/business', { changes: { owner_rules: b2.owner_rules + '\n- Regla de otra pestaña' }, base: { owner_rules: b2.owner_rules } }, cookie);
  assert(other.status === 200, `${vp.name}: otra pestaña guardó reglas`);
  await page.fill('#owner_rules', b2.owner_rules + '\n- Regla escrita acá');
  assert(await page.evaluate(() => getComputedStyle(document.getElementById('unsaved-note')).display !== 'none'), `${vp.name}: editar → "Tenés cambios sin guardar"`);
  await page.click('#btn-save');
  await page.waitForSelector('#save-error-banner .btn-conflict', { timeout: 5000 });
  const banner = await page.textContent('#save-error-banner');
  assert(/cambió en otra pestaña o lo guardó el asistente: Reglas\. No pisé nada/.test(banner), `${vp.name}: aviso de conflicto con el campo`, banner);
  assert(/Regla de otra pestaña/.test(dbBiz(email).b.owner_rules) && !/Regla escrita acá/.test(dbBiz(email).b.owner_rules), `${vp.name}: conflicto → la base no se pisó`);
  if (vp.name === '390') await shot(page, `4-conflicto-${vp.name}.png`);
  await page.click('#save-error-banner [data-a="load"]');
  assert(/Regla de otra pestaña/.test(await page.inputValue('#owner_rules')), `${vp.name}: "Traer lo nuevo" carga lo de la otra pestaña`);

  // ── Irse con cambios sin guardar → aviso ──
  await page.fill('#name', 'Dental Center Uy');
  let beforeUnload = false;
  page.on('dialog', async (d) => { if (d.type() === 'beforeunload') beforeUnload = true; await d.dismiss().catch(() => {}); });
  await page.close({ runBeforeUnload: true });
  await sleep(600);
  assert(beforeUnload, `${vp.name}: irse con cambios sin guardar → el navegador avisa`);

  // ── Un horario viejo en texto no rompe el panel ──
  const db = new Database(path.join(DB_DIR, 'daxos.db'));
  db.prepare('UPDATE businesses SET business_hours = ? WHERE id = ?').run('De mañana y de tarde', b2.id);
  db.close();
  const page2 = await ctx.newPage();
  const errors2 = [];
  page2.on('pageerror', (e) => errors2.push(e.message));
  await page2.goto(`${BASE}/dashboard.html`, { waitUntil: 'networkidle' });
  await page2.waitForFunction(() => document.getElementById('name').value !== '', null, { timeout: 8000 });
  const rob = await page2.evaluate(() => ({
    warn: (document.getElementById('warn-business_hours') || {}).textContent || '',
    name: document.getElementById('name').value, after: document.getElementById('after_hours_instructions').value,
    urgent: document.getElementById('urgent_phone').value, rules: document.getElementById('owner_rules').value,
    bh: collectBhJSON(),
  }));
  assert(/formato inesperado/.test(rob.warn) && /De mañana y de tarde/.test(rob.warn), `${vp.name}: horario raro → ese campo vacío con aviso`, rob.warn);
  assert(rob.bh === null && rob.name === 'Dental Center' && /Lun a Mié/.test(rob.after) && rob.urgent === '099 000 111' && /No des turnos/.test(rob.rules), `${vp.name}: todos los demás campos cargan igual`, J(rob));
  if (vp.name === '1440') await shot(page2, `5-horario-raro-${vp.name}.png`);
  assert(!errors.length && !errors2.length, `${vp.name}: sin errores de JavaScript`, J([...errors, ...errors2]));
  await ctx.close();
}

(async () => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  serverProc = spawn('node', ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(TEST_PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test', DAXOS_TEST_HARNESS: '1', RAILWAY_ENVIRONMENT: '', CONFIG_CHAT_FAKE_EXTRACT: EXTRACT }, stdio: ['ignore', 'ignore', 'pipe'] });
  serverProc.stderr.on('data', d => { const s = String(d); if (/Error|throw/.test(s)) process.stderr.write('[srv] ' + s); });
  for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(500); }
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    for (const vp of [{ name: '1440', w: 1440, h: 900 }, { name: '390', w: 390, h: 844, dpr: 2 }]) await flow(browser, vp);
  } finally { await browser.close(); }
  console.log(`\nPanel sync (navegador) — ${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); cleanup(); process.exit(1); });
