#!/usr/bin/env node
'use strict';
// Informe mensual del panel (src/report.js, /api/report/monthly, public/informe.html).
//  1. Los números del mes salen de lo guardado, en hora de Uruguay: conversaciones, personas
//     nuevas, respuestas del asistente (no lo que escribe el dueño a mano), contestadas fuera de
//     horario, tiempo de respuesta, y turnos de la agenda (por WhatsApp, a mano, cancelados).
//  2. Lo del último día del mes a la noche cuenta en ESE mes (no en el siguiente por la hora UTC).
//  3. Solo datos del propio negocio, y nunca nada de costos.
//  4. La pantalla muestra el mes, deja ir al anterior y explica cuando no hay datos.
//  5. En la computadora entra todo en una pantalla, sin bajar; "cómo se cuenta" está arriba a la
//     derecha; y los gráficos (a qué hora escriben, conversaciones por día) salen de los datos.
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
  // Datos de los gráficos.
  const bh = a.by_hour || [], bd = a.by_day || [];
  const hourOf = (h) => bh.find((x) => x.hour === h) || {};
  ok('por hora: 24 horas, y la suma son los mensajes de clientes del mes', bh.length === 24 && bh.every((x, i) => x.hour === i) && bh.reduce((n, x) => n + x.open + x.closed, 0) === a.customer_messages, JSON.stringify(bh));
  ok('por hora: separa lo que llegó con el negocio abierto de lo que llegó cerrado (noche y sábado), en hora de Uruguay',
    a.hours_known === true && hourOf(10).open === 1 && hourOf(10).closed === 0 && hourOf(12).open === 1 && hourOf(22).closed === 1 && hourOf(22).open === 0 && hourOf(11).closed === 1 && hourOf(11).open === 0, JSON.stringify(bh.filter((x) => x.open + x.closed)));
  const dayOf = (dt) => (bd.find((x) => x.date === dt) || {}).count;
  ok('por día: un renglón por cada día del mes, con las conversaciones de ese día', bd.length === Number(lastDay(M).slice(8)) && bd[0].date === `${M}-01` && dayOf(MON) === 2 && dayOf(SAT) === 1 && bd.reduce((n, x) => n + x.count, 0) === 3 && d.today === todayMvd, JSON.stringify(bd.filter((x) => x.count)));

  r = await req('GET', `/api/report/monthly?month=${P}`, null, owner.cookie);
  ok('el mes anterior también trae sus gráficos, con lo del último día a la noche', r.status === 200 && r.body.assistant.by_hour.find((x) => x.hour === 23).closed === 1 && r.body.assistant.by_day.slice(-1)[0].count === 1 && r.body.today === undefined
    && d.previous.assistant.by_hour === undefined, JSON.stringify(r.body.assistant.by_hour.filter((x) => x.open + x.closed)));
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
  const noHours = rep.messagesByHour({ business_hours: null }, [{ conversation_id: 1, created_at: sql(MON, '22:00:00') }], false);
  ok('sin horario cargado, el gráfico de las horas no marca nada como "cerrado"', noHours[22].open === 1 && noHours[22].closed === 0 && noHours.reduce((n, x) => n + x.open + x.closed, 0) === 1);
  ok('un día especial cuenta para saber si estaba abierto', rep.isOutsideHours({ business_hours: HOURS, special_days: JSON.stringify({ '2026-12-25': [] }) }, new Date('2026-12-25T10:00:00-03:00').getTime()) === true
    && rep.isOutsideHours({ business_hours: HOURS }, new Date('2026-12-24T10:00:00-03:00').getTime()) === false && rep.isOutsideHours({ business_hours: HOURS }, new Date('2026-12-24T18:00:00-03:00').getTime()) === true);

  // ── Pantalla ──
  console.log('\n--- Pantalla ---');
  const browser = await launchChromium();
  if (!browser) { console.log('  (sin Chromium)'); process.exit(1); }
  const PV = cap(nameOf(P));
  const open = async (who, vp, theme) => {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies([{ name: who.cookie.split('=')[0], value: who.cookie.split('=').slice(1).join('='), domain: 'localhost', path: '/' }]);
    if (theme) await ctx.addInitScript((th) => { try { localStorage.setItem('daxos-theme', th); } catch (_) {} }, theme);
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    return { ctx, page, errors };
  };
  const txt = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent.replace(/\u00a0/g, '').replace(/\s+/g, ' ').trim()));
  // ¿Hay que bajar para ver algo? (la hoja del informe es la que se mueve, no la página)
  const fits = (page) => page.evaluate(() => { const mc = document.getElementById('main-content');
    return { extra: Math.max(mc.scrollHeight - mc.clientHeight, document.documentElement.scrollHeight - innerHeight), wide: document.documentElement.scrollWidth - innerWidth,
      sheetBottom: Math.round(document.getElementById('inf-sheet').getBoundingClientRect().bottom), win: innerHeight }; });

  for (const vp of [{ width: 1366, height: 768, name: 'escritorio' }, { width: 390, height: 800, name: 'celular' }]) {
    const desk = vp.width >= 1260;
    const { ctx, page, errors } = await open(owner, vp);
    await page.goto(`http://localhost:${PORT}/informe.html`);
    await page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    const title = await page.textContent('#inf-title');
    const note = await page.textContent('#inf-note');
    ok(`${vp.name}: dice de qué mes es y que es el mes en curso`, title === `Informe de ${nameOf(M)} de ${M.slice(0, 4)}` && /^Mes en curso: datos hasta hoy, /.test(note), `${title} / ${note}`);

    // La cifra del mes.
    const hero = (await txt(page, '.inf-hero .inf-label, .inf-hero-num, .inf-hero-post, .inf-hero .inf-prev')).join(' | ');
    ok(`${vp.name}: la cifra del mes, con su nombre arriba y el mes anterior abajo`, hero === `Conversaciones atendidas | 3 | en lo que va de ${nameOf(M)} | ${PV}: 1`, hero);

    // A qué hora escriben.
    const take = (await txt(page, '.inf-hours .inf-fig-head .inf-label, .inf-hours .inf-big, .inf-hours .inf-fig-head .inf-prev')).join(' | ');
    ok(`${vp.name}: lo que contestó con el negocio cerrado, arriba del gráfico`, take === `Contestadas con tu negocio cerrado | 1conversación | ${PV}: 0`, take);
    const legend = (await txt(page, '.inf-legend li')).join(' | ');
    ok(`${vp.name}: el gráfico dice qué muestra y qué es cada color`, legend === 'Mensajes de clientes, por hora | con tu negocio abierto | con tu negocio cerrado', legend);
    const bars = await page.$$eval('.inf-bar', (els) => els.map((b) => ({ label: b.getAttribute('aria-label'), closed: !!b.querySelector('.seg--closed'), open: !!b.querySelector('.seg--open'), h: Math.round(b.getBoundingClientRect().height) })));
    ok(`${vp.name}: una barra por hora; las de la noche y el sábado van como "cerrado"`, bars.length === 24 && bars[10].open && !bars[10].closed && bars[22].closed && !bars[22].open && bars[11].closed && !bars[3].open && !bars[3].closed
      && bars[22].label === 'De 22 a 23 h: 1 mensaje, 1 con tu negocio cerrado' && bars[10].label === 'De 10 a 11 h: 1 mensaje, 0 con tu negocio cerrado' && bars[0].h >= 76, JSON.stringify(bars.filter((b) => b.open || b.closed)));
    const paint = await page.evaluate(() => { const c = (sel) => getComputedStyle(document.querySelector(sel)).backgroundColor; return { closed: c('.inf-bar .seg--closed'), open: c('.inf-bar .seg--open'), wa: c('.inf-seg .seg--assistant'), hand: c('.inf-seg .seg--rest'), num: getComputedStyle(document.querySelector('.inf-big .inf-num')).color, text: getComputedStyle(document.querySelector('.inf-hero-num')).color }; });
    ok(`${vp.name}: el naranja es solo para lo que hizo el asistente (cerrado, por WhatsApp); los números van en color de texto`, paint.closed === 'rgb(196, 92, 26)' && paint.wa === paint.closed && paint.open === 'rgb(111, 111, 111)' && paint.hand === paint.open && paint.num === paint.text && paint.num !== paint.closed, JSON.stringify(paint));
    const table = await page.$$eval('.inf-hours table tr', (rows) => rows.map((r) => [...r.children].map((c) => c.textContent).join(',')));
    ok(`${vp.name}: los mismos datos están en una tabla para lector de pantalla`, table.length === 25 && table[0] === 'Hora,Con tu negocio abierto,Con tu negocio cerrado' && table[23] === '22 a 23 h,0,1' && table[11] === '10 a 11 h,1,0', table.slice(0, 2).join(' / '));
    await page.locator('.inf-bar').nth(22).focus();
    const tipText = (await page.textContent('#inf-tip')).replace(/\s+/g, ' ');
    ok(`${vp.name}: al pararse en una barra dice cuántos mensajes y de qué hora`, await page.$eval('#inf-tip', (e) => !e.hidden) && /^1 mensajeDe 22 a 23 h0 con tu negocio abierto1 con tu negocio cerrado$/.test(tipText), tipText);
    const tipAt = await page.evaluate(() => { const t = document.getElementById('inf-tip').getBoundingClientRect(), b = document.querySelectorAll('.inf-bar')[22].querySelector('.seg').getBoundingClientRect();
      return { gap: Math.round(b.top - t.bottom), left: t.left, right: innerWidth - t.right, keys: [...document.querySelectorAll('#inf-tip .key')].map((k) => getComputedStyle(k).backgroundColor).join('|') }; });
    ok(`${vp.name}: el cartelito queda pegado arriba de su barra, entero, con el color de cada parte`, tipAt.gap >= 4 && tipAt.gap <= 14 && tipAt.left >= 0 && tipAt.right >= 0 && tipAt.keys === 'rgb(111, 111, 111)|rgb(196, 92, 26)', JSON.stringify(tipAt));
    await page.keyboard.press('Escape');

    // Los otros números.
    const tiles = await page.$$eval('.inf-tile', (els) => els.map((e) => [e.querySelector('dt').textContent, e.querySelector('.inf-num').textContent, e.querySelector('.inf-prev').textContent.replace(/\u00a0/g, '')].join(' | ')));
    ok(`${vp.name}: cada número con su nombre y el del mes anterior`, tiles.join(' // ') === `Respuestas que mandó | 3 | ${PV}: 0 // Personas nuevas | 2 | ${PV}: 1 // Tarda en contestar | 26segundos | `, tiles.join(' // '));

    // La agenda (en el celular está en su pestaña).
    if (!desk) {
      ok(`${vp.name}: dos pestañas; primero se ve el asistente y la agenda queda guardada`, (await txt(page, '.inf-tab')).join('|') === 'Tu asistente|Tu agenda' && await page.$eval('.inf-area--agenda', (e) => e.getBoundingClientRect().height === 0)
        && await page.$eval('.inf-tab[data-tab="asistente"]', (e) => e.getAttribute('aria-selected') === 'true'));
      await page.click('.inf-tab[data-tab="agenda"]');
      ok(`${vp.name}: al tocar "Tu agenda" se cambia de zona`, await page.$eval('.inf-area--agenda', (e) => e.getBoundingClientRect().height > 100) && await page.$eval('.inf-area--asst', (e) => e.getBoundingClientRect().height === 0));
    } else {
      ok(`${vp.name}: las dos zonas tienen su título y se ven a la vez`, (await txt(page, '.inf-area-t')).join('|') === 'Tu asistente|Tu agenda' && await page.$eval('.inf-tabs', (e) => e.getBoundingClientRect().height === 0)
        && await page.evaluate(() => { const a = document.querySelector('.inf-area--asst').getBoundingClientRect(), g = document.querySelector('.inf-area--agenda').getBoundingClientRect(); return g.left >= a.right - 1 && Math.abs(g.top - a.top) < 2 && g.width >= 300; }));
    }
    const total = (await txt(page, '.inf-area--agenda .inf-group:first-of-type .inf-label, .inf-total .inf-num, .inf-total .inf-prev')).join(' | ');
    const lines = (await txt(page, '.inf-line')).join(' | ');
    ok(`${vp.name}: la agenda: turnos del mes y cómo llegaron`, total === `Turnos de ${nameOf(M)} | 4 | ${PV}: 1` && lines === 'Llegaron por WhatsApp1 | Cargados a mano3'
      && (await page.$eval('.inf-seg', (e) => e.getAttribute('aria-label'))) === '1 llegaron por WhatsApp y 3 se cargaron a mano', `${total} // ${lines}`);
    const strips = (await txt(page, '.inf-strip')).join(' | ');
    ok(`${vp.name}: abajo, en filas: cancelados, recordatorios y los que faltan`, strips === `Cancelados1 lo canceló el cliente2 | Recordatorios enviados1 | Todavía no pasaron${upcoming}`, strips);
    const order = await page.evaluate(() => { const y = (sel) => document.querySelector(sel).getBoundingClientRect(); return { seg: y('.inf-seg').bottom, lines: y('.inf-lines').top, linesEnd: y('.inf-lines').bottom, strips: y('.inf-strips').top, stripsEnd: y('.inf-strips').bottom, meter: y('.inf-meter-head').top }; });
    ok(`${vp.name}: orden y aire: la barra, después cómo llegaron, después las filas y después lo más pedido, sin pegarse`, order.lines - order.seg >= 10 && order.strips - order.linesEnd >= 24 && order.meter - order.stripsEnd >= 24, JSON.stringify(order));
    const list = await page.$$eval('.inf-meter li', (els) => els.map((e) => `${e.querySelector('.name').textContent}=${e.querySelector('.val').textContent}@${Math.round(e.querySelector('.track span').getBoundingClientRect().width)}/${Math.round(e.querySelector('.track').getBoundingClientRect().left)}`));
    const widths = list.map((x) => Number(x.split('@')[1].split('/')[0])), lefts = new Set(list.map((x) => x.split('/')[1]));
    ok(`${vp.name}: lo más pedido, con barras que arrancan todas en el mismo lugar y miden según los turnos`, list.map((x) => x.split('@')[0]).join(' / ') === 'Consulta=2 / Limpieza=1 / Sin servicio=1' && (await page.textContent('.inf-meter-head')) === 'Lo más pedidoturnos'
      && lefts.size === 1 && widths[0] > widths[1] && Math.abs(widths[0] - 2 * widths[1]) <= 2 && widths[1] === widths[2], list.join(' / '));
    ok(`${vp.name}: en ningún lado aparece plata`, !/\$|USD|costo|precio/i.test(await page.textContent('#main-content')));
    if (!desk) await page.click('.inf-tab[data-tab="asistente"]');

    // Entra en la pantalla.
    const lay = await page.evaluate(() => ({ num: parseFloat(getComputedStyle(document.querySelector('.inf-hero-num')).fontSize), tile: parseFloat(getComputedStyle(document.querySelector('.inf-tile .inf-num')).fontSize),
      label: parseFloat(getComputedStyle(document.querySelector('.inf-label')).fontSize), prev: parseFloat(getComputedStyle(document.querySelector('.inf-prev')).fontSize) }));
    const f = await fits(page);
    if (desk) ok(`${vp.name}: entra todo en una pantalla, sin bajar ni correr para el costado`, f.extra <= 0 && f.wide <= 0 && f.sheetBottom <= f.win, JSON.stringify(f));
    else ok(`${vp.name}: no hay que correr para el costado`, f.wide <= 0, JSON.stringify(f));
    ok(`${vp.name}: números grandes y letra legible`, lay.num >= 50 && lay.tile >= 26 && lay.label >= 13.5 && lay.prev >= 12.5, JSON.stringify(lay));
    if (desk) {
      const al = await page.evaluate(() => { const top = (sel) => Math.round(document.querySelector(sel).getBoundingClientRect().top); const bot = (e) => Math.round(e.getBoundingClientRect().bottom);
        return { labels: [top('.inf-hero .inf-label'), top('.inf-hours .inf-label'), top('.inf-area--agenda .inf-label')], tileNums: [...document.querySelectorAll('.inf-tile .inf-num')].map(bot),
          heroRight: Math.round(document.querySelector('.inf-hero').getBoundingClientRect().right), tileRight: Math.round(document.querySelector('.inf-tile').getBoundingClientRect().right),
          sparkBottom: bot(document.querySelector('.inf-spark')), plotBottom: bot(document.querySelector('.inf-plot')) }; });
      ok(`${vp.name}: todo alineado: los nombres arrancan a la misma altura, los números de abajo también, y las líneas coinciden`, new Set(al.labels).size === 1 && new Set(al.tileNums).size === 1 && Math.abs(al.heroRight - al.tileRight) <= 1 && Math.abs(al.sparkBottom - al.plotBottom) <= 6, JSON.stringify(al));
      const days = await page.$$eval('.inf-day', (els) => els.map((e) => e.getAttribute('aria-label')));
      ok(`${vp.name}: conversaciones por día, hasta hoy`, days.length === Number(todayMvd.slice(8)) && days.some((x) => new RegExp(`^Lunes ${MON.slice(8)}/${MON.slice(5, 7)}: 2 conversaciones$`).test(x)) && days.some((x) => new RegExp(`^Sábado ${SAT.slice(8)}/${SAT.slice(5, 7)}: 1 conversación$`).test(x)), days.filter((x) => !/: 0 /.test(x)).join(' / '));
    }
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `informe-${vp.name}.png`) });

    // "Cómo se cuenta": arriba a la derecha.
    const how = await page.evaluate(() => { const b = document.getElementById('inf-how-btn').getBoundingClientRect(), s = document.getElementById('inf-sheet').getBoundingClientRect(); return { hidden: document.getElementById('inf-how').hidden, btnTop: b.top, btnRight: b.right, sheetTop: s.top, sheetRight: s.right, text: document.getElementById('inf-how-btn').textContent.replace(/\s+/g, ' ') }; });
    ok(`${vp.name}: "¿Cómo se cuenta?" está arriba de la hoja${desk ? ', a la derecha' : ''}, y arranca cerrado`, how.hidden && how.btnTop < how.sheetTop && /^¿Cómo se cuenta( cada número)?\?$/.test(how.text) && (!desk || how.sheetRight - how.btnRight < 140), JSON.stringify(how));
    await page.click('#inf-how-btn');
    const opened = await page.evaluate(() => { const h = document.getElementById('inf-how'), r = h.getBoundingClientRect(); return { hidden: h.hidden, items: [...h.querySelectorAll('li b')].map((b) => b.textContent).join('|'), right: innerWidth - r.right, top: r.top, bottom: r.bottom, win: innerHeight, left: r.left, expanded: document.getElementById('inf-how-btn').getAttribute('aria-expanded') }; });
    ok(`${vp.name}: se abre ahí mismo, entero, con la explicación de cada número`, !opened.hidden && opened.expanded === 'true' && opened.items === 'Conversaciones:|Respuestas que mandó:|Personas nuevas:|Con tu negocio cerrado:|El gráfico de las horas:|Tarda en contestar:|Turnos:'
      && opened.left >= 0 && opened.right >= 0 && opened.bottom <= opened.win && (!desk || opened.right < 80), JSON.stringify(opened));
    const still = await fits(page);
    ok(`${vp.name}: abrirlo no mueve ni estira la hoja`, still.sheetBottom === f.sheetBottom && still.wide <= 0 && (!desk || still.extra <= 0), JSON.stringify(still));
    await page.keyboard.press('Escape');
    ok(`${vp.name}: se cierra con Esc`, await page.$eval('#inf-how', (e) => e.hidden) && await page.$eval('#inf-how-btn', (e) => e.getAttribute('aria-expanded') === 'false'));
    await page.click('#inf-how-btn'); await page.click('#inf-title');
    ok(`${vp.name}: y también tocando afuera`, await page.$eval('#inf-how', (e) => e.hidden));

    // Ir al mes anterior y volver.
    const prevLabel = await page.textContent('#inf-prev');
    ok(`${vp.name}: el botón dice a qué mes va, y el de "mes siguiente" no aparece si no hay`, prevLabel === `‹ ${PV}` && await page.$eval('#inf-next', (b) => b.disabled && b.getBoundingClientRect().width === 0) && !(await page.$eval('#inf-prev', (b) => b.disabled)), prevLabel);
    await page.click('#inf-prev');
    await page.waitForFunction((t) => document.getElementById('inf-title').textContent === t, `Informe de ${nameOf(P)} de ${P.slice(0, 4)}`, { timeout: 8000 }).catch(() => {});
    const hero2 = (await txt(page, '.inf-hero .inf-label, .inf-hero-num, .inf-hero-post, .inf-hero .inf-prev')).join(' | ');
    ok(`${vp.name}: el mes anterior se muestra completo, sin "hasta hoy"`, (await page.textContent('#inf-title')) === `Informe de ${nameOf(P)} de ${P.slice(0, 4)}` && (await page.textContent('#inf-note')) === ''
      && hero2 === `Conversaciones atendidas | 1 | en ${nameOf(P)}` && page.url().endsWith(`/informe.html?mes=${P}`) && !(await txt(page, '.inf-strip')).join('|').includes('Todavía no pasaron'), `${hero2} ${page.url()}`);
    ok(`${vp.name}: de ahí no hay más para atrás, y sí para adelante`, await page.$eval('#inf-prev', (b) => b.disabled && b.getBoundingClientRect().width === 0) && (await page.textContent('#inf-next')) === `${cap(nameOf(M))} ›` && !(await page.$eval('#inf-next', (b) => b.disabled)));
    if (desk) { const f2 = await fits(page); ok(`${vp.name}: el mes anterior también entra en una pantalla`, f2.extra <= 0 && f2.wide <= 0, JSON.stringify(f2)); }
    await page.click('#inf-next');
    await page.waitForFunction((t) => document.getElementById('inf-title').textContent === t, `Informe de ${nameOf(M)} de ${M.slice(0, 4)}`, { timeout: 8000 }).catch(() => {});
    ok(`${vp.name}: vuelve al mes en curso`, (await page.textContent('#inf-title')) === `Informe de ${nameOf(M)} de ${M.slice(0, 4)}` && page.url().endsWith('/informe.html'));
    await page.goto(`http://localhost:${PORT}/informe.html?mes=${P}`);
    await page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    ok(`${vp.name}: se puede abrir directo en un mes`, (await page.textContent('#inf-title')) === `Informe de ${nameOf(P)} de ${P.slice(0, 4)}`);

    // Cómo se llega.
    if (desk) {
      ok(`${vp.name}: en el menú, "Informe" queda marcado`, await page.$eval('#nav-informe-link', (e) => e.classList.contains('active') && e.getBoundingClientRect().width > 0));
      for (const pg of ['inicio', 'dashboard', 'conversations', 'agenda']) {
        await page.goto(`http://localhost:${PORT}/${pg}.html`);
        await page.waitForSelector('#nav-informe-link', { timeout: 8000 });
        const link = await page.$eval('#nav-informe-link', (e) => ({ href: e.getAttribute('href'), text: e.textContent.trim(), shown: e.getBoundingClientRect().width > 0 }));
        ok(`${vp.name}: el menú de ${pg} tiene "Informe"`, link.href === '/informe.html' && link.text === 'Informe' && link.shown, JSON.stringify(link));
      }
    }
    await page.goto(`http://localhost:${PORT}/inicio.html`);
    await page.waitForSelector('#inicio-informe a', { timeout: 8000 });
    await page.click('#inicio-informe a');
    await page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    ok(`${vp.name}: desde Inicio se llega al informe`, page.url().endsWith('/informe.html') && /Informe de/.test(await page.textContent('#inf-title')));
    ok(`${vp.name}: sin errores en la página`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // Sin bajar en las pantallas de computadora más comunes (notebook chica, notebook, monitor).
  {
    const { ctx, page } = await open(owner, { width: 1366, height: 650 });
    await page.goto(`http://localhost:${PORT}/informe.html`);
    await page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    const bad = [];
    for (const [w, h] of [[1280, 600], [1280, 720], [1366, 650], [1366, 700], [1440, 760], [1440, 850], [1440, 900], [1536, 730], [1680, 950], [1920, 950], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: h }); await sleep(60);
      const f = await fits(page);
      const cut = await page.evaluate(() => [...document.querySelectorAll('.inf-tile .inf-label, .inf-hero-post, .inf-tile .inf-prev')].filter((e) => e.getBoundingClientRect().height > 30).length);
      const plot = await page.$eval('.inf-plot', (e) => Math.round(e.getBoundingClientRect().height));
      if (f.extra > 0 || f.wide > 0 || f.sheetBottom > f.win || cut || plot < 76) bad.push(`${w}x${h}: sobra ${f.extra}, ancho ${f.wide}, renglones partidos ${cut}, gráfico ${plot}`);
    }
    ok('computadora: entra en una pantalla en 11 tamaños de ventana, de 1280×600 a 1920×1080', bad.length === 0, bad.join(' | '));
    await ctx.close();
  }

  // Un mes con muchas conversaciones: la cifra grande no se sale de su lugar.
  {
    const { ctx, page } = await open(owner, { width: 1280, height: 720 });
    await page.route('**/api/report/monthly*', async (route) => { const resp = await route.fetch(); const j = await resp.json(); j.assistant.conversations = 12345; j.assistant.ai_replies = 98765; await route.fulfill({ response: resp, json: j }); });
    await page.goto(`http://localhost:${PORT}/informe.html`);
    await page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    const big = await page.evaluate(() => { const n = document.querySelector('.inf-hero-num').getBoundingClientRect(), c = document.querySelector('.inf-hero').getBoundingClientRect(), t = document.querySelector('.inf-tile'); return { text: document.querySelector('.inf-hero-num').textContent, numRight: Math.round(n.right), cellRight: Math.round(c.right), tile: t.scrollWidth <= t.clientWidth }; });
    ok('con 12.345 conversaciones, el número entra en su lugar', big.text === '12.345' && big.numRight <= big.cellRight - 12 && big.tile, JSON.stringify(big));
    await ctx.close();
  }

  // Negocio nuevo, sin datos; negocio sin agenda; y pantalla clara.
  {
    const { ctx, page } = await open(fresh, { width: 390, height: 800 });
    await page.goto(`http://localhost:${PORT}/informe.html`);
    await page.waitForSelector('.inf-empty p', { timeout: 10000 });
    const t = (await txt(page, '.inf-empty p')).join(' ');
    ok('negocio sin datos: lo explica y no muestra ceros sueltos', t === `Todavía no hay datos de ${nameOf(M)}. Cuando tu asistente empiece a contestar, acá vas a ver cuántas consultas atendió, a qué hora le escriben y los turnos de tu agenda.` && (await page.$$('.inf-tile')).length === 0
      && (await page.$$('.inf-bar')).length === 0 && await page.$eval('#inf-prev', (b) => b.disabled) && await page.$eval('#inf-next', (b) => b.disabled) && await page.$eval('.inf-tabs', (e) => !e || true).catch(() => true), t);
    await ctx.close();

    // Sin agenda (y sin horario cargado): solo la zona del asistente, a todo el ancho.
    w.prepare('UPDATE businesses SET agenda_enabled = 0, business_hours = NULL WHERE id = ?').run(other.id);
    w.prepare('DELETE FROM agenda_appointments WHERE business_id = ?').run(other.id);   // solo en los datos de esta prueba
    const o = await open(other, { width: 1366, height: 768 });
    await o.page.goto(`http://localhost:${PORT}/informe.html?mes=${M}&v=${Date.now()}`);
    await o.page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    await sleep(100);
    const na = await o.page.evaluate(() => ({ agenda: !!document.querySelector('.inf-area--agenda'), titles: [...document.querySelectorAll('.inf-area-t')].filter((e) => e.getBoundingClientRect().height > 0).length,
      asst: Math.round(document.querySelector('.inf-area--asst').getBoundingClientRect().width), sheet: Math.round(document.getElementById('inf-sheet').getBoundingClientRect().width),
      label: document.querySelector('.inf-hours .inf-label').textContent, sub: document.querySelector('.inf-take-sub') ? document.querySelector('.inf-take-sub').textContent : '', link: document.querySelector('.inf-take-sub a') ? document.querySelector('.inf-take-sub a').getAttribute('href') : '',
      legend: [...document.querySelectorAll('.inf-legend li')].map((e) => e.textContent).join('|'), closed: document.querySelectorAll('.inf-bar .seg--closed').length, open: document.querySelectorAll('.inf-bar .seg--open').length }));
    const fo = await fits(o.page);
    ok('negocio sin agenda: se ve solo la zona del asistente, a todo el ancho, y entra en una pantalla', !na.agenda && na.titles === 0 && na.sheet - na.asst <= 2 && fo.extra <= 0 && fo.wide <= 0, JSON.stringify({ na, fo }));
    ok('negocio sin horario cargado: el gráfico no inventa "cerrado" y dice dónde cargar el horario', na.label === 'A qué hora te escriben' && na.sub === 'Para ver cuánto contesta con tu negocio cerrado, cargá tu horario en Configuración.' && na.link === '/dashboard.html'
      && na.legend === 'Mensajes de clientes, por hora' && na.closed === 0 && na.open === 1, JSON.stringify(na));
    if (SHOTS) await o.page.screenshot({ path: path.join(SHOTS, 'informe-sin-agenda.png') });
    await o.ctx.close();

    const l = await open(owner, { width: 1366, height: 768 }, 'light');
    await l.page.goto(`http://localhost:${PORT}/informe.html`);
    await l.page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    const colors = await l.page.evaluate(() => { const rgb = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number); const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
      const st = (sel) => getComputedStyle(document.querySelector(sel)); const sheet = st('#inf-sheet').backgroundColor, strip = st('.inf-strip').backgroundColor;
      return { theme: document.documentElement.getAttribute('data-theme'), num: ratio(st('.inf-hero-num').color, sheet), label: ratio(st('.inf-label').color, sheet), prev: ratio(st('.inf-prev').color, sheet), area: ratio(st('.inf-area-t').color, sheet), axis: ratio(st('.inf-xaxis').color, sheet),
        strip: ratio(st('.inf-strip').color, strip), stripSmall: ratio(st('.inf-strip small').color, strip), barClosed: ratio(st('.inf-bar .seg--closed').backgroundColor, sheet), barOpen: ratio(st('.inf-bar .seg--open').backgroundColor, sheet), closed: st('.inf-bar .seg--closed').backgroundColor }; });
    ok('pantalla clara: los números y las palabras se leen bien', colors.theme === 'light' && colors.num >= 7 && colors.label >= 7 && colors.prev >= 4.5 && colors.area >= 4.5 && colors.axis >= 4.5 && colors.strip >= 7 && colors.stripSmall >= 4.5, JSON.stringify(colors));
    ok('pantalla clara: las barras se distinguen del fondo y usan el naranja de la pantalla clara', colors.barClosed >= 3 && colors.barOpen >= 3 && colors.closed === 'rgb(181, 83, 26)', JSON.stringify(colors));
    const fl = await fits(l.page);
    ok('pantalla clara: también entra en una pantalla', fl.extra <= 0 && fl.wide <= 0, JSON.stringify(fl));
    if (SHOTS) await l.page.screenshot({ path: path.join(SHOTS, 'informe-claro.png') });
    await l.ctx.close();
    const dk = await open(owner, { width: 1366, height: 768 }, 'dark');
    await dk.page.goto(`http://localhost:${PORT}/informe.html`);
    await dk.page.waitForSelector('.inf-area--asst', { timeout: 10000 });
    const dark = await dk.page.evaluate(() => { const rgb = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number); const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
      const st = (sel) => getComputedStyle(document.querySelector(sel)); const sheet = st('#inf-sheet').backgroundColor, strip = st('.inf-strip').backgroundColor;
      return { label: ratio(st('.inf-label').color, sheet), prev: ratio(st('.inf-prev').color, sheet), area: ratio(st('.inf-area-t').color, sheet), axis: ratio(st('.inf-xaxis').color, sheet), stripSmall: ratio(st('.inf-strip small').color, strip), barClosed: ratio(st('.inf-bar .seg--closed').backgroundColor, sheet), barOpen: ratio(st('.inf-bar .seg--open').backgroundColor, sheet) }; });
    ok('pantalla oscura: las letras chicas y las barras también se leen bien', dark.label >= 7 && dark.prev >= 4.5 && dark.area >= 4.5 && dark.axis >= 4.5 && dark.stripSmall >= 4.5 && dark.barClosed >= 3 && dark.barOpen >= 3, JSON.stringify(dark));
    await dk.ctx.close();
  }
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
