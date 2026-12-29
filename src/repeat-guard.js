'use strict';

/**
 * No repetir "ya le avisé al equipo".
 *
 * Qué pasaba: el asistente le decía al cliente "Ya le avisé al equipo,
 * te escriben por acá" y, como la gente escribe en varios mensajes cortos, a cada mensaje que
 * seguía le volvía a contestar lo mismo con otras palabras ("Tomé el dato, el equipo te
 * escribe…", "Ya avisé al equipo, te van a escribir…"). El cliente recibía tres o cuatro veces
 * el mismo aviso.
 *
 * Regla: el aviso de que el equipo va a escribir se manda UNA vez. Si lo último que recibió el
 * cliente fue ese aviso (hace menos de 10 minutos, y desde entonces nadie del negocio le
 * escribió) y la respuesta nueva es otra vez solo eso, no se manda nada: su mensaje queda
 * guardado para el equipo. Se manda como siempre cuando:
 *   - la respuesta nueva trae algo más (un precio, una dirección, un horario, una pregunta), o
 *   - el cliente hizo una pregunta nueva ("¿y aceptan tarjeta?"): tiene que saber que esa
 *     también le llega al equipo, o
 *   - pasaron más de 10 minutos: quien vuelve a escribir más tarde recibe respuesta.
 *
 * Por qué 10 minutos: en 31 conversaciones reales (190 respuestas del asistente), los 10 avisos
 * repetidos salieron entre 18 y 81 segundos después del primero. Es gente que sigue escribiendo
 * enseguida; una ventana larga solo agregaría el riesgo de dejar a alguien sin respuesta.
 *
 * Segunda regla, misma idea: no contestar por contestar. La gente escribe "Ah", "Leí mal", "ok"
 * o un pulgar, y el asistente contestaba cada uno con una frase de relleno ("¿Hay algo en lo que
 * pueda ayudarte?", "No hay problema! Si después tenés alguna consulta, acá estamos"). Si el
 * mensaje del cliente es solo eso, la respuesta sería solo cortesía y el asistente ya le escribió
 * hace menos de 10 minutos, no se manda nada. Un "gracias" se sigue contestando.
 *
 * Vale para todos los negocios. Solo mira textos: no llama a ningún servicio.
 */

const { isTeamDeferral, norm } = require('./grounding');

// Nota que se agrega a una respuesta ya guardada que al final no se envió (alguien del negocio
// empezó a contestar durante la espera). La ve el dueño en la conversación.
const NOT_SENT_NOTE = '[No se envió: alguien del negocio ya le estaba respondiendo al cliente]';

// Cuánto dura "ya te avisé recién" (ver arriba por qué 10 minutos).
const QUIET_WINDOW_MS = 10 * 60 * 1000;

// "Ya le avisé", "ya les avisé a las chicas", "queda avisada la doctora", "se lo paso al equipo".
const WHO = '(?:equipo|doctora?|dra?|odontolog[ao]|profesional|encargad[ao]|duen[ao]|chic[ao]s|negocio|local|consultorio|recepcion|secretaria|administracion)';
const NOTIFIED_RE = new RegExp(
  '\\bya (?:le |les |se lo |lo )?avise\\b'
  + `|\\b(?:queda|quedo|quedan|esta|estan) avisad[ao]s?\\b`
  + `|\\b(?:le|les|se lo|se la) (?:aviso|paso|pase|dejo|deje)[^.!?\\n]{0,40}\\b${WHO}\\b`
  + `|\\b${WHO}\\b[^.!?\\n]{0,40}\\bte (?:escribe|escriben|contesta|contestan|responde|responden|confirma|confirman|avisa|avisan|llama|llaman|va a escribir|van a escribir|va a contestar|van a contestar)\\b`
  + `|\\bte (?:escriben|contestan|responden|confirman|avisan) por aca\\b`
  + `|\\bcuando (?:el |la )?${WHO} (?:te )?(?:confirme|conteste|responda|escriba|avise)\\b`,
);

// Frases de cortesía que no agregan información: no cuentan como "algo más".
const COURTESY_RE = /^(?:(?:muchas )?gracias(?: a (?:vos|ti|usted|ustedes))?|de nada|por nada|no hay de que|perfecto|genial|dale|listo|buenisimo|barbaro|entiendo|claro|ok|okey|anotado|tome (?:el dato|nota)|quedate tranquil[ao]|queda tranquil[ao]|tranquil[ao]|hola|buen dia|buenos dias|buenas(?: tardes| noches)?|un abrazo|saludos|hasta pronto|hasta luego|cualquier cosa (?:nos )?(?:avisas|avisame|escribinos|estamos(?: por aca| aca)?)|estamos (?:por aca|aca)|aca estamos|(?:que )?te mejores)$/;

const clean = (s) => norm(s).replace(/[^a-z0-9ñ\s]/g, ' ').replace(/\s+/g, ' ').trim();

/** ¿El texto le dice al cliente que el equipo ya fue avisado / le va a escribir? */
function isDeferral(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  return isTeamDeferral(t) || NOTIFIED_RE.test(norm(t));
}

// Palabras propias de un aviso ("ya le avisé al equipo, te escriben por acá apenas puedan",
// "ese dato no lo tengo cargado, te lo confirma alguien del equipo"). Lo que queda afuera de
// esta lista es contenido: "No atendemos mutualistas, pero el equipo te confirma si hay
// convenio" trae un dato aunque termine en aviso.
const NOTICE_WORDS = new Set(`
  avise aviso avisado avisada avisados avisadas avisan avisar avisamos queda quedo quedan quedas quedate
  equipo doctora doctor negocio local consultorio alguien persona chicas chicos recepcion secretaria
  escribe escriben escribir escriba escriban contesta contestan contestar conteste contesten
  responde responden responder responda respondan confirma confirman confirmar confirme confirmen
  llama llaman llamar contactar contacta contactan comunica comunican comunicar
  apenas pueda puedan pueden antes pronto breve ahora momento rato
  tome tomo dato nota anotado anotada perfecto genial dale listo lista gracias tranquila tranquilo
  entiendo claro bueno bien tambien igual directamente tengo tenemos cargado cargada informacion lado
  paso pase pasen pasan pasar pasarte tenga tengan cuenta cuando novedades revise revisen revisar revisa
  ayude ayuden ayudarte ayudar vean como seguir sigue mismo misma todo esto nada mensaje consulta
  pedido tema caso para este esta estos estas ellos ellas ella desde sobre
`.split(/\s+/).filter(Boolean));
const MAX_OTHER_WORDS = 2;

// Palabras de 4 letras o más que no son del aviso.
function otherWords(sentence) {
  return clean(sentence).split(' ').filter((w) => w.length >= 4 && !NOTICE_WORDS.has(w));
}

/**
 * ¿El texto es SOLO ese aviso (más, a lo sumo, un saludo o un "gracias")?
 * No lo es si trae un número (precio, hora, fecha, dirección), una pregunta, una frase aparte
 * con información, o si la propia frase del aviso trae más de dos palabras de contenido.
 */
function isOnlyDeferral(text) {
  const t = String(text || '').trim();
  if (!t || !isDeferral(t)) return false;
  if (/\d/.test(t) || /[?¿]/.test(t)) return false;
  let extraChars = 0;
  let extraWords = 0;
  for (const raw of t.split(/[.!\n]+|\s[—–-]\s/)) {
    const s = raw.trim();
    if (!s) continue;
    if (isDeferral(s)) { extraWords += otherWords(s).length; continue; }
    // "Perfecto, quedate tranquila": se mira cada parte separada por coma.
    const parts = s.split(/[,;:]/).map(clean).filter(Boolean);
    for (const p of parts) if (!COURTESY_RE.test(p)) extraChars += p.replace(/\s/g, '').length;
  }
  return extraChars <= 14 && extraWords <= MAX_OTHER_WORDS;
}

// 'YYYY-MM-DD HH:MM:SS' (UTC, como guarda SQLite) o ISO → milisegundos.
function toMs(s) {
  if (!s) return NaN;
  const str = String(s);
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(str) ? str : str.replace(' ', 'T') + 'Z');
}

// ¿El cliente está preguntando algo? Con signo, o empezando como pregunta aunque no lo ponga
// ("y aceptan tarjeta", "cuanto sale", "me pasas la direccion").
const QUESTION_START_RE = /^(?:(?:hola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|che|y|pero|ah|ok|dale|bueno|perdon|disculpa|despues|tambien|ademas|igual|una consulta|consulta|otra consulta|otra cosa|pregunta|una pregunta)[ ,]+)*(?:cuanto|cuanta|cuantos|cuantas|cuando|donde|adonde|como|que|cual|cuales|quien|quienes|por que|a que|para que|de que|en que|tienen|tenes|tiene|hacen|haces|hace|aceptan|aceptas|atienden|atendes|trabajan|trabajas|abren|abris|cierran|puedo|puede|pueden|podes|podria|podrian|podemos|se puede|hay|sabes|saben|es posible|me (?:decis|dices|pasas|pasan|podes|pueden|dicen|confirmas|confirman|avisas|avisan|mandas|mandan)|necesito saber|quiero saber|queria saber|quisiera saber)\b/;
function isQuestion(text) {
  const raw = String(text || '');
  if (/[?¿]/.test(raw)) return true;
  return QUESTION_START_RE.test(clean(raw));
}

// ── No contestar por contestar ────────────────────────────────────────────────

// El mensaje del cliente no pide ni cuenta nada: "Ah", "Leí mal", "ok", "dale", "jaja", un emoji.
// "Gracias" y "hola" no están: esos se contestan.
const FILLER_RE = /^(?:a+h*|ah+ (?:ok+|bueno|bien|dale|listo|mira|ta|si+)|aja+|aha+|m+|m+h+m*|o+h+|u+h+|ok+|oki|okey|okay|oka|dale|listo|bien|bueno|perfecto|genial|joya|barbaro|buenisimo|claro|entiendo|ya|ya esta|ta|taa+|si+|sisi|si si|sip|lei mal|me confundi|me equivoque|perdon|disculpa|disculpame|nada|no nada|nada nada|ja(?:ja)+|je(?:je)+|ji(?:ji)+)$/;
function isFiller(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 24 || /[?¿\d]/.test(raw)) return false;
  const t = clean(raw);
  if (!t) return !/[a-zñ]/i.test(norm(raw));   // solo emojis o signos
  return FILLER_RE.test(t);
}

// Frases de pura cortesía u ofrecimiento genérico de ayuda. Cada parte de la respuesta tiene que
// ser una de estas para que la respuesta cuente como "solo cortesía".
const POLITE_PART_RE = new RegExp('^(?:' + [
  '(?:hay )?algo (?:mas )?en (?:lo )?que (?:te )?(?:pueda|puedo|podamos|podemos) ayudar(?:te)?',
  'en que (?:mas )?(?:te )?(?:puedo|podemos|pueda) ayudar(?:te)?',
  '(?:necesitas|precisas|queres) algo mas',
  'no hay (?:ningun )?(?:problema|drama)', 'no pasa nada', 'no te preocupes', 'tranqui(?:la|lo)?', 'todo bien', 'esta todo bien',
  '(?:si )?(?:despues |luego |mas adelante |mas tarde )?(?:tenes|te surge|surge|te queda|necesitas) (?:alguna |otra |alguna otra |cualquier )?(?:consulta|duda|pregunta|cosa)(?: mas)?',
  '(?:cualquier (?:cosa|consulta|duda)|lo que necesites)(?: que necesites)?(?: nos| me)? ?(?:avisas|avisame|avisanos|escribis|escribinos|escribime|consultame|consultanos|estamos|aca estamos|estamos aca|estamos por aca)?',
  '(?:aca|aqui|por aca) estamos(?: para (?:lo que necesites|ayudarte|cualquier cosa))?',
  'estamos (?:aca|por aca|a las ordenes|para ayudarte|para lo que necesites)', '(?:quedo |quedamos )?a las ordenes',
  'de nada', 'por nada', 'no hay de que', '(?:muchas )?gracias(?: a (?:vos|ti|usted|ustedes))?', 'un gusto', 'con gusto',
  '(?:que )?(?:tengas|tengan|pases|pasen) (?:un |una |muy )?(?:buen|buena|lindo|linda|excelente) (?:dia|tarde|noche|finde|fin de semana|jornada|resto del dia|semana)(?: tambien)?',
  'hasta (?:pronto|luego|manana)', 'saludos', 'un abrazo', 'nos vemos',
  'perfecto', 'genial', 'dale', 'listo', 'buenisimo', 'barbaro', 'claro', 'entiendo', 'ok', 'joya', 'excelente', 'bien', 'bueno',
  'hola', 'buen dia', 'buenos dias', 'buenas(?: tardes| noches)?',
].join('|') + ')$');
/** ¿La respuesta es solo cortesía (no informa, no pide ni pregunta nada concreto)? */
function isOnlyPoliteness(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 160 || /\d/.test(t)) return false;
  const parts = t.split(/[.!?¿¡,;:\n]+|\s[—–-]\s/).map(clean).filter(Boolean);
  return parts.length > 0 && parts.every((p) => POLITE_PART_RE.test(p));
}

/**
 * ¿Conviene no contestar nada?
 * @param {object} p
 * @param {string} p.reply     lo que se le iba a mandar al cliente (ya sin marcadores)
 * @param {string} [p.userText] el mensaje del cliente que se está contestando
 * @param {Array<{role, content, created_at}>} p.history  mensajes anteriores, del más viejo al más nuevo
 * @param {number} [p.nowMs]
 * @returns {{ quiet: boolean, reason?: string, agoMin?: number }}
 */
function shouldStayQuiet({ reply, userText = '', history = [], nowMs = Date.now() }) {
  const notice = isOnlyDeferral(reply);
  const polite = !notice && isOnlyPoliteness(reply) && isFiller(userText);
  if (!notice && !polite) return { quiet: false };
  // Pregunta nueva: se contesta, aunque la respuesta sea otra vez "te lo confirma el equipo".
  if (isQuestion(userText)) return { quiet: false };
  // Lo último que el cliente RECIBIÓ: una respuesta guardada que no se envió no cuenta.
  let last = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h && h.role === 'assistant' && !String(h.content || '').includes(NOT_SENT_NOTE)) { last = h; break; }
  }
  if (!last) return { quiet: false };
  // El aviso solo se calla si lo último que recibió el cliente fue ese aviso.
  if (notice && !isDeferral(last.content)) return { quiet: false };
  const at = toMs(last.created_at);
  if (!Number.isFinite(at)) return { quiet: false };
  const ago = nowMs - at;
  if (ago < 0 || ago > QUIET_WINDOW_MS) return { quiet: false };
  return { quiet: true, reason: notice ? 'deferral_again' : 'nothing_to_add', agoMin: Math.round(ago / 60000) };
}

module.exports = { isDeferral, isOnlyDeferral, isQuestion, isFiller, isOnlyPoliteness, shouldStayQuiet, QUIET_WINDOW_MS, NOT_SENT_NOTE };
