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
 * Vale para todos los negocios. Solo mira textos: no llama a ningún servicio.
 */

const { isTeamDeferral, norm } = require('./grounding');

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
  if (!isOnlyDeferral(reply)) return { quiet: false };
  // Pregunta nueva: se contesta, aunque la respuesta sea otra vez "te lo confirma el equipo".
  if (isQuestion(userText)) return { quiet: false };
  let last = null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] && history[i].role === 'assistant') { last = history[i]; break; }
  }
  if (!last || !isDeferral(last.content)) return { quiet: false };
  const at = toMs(last.created_at);
  if (!Number.isFinite(at)) return { quiet: false };
  const ago = nowMs - at;
  if (ago < 0 || ago > QUIET_WINDOW_MS) return { quiet: false };
  return { quiet: true, reason: 'deferral_again', agoMin: Math.round(ago / 60000) };
}

module.exports = { isDeferral, isOnlyDeferral, isQuestion, shouldStayQuiet, QUIET_WINDOW_MS };
