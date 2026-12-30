'use strict';
/**
 * El asistente no repite ni manda cosas fuera de lugar.
 *
 * Casos tomados de conversaciones reales de un consultorio (sin nombres ni datos de pacientes),
 * con la forma en que la gente escribe. No se llama al modelo: su respuesta se pone a mano; se
 * prueba lo que hace el CÓDIGO.
 *
 *   A. Un solo "ya le avisé al equipo" por espera (src/repeat-guard.js)
 *   B. Leer la hora como la escribe la gente: "10y 45", "18y30", "15 30", "a las 10."
 *   C. La pregunta "Para no equivocarme…" solo cuando hay una duda de verdad
 *   D. Un "sí" con algo más contesta esa pregunta: "Si para atlantida"
 *   E. Mensajes fuera de lugar: horarios nuevos a quien pregunta por su turno, turnos lejanos a
 *      quien solo nombró una fecha, "eso lo coordina el equipo" a quien preguntó un precio,
 *      un día cerrado ofrecido, el modelo corrigiéndose en el mismo mensaje
 *   F. De punta a punta, con el servidor: lo que se manda, lo que se guarda y lo que se calla
 *   G. No contestar por contestar ("Ah", "Leí mal") y no hablarle al cliente de "el anuncio"
 *
 * Run: node scripts/test-bot-repite.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, spawn } = require('child_process');

const DB_DIR = '/tmp/test-bot-repite';
const SRV_DIR = '/tmp/test-bot-repite-srv';
const PORT = 3391;
try { execSync(`rm -rf ${DB_DIR} ${SRV_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
fs.mkdirSync(SRV_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
process.env.RESEND_API_KEY = '';

const db = require('../src/db');
const agenda = require('../src/agenda');
const auto = require('../src/agenda-auto');
const flow = require('../src/agenda-flow');
const guard = require('../src/repeat-guard');
const Database = require('better-sqlite3');
const raw = new Database(`${DB_DIR}/daxos.db`);

let passed = 0, failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Negocio de prueba (igual que scripts/test-agenda-auto.js) ───────────────────
const HOURS = JSON.stringify({ 0: [], 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']], 6: [['09:00', '13:00']] });
let seq = 0;
function makeBusiness({ autoConfirm = 0, teamOnly = null } = {}) {
  seq++;
  const user = db.createUser(`owner${seq}@test.dev`, 'x');
  const biz = db.upsertBusiness({ name: `Consultorio ${seq}`, business_hours: HOURS });
  db.setUserBusiness(user.id, biz.id);
  raw.prepare('UPDATE businesses SET agenda_enabled = 1, agenda_auto_confirm = ?, agenda_capacity = 1, agenda_legacy = 0, agenda_team_only = ? WHERE id = ?')
    .run(autoConfirm, teamOnly, biz.id);
  db.createAgendaService(biz.id, { name: 'Consulta', durationMin: 30, sortOrder: 0 });
  return db.getBusinessById(biz.id);
}
const today = agenda.getMvdDateStr();
function weekdayFrom(start, from = 1) {
  for (let i = from; i < 7; i++) { const d = agenda.addDays(start, i); const dow = agenda.getMvdDow(d); if (dow >= 1 && dow <= 5) return d; }
  return null;
}
const D1 = weekdayFrom(today, 1);                       // próximo día hábil (nunca hoy)
const D2 = (() => { for (let i = 1; i < 7; i++) { const d = agenda.addDays(D1, i); const dow = agenda.getMvdDow(d); if (dow >= 1 && dow <= 5 && d <= agenda.addDays(today, 6)) return d; } return null; })();
const SUN = (() => { for (let i = 1; i < 7; i++) { const d = agenda.addDays(today, i); if (agenda.getMvdDow(d) === 0) return d; } return null; })();
const FAR = agenda.addDays(today, 20);
const iso = (d, t) => agenda.mvdToUtcIso(d, t);
const plus30 = (d, t) => new Date(new Date(iso(d, t)).getTime() + 30 * 60000).toISOString();
const dayWord = (d) => ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][agenda.getMvdDow(d)];
const ddmm = (d) => `${d.slice(8)}/${d.slice(5, 7)}`;
const dd = (d) => String(Number(d.slice(8)));
const confirmedCount = (bizId) => raw.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed'").get(bizId).n;
const pendingCount = (bizId) => raw.prepare("SELECT COUNT(*) n FROM pending_bookings WHERE business_id = ? AND status = 'pending'").get(bizId).n;
const lastPendingSlot = (bizId) => { const b = db.getPendingBookingsByBusiness(bizId)[0]; return b ? b.slots.join(' / ') : ''; };

let convSeq = 0;
function newConv(biz, history = []) {
  convSeq++;
  const phone = `5989200${String(convSeq).padStart(4, '0')}`;
  return { phone, conv: db.getOrCreateConversation(biz.id, phone), history: [...history], state: null };
}
// Un turno de la conversación: el cliente escribe `userText`, el modelo "contesta" `modelReply`.
async function turn(biz, c, userText, modelReply) {
  const fresh = db.getBusinessById(biz.id);
  const built = flow.buildContext({ business: fresh, customerPhone: c.phone, state: c.state, waProfileName: null, userText });
  const r = await flow.handleReply({
    business: fresh, conversation: c.conv, customerPhone: c.phone, userText, reply: modelReply,
    ctx: built.ctx, state: built.state, history: c.history, waCredentials: null,
    businessTexts: ['Lunes a viernes 09:00 a 18:00, sábados 09:00 a 13:00'],
  });
  c.history.push({ role: 'user', content: userText }, { role: 'assistant', content: r.reply });
  c.state = r.state;
  return r;
}
const asked = (r) => /Para no equivocarme/.test(r.reply);
const times = (t) => auto.parseTimes(t).map((m) => m.options.map(auto.hhmm).join('|')).join(', ');

(async () => {
  // ── A. Un solo aviso por espera ───────────────────────────────────────────────
  console.log('\n--- A. "Ya le avisé al equipo": una vez, no en cada mensaje ---');
  {
    const onlyNotice = [
      'Ya le avisé al equipo, te escriben por acá.',
      'Tomé el dato, el equipo te escribe para ver cómo seguir con tu papá 👌',
      'Ya avisé al equipo, te van a escribir por acá para revisar eso y ayudarte. 😊',
      'Ya le avisé al equipo, te escriben por acá para ayudarte con eso.',
      '¡Gracias a vos! Cuando el equipo te confirme, quedás lista 😊',
      'Perfecto, quedate tranquila. Ya le avisé al equipo y te escriben apenas puedan.',
      'Ese dato no lo tengo cargado, te lo confirma alguien del equipo.',
      'Ya le avisé al equipo por lo de la prótesis, te escriben por acá.',
      'Ya le avisé a la doctora, te escribe por acá.',
      'Anotado 😊 Se lo paso al equipo para que lo tenga en cuenta cuando te escriba.',
      'Eso también te lo confirma el equipo.',
    ];
    for (const t of onlyNotice) ok(`es solo el aviso: ${t.slice(0, 60)}`, guard.isOnlyDeferral(t));
    const withContent = [
      'La limpieza sale $2.000. Lo de la prótesis ya le avisé al equipo, te escriben por acá.',
      'Ya le avisé al equipo. Mientras tanto, ¿querés que te pase la dirección?',
      'Estamos en Av. del Mar entre Calle 9 y Circunvalación. Ya le avisé al equipo por lo otro.',
      'Ya le avisé al equipo. Atendemos de lunes a viernes en Salinas y Atlántida.',
      'Ese tratamiento lo coordina directamente el equipo, porque el tiempo depende de cada caso. Ya les avisé y te escriben por acá para darte el día y la hora 😊',
      'No atendemos mutualistas, pero el equipo te confirma si hay convenio.',
      'No hacemos ortodoncia, el equipo te escribe para derivarte.',
      'Entiendo, pero no veo turnos registrados a tu nombre en el sistema. Para que el equipo lo revise y te ayude, ya les avisé.',
      'Para el jueves 31 tengo a las 9:15, 9:30 o 10:45 ☺️ ¿Cuál te queda mejor?',
      'Hola! ¿En qué te puedo ayudar?',
      '¡Hasta pronto! 👋',
    ];
    for (const t of withContent) ok(`trae algo más, se manda: ${t.slice(0, 60)}`, !guard.isOnlyDeferral(t));

    const now = Date.parse('2026-12-29T13:04:00Z');
    const at = (min) => new Date(now - min * 60000).toISOString().slice(0, 19).replace('T', ' ');
    const notice = { role: 'assistant', content: 'Ya le avisé al equipo, te escriben por acá.', created_at: at(1) };
    const q = (p) => guard.shouldStayQuiet({ nowMs: now, ...p });
    ok('aviso hace 1 minuto + otro aviso a un comentario → se calla', q({ reply: onlyNotice[1], userText: 'Le quedó extremadamente floja', history: [notice] }).quiet === true);
    ok('lo mismo con un mensaje del cliente en el medio', q({ reply: onlyNotice[2], userText: 'Capaz estoy con otro nombre', history: [notice, { role: 'user', content: 'Habla y se le salen', created_at: at(0) }] }).quiet === true);
    ok('"gracias" después del aviso → no hace falta otro aviso', q({ reply: onlyNotice[4], userText: 'Gracias', history: [notice] }).quiet === true);
    ok('pregunta nueva → se contesta aunque sea otra vez "lo confirma el equipo"', q({ reply: 'Eso también te lo confirma el equipo.', userText: '¿y aceptan tarjeta?', history: [notice] }).quiet === false);
    ok('pregunta sin signo → también se contesta', q({ reply: 'Eso también te lo confirma el equipo.', userText: 'y aceptan tarjeta', history: [notice] }).quiet === false);
    ok('la respuesta trae un dato → se manda', q({ reply: withContent[0], userText: 'ah, y la limpieza', history: [notice] }).quiet === false);
    ok('primer aviso de la conversación → se manda', q({ reply: onlyNotice[0], userText: 'se me rompió la prótesis', history: [] }).quiet === false);
    ok('lo último fue otra cosa (un precio) → el aviso se manda', q({ reply: onlyNotice[0], userText: 'igual me duele', history: [notice, { role: 'assistant', content: 'La limpieza sale $2.000.', created_at: at(0) }] }).quiet === false);
    ok('alguien del negocio le escribió después del aviso → ya no aplica', q({ reply: onlyNotice[0], userText: 'dale', history: [notice, { role: 'assistant', content: 'hola como estas', created_at: at(0) }] }).quiet === false);
    ok('el aviso fue hace más de 10 minutos → se manda de nuevo', q({ reply: onlyNotice[0], userText: 'sigo esperando', history: [{ ...notice, created_at: at(11) }] }).quiet === false);
    ok('a los 9 minutos → se calla', q({ reply: onlyNotice[0], userText: 'estoy acá y no hay nadie', history: [{ ...notice, created_at: at(9) }] }).quiet === true);
    ok('"y después quería saber si…" cuenta como pregunta', guard.isQuestion('Y después quería saber si tienen fecha para ajuste el 25 de enero') && !guard.isQuestion('Le quedó extremadamente floja'));
    ok('historial sin fecha → no se calla (ante la duda, contesta)', q({ reply: onlyNotice[0], userText: 'ok', history: [{ role: 'assistant', content: notice.content }] }).quiet === false);
    ok('una respuesta guardada que no se envió no cuenta como "lo último que recibió"', q({ reply: onlyNotice[0], userText: 'igual me duele',
      history: [{ role: 'assistant', content: 'La limpieza sale $2.000.', created_at: at(3) }, { role: 'assistant', content: `Ya le avisé al equipo, te escriben por acá.\n\n${guard.NOT_SENT_NOTE}`, created_at: at(1) }] }).quiet === false);
    ok('respuesta vacía o normal → no se calla', q({ reply: '', history: [notice] }).quiet === false && q({ reply: 'El corte sale $800.', history: [notice] }).quiet === false);
  }

  // ── G. No contestar por contestar / "el anuncio" ──────────────────────────────
  console.log('\n--- G. No contestar por contestar, y no nombrar "el anuncio" ---');
  {
    for (const t of ['Ah', 'Leí mal', 'ok', 'Okk', 'Oki', 'dale', '👍', '🙏🙏', 'jajaja', 'Ahh ok', 'listo', 'Sii', 'Ok,,,', 'mmm', 'Ta'])
      ok(`el cliente no pide nada: "${t}"`, guard.isFiller(t));
    for (const t of ['Gracias', 'Hola', 'Ah y otra cosa', 'ok, y el precio?', '10', 'si quiero', 'No', 'Dale genial, mil gracias.', 'La de la promoción de limpieza dental dos por uno', ''])
      ok(`esto sí se contesta: "${t}"`, !guard.isFiller(t));
    for (const t of ['¿Hay algo en lo que pueda ayudarte? 😊', 'No hay problema! Si después tenés alguna consulta, acá estamos 😊', '¡Hasta pronto! 👋', '¡Hasta luego! 👋', 'Perfecto, cualquier cosa avisame 😊', '¡De nada! 😊'])
      ok(`respuesta de pura cortesía: ${t}`, guard.isOnlyPoliteness(t));
    for (const t of ['¡Genial! ¿Qué día te queda mejor?', 'Dale, te espero el jueves.', 'Perfecto 😊 ¿A nombre de quién lo dejo?', '¡Sí, está vigente! 😊', 'Listo, quedó anotado.', '¿Querés coordinar una consulta?',
      'Perfecto, te esperamos mañana a las 10:10 😊', 'Los cambios y cancelaciones se aceptan hasta 2 horas antes del turno.'])
      ok(`respuesta con contenido: ${t}`, !guard.isOnlyPoliteness(t));

    const now = Date.parse('2026-12-29T13:14:42Z');
    const at = (sec) => new Date(now - sec * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const prevBot = { role: 'assistant', content: '¿Sobre cuál de nuestros servicios te está surgiendo la duda?', created_at: at(21) };
    const q = (p) => guard.shouldStayQuiet({ nowMs: now, ...p });
    ok('"Ah" → "¿Hay algo en lo que pueda ayudarte?" → no se manda', q({ reply: '¿Hay algo en lo que pueda ayudarte? 😊', userText: 'Ah', history: [prevBot] }).reason === 'nothing_to_add');
    ok('"Leí mal" → "No hay problema!…" → no se manda', q({ reply: 'No hay problema! Si después tenés alguna consulta, acá estamos 😊', userText: 'Leí mal', history: [prevBot] }).quiet === true);
    ok('"Sii" con una respuesta que avanza → se manda', q({ reply: '¡Genial! ¿Qué día te queda mejor?', userText: 'Sii', history: [prevBot] }).quiet === false);
    ok('"Gracias" → "¡De nada!" → se manda', q({ reply: '¡De nada! 😊', userText: 'Gracias', history: [prevBot] }).quiet === false);
    ok('"Hola" (aunque la respuesta sea solo un saludo) → se manda', q({ reply: 'Buen día 😊 ¿En qué te puedo ayudar?', userText: 'Hola', history: [prevBot] }).quiet === false);
    ok('primer mensaje de la conversación → se contesta siempre', q({ reply: '¿Hay algo en lo que pueda ayudarte? 😊', userText: 'ok', history: [] }).quiet === false);
    ok('el asistente no le escribía hace 10 minutos → se contesta', q({ reply: '¿Hay algo en lo que pueda ayudarte? 😊', userText: 'ok', history: [{ ...prevBot, created_at: at(700) }] }).quiet === false);

    const { stripAdMentions } = require('../src/flyers');
    const adReply = 'Buen día, Laura! 😊\n\nEl anuncio no especifica una promo en particular. ¿Sobre cuál de nuestros servicios te está surgiendo la duda? Así te cuento todo lo que necesitás.';
    const st = stripAdMentions(adReply, 'Hola buen dia. Esta promoción sigue vigente? Cual es el precio?');
    ok('"El anuncio no especifica…" no le llega al cliente', st.removed === 1 && !/anuncio/i.test(st.text) && /¿Sobre cuál de nuestros servicios/.test(st.text) && st.text.startsWith('Buen día, Laura!'), st.text);
    ok('si el cliente nombró el anuncio, no se toca', stripAdMentions('Sí, ese anuncio es nuestro 😊', 'vi el anuncio, es de ustedes?').removed === 0);
    ok('si no queda nada útil, sale como estaba', stripAdMentions('El anuncio es del consultorio.', 'hola').text === 'El anuncio es del consultorio.');
    ok('una respuesta sin esa palabra no cambia', stripAdMentions('La promo 2x1 sale $2.000.', 'hola').text === 'La promo 2x1 sale $2.000.');
    const { buildSystemPrompt } = require('../src/claude');
    const prompt = JSON.stringify(buildSystemPrompt({ id: 1, name: 'X' }, null, null, { flyers: { max: 3, sentLabels: [], ad: { headline: 'Consultorio Sol', body: '' } }, images: [{ id: 1, label: 'promo' }] }));
    ok('instrucción: si el anuncio no aclara y hay una promo vigente, contar esa promo', /promoción vigente cargada/.test(prompt) && /ni digas qué dice o qué no dice/.test(prompt) && !/Si el anuncio no deja claro de qué se trata, preguntá qué le interesa/.test(prompt));
    ok('instrucción: escribir solo la respuesta final', /RESPUESTA FINAL/.test(JSON.stringify(buildSystemPrompt({ id: 1, name: 'X' }, null, null, {}))));
  }

  // ── B. Horas como las escribe la gente ────────────────────────────────────────
  console.log('\n--- B. Leer la hora como la escribe la gente ---');
  {
    ok('"10y 45"', times('10y 45') === '10:45|22:45', times('10y 45'));
    ok('"18y30 sii"', times('18y30 sii') === '18:30', times('18y30 sii'));
    ok('"Si 31/12 18y30"', times('Si 31/12 18y30') === '18:30');
    ok('"Bien 15 30"', times('Bien 15 30 \nSomos Laura y Pedro') === '15:30');
    ok('"a las 10." al final de la frase', times('El miércoles a las 10. Cómo coordinar con mi hermana?') === '10:00|22:00');
    ok('"a las 10 y 45" no pierde los minutos', times('a las 10 y 45') === '10:45|22:45');
    ok('"puede ser 9 30?"', times('puede ser 9 30?') === '09:30|21:30');
    ok('siguen andando: "10 y media", "a las 10.30", "a las 15:30."', times('10 y media') === '10:30|22:30' && times('a las 10.30') === '10:30|22:30' && times('a las 15:30.') === '15:30');
    ok('"a las 10, o a las 11."', times('a las 10, o a las 11.') === '10:00|22:00, 11:00|23:00');
    ok('dos horarios con "y": "tengo libre 10:00 y 10:30"', times('tengo libre 10:00 y 10:30') === '10:00|22:00, 10:30|22:30');
    for (const t of ['el 15 y 20 de enero', 'puedo el 15 y 20', 'estoy en calle 9 y 15', 'Calle 11 y 22', 'los nenes de 10 y 15 años', 'mi cel es 099 12 34 56',
      '099123456', 'tengo 15 30 pesos', 'las 2.500 personas', 'a las 10,30?', 'vuelvo el 5', 'Sii me queda bien si!', 'Av. del Mar entre Calle 9 y Circunvalación'])
      ok(`no es una hora: "${t}"`, times(t) === '', times(t));
  }

  // ── C. La pregunta de más ─────────────────────────────────────────────────────
  console.log('\n--- C. "Para no equivocarme…" solo cuando hay una duda de verdad ---');
  {
    const w = dayWord(D1), w2 = dayWord(D2);
    let biz = makeBusiness();

    // Eligió "10y 30" entre tres horarios y le preguntaban de nuevo
    let c = newConv(biz, [{ role: 'user', content: `Si tenés para el ${w} ${dd(D1)}` }, { role: 'assistant', content: `Para el ${w} ${dd(D1)} tengo a las 9:00, 9:30 o 10:30 ☺️ ¿Cuál te queda mejor?` }]);
    let r = await turn(biz, c, '10y 30', `Perfecto.\n[TURNO_RESERVAR:S1|${D1}|10:30]`);
    ok('eligió "10y 30" entre tres horarios → sin pregunta de más, pedido al equipo', !asked(r) && pendingCount(biz.id) === 1 && /10:30/.test(lastPendingSlot(biz.id)), r.reply);
    ok('el cliente lee qué se pidió', /Le pasé tu pedido al equipo: Consulta, .*10:30/.test(r.reply), r.reply);

    // "El miércoles a las 10." con dos días ofrecidos
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'user', content: 'Limpieza directamente' }, { role: 'assistant', content: `Lo más cercano que tengo: ${w} ${ddmm(D1)} a las 10:00 o 10:30, o ${w2} ${ddmm(D2)} a las 14:30 o 15:00. ¿Te sirve alguno?` }]);
    r = await turn(biz, c, `El ${w} a las 10. Cómo coordinar con mi hermana? Tendríamos que ir separadas?`, `[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('"El miércoles a las 10." → sin pregunta de más', !asked(r) && pendingCount(biz.id) === 1 && /10:00/.test(lastPendingSlot(biz.id)), r.reply);

    // "Bien 15 30"
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'user', content: `puede ser despues de las 15 hrs el ${w} ${dd(D1)}?` }, { role: 'assistant', content: `Para el ${w} ${ddmm(D1)} a partir de las 15 hs tengo lugar a las 15:00, 15:30 o 16:00. ¿Cuál te queda mejor?` }]);
    r = await turn(biz, c, 'Bien 15 30 \nSomos Laura y Pedro', `[TURNO_RESERVAR:S1|${D1}|15:30]`);
    ok('"Bien 15 30" → sin pregunta de más', !asked(r) && pendingCount(biz.id) === 1 && /15:30/.test(lastPendingSlot(biz.id)), r.reply);

    // "16y30 sii" después de un mensaje enredado del modelo
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'user', content: `${ddmm(D1)} en la tarde` }, { role: 'user', content: '16hs' },
      { role: 'assistant', content: `Marta, el ${dd(D1)} a las 16:00 no me queda libre, el último que tengo es a las 16:00... dejame revisar, el último disponible es a las 16:30.\n\n¿Te queda bien 16:30?` }]);
    r = await turn(biz, c, '16y30 sii', `[TURNO_RESERVAR:S1|${D1}|16:30]`);
    ok('"16y30 sii" → sin pregunta de más', !asked(r) && pendingCount(biz.id) === 1 && /16:30/.test(lastPendingSlot(biz.id)), r.reply);

    // el asistente ofreció UN horario y nombró otro que NO estaba libre
    biz = makeBusiness();
    db.createAppointment({ businessId: biz.id, customerPhone: 'otro', startsAt: iso(D1, '12:00'), endsAt: plus30(D1, '12:00') });
    c = newConv(biz, [{ role: 'user', content: `Hola! el ${w} a las 12 puede ser?` },
      { role: 'assistant', content: `Buen día! 😊\n\nEl ${w} ${ddmm(D1)} tenemos disponible a las 12:30. ¿Te queda bien ese horario?\n\n(El de las 12:00 no lo tenemos disponible, pero el siguiente es a las 12:30.)` }]);
    r = await turn(biz, c, 'Sii me queda bien si!', `[TURNO_RESERVAR:S1|${D1}|12:30]`);
    ok('un solo horario libre ofrecido (el otro estaba ocupado) + "sí" → sin pregunta de más', !asked(r) && pendingCount(biz.id) === 1 && /12:30/.test(lastPendingSlot(biz.id)), r.reply);

    // Lo que NO cambia: dos horarios libres de verdad y un "dale" → se pregunta
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'user', content: `tenés algo el ${w}?` }, { role: 'assistant', content: `El ${w} ${ddmm(D1)} tengo a las 12:00 o 12:30. ¿Cuál preferís?` }]);
    r = await turn(biz, c, 'dale', `[TURNO_RESERVAR:S1|${D1}|12:00]`);
    ok('dos horarios libres y "dale" → se sigue preguntando (no se adivina)', asked(r) && r.events.includes('ungrounded:several_options') && pendingCount(biz.id) === 0, r.reply);
    // …y el horario que nombra el cliente manda sobre el que eligió el modelo
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'assistant', content: `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?` }]);
    r = await turn(biz, c, '10y30', `[TURNO_RESERVAR:S1|${D1}|10:00]`);
    ok('cliente dice "10y30" y el modelo apunta a las 10:00 → no se anota, se pregunta', asked(r) && r.events.includes('ungrounded:time_mismatch') && pendingCount(biz.id) === 0, r.reply);
  }

  // ── D. Un sí con algo más ─────────────────────────────────────────────────────
  console.log('\n--- D. "Si para atlantida" contesta la pregunta del asistente ---');
  {
    for (const t of ['Si para atlantida', 'Si confirmo esa hora gracias', 'Sii me queda bien si!', 'sí, perfecto, muchas gracias', 'dale, a nombre de Rosa', 'Sí, si puedo voy'])
      ok(`es un sí: "${t}"`, auto.isYesWithExtra(t));
    for (const t of ['Sería limpieza. Si', 'Si pero para Salinas', 'No es la consulta diagnóstica', 'Lo nuestro es para hacernos una limpieza', 'si, puede ser mas temprano?',
      'Sí, mejor el viernes', 'si no puedo te aviso', 'si puedo te aviso', 'si llego paso', 'siempre voy a Salinas', 'bueno, te cuento que no sé'])
      ok(`no es un sí: "${t}"`, !auto.isYesWithExtra(t));
    ok('el "sí" estricto no cambió (se usa para cancelar)', auto.isAffirmative('dale') && !auto.isAffirmative('Si para atlantida'));

    const w = dayWord(D1);
    // La pregunta sale porque el pedido era vago; la respuesta es "Si para atlantida".
    let biz = makeBusiness();
    let c = newConv(biz);
    let r = await turn(biz, c, 'quiero un turno a la tarde', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    ok('pedido vago → el código pregunta una vez', asked(r) && pendingCount(biz.id) === 0, r.reply);
    r = await turn(biz, c, 'Si para atlantida', 'Perfecto 😊');
    ok('"Si para atlantida" → queda pedido, sin "le pasé tu pedido para no darte un horario equivocado"', pendingCount(biz.id) === 1 && /15:00/.test(lastPendingSlot(biz.id)) && !/horario equivocado/.test(r.reply), r.reply);

    biz = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz);
    await turn(biz, c, 'quiero un turno a la tarde', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    r = await turn(biz, c, 'Si confirmo esa hora gracias', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    ok('con confirmación automática: "Si confirmo esa hora gracias" → turno confirmado', confirmedCount(biz.id) === 1 && /confirmado/.test(r.reply) && r.reply.includes('15:00'), r.reply);

    biz = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz);
    await turn(biz, c, 'quiero un turno a la tarde', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    r = await turn(biz, c, 'si puedo te aviso', 'Dale, avisame 😊');
    ok('"si puedo te aviso" → no se confirma nada', confirmedCount(biz.id) === 0 && pendingCount(biz.id) === 0, r.reply);

    biz = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz);
    await turn(biz, c, 'quiero un turno a la tarde', `[TURNO_RESERVAR:S1|${D1}|15:00]`);
    r = await turn(biz, c, `Si, el ${w} a las 16`, 'Perfecto');
    ok('"sí" pero con otra hora → no se confirma la de la pregunta', confirmedCount(biz.id) === 0, r.reply);

    // Cancelar sigue pidiendo un sí limpio.
    biz = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz);
    await turn(biz, c, `quiero turno el ${w} ${ddmm(D1)} a las 10`, `[TURNO_RESERVAR:S1|${D1}|10:00]`);
    const code = Object.keys(flow.buildContext({ business: db.getBusinessById(biz.id), customerPhone: c.phone, state: c.state, waProfileName: null, userText: '' }).ctx.appointmentsMap)[0];
    r = await turn(biz, c, 'hola', `[TURNO_CANCELAR:${code}]`);
    ok('el modelo quiere cancelar y el cliente solo saludó → no se le pregunta por cancelar', !/cancel/i.test(r.reply) && confirmedCount(biz.id) === 1, r.reply);
    r = await turn(biz, c, 'al final no va a poder ir', `[TURNO_CANCELAR:${code}]`);
    ok('dice que no puede ir, sin decir "cancelar" con claridad → el código pregunta', /¿Querés cancelar/.test(r.reply) && confirmedCount(biz.id) === 1, r.reply);
    r = await turn(biz, c, 'si para atlantida', 'Ok');
    ok('"si para atlantida" NO cancela un turno (ahí hace falta un sí limpio)', confirmedCount(biz.id) === 1, r.reply);
  }

  // ── E. Mensajes fuera de lugar ────────────────────────────────────────────────
  console.log('\n--- E. Mensajes que no tenía que mandar ---');
  {
    const w = dayWord(D1);

    // "¿A las 12.30 tengo hora?" pregunta por SU turno; no hay ninguno con ese número
    let biz = makeBusiness();
    let c = newConv(biz);
    let r = await turn(biz, c, 'Hola! A las 12.30 tengo hora?', `Buen día! 😊\n\nEl ${w} ${ddmm(D1)} tenemos disponible a las 13:00. ¿Te queda bien ese horario?`);
    ok('pregunta por un turno que ya tiene y no figura → no se le ofrecen horarios nuevos', r.events.includes('own_appointment_not_found') && !/13:00/.test(r.reply), r.reply);
    ok('se le dice que el equipo lo revisa y se avisa al equipo', /No encuentro un turno con este número/.test(r.reply) && /equipo/.test(r.reply) && r.handoff === true && r.byCode === true);
    ok('no se anota ni se pide nada', pendingCount(biz.id) === 0 && confirmedCount(biz.id) === 0);
    r = await turn(biz, c, 'Yo estaba agendada para hoy 12.30', `Entiendo. El ${w} ${ddmm(D1)} tengo a las 13:00 o 13:30.`);
    ok('insiste enseguida → no se repite el mismo párrafo: aviso corto (que no sale dos veces seguidas)', r.reply === 'Ya le avisé al equipo, te escriben por acá.' && r.handoff === true
      && guard.shouldStayQuiet({ reply: r.reply, userText: 'Yo estaba agendada para hoy 12.30', history: [{ role: 'assistant', content: flow.OWN_APT_REPLY, created_at: new Date().toISOString() }] }).quiet === true, r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'yo estaba agendada para hoy', `[TURNO_RESERVAR:S1|${D1}|10:00]\nTe anoto.`);
    ok('"yo estaba agendada" y el modelo quiere reservar → tampoco', r.events.includes('own_appointment_not_found') && pendingCount(biz.id) === 0, r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'tengo turno mañana, me pasás la dirección?', 'Estamos en Av. del Mar entre Calle 9 y Circunvalación.');
    ok('habla de su turno pero pide la dirección → la respuesta sale igual', r.reply === 'Estamos en Av. del Mar entre Calle 9 y Circunvalación.' && !r.byCode, r.reply);
    c = newConv(biz);
    r = await turn(biz, c, `no tengo turno, quería uno para el ${w}`, `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?`);
    ok('"no tengo turno, quería uno" → se le ofrece como siempre', /10:00 o 10:30/.test(r.reply) && !r.events.includes('own_appointment_not_found'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, `tenés hora para el ${w}?`, `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?`);
    ok('"¿tenés hora?" (le pregunta al negocio) → se le ofrece como siempre', /10:00 o 10:30/.test(r.reply), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'yo para el viernes de mañana tengo consulta 1:30 p.m. en la médica, tengo hora ahí. puedo otro día', `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?`);
    ok('cuenta que tiene hora con otro médico → se le ofrece como siempre', /10:00 o 10:30/.test(r.reply) && !r.events.includes('own_appointment_not_found'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'ya estaba anotado para mañana', `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?`);
    ok('"ya estaba anotado para mañana" y no figura → lo revisa el equipo', r.events.includes('own_appointment_not_found'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'quiero sacar mi turno para la limpieza', `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?`);
    ok('"quiero sacar mi turno" → se le ofrece como siempre', /10:00 o 10:30/.test(r.reply), r.reply);
    // Con un turno registrado, la regla no se mete.
    const biz2 = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz2);
    await turn(biz2, c, `quiero turno el ${w} ${ddmm(D1)} a las 10`, `[TURNO_RESERVAR:S1|${D1}|10:00]`);
    r = await turn(biz2, c, 'a que hora tengo?', `Tenés turno el ${w} ${ddmm(D1)} a las 10:00.`);
    ok('tiene un turno registrado y pregunta a qué hora → se le contesta su turno', /10:00/.test(r.reply) && !r.events.includes('own_appointment_not_found'), r.reply);

    // "Yo ahora no estoy en la ciudad vuelvo el 5": no pidió turno
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'user', content: 'Mi papá sigue sin poder usar la prótesis.' }, { role: 'assistant', content: 'Ya le avisé al equipo, te escriben por acá.' }]);
    r = await turn(biz, c, `Yo ahora no estoy en la ciudad vuelvo el ${dd(FAR)}`, 'Dale, cualquier cosa avisame cuando vuelvas 😊');
    ok('nombra una fecha lejana sin pedir turno → no se le ofrecen turnos', !/Por ahora doy turnos/.test(r.reply) && !r.events.includes('offer:out_of_window'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, `quiero un turno para el ${ddmm(FAR)}`, 'Dale, te cuento.');
    ok('pide turno para una fecha lejana → sí: lo más cercano + pasar el pedido', /Por ahora doy turnos/.test(r.reply) && /pedido al equipo/.test(r.reply), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, `tenés hora el ${ddmm(FAR)}?`, 'Dale, te cuento.');
    ok('"¿tenés hora el …?" lejano → también', /Por ahora doy turnos/.test(r.reply), r.reply);

    // pregunta de precio que nombra "extracción" (tratamiento que agenda el equipo)
    biz = makeBusiness({ teamOnly: 'extracción' });
    c = newConv(biz);
    r = await turn(biz, c, 'Buen día, como estas?\nEra para consultarte lo de las contensiones, cuanto era el precio  al final y si la extracción vale lo mismo que el ajuste para transferirte ahora',
      'Ese dato no lo tengo cargado, ya le avisé al equipo para que te lo pasen.');
    ok('pregunta de precio con "Buen día" → NO se contesta "eso lo coordina el equipo para darte día y hora"', !r.events.includes('team_only') && r.reply !== flow.TEAM_ONLY_REPLY, r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'quiero turno para una extracción', `El ${w} tengo a las 10:00.`);
    ok('pide turno para una extracción → lo coordina el equipo (como antes)', r.events.includes('team_only') && r.reply === flow.TEAM_ONLY_REPLY, r.reply);
    c = newConv(biz);
    r = await turn(biz, c, `Buen día, necesito una extracción, tienen hora el ${w}?`, `El ${w} tengo a las 10:00.`);
    ok('saluda y pide hora para una extracción → lo coordina el equipo', r.events.includes('team_only'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'cuánto sale la extracción? así agendo un turno', 'No tengo ese dato.');
    ok('precio + "agendo un turno" → lo coordina el equipo', r.events.includes('team_only'), r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'me hice una extracción ayer, buen día', 'Buen día! ¿Cómo te sentís?');
    ok('comenta una extracción y saluda → no es un pedido de turno', !r.events.includes('team_only'), r.reply);

    // ofreció un día cerrado
    biz = makeBusiness();
    c = newConv(biz);
    if (SUN && SUN !== D1) {
      r = await turn(biz, c, 'En cuanto tengas libre me avisas', `Buen día! Tengo lugar el ${w} ${dd(D1)} y el domingo ${dd(SUN)}. ¿Qué día te queda mejor y a qué hora preferís?`);
      ok('ofrece un día sin atención → ese texto no sale', r.events.includes('guard:unoffered_day') && !/domingo/.test(r.reply), r.reply);
      ok('en su lugar salen horarios reales del día que sí tiene lugar', new RegExp(`${ddmm(D1)} a las \\d{2}:\\d{2}`).test(r.reply), r.reply);
      c = newConv(biz);
      r = await turn(biz, c, `Trabajas el ${w} y el domingo?`, `El ${w} sí, de mañana y de tarde. El domingo ${dd(SUN)} no, ese día está cerrado.`);
      ok('decir que un día está cerrado no es ofrecerlo', !r.events.includes('guard:unoffered_day') && /cerrado/.test(r.reply), r.reply);
      c = newConv(biz);
      r = await turn(biz, c, 'hasta cuando es la promo?', `La promo está disponible hasta el domingo ${dd(SUN)}.`);
      ok('"hasta el domingo" (una promo) no es ofrecer turno', !r.events.includes('guard:unoffered_day'), r.reply);
    } else { ok('hay un domingo en la ventana de prueba', false, `SUN=${SUN} D1=${D1}`); }
    ok('día con lugar ofrecido → pasa', auto.findUnofferedDays(`Tengo lugar el ${w} ${dd(D1)}.`, { days: [{ date: D1, times: ['10:00'] }], todayStr: today }).length === 0);
    ok('día lleno ofrecido → se detecta', auto.findUnofferedDays(`Tengo lugar el ${w} ${dd(D1)}.`, { days: [{ date: D1, times: [] }], todayStr: today }).length === 1);
    ok('el día del turno que el cliente ya tiene se puede nombrar', auto.findUnofferedDays(`Tenés turno el ${w} ${dd(D1)}, queda lugar ese día.`, { days: [{ date: D1, times: [] }], todayStr: today, allowedDates: new Set([D1]) }).length === 0);

    // el modelo se corrige dentro del mismo mensaje
    const messy = `Marta, el ${dd(D1)} a las 16:00 no me queda libre, el último que tengo es a las 16:00... dejame revisar, el último disponible es a las 16:30.\n\n¿Te queda bien 16:30?`;
    const cut = auto.dropThinkingAloud(messy);
    ok('"…dejame revisar, …" → sale solo la respuesta final', cut.changed && cut.text === 'El último disponible es a las 16:30.\n\n¿Te queda bien 16:30?', cut.text);
    ok('"Dejame revisar con el equipo y te aviso." no se toca', !auto.dropThinkingAloud('Dejame revisar con el equipo y te aviso.').changed);
    ok('una oferta normal no se toca', !auto.dropThinkingAloud('Para el jueves 31 tengo a las 9:15, 9:30 o 10:45 ☺️ ¿Cuál te queda mejor?').changed);
    ok('"mejor dicho" entre dos horarios', auto.dropThinkingAloud('Tengo a las 10:00, mejor dicho a las 10:30. ¿Te sirve?').text === 'A las 10:30. ¿Te sirve?');
    biz = makeBusiness();
    c = newConv(biz, [{ role: 'user', content: `${ddmm(D1)} en la tarde` }, { role: 'assistant', content: `Para la tarde del ${dd(D1)} tengo lugar a las 15:00, 15:30, 16:00 o 16:30. ¿Cuál te queda mejor?` }]);
    r = await turn(biz, c, '16hs', messy);
    ok('en la conversación: al cliente le llega solo la respuesta final', r.events.includes('guard:thinking_aloud') && r.reply === 'El último disponible es a las 16:30.\n\n¿Te queda bien 16:30?', r.reply);
  }

  // ── H. Un saludo no recibe "Todavía no te reservé nada" ───────────────────────
  console.log('\n--- H. A un saludo no se le contesta "Todavía no te reservé nada" ---');
  {
    const w = dayWord(D1);
    const old = (min) => new Date(Date.now() - min * 60000).toISOString().slice(0, 19).replace('T', ' ');
    let biz = makeBusiness({ autoConfirm: 1 });
    // La última vez que se escribieron fue hace semanas, con una hora en el mensaje.
    let c = newConv(biz, [{ role: 'assistant', content: 'Hola, para confirmar tu asistencia mañana 16.30 hs, gracias', created_at: old(60 * 24 * 20) }, { role: 'user', content: 'Sii gracias', created_at: old(60 * 24 * 20) }]);
    let r = await turn(biz, c, 'Holiiiii', 'Hola! 😊 Tu turno quedó confirmado para mañana a las 16:30. ¿Necesitás algo más?');
    ok('saluda y el modelo dice que hay algo reservado → no sale "Todavía no te reservé nada" ni una lista de horarios', r.events.includes('guard:claim_dropped') && !/Todavía no te reservé/.test(r.reply) && !/Tengo:/.test(r.reply), r.reply);
    ok('la frase falsa no sale; el saludo y la pregunta sí', !/quedó confirmado/.test(r.reply) && /^Hola!/.test(r.reply) && /¿Necesitás algo más\?/.test(r.reply), r.reply);
    ok('no se reservó nada', confirmedCount(biz.id) === 0 && pendingCount(biz.id) === 0);
    c = newConv(biz);
    r = await turn(biz, c, 'gracias!', 'De nada! Ya quedó agendado.');
    ok('"gracias" → queda solo "De nada!"', r.reply === 'De nada!', r.reply);
    c = newConv(biz);
    r = await turn(biz, c, 'hola', 'Tu turno quedó confirmado.');
    ok('si no queda nada para decir → una pregunta corta', r.reply === '¿En qué te puedo ayudar? 😊', r.reply);
    // Cuando sí están hablando de un turno, sigue como antes.
    c = newConv(biz);
    r = await turn(biz, c, `dale, el ${w} a las 10`, `Listo, te agendé el ${w} a las 10:00.`);
    ok('pidió día y hora y el modelo dice "te agendé" sin anotarlo → "Todavía no te reservé nada…" (como antes)', r.events.includes('guard:claim') && /Todavía no te reservé nada/.test(r.reply) && confirmedCount(biz.id) === 0, r.reply);
    c = newConv(biz, [{ role: 'assistant', content: `El ${w} ${ddmm(D1)} tengo a las 10:00 o 10:30. ¿Cuál preferís?`, created_at: old(2) }]);
    r = await turn(biz, c, 'buenísimo', 'Listo, ya quedó reservado 😊');
    ok('le estaban ofreciendo horarios hace 2 minutos → también como antes', r.events.includes('guard:claim') && /Todavía no te reservé nada/.test(r.reply), r.reply);
  }

  // ── I. El modelo dice "cancelar" y el cliente no ──────────────────────────────
  console.log('\n--- I. Quería CAMBIAR el turno y el asistente le preguntaba si lo cancelaba ---');
  {
    const w1 = dayWord(D1), w2 = dayWord(D2);
    const svcId = (b) => raw.prepare('SELECT id FROM agenda_services WHERE business_id = ?').get(b.id).id;
    const status = (id) => raw.prepare('SELECT status FROM agenda_appointments WHERE id = ?').get(id).status;
    const codeOf = (biz, c, startsAt) => {
      const map = flow.buildContext({ business: db.getBusinessById(biz.id), customerPhone: c.phone, state: c.state, waProfileName: null, userText: '' }).ctx.appointmentsMap;
      return Object.keys(map).find((k) => map[k].starts_at === startsAt);
    };
    // Como en el caso real: dos turnos a su número, y quiere pasar el primero para otro día.
    const setup = (autoConfirm) => {
      const biz = makeBusiness({ autoConfirm });
      const c = newConv(biz);
      const a = db.createAppointment({ businessId: biz.id, customerPhone: c.phone, serviceId: svcId(biz), clientName: 'Laura', startsAt: iso(D1, '09:30'), endsAt: plus30(D1, '09:30') });
      const b = db.createAppointment({ businessId: biz.id, customerPhone: c.phone, serviceId: svcId(biz), clientName: 'Laura', startsAt: iso(D2, '11:00'), endsAt: plus30(D2, '11:00') });
      c.history.push(
        { role: 'user', content: 'Te confirme recién pero al final no va a poder ir' },
        { role: 'assistant', content: 'Ay, no pasa nada 😊 ¿Querés cancelar el turno o lo pasamos para otro día?' },
        { role: 'user', content: `El del ${w1} 9 30. Puede quedar para la sem q viene?` },
        { role: 'assistant', content: `¡Claro! Tengo disponibilidad el ${w2} ${ddmm(D2)} desde las 10:00. ¿Qué horario te queda mejor?` },
      );
      return { biz, c, a, b };
    };

    let { biz, c, a, b } = setup(0);
    let r = await turn(biz, c, `Dale ${w2} a las 10 😊`, `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]\nDale!`);
    ok('elige día y hora nuevos y el modelo manda "cancelar" → NO se le pregunta si cancela', !/¿Querés cancelar/.test(r.reply) && r.events.includes('cancel_read_as_move'), r.reply);
    ok('se toma como un cambio: el pedido le llega al equipo', pendingCount(biz.id) === 1 && /10:00/.test(lastPendingSlot(biz.id)) && /pedido de cambio/.test(r.reply), r.reply);
    ok('el turno original sigue en pie hasta que el equipo confirme', status(a.id) === 'confirmed' && /sigue como estaba/.test(r.reply));
    r = await turn(biz, c, 'Muchas  gracias!', `[TURNO_CANCELAR:${codeOf(biz, c, iso(D2, '11:00'))}]\n¡De nada! 😊`);
    ok('"Muchas gracias!" y el modelo manda "cancelar" el otro turno → no se le pregunta nada de cancelar', r.reply === '¡De nada! 😊' && r.events.includes('cancel_ignored'), r.reply);
    r = await turn(biz, c, 'Si', 'Perfecto 😊');
    ok('y un "Si" después no cancela nada', status(a.id) === 'confirmed' && status(b.id) === 'confirmed', `${status(a.id)} ${status(b.id)}`);

    ({ biz, c, a, b } = setup(1));
    r = await turn(biz, c, `Dale ${w2} a las 10 😊`, `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]\nDale!`);
    ok('con confirmación automática: el turno queda cambiado, no cancelado', /quedó cambiado/.test(r.reply) && r.reply.includes('10:00') && confirmedCount(biz.id) === 2
      && raw.prepare("SELECT COUNT(*) n FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed' AND starts_at = ?").get(biz.id, iso(D2, '10:00')).n === 1, r.reply);
    ok('el otro turno no se toca', status(b.id) === 'confirmed');

    // No dijo cuál turno ni que quería cambiarlo → el código pregunta antes de tocar nada.
    biz = makeBusiness({ autoConfirm: 1 });
    c = newConv(biz);
    a = db.createAppointment({ businessId: biz.id, customerPhone: c.phone, serviceId: svcId(biz), startsAt: iso(D1, '09:30'), endsAt: plus30(D1, '09:30') });
    b = db.createAppointment({ businessId: biz.id, customerPhone: c.phone, serviceId: svcId(biz), startsAt: iso(D2, '11:00'), endsAt: plus30(D2, '11:00') });
    r = await turn(biz, c, `${w2} a las 10`, `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]\nListo`);
    ok('sin decir cuál ni que es un cambio → pregunta "¿te paso tu turno del … al …?" y no cambia nada', /¿te paso tu turno del/.test(r.reply) && status(a.id) === 'confirmed' && confirmedCount(biz.id) === 2, r.reply);

    // Lo que sigue igual.
    ({ biz, c, a, b } = setup(1));
    r = await turn(biz, c, `no voy a poder ir el ${w1}, cancelalo`, `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]`);
    ok('pide cancelar y dice cuál → se cancela (como antes)', /Listo, cancelé tu turno/.test(r.reply) && status(a.id) === 'cancelled' && status(b.id) === 'confirmed', r.reply);
    ({ biz, c, a, b } = setup(1));
    r = await turn(biz, c, 'al final no va a poder ir', `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]`);
    ok('"no va a poder ir" → pregunta si cancela (como antes), no cancela solo', /¿Querés cancelar tu turno/.test(r.reply) && status(a.id) === 'confirmed', r.reply);
    ({ biz, c, a, b } = setup(1));
    r = await turn(biz, c, `Gracias, nos vemos el ${w2}`, `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]\n¡Nos vemos! 😊`);
    ok('nombra el día de su OTRO turno → no es un cambio ni una cancelación', r.reply === '¡Nos vemos! 😊' && status(a.id) === 'confirmed' && status(b.id) === 'confirmed', r.reply);
    ({ biz, c, a, b } = setup(1));
    r = await turn(biz, c, 'gracias!', `[TURNO_CANCELAR:${codeOf(biz, c, iso(D1, '09:30'))}]\nListo, cancelé tu turno. ¡Que tengas buen día!`);
    ok('si el modelo además escribe "cancelé tu turno" → esa frase no sale (no se canceló nada)', !/cancel/i.test(r.reply) && /buen día/.test(r.reply) && status(a.id) === 'confirmed', r.reply);
  }

  // ── F. De punta a punta ───────────────────────────────────────────────────────
  console.log('\n--- F. Con el servidor: qué se manda, qué se guarda, qué se calla ---');
  raw.close();
  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_DIR: SRV_DIR, SESSION_SECRET: 'repite-secret', NODE_ENV: 'test', DAXOS_TEST_HARNESS: '1',
      RAILWAY_ENVIRONMENT: '', RESEND_API_KEY: '', GROUNDING_MODE: '', BAILEYS_ENABLED: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });
  let out = '', token = '';
  const ready = await new Promise((resolve) => {
    const to = setTimeout(() => resolve(false), 20000);
    const onData = (d) => {
      out += String(d);
      const m = out.match(/\[test-harness\] token=([0-9a-f]{64})/);
      if (m) token = m[1];
      if (out.includes('Server running')) { clearTimeout(to); resolve(true); }
    };
    server.stdout.on('data', onData); server.stderr.on('data', onData);
  });
  ok('servidor de prueba arriba', ready && !!token, out.slice(-300));
  const req = (method, urlPath, body, cookie) => new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', 'X-Test-Token': token };
    if (cookie) headers.Cookie = cookie;
    const data = body ? JSON.stringify(body) : null;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const q = http.request({ hostname: 'localhost', port: PORT, path: urlPath, method, headers }, (res) => {
      let d = ''; res.on('data', (x) => (d += x));
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d), headers: res.headers }); } catch { resolve({ status: res.statusCode, body: d, headers: res.headers }); } });
    });
    q.on('error', reject); if (data) q.write(data); q.end();
  });

  if (ready && token) {
    try {
      await sleep(300);
      const reg = await req('POST', '/auth/register', { email: `dueno-${Date.now()}@repite-test.com`, password: 'P1Pass1!x' });
      const cookie = reg.headers['set-cookie']?.[0]?.split(';')[0];
      await req('PUT', '/api/business', { name: 'Consultorio Sol', pricing_info: 'Limpieza: $2.000' }, cookie);
      const bizId = (await req('GET', '/api/business', null, cookie)).body?.id;
      const sql = new Database(path.join(SRV_DIR, 'daxos.db'));
      sql.prepare('UPDATE businesses SET response_delay = 0 WHERE id = ?').run(bizId);
      sql.pragma('wal_checkpoint(FULL)');

      const convOf = (phone) => sql.prepare('SELECT id, needs_human, needs_attention FROM conversations WHERE business_id = ? AND customer_id = ?').get(bizId, phone);
      const msgs = (phone, role) => sql.prepare('SELECT content FROM messages WHERE conversation_id = ? AND role = ? ORDER BY id').all(convOf(phone).id, role).map((m) => m.content);
      const sendAttempts = () => sql.prepare("SELECT COUNT(*) n FROM error_log WHERE context IN ('webhook-send-error', 'webhook-send-result')").get().n;
      const quietLogs = () => sql.prepare("SELECT COUNT(*) n FROM error_log WHERE context = 'repeat-guard'").get().n;
      const send = async (phone, text, reply) => {
        await req('POST', '/test/mock-reply', { reply });
        await req('POST', '/test/inject-message', { businessId: bizId, customerPhone: phone, text });
        await sleep(350);
      };
      const A = '59891990001', B = '59891990002';

      // Una persona que sigue escribiendo después del aviso
      let before = sendAttempts();
      await send(A, 'Mi papá sigue sin poder usar la prótesis.', 'Ya le avisé al equipo, te escriben por acá.\n[NEEDS_HUMAN]');
      ok('primer aviso: se manda y se guarda', msgs(A, 'assistant').length === 1 && sendAttempts() === before + 1 && quietLogs() === 0, `intentos=${sendAttempts() - before}`);
      ok('la conversación queda marcada para el equipo, sin pausar al asistente', convOf(A).needs_human === 1 && convOf(A).needs_attention === 0);

      before = sendAttempts();
      await send(A, 'Le quedó extremadamente floja', 'Tomé el dato, el equipo te escribe para ver cómo seguir con tu papá 👌\n[NEEDS_HUMAN]');
      ok('el cliente suma un dato → NO se le manda otro aviso', sendAttempts() === before && msgs(A, 'assistant').length === 1, `intentos=${sendAttempts() - before} guardados=${msgs(A, 'assistant').length}`);
      ok('su mensaje queda guardado para el equipo', msgs(A, 'user').length === 2 && msgs(A, 'user')[1] === 'Le quedó extremadamente floja');
      ok('queda registrado que se calló', quietLogs() === 1);

      await send(A, 'Habla y se le salen', 'Ya avisé al equipo, te van a escribir por acá para revisar eso y ayudarte. 😊');
      ok('tercer mensaje seguido → tampoco', sendAttempts() === before && msgs(A, 'assistant').length === 1 && msgs(A, 'user').length === 3 && quietLogs() === 2);

      await send(A, '¿y cuánto sale hacerla de nuevo?', 'Eso te lo confirma el equipo.');
      ok('pregunta nueva → se le contesta', sendAttempts() === before + 1 && msgs(A, 'assistant').length === 2, `intentos=${sendAttempts() - before}`);

      await send(A, 'Gracias', '¡Gracias a vos! Cuando el equipo te confirme, quedás lista 😊');
      ok('"Gracias" después del aviso → no se repite el aviso', sendAttempts() === before + 1 && msgs(A, 'assistant').length === 2 && quietLogs() === 3);

      await send(A, 'la limpieza cuanto sale', 'La limpieza sale $2.000.');
      ok('pregunta que sí sabe → contesta normal', sendAttempts() === before + 2 && msgs(A, 'assistant').slice(-1)[0] === 'La limpieza sale $2.000.');

      await send(A, 'igual me sigue doliendo', 'Ya le avisé al equipo, te escriben por acá.');
      ok('lo último que recibió fue un precio → el aviso se manda', sendAttempts() === before + 3 && msgs(A, 'assistant').length === 4);

      // Enseguida después de ese aviso: callado. Un rato más tarde: se le contesta de nuevo.
      await send(A, 'ya estoy en la puerta', 'Ya le avisé al equipo, te escriben por acá.');
      ok('otro mensaje enseguida → callado', sendAttempts() === before + 3 && msgs(A, 'assistant').length === 4);
      sql.prepare("UPDATE messages SET created_at = datetime(created_at, '-12 minutes') WHERE conversation_id = ?").run(convOf(A).id); sql.pragma('wal_checkpoint(FULL)');
      await send(A, 'sigo esperando', 'Ya le avisé al equipo, te escriben apenas puedan.');
      ok('12 minutos después → se le vuelve a contestar', sendAttempts() === before + 4 && msgs(A, 'assistant').length === 5);

      // Urgencia: nunca se calla
      before = sendAttempts();
      const ql = quietLogs();
      await send(B, 'se me salió un implante', 'Ya le avisé al equipo, te escriben por acá.');
      await send(B, 'es urgente, me sangra mucho', '[URGENTE]\nYa le avisé al equipo, te escriben por acá.');
      ok('urgencia → se contesta aunque sea el mismo aviso', sendAttempts() === before + 2 && msgs(B, 'assistant').length === 2 && quietLogs() === ql, `intentos=${sendAttempts() - before}`);
      // Aviso con un dato: sale entero
      await send(B, 'bueno', 'La limpieza sale $2.000. Lo otro ya le avisé al equipo, te escriben por acá.');
      ok('aviso + un dato → sale entero', sendAttempts() === before + 3 && msgs(B, 'assistant').slice(-1)[0].startsWith('La limpieza sale $2.000.'));

      // La conversación que marcó la clienta: llega desde un anuncio y escribe en mensajes cortos.
      const C = '59891990003';
      const sendAd = async (phone, text, reply, adReferral) => {
        await req('POST', '/test/mock-reply', { reply });
        await req('POST', '/test/inject-message', { businessId: bizId, customerPhone: phone, text, adReferral });
        await sleep(350);
      };
      before = sendAttempts();
      const ql2 = quietLogs();
      await sendAd(C, 'Hola buen dia. Esta promoción sigue vigente? Cual es el precio?',
        'Buen día! 😊\n\nEl anuncio no especifica una promo en particular. ¿Sobre cuál de nuestros servicios te está surgiendo la duda? Así te cuento todo lo que necesitás.',
        { headline: 'Consultorio Sol', body: '' });
      ok('vino de un anuncio: la frase sobre "el anuncio" no sale', sendAttempts() === before + 1 && !/anuncio/i.test(msgs(C, 'assistant')[0]) && /¿Sobre cuál de nuestros servicios/.test(msgs(C, 'assistant')[0]), msgs(C, 'assistant')[0]);
      ok('queda registrado', sql.prepare("SELECT COUNT(*) n FROM error_log WHERE context = 'ad-mention'").get().n === 1);
      await send(C, 'Ah', '¿Hay algo en lo que pueda ayudarte? 😊');
      await send(C, 'Leí mal', 'No hay problema! Si después tenés alguna consulta, acá estamos 😊');
      ok('"Ah" y "Leí mal" → el asistente no contesta por contestar', sendAttempts() === before + 1 && msgs(C, 'assistant').length === 1 && quietLogs() === ql2 + 2, `intentos=${sendAttempts() - before}`);
      ok('los mensajes del cliente quedan guardados igual', msgs(C, 'user').length === 3);
      await send(C, 'La de la promoción de limpieza dental dos por uno', '¡Sí, está vigente! 😊 La limpieza sale $2.000.');
      ok('cuando pregunta algo concreto → se le contesta', sendAttempts() === before + 2 && msgs(C, 'assistant').length === 2);
      await send(C, 'Gracias', '¡De nada! 😊');
      ok('"Gracias" → "¡De nada!" sigue saliendo', sendAttempts() === before + 3 && msgs(C, 'assistant').length === 3);

      // Alguien del negocio empieza a contestar mientras el asistente prepara su respuesta.
      const ownerLogs = () => sql.prepare("SELECT COUNT(*) n FROM error_log WHERE context = 'repeat-guard' AND message LIKE '%owner_took_over%'").get().n;
      const D = '59891990004', E = '59891990005';
      await send(D, 'hola', 'Buen día 😊 ¿En qué te puedo ayudar?');
      before = sendAttempts();
      await req('POST', '/test/mock-reply', { reply: 'La limpieza sale $2.000.', delayMs: 1200 });   // el modelo tarda, como el real
      let pending = req('POST', '/test/inject-message', { businessId: bizId, customerPhone: D, text: 'cuanto sale la limpieza?' });
      await sleep(400);
      const paused = await req('PATCH', `/api/conversations/${convOf(D).id}/pause`, {}, cookie);   // toma la conversación
      await pending; await sleep(300);
      ok('el negocio tomó la conversación mientras el asistente pensaba → no le escribe encima', paused.status === 200 && sendAttempts() === before && msgs(D, 'assistant').length === 1 && ownerLogs() === 1,
        `pause=${paused.status} intentos=${sendAttempts() - before} guardados=${msgs(D, 'assistant').length}`);
      ok('el mensaje del cliente queda guardado', msgs(D, 'user').length === 2 && convOf(D).needs_attention === 1);

      // Lo mismo, pero durante la espera de "escribiendo…" (la respuesta ya estaba guardada).
      sql.prepare('UPDATE businesses SET response_delay = 2 WHERE id = ?').run(bizId); sql.pragma('wal_checkpoint(FULL)');
      await send(E, 'hola', 'Buen día 😊 ¿En qué te puedo ayudar?');
      before = sendAttempts();
      await req('POST', '/test/mock-reply', { reply: 'La limpieza sale $2.000.' });
      pending = req('POST', '/test/inject-message', { businessId: bizId, customerPhone: E, text: 'cuanto sale la limpieza?' });
      await sleep(700);
      const storedEarly = msgs(E, 'assistant').length;
      await req('PATCH', `/api/conversations/${convOf(E).id}/pause`, {}, cookie);
      await pending; await sleep(300);
      ok('lo tomó durante la espera → tampoco sale', storedEarly === 2 && sendAttempts() === before && ownerLogs() === 2, `guardados=${storedEarly} intentos=${sendAttempts() - before}`);
      ok('en la conversación queda anotado que no se envió', msgs(E, 'assistant')[1].startsWith('La limpieza sale $2.000.') && msgs(E, 'assistant')[1].includes(guard.NOT_SENT_NOTE), msgs(E, 'assistant')[1]);
      sql.prepare('UPDATE businesses SET response_delay = 0 WHERE id = ?').run(bizId); sql.pragma('wal_checkpoint(FULL)');
      sql.close();
    } catch (e) {
      ok('prueba con servidor sin errores', false, e.stack || e.message);
    }
  }
  try { server.kill(); } catch (_) {}

  await sleep(300);
  console.log(`\ntests — ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
