#!/usr/bin/env node
'use strict';
// Informe mensual del panel (src/report.js, /api/report/monthly, public/informe.html).
//  1. Los números del mes salen de lo guardado, en hora de Uruguay: conversaciones, personas
//     nuevas, respuestas del asistente (no lo que escribe el dueño a mano), contestadas fuera de
//     horario, tiempo de respuesta, y turnos de la agenda (por WhatsApp, a mano, cancelados).
//  2. Lo del último día del mes a la noche cuenta en ESE mes (no en el siguiente por la hora UTC).
//  3. Solo datos del propio negocio, y nunca nada de costos.
//  4. La pantalla muestra el mes, deja ir al anterior y explica cuando no hay datos.
// Run: node scripts/test-informe.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3399;
const DB_DIR = '/tmp/test-informe';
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

// ── Fechas (Uruguay, UTC−3) ──
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const todayMvd = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Montevideo' }).format(new Date());
const M = todayMvd.slice(0, 7);
const addM = (m, n) => { const [y, mo] = m.split('-').map(Number); const d = new Date(Date.UTC(y, mo - 1 + n, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
const P = addM(M, -1);
const nameOf = (m) => MONTHS[Number(m.slice(5)) - 1];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const lastDay = (m) => { const [y, mo] = m.split('-').map(Number); return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`; };
const dowOf = (d) => new Date(`${d}T12:00:00-03:00`).getUTCDay();
const firstDow = (m, dow) => { for (let i = 1; i <= 7; i++) { const d = `${m}-${String(i).padStart(2, '0')}`; if (dowOf(d) === dow) return d; } };
const MON = firstDow(M, 1), SAT = firstDow(M, 6);
// hora local → como guarda SQLite los mensajes ('AAAA-MM-DD HH:MM:SS' UTC) y como guarda los turnos (ISO)
const sql = (d, hms) => new Date(`${d}T${hms.length === 5 ? hms + ':00' : hms}-03:00`).toISOString().slice(0, 19).replace('T', ' ');
const iso = (d, hm) => new Date(`${d}T${hm}:00-03:00`).toISOString();

(async () => {
  execSync(`rm -rf ${DB_DIR}`); fs.mkdirSync(DB_DIR, { recursive: true });
  srv = spawn('node', ['src/server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DB_DIR, SESSION_SECRET: 's', NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: '', APP_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'http://localhost:1', META_GRAPH_BASE_URL: 'http://localhost:1',
    BAILEYS_ENABLED: '', RESEND_API_KEY: '', ADMIN_EMAIL: 'admin@test.com', ADMIN_PHONE: '' } });
  for (let i = 0; i < 60; i++) { try { if ((await req('GET', '/health')).status === 200) break; } catch {} await sleep(400); }

  const HOURS = JSON.stringify({ 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']] });
  const mk = async (email, name) => {
    const c = cookieOf(await req('POST', '/auth/register', { email, password: 'Clave1234!', name }));
    await req('PUT', '/api/business', { name, business_hours: HOURS }, c);
    return { cookie: c, id: (await req('GET', '/api/business', null, c)).body.id };
  };
  const owner = await mk('dental@test.com', 'Dental Test');
  const other = await mk('otro@test.com', 'Otro Negocio');
  const fresh = await mk('nuevo@test.com', 'Negocio Nuevo');
  const DBX = require(path.join(ROOT, 'node_modules/better-sqlite3'));
  const w = new DBX(path.join(DB_DIR, 'daxos.db'));
  w.prepare(`UPDATE businesses SET plan = 'crecimiento', plan_paid_at = datetime('now'), agenda_enabled = 1 WHERE id IN (?, ?)`).run(owner.id, other.id);

  // ── Datos ──
  const conv = (biz, phone, silent = 0) => w.prepare('INSERT INTO conversations (business_id, customer_id, silent) VALUES (?, ?, ?)').run(biz, phone, silent).lastInsertRowid;
  const msg = (c, role, at) => w.prepare('INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)').run(c, role, role === 'user' ? 'Hola, quería un turno' : 'Claro, te cuento', at);
  const ai = (biz, c, at) => w.prepare("INSERT INTO claude_usage (business_id, conversation_id, model, created_at) VALUES (?, ?, 'modelo', ?)").run(biz, c, at);
  const A = conv(owner.id, '59899000001'), B = conv(owner.id, '59899000002'), C = conv(owner.id, '59899000003'), SIL = conv(owner.id, '59899000004', 1), E = conv(other.id, '59899000005');
  // A: escribe en horario y a la noche; el asistente contesta las dos veces.
  msg(A, 'user', sql(MON, '10:00:00')); msg(A, 'assistant', sql(MON, '10:00:08')); ai(owner.id, A, sql(MON, '10:00:08'));
  msg(A, 'user', sql(MON, '22:00:00')); msg(A, 'assistant', sql(MON, '22:00:10')); ai(owner.id, A, sql(MON, '22:00:10'));
  // B: escribió por primera vez el último día del mes pasado a las 23:30 (ya es el mes nuevo en UTC).
  msg(B, 'user', sql(lastDay(P), '23:30:00'));
  // B este mes: un sábado (cerrado); el asistente contesta recién a los 15 minutos.
  msg(B, 'user', sql(SAT, '11:00:00')); msg(B, 'assistant', sql(SAT, '11:15:00')); ai(owner.id, B, sql(SAT, '11:15:00'));
  // C: persona nueva, en horario; le contesta el dueño a mano al minuto (no hay respuesta del asistente).
  msg(C, 'user', sql(MON, '12:00:00')); msg(C, 'assistant', sql(MON, '12:01:00'));
  // Lo que no cuenta: conversación en silencio, otro negocio, y una lectura de IA sin conversación.
  msg(SIL, 'user', sql(MON, '13:00:00')); ai(owner.id, SIL, sql(MON, '13:00:05'));
  msg(E, 'user', sql(MON, '10:00:00')); msg(E, 'assistant', sql(MON, '10:00:05')); ai(other.id, E, sql(MON, '10:00:05'));
  ai(owner.id, null, sql(MON, '15:00:00'));

  const svc = (biz, name) => w.prepare('INSERT INTO agenda_services (business_id, name, duration_min, active) VALUES (?, ?, 30, 1)').run(biz, name).lastInsertRowid;
  const consulta = svc(owner.id, 'Consulta'), limpieza = svc(owner.id, 'Limpieza');
  const apt = (biz, o) => w.prepare(`INSERT INTO agenda_appointments (business_id, conversation_id, service_id, customer_phone, client_name, starts_at, ends_at, status, cancelled_by, cancel_reason, reminder_sent_at)
    VALUES (?, ?, ?, '59899000001', 'Cliente', ?, ?, ?, ?, ?, ?)`).run(biz, o.conv ?? null, o.svc ?? null, o.at, new Date(new Date(o.at).getTime() + 1800000).toISOString(), o.status || 'confirmed', o.by ?? null, o.reason ?? null, o.reminder ?? null);
  const seeded = [
    { conv: A, svc: consulta, at: iso(MON, '10:00'), reminder: sql(MON, '09:00:00') },   // por WhatsApp, con recordatorio
    { svc: consulta, at: iso(MON, '11:00') },                                             // a mano
    { svc: limpieza, at: iso(lastDay(M), '17:00') },                                      // a mano, fin de mes
    { at: iso(`${M}-01`, '00:30') },                                                      // a mano, sin servicio, primer minuto del mes
    { conv: A, svc: consulta, at: iso(MON, '15:00'), status: 'cancelled', by: 'client' }, // lo canceló el cliente
    { svc: consulta, at: iso(MON, '16:00'), status: 'cancelled', by: 'owner', reason: 'rescheduled' }, // movido: no es cancelado
    { svc: limpieza, at: iso(MON, '17:00'), status: 'cancelled', by: 'owner' },           // lo canceló el negocio
    { svc: consulta, at: iso(lastDay(P), '23:00') },                                      // del mes pasado (ya es este mes en UTC)
  ];
  seeded.forEach((o) => apt(owner.id, o));
  apt(other.id, { at: iso(MON, '10:00') });
  const upcoming = seeded.filter((o) => (o.status || 'confirmed') === 'confirmed' && o.at > new Date().toISOString() && o.at >= iso(`${M}-01`, '00:00')).length;
  ok('datos de prueba cargados', A && B && C && consulta && limpieza);

  // ── Ruta ──
  console.log('\n--- Números del mes ---');
  let r = await req('GET', '/api/report/monthly');
  ok('sin sesión → no entra', r.status === 401 || r.status === 302, r.status);
  r = await req('GET', '/api/report/monthly', null, owner.cookie);
  const d = r.body;
  ok('el informe del mes en curso', r.status === 200 && d.month === M && d.is_current === true && d.label === `${nameOf(M)} de ${M.slice(0, 4)}` && /^(domingo|lunes|martes|miércoles|jueves|viernes|sábado) \d\d\/\d\d$/.test(d.through), JSON.stringify(d).slice(0, 300));
  const a = d.assistant || {};
  ok('conversaciones: clientes distintos que escribieron (sin la que está en silencio ni las de otro negocio)', a.conversations === 3 && a.customer_messages === 4, JSON.stringify(a));
  ok('personas nuevas: solo las que escribieron por primera vez este mes', a.new_contacts === 2, a.new_contacts);
  ok('respuestas del asistente: no cuenta lo que contestó el dueño a mano ni lecturas sin conversación', a.ai_replies === 3, a.ai_replies);
  ok('fuera de horario: la de la noche sí; la del sábado, contestada a los 15 minutos, no', a.out_of_hours === 1, a.out_of_hours);
  ok('lo que tarda en contestar: promedio de las respuestas de menos de 2 minutos', a.avg_reply_seconds === 26, a.avg_reply_seconds);
  const g = d.agenda || {};
  ok('agenda: turnos del mes, por WhatsApp y a mano', g.total === 4 && g.from_whatsapp === 1 && g.by_hand === 3 && g.upcoming === upcoming, JSON.stringify(g));
  ok('agenda: un turno movido no cuenta como cancelado', g.cancelled === 2 && g.cancelled_by_client === 1, JSON.stringify(g));
  ok('agenda: recordatorios y lo más pedido', g.reminders_sent === 1 && JSON.stringify(g.services) === JSON.stringify([{ name: 'Consulta', count: 2 }, { name: 'Limpieza', count: 1 }, { name: 'Sin servicio', count: 1 }]), JSON.stringify(g.services));
  const pv = d.previous || {};
  ok('trae el mes anterior para comparar, con lo del último día a la noche', d.prev_month === P && pv.month_name === nameOf(P) && pv.assistant.conversations === 1 && pv.assistant.new_contacts === 1
    && pv.assistant.ai_replies === 0 && pv.assistant.avg_reply_seconds === null && pv.agenda.total === 1 && pv.agenda.by_hand === 1, JSON.stringify(pv));
  ok('no hay mes siguiente al mes en curso', d.next_month === null && d.has_data === true);
  ok('nunca trae nada de costos', !/cost|usd|token|precio|plata|\$/i.test(JSON.stringify(d)), JSON.stringify(d).slice(0, 200));

  r = await req('GET', `/api/report/monthly?month=${P}`, null, owner.cookie);
  ok('el mes anterior: completo, sin "hasta hoy", y de ahí no se va más atrás', r.status === 200 && r.body.month === P && r.body.is_current === false && r.body.through === undefined
    && r.body.prev_month === null && r.body.previous === null && r.body.next_month === M && r.body.assistant.conversations === 1 && r.body.agenda.total === 1, JSON.stringify(r.body).slice(0, 300));
  const bad = await Promise.all([addM(M, 1), addM(P, -1), 'abc', '2026-13', '../x'].map((m) => req('GET', `/api/report/monthly?month=${encodeURIComponent(m)}`, null, owner.cookie)));
  ok('mes que no empezó, mes sin datos o mes mal escrito → lo dice, sin romper', bad.every((x) => x.status === 400 && typeof x.body.error === 'string') && /todavía no empezó/.test(bad[0].body.error) && /no hay datos/.test(bad[1].body.error) && /No entendí/.test(bad[2].body.error),
    JSON.stringify(bad.map((x) => [x.status, x.body.error])));
  r = await req('GET', '/api/report/monthly', null, other.cookie);
  ok('otro negocio ve solo lo suyo', r.status === 200 && r.body.assistant.conversations === 1 && r.body.assistant.ai_replies === 1 && r.body.agenda.total === 1 && r.body.prev_month === null, JSON.stringify(r.body).slice(0, 300));
  r = await req('GET', '/api/report/monthly', null, fresh.cookie);
  ok('negocio sin nada: dice que no hay datos, sin agenda y sin meses para atrás', r.status === 200 && r.body.has_data === false && r.body.assistant.conversations === 0 && r.body.agenda === null && r.body.prev_month === null, JSON.stringify(r.body).slice(0, 300));

  // Sin horario cargado no se puede decir qué es "fuera de horario".
  const rep = require(path.join(ROOT, 'src/report'));
  ok('las cuentas de fechas: el mes va de medianoche a medianoche de Uruguay', rep.monthBounds('2026-12').fromSql === '2026-12-01 03:00:00' && rep.monthBounds('2026-12').toSql === '2027-01-01 03:00:00'
    && rep.monthBounds('2026-12').fromIso === '2026-12-01T03:00:00.000Z' && rep.addMonths('2026-12', 1) === '2027-01' && rep.addMonths('2027-01', -1) === '2026-12' && rep.monthLabel('2026-12') === 'diciembre de 2026');
  ok('sin horario cargado no se informa "fuera de horario"', rep.hasWeeklyHours({ business_hours: HOURS }) === true && rep.hasWeeklyHours({ business_hours: null }) === false);
  ok('un día especial cuenta para saber si estaba abierto', rep.isOutsideHours({ business_hours: HOURS, special_days: JSON.stringify({ '2026-12-25': [] }) }, new Date('2026-12-25T10:00:00-03:00').getTime()) === true
    && rep.isOutsideHours({ business_hours: HOURS }, new Date('2026-12-24T10:00:00-03:00').getTime()) === false && rep.isOutsideHours({ business_hours: HOURS }, new Date('2026-12-24T18:00:00-03:00').getTime()) === true);

  // ── Pantalla ──
  console.log('\n--- Pantalla ---');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  for (const vp of [{ width: 1366, height: 900, name: 'escritorio' }, { width: 390, height: 800, name: 'celular' }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies([{ name: owner.cookie.split('=')[0], value: owner.cookie.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://localhost:${PORT}/informe.html`);
    await page.waitForSelector('.inf-lead', { timeout: 10000 });
    const title = await page.textContent('#inf-title');
    const note = await page.textContent('#inf-note');
    const lead = await page.textContent('.inf-lead');
    ok(`${vp.name}: dice de qué mes es y que es el mes en curso`, title === `Informe de ${nameOf(M)} de ${M.slice(0, 4)}` && /^Mes en curso: datos hasta hoy, /.test(note), `${title} / ${note}`);
    ok(`${vp.name}: la frase principal, en palabras`, lead === `En lo que va de ${nameOf(M)} tu asistente atendió 3 conversaciones y mandó 3 respuestas. 1 la contestó fuera de tu horario de atención.`, lead);
    const figs = await page.$$eval('.inf-fig', (els) => els.map((e) => `${e.querySelector('dd').textContent.trim()} | ${e.querySelector('dt').childNodes[0].textContent.trim()} | ${e.querySelector('.inf-prev') ? e.querySelector('.inf-prev').textContent : ''}`));
    ok(`${vp.name}: cada número con su palabra y el del mes anterior`, figs.includes(`3 | Conversaciones atendidas | ${cap(nameOf(P))}: 1`) && figs.includes(`2 | Personas que escribieron por primera vez | ${cap(nameOf(P))}: 1`)
      && figs.includes(`1 | Conversaciones contestadas fuera de tu horario | ${cap(nameOf(P))}: 0`) && figs.some((f) => /^26segundos \| Lo que tarda en contestar/.test(f.replace(/\s+/g, ''))  || /^26\s*segundos \| Lo que tarda en contestar/.test(f)), figs.join(' // '));
    ok(`${vp.name}: la agenda: turnos, por WhatsApp, a mano y cancelados`, figs.includes(`4 | Turnos de ${nameOf(M)} | ${cap(nameOf(P))}: 1`) && figs.includes(`1 | Llegaron por WhatsApp | ${cap(nameOf(P))}: 0`)
      && figs.includes(`3 | Cargados a mano | ${cap(nameOf(P))}: 1`) && figs.includes(`2 | Cancelados | ${cap(nameOf(P))}: 0`) && figs.includes(`1 | Recordatorios enviados | ${cap(nameOf(P))}: 0`), figs.join(' // '));
    const list = await page.$$eval('.inf-list li', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    ok(`${vp.name}: lo más pedido, con cuántos turnos`, list.join(' / ') === 'Consulta2 turnos / Limpieza1 turno / Sin servicio1 turno', list.join(' / '));
    ok(`${vp.name}: en ningún lado aparece plata`, !/\$|USD|costo|precio/i.test(await page.textContent('#main-content')));
    const lay = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth + 1, cols: new Set([...document.querySelectorAll('.inf-section .inf-grid')][0].querySelectorAll('.inf-fig').length ? [...[...document.querySelectorAll('.inf-section .inf-grid')][0].querySelectorAll('.inf-fig')].map((e) => Math.round(e.getBoundingClientRect().left)) : []).size,
      numSize: parseFloat(getComputedStyle(document.querySelector('.inf-fig dd')).fontSize), labelSize: parseFloat(getComputedStyle(document.querySelector('.inf-fig dt')).fontSize) }));
    ok(`${vp.name}: entra en la pantalla, con números grandes y letra legible`, !lay.overflow && lay.numSize >= 30 && lay.labelSize >= 15 && (vp.width < 700 ? lay.cols === 2 : lay.cols >= 3), JSON.stringify(lay));
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `informe-${vp.name}.png`), fullPage: true });

    // Ir al mes anterior y volver.
    const prevLabel = await page.textContent('#inf-prev');
    ok(`${vp.name}: el botón dice a qué mes va, y no hay mes siguiente`, prevLabel === `← ${cap(nameOf(P))}` && await page.$eval('#inf-next', (b) => b.disabled) && !(await page.$eval('#inf-prev', (b) => b.disabled)), prevLabel);
    await page.click('#inf-prev');
    await page.waitForFunction((t) => document.getElementById('inf-title').textContent === t, `Informe de ${nameOf(P)} de ${P.slice(0, 4)}`, { timeout: 8000 }).catch(() => {});
    const lead2 = await page.textContent('.inf-lead');
    ok(`${vp.name}: el mes anterior se muestra completo, sin "hasta hoy"`, (await page.textContent('#inf-title')) === `Informe de ${nameOf(P)} de ${P.slice(0, 4)}` && (await page.textContent('#inf-note')) === ''
      && lead2 === `En ${nameOf(P)} tu asistente atendió 1 conversación.` && page.url().endsWith(`/informe.html?mes=${P}`), `${lead2} ${page.url()}`);
    ok(`${vp.name}: de ahí no hay más para atrás, y sí para adelante`, await page.$eval('#inf-prev', (b) => b.disabled) && !(await page.$eval('#inf-next', (b) => b.disabled)));
    await page.click('#inf-next');
    await page.waitForFunction((t) => document.getElementById('inf-title').textContent === t, `Informe de ${nameOf(M)} de ${M.slice(0, 4)}`, { timeout: 8000 }).catch(() => {});
    ok(`${vp.name}: vuelve al mes en curso`, (await page.textContent('#inf-title')) === `Informe de ${nameOf(M)} de ${M.slice(0, 4)}` && page.url().endsWith('/informe.html'));
    await page.goto(`http://localhost:${PORT}/informe.html?mes=${P}`);
    await page.waitForSelector('.inf-lead', { timeout: 10000 });
    ok(`${vp.name}: se puede abrir directo en un mes`, (await page.textContent('#inf-title')) === `Informe de ${nameOf(P)} de ${P.slice(0, 4)}`);

    // Cómo se llega.
    if (vp.width >= 1024) {
      ok(`${vp.name}: en el menú, "Informe" queda marcado`, await page.$eval('#nav-informe-link', (e) => e.classList.contains('active') && e.getBoundingClientRect().width > 0));
      for (const pg of ['inicio', 'dashboard', 'conversations', 'agenda']) {
        await page.goto(`http://localhost:${PORT}/${pg}.html`);
        await page.waitForSelector('#nav-informe-link', { timeout: 8000 });
        const link = await page.$eval('#nav-informe-link', (e) => ({ href: e.getAttribute('href'), text: e.textContent.trim(), shown: e.getBoundingClientRect().width > 0, last: e.parentElement.querySelectorAll('.sidebar-link:not(.sidebar-link--help)')[e.parentElement.querySelectorAll('.sidebar-link:not(.sidebar-link--help)').length - 1] === e }));
        ok(`${vp.name}: el menú de ${pg} tiene "Informe"`, link.href === '/informe.html' && link.text === 'Informe' && link.shown && link.last, JSON.stringify(link));
      }
    }
    await page.goto(`http://localhost:${PORT}/inicio.html`);
    await page.waitForSelector('#inicio-informe a', { timeout: 8000 });
    await page.click('#inicio-informe a');
    await page.waitForSelector('.inf-lead', { timeout: 10000 });
    ok(`${vp.name}: desde Inicio se llega al informe`, page.url().endsWith('/informe.html') && /Informe de/.test(await page.textContent('#inf-title')));
    ok(`${vp.name}: sin errores en la página`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // Negocio nuevo, sin datos, y pantalla clara.
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
    await ctx.addCookies([{ name: fresh.cookie.split('=')[0], value: fresh.cookie.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/informe.html`);
    await page.waitForSelector('.inf-empty', { timeout: 10000 });
    const t = await page.textContent('.inf-empty');
    ok('negocio sin datos: lo explica y no muestra ceros sueltos', t === `Todavía no hay datos de ${nameOf(M)}. Cuando tu asistente empiece a contestar, acá vas a ver cuántas consultas atendió, y los turnos de tu agenda.` && (await page.$$('.inf-fig')).length === 0
      && await page.$eval('#inf-prev', (b) => b.disabled) && await page.$eval('#inf-next', (b) => b.disabled), t);
    await ctx.close();
    const ctx2 = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await ctx2.addCookies([{ name: owner.cookie.split('=')[0], value: owner.cookie.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    const p2 = await ctx2.newPage();
    await p2.goto(`http://localhost:${PORT}/informe.html`);
    await p2.evaluate(() => { try { localStorage.setItem('daxos-theme', 'light'); } catch (_) {} });
    await p2.reload();
    await p2.waitForSelector('.inf-lead', { timeout: 10000 });
    const colors = await p2.evaluate(() => { const rgb = (c) => c.match(/\d+/g).slice(0, 3).map(Number); const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const bg = getComputedStyle(document.body).backgroundColor; const ratio = (fg) => { const a = lum(fg), b = lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
      return { num: ratio(getComputedStyle(document.querySelector('.inf-fig dd')).color), label: ratio(getComputedStyle(document.querySelector('.inf-fig dt')).color), prev: ratio(getComputedStyle(document.querySelector('.inf-prev')).color) }; });
    ok('pantalla clara: los números y las palabras se leen bien', colors.num >= 7 && colors.label >= 7 && colors.prev >= 4.5, JSON.stringify(colors));
    if (SHOTS) await p2.screenshot({ path: path.join(SHOTS, 'informe-claro.png'), fullPage: true });
    await ctx2.close();
  }
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
