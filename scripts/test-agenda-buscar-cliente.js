#!/usr/bin/env node
'use strict';
// Al cargar un turno a mano, el cliente que ya vino se busca por el nombre y el celular se
// completa solo (caso real de un consultorio: el formulario pedía el celular cada vez, aunque el
// paciente ya estuviera cargado).
//  1. En el formulario va primero el nombre. Al escribirlo aparecen los clientes que ya vinieron.
//  2. Tocar uno completa el nombre y el celular, a la vista. El turno se guarda con ese celular.
//  3. Si después se escribe OTRO nombre, el celular elegido se saca: al celular del turno le
//     llega el aviso, y no le puede llegar a otra persona.
//  4. Solo aparecen clientes del propio negocio, y solo los que tienen celular.
//  5. Desde "Clientes" se le puede agendar un turno a alguien sin volver a escribir nada.
// Run: node scripts/test-agenda-buscar-cliente.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3398;
const DB_DIR = '/tmp/test-agenda-buscar-cliente';
const SHOTS = process.env.SHOTS_DIR || '';
let passed = 0, failed = 0, srv = null;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 700) : '')); failed++; } };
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
const D = (n) => mvd(Date.now() + n * 86_400_000);
const D1 = D(1), D2 = D(2);
const utc = (d, hhmm) => new Date(`${d}T${hhmm}:00-03:00`).toISOString();

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  const HOURS = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['10:00', '13:00'], ['15:00', '20:30']]])));
  const owner = cookieOf(await req('POST', '/auth/register', { email: 'dental@test.com', password: 'Clave1234!', name: 'Dental' }));
  await req('PUT', '/api/business', { name: 'Dental Test', business_hours: HOURS }, owner);
  const id = (await req('GET', '/api/business', null, owner)).body.id;
  const other = cookieOf(await req('POST', '/auth/register', { email: 'otro@test.com', password: 'Clave1234!', name: 'Otro' }));
  await req('PUT', '/api/business', { name: 'Otro', business_hours: HOURS }, other);
  const otherId = (await req('GET', '/api/business', null, other)).body.id;
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1, agenda_capacity = 1, agenda_slot_min = 30 WHERE id IN (?, ?)`).run(id, otherId);
  const add = (b, c = owner) => req('POST', '/api/agenda/appointments', { durationMin: 15, date: D1, ...b }, c);
  const at = (d, hhmm) => w.prepare("SELECT id, customer_phone, client_name, starts_at FROM agenda_appointments WHERE business_id = ? AND starts_at = ? AND status = 'confirmed'").get(id, utc(d, hhmm));

  // Clientes que ya vinieron (todos con turno mañana).
  const XSS = 'Marta <img src=x onerror=alert(1)>';
  const seed = [
    ['María Pérez', '098 111 222', '10:00'], ['Mario Gómez', '099 333 444', '10:15'],
    ['Juan Pérez', '098 111 222', '10:30'],          // el hijo, con el celular de la madre
    ['José Ñandú', '094 555 666', '10:45'], ['Ana Brasil', '5511987654321', '11:00'], [XSS, '097 000 111', '11:15'],
    ['Marcos Uno', '091 100 001', '11:30'], ['Marcos Dos', '091 100 002', '11:45'], ['Marcos Tres', '091 100 003', '12:00'],
    ['Marcos Cuatro', '091 100 004', '12:15'], ['Marcos Cinco', '091 100 005', '12:30'], ['Marcos Seis', '091 100 006', '12:45'],
  ];
  let seeded = 0;
  for (const [clientName, customerPhone, time] of seed) { const r = await add({ clientName, customerPhone, time }); if (r.status === 200) seeded++; }
  await add({ clientName: 'María Ajena', customerPhone: '091 000 000', time: '10:00' }, other);
  // Una clienta que vino por Instagram: no tiene celular, no sirve para completar el formulario.
  w.prepare("INSERT INTO agenda_appointments (business_id, customer_phone, client_name, starts_at, ends_at, status) VALUES (?, 'ig_17841400000000', 'Marina Insta', ?, ?, 'confirmed')").run(id, utc(D1, '15:00'), utc(D1, '15:15'));
  ok('negocio listo con sus clientes', !!id && seeded === seed.length, `${seeded}/${seed.length}`);
  let r = await req('GET', '/api/agenda/clients', null, owner);
  ok('la base de clientes es del propio negocio (no trae los de otro)', r.status === 200 && r.body.clients.some((c) => c.name === 'Mario Gómez') && !r.body.clients.some((c) => /Ajena/.test(c.names || c.name || '')));
  ok('sin sesión no se ve la base de clientes', (await req('GET', '/api/agenda/clients')).status === 401);

  console.log('\nPantalla');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  for (const vp of [{ width: 1366, height: 800, name: 'escritorio', t: ['16:00', '16:30', '17:00'], tel: '097 777 881' }, { width: 390, height: 800, name: 'celular', t: ['18:00', '18:30', '19:00'], tel: '097 777 882' }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies([{ name: owner.split('=')[0], value: owner.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    let dialogs = 0; page.on('dialog', (d) => { dialogs++; d.dismiss().catch(() => {}); });
    await page.goto(`http://localhost:${PORT}/agenda.html`);
    await page.evaluate(() => { try { localStorage.setItem('daxos-agenda-view', 'day'); localStorage.setItem('daxos-agenda-big', '0'); } catch (_) {} });
    await page.reload();
    await page.waitForSelector('#timeline .timeline-hour', { timeout: 10000 });
    await page.click('#btn-next'); await page.click('#btn-next');          // D2: día sin turnos
    await sleep(300);
    const openAdd = async () => { await page.click(vp.width >= 1024 ? '#btn-add-apt-header' : '#btn-add-apt-fab'); await page.waitForSelector('#m-slots .slot-btn', { timeout: 8000 }); };
    const rows = () => page.$$eval('#m-known .known-row', (els) => els.map((e) => `${e.querySelector('b').textContent}|${e.querySelector('span').textContent}`));
    const typeName = async (v, expectRows = true) => {
      await page.fill('#m-name', v);
      if (expectRows) await page.waitForSelector('#m-known:not([hidden]) .known-row', { timeout: 5000 }).catch(() => {});
      else await sleep(250);
      return rows();
    };
    const pick = (name) => page.evaluate((n) => [...document.querySelectorAll('#m-known .known-row')].find((b) => b.querySelector('b').textContent === n).click(), name);
    const form = () => page.evaluate(() => ({ name: document.getElementById('m-name').value, phone: document.getElementById('m-phone').value, hint: document.getElementById('m-phone-hint').textContent,
      listHidden: document.getElementById('m-known').hidden || getComputedStyle(document.getElementById('m-known')).display === 'none', open: document.getElementById('apt-modal').classList.contains('open'),
      err: getComputedStyle(document.getElementById('modal-error')).display !== 'none' ? document.getElementById('modal-error').textContent : '' }));
    const save = async () => { await page.click('#modal-save'); await page.waitForFunction(() => !document.getElementById('apt-modal').classList.contains('open'), null, { timeout: 8000 }).catch(() => {}); };
    const closeNotice = async () => { await page.waitForSelector('#notice-failed-overlay', { timeout: 4000 }).catch(() => {}); await page.evaluate(() => document.getElementById('notice-failed-overlay')?.remove()); };

    // ── El formulario ──
    await openAdd();
    const first = await page.evaluate(() => ({ nameFirst: !!(document.getElementById('m-name').compareDocumentPosition(document.getElementById('m-phone')) & Node.DOCUMENT_POSITION_FOLLOWING),
      hint: document.getElementById('m-name-hint').textContent, hintShown: getComputedStyle(document.getElementById('m-name-hint')).display !== 'none' }));
    let f = await form();
    ok(`${vp.name}: primero va el nombre, con la ayuda de que el celular se completa solo`, first.nameFirst && first.hintShown && /elegilo de la lista/.test(first.hint) && /celular se completa solo/.test(first.hint), JSON.stringify(first));
    ok(`${vp.name}: el formulario arranca vacío y sin lista`, f.name === '' && f.phone === '' && f.listHidden && f.hint === 'Ej: 098 123 456', JSON.stringify(f));
    ok(`${vp.name}: con una sola letra todavía no busca`, (await typeName('m', false)).length === 0);

    let list = await typeName('ma');
    const more = await page.evaluate(() => [...document.querySelectorAll('#m-known .known-title')].map((e) => e.textContent));
    ok(`${vp.name}: al escribir "ma" aparecen clientes que ya vinieron, en orden alfabético`, list.length > 0 && list.every((x) => /^Mar/.test(x)) && list.join('|') === [...list].sort((a, b) => a.localeCompare(b, 'es')).join('|'), list.join(' / '));
    ok(`${vp.name}: muestra como mucho 6 y avisa que hay más`, list.length === 6 && more.some((t) => /^Hay \d+ más\. Escribí más letras del nombre\.$/.test(t)), `${list.length} · ${more.join(' / ')}`);
    list = await typeName('mari');
    ok(`${vp.name}: con más letras quedan los que son, cada uno con su celular`, list.includes('María Pérez|098 111 222') && list.includes('Mario Gómez|099 333 444') && list.length === 2, list.join(' / '));
    ok(`${vp.name}: no aparecen clientes de otro negocio ni los que no tienen celular`, !list.some((x) => /Ajena|Insta/.test(x)) && (await typeName('marina', false)).length === 0 && (await typeName('ajena', false)).length === 0);
    list = await typeName('maria');
    ok(`${vp.name}: encuentra aunque se escriba sin tilde ("maria")`, list.length === 1 && list[0] === 'María Pérez|098 111 222', list.join(' / '));
    list = await typeName('jose nan');
    ok(`${vp.name}: y con ñ ("jose nan" → José Ñandú)`, list.length === 1 && list[0] === 'José Ñandú|094 555 666', list.join(' / '));
    list = await typeName('perez');
    ok(`${vp.name}: busca también por el apellido, y trae a quien comparte el celular (madre e hijo)`, list.includes('María Pérez|098 111 222') && list.includes('Juan Pérez|098 111 222'), list.join(' / '));
    list = await typeName('marta');
    const safe = await page.evaluate(() => ({ imgs: document.querySelectorAll('#m-known img').length, txt: document.querySelector('#m-known .known-row b')?.textContent }));
    ok(`${vp.name}: un nombre con símbolos se muestra como texto`, safe.imgs === 0 && /<img/.test(safe.txt || '') && dialogs === 0, JSON.stringify(safe));

    // ── Elegir y guardar ──
    await typeName('maria');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `buscar-${vp.name}.png`) });
    await pick('María Pérez');
    f = await form();
    ok(`${vp.name}: al tocarlo se completan el nombre y el celular, y la lista se cierra`, f.name === 'María Pérez' && f.phone === '098 111 222' && f.listHidden, JSON.stringify(f));
    ok(`${vp.name}: queda escrito de quién es ese celular`, f.hint === 'Es el celular de María Pérez, ya estaba cargado ✓', f.hint);
    await page.click(`#m-slots .slot-btn[data-time="${vp.t[0]}"]`);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `elegido-${vp.name}.png`) });
    await save();
    let saved = at(D2, vp.t[0]);
    ok(`${vp.name}: el turno se guarda con el celular de esa persona, sin haberlo escrito`, saved?.customer_phone === '59898111222' && saved.client_name === 'María Pérez', JSON.stringify(saved));
    await closeNotice();

    // ── Que el aviso no le llegue a otra persona ──
    await openAdd();
    f = await form();
    ok(`${vp.name}: un formulario nuevo vuelve a empezar vacío`, f.name === '' && f.phone === '' && f.hint === 'Ej: 098 123 456', JSON.stringify(f));
    await typeName('mario'); await pick('Mario Gómez');
    await typeName('Mario Gómez (control)', false);
    f = await form();
    ok(`${vp.name}: agregarle algo al nombre elegido no saca el celular`, f.phone === '099 333 444' && /Mario Gómez/.test(f.hint) && f.listHidden, JSON.stringify(f));
    await typeName('Ana Nueva', false);
    f = await form();
    ok(`${vp.name}: si después se escribe otro nombre, el celular elegido se saca`, f.phone === '' && f.hint === 'Ej: 098 123 456', JSON.stringify(f));
    await typeName('mario'); await pick('Mario Gómez');
    await page.fill('#m-phone', '099 333 445');
    f = await form();
    ok(`${vp.name}: si se corrige el celular a mano, deja de decir que es el de esa persona`, f.hint === 'Ej: 098 123 456' && f.phone === '099 333 445', JSON.stringify(f));
    await page.click('#modal-cancel');

    // ── Nombre de alguien que ya vino, sin tocar la lista y sin celular ──
    await openAdd();
    await typeName('Mario Gómez');
    await page.click(`#m-slots .slot-btn[data-time="${vp.t[1]}"]`);
    await page.click('#modal-save');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('modal-error')).display !== 'none', null, { timeout: 5000 }).catch(() => {});
    f = await form();
    ok(`${vp.name}: sin celular no guarda, y explica que lo toque en la lista`, f.open && /Falta el teléfono/.test(f.err) && /tocá su nombre en la lista/.test(f.err) && !f.listHidden && !at(D2, vp.t[1]), JSON.stringify(f));
    await pick('Mario Gómez');
    f = await form();
    ok(`${vp.name}: al tocarlo se completa y el mensaje se va`, f.phone === '099 333 444' && f.err === '', JSON.stringify(f));
    const fits = await page.evaluate(() => { const m = document.getElementById('apt-modal'); return document.documentElement.scrollWidth <= innerWidth + 1 && m.scrollWidth <= m.clientWidth + 1; });
    await page.click('#modal-cancel');

    // ── Cliente nuevo: todo sigue igual ──
    await openAdd();
    const nuevo = `Zulma Nueva ${vp.name}`;
    list = await typeName(nuevo, false);
    f = await form();
    ok(`${vp.name}: con un cliente nuevo no aparece ninguna lista`, list.length === 0 && f.listHidden);
    await page.click(`#m-slots .slot-btn[data-time="${vp.t[1]}"]`);
    await page.click('#modal-save');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('modal-error')).display !== 'none', null, { timeout: 5000 }).catch(() => {});
    ok(`${vp.name}: a un cliente nuevo le sigue pidiendo el teléfono`, (await form()).err === 'Ingresá el teléfono. Ej: 098 123 456.', (await form()).err);
    await page.fill('#m-phone', vp.tel);
    await save();
    saved = at(D2, vp.t[1]);
    ok(`${vp.name}: el cliente nuevo se guarda con el celular escrito`, saved?.client_name === nuevo && saved.customer_phone === '598' + vp.tel.replace(/\D/g, '').slice(1), JSON.stringify(saved));
    await closeNotice();
    await openAdd();
    list = await typeName('zulma nueva ' + vp.name.slice(0, 3));
    ok(`${vp.name}: y la próxima vez ya aparece en la lista`, list.includes(`${nuevo}|${vp.tel}`), list.join(' / '));

    // ── Celular de otro país: se guarda igual que estaba ──
    list = await typeName('ana bra');
    await pick('Ana Brasil');
    await page.click(`#m-slots .slot-btn[data-time="${vp.t[2]}"]`);
    await save();
    saved = at(D2, vp.t[2]);
    ok(`${vp.name}: un celular de otro país se completa y se guarda igual`, list.includes('Ana Brasil|5511987654321') && saved?.customer_phone === '5511987654321' && saved.client_name === 'Ana Brasil', JSON.stringify(saved) + ' ' + list.join(' / '));
    await closeNotice();

    // ── Pantalla ──
    await openAdd();
    await typeName('mar');
    const lay = await page.evaluate(() => { const m = document.getElementById('apt-modal'), b = document.getElementById('m-known').getBoundingClientRect(), mb = m.getBoundingClientRect();
      const rowsH = [...document.querySelectorAll('#m-known .known-row')].map((x) => x.getBoundingClientRect().height);
      return { noOverflow: document.documentElement.scrollWidth <= innerWidth + 1 && m.scrollWidth <= m.clientWidth + 1, inside: b.left >= mb.left - 1 && b.right <= mb.right + 1, minRow: Math.min(...rowsH), top: mb.top, bottom: mb.bottom, h: innerHeight }; });
    ok(`${vp.name}: la lista entra en el formulario sin desbordar y cada nombre es fácil de tocar`, fits && lay.noOverflow && lay.inside && lay.minRow >= 44 && lay.top >= 0 && lay.bottom <= lay.h + 1, JSON.stringify(lay));
    if (SHOTS) { await sleep(500); await page.screenshot({ path: path.join(SHOTS, `lista-${vp.name}.png`) }); }
    await page.click('#modal-cancel');
    ok(`${vp.name}: al cerrar el formulario la lista no queda colgada`, await page.evaluate(() => document.getElementById('m-known').hidden && !document.querySelector('#m-known .known-row')));

    // ── Mover un turno: ahí no se busca a nadie ──
    await page.evaluate((n) => [...document.querySelectorAll('#timeline .apt-block')].find((b) => b.textContent.includes(n)).click(), nuevo);
    await page.waitForSelector('#btn-detail-move', { timeout: 5000 }).catch(() => {});
    const moveBtn = await page.$('#btn-detail-move');
    if (moveBtn) {
      await moveBtn.click();
      await page.waitForSelector('#m-slots .slot-btn', { timeout: 8000 });
      const mv = await page.evaluate(() => ({ title: document.getElementById('modal-title').textContent, hintShown: getComputedStyle(document.getElementById('m-name-hint')).display !== 'none',
        listHidden: document.getElementById('m-known').hidden, disabled: document.getElementById('m-name').disabled && document.getElementById('m-phone').disabled, name: document.getElementById('m-name').value }));
      ok(`${vp.name}: al mover un turno no aparece la búsqueda`, mv.title === 'Mover turno' && !mv.hintShown && mv.listHidden && mv.disabled && mv.name === nuevo, JSON.stringify(mv));
      await page.click('#modal-cancel');
    } else ok(`${vp.name}: encuentra el botón de mover`, false);
    await page.evaluate(() => { document.getElementById('detail-close')?.click(); document.getElementById('sheet-close')?.click(); });

    // ── Desde "Clientes" ──
    const clientsBtn = await page.evaluate(() => { const b = document.getElementById('btn-clients'); return !!b && !b.hidden && b.getBoundingClientRect().width > 0; });
    if (clientsBtn) {
      await page.evaluate(() => { document.getElementById('sheet-backdrop')?.classList.remove('open'); });
      await page.click('#btn-clients');
      await page.waitForSelector('#clients-list .clients-row', { timeout: 8000 });
      await page.fill('#clients-search', 'mario');
      await page.click('#clients-list .clients-row');
      await page.waitForSelector('#clients-list .clients-new-turno', { timeout: 5000 }).catch(() => {});
      const lbl = await page.evaluate(() => document.querySelector('#clients-list .clients-new-turno')?.textContent);
      await page.click('#clients-list .clients-new-turno').catch(() => {});
      await page.waitForSelector('#m-slots .slot-btn', { timeout: 8000 }).catch(() => {});
      f = await form();
      const clientsOpen = await page.evaluate(() => document.getElementById('clients-modal').classList.contains('open'));
      ok(`${vp.name}: desde "Clientes" se le agenda un turno con el nombre y el celular ya puestos`, lbl === '+ Agendarle un turno' && f.open && !clientsOpen && f.name === 'Mario Gómez' && f.phone === '099 333 444' && /Mario Gómez/.test(f.hint), JSON.stringify(f) + ' ' + lbl);
      if (SHOTS) { await sleep(500); await page.screenshot({ path: path.join(SHOTS, `desde-clientes-${vp.name}.png`) }); }
      await page.click('#modal-cancel').catch(() => {});
    } else ok(`${vp.name}: el botón "Clientes" está a la vista`, false);

    ok(`${vp.name}: sin errores ni ventanas del navegador`, errors.length === 0 && dialogs === 0, errors.join(' | '));
    await ctx.close();
  }
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
