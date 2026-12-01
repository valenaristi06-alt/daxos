'use strict';

// Freno de salida: lo que se le manda al CLIENTE nunca puede ser un texto dirigido al dueño o
// al equipo ("Te aviso que un cliente quiere…", "Aviso para el equipo: …", un resumen del caso
// en tercera persona). El modelo a veces escribe ese aviso en el chat; las reglas del prompt no
// alcanzan, así que esto corre en código sobre todo texto generado antes de enviarlo.
// Sin modelo: reglas de texto. Lo que se quita se le manda al dueño por el canal de avisos.

const FALLBACK = 'Listo, ya le avisé al equipo. Te escriben apenas puedan.';

const strip = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

const WHO = '(?:cliente|clienta|paciente|persona|usuario|usuaria|interesado|interesada|senor|senora|contacto)';
const TEAM = '(?:equipo|dueno|duena|negocio|local|doctor|doctora|dra|dr|encargado|encargada|administracion|recepcion|staff)';
const ASK = '(?:quiere|quiere saber|pregunta|pregunto|consulta|consulto|necesita|pide|pidio|solicita|solicito|esta esperando|espera|quedo esperando|escribio|dice|dijo|busca|reclama|desea)';

// Señales fuertes: la oración le habla al equipo, no al cliente.
const STRONG = [
  ['te_aviso_cliente', new RegExp(`\\b(?:te|les|le) (?:aviso|informo|comento|cuento|paso|dejo)\\b[^.!?\\n]{0,40}\\b(?:un|una|el|la|este|esta) ${WHO}\\b`)],
  ['un_cliente_quiere', new RegExp(`\\b(?:un|una|hay un|hay una|tenes un|tenes una|tienen un|tienen una) ${WHO} (?:que )?${ASK}\\b`)],
  ['el_cliente_quiere', new RegExp(`(?<!\\bsi )(?<!\\bcuando )(?<!\\bque )\\b(?:el|la|este|esta) ${WHO} ${ASK}\\b`)],
  ['para_el_equipo', new RegExp(`\\b(?:aviso|nota|mensaje|recado|resumen|pedido|consulta|atencion) (?:interno |interna )?para (?:el |la |los |las )?${TEAM}\\b`)],
  ['encabezado_equipo', new RegExp(`^\\s*(?:\\W{0,3})(?:hola )?(?:${TEAM}|team)\\s*[:,]`)],
  ['etiqueta_cliente', /^\s*(?:cliente|clienta|paciente|consulta del cliente|mensaje del cliente|telefono del cliente|datos del cliente)\s*:/],
  ['nota_interna', /\b(?:nota|aviso|mensaje) intern[oa]\b|\[\s*(?:para el equipo|interno|nota interna)\s*\]/],
];
// Señales débiles: solo cuentan si en el mismo mensaje ya hubo una fuerte (tercera persona
// sobre el cliente: "le confirman", "su madre"). Solas no alcanzan: un negocio que trata de
// usted escribe así de forma legítima.
const WEAK = [
  ['le_confirman', /\ble (?:confirman|responden|escriben|avisan|contestan|llaman|informan)\b/],
  ['tercera_persona', /\b(?:de su|su (?:madre|padre|hijo|hija|esposo|esposa|pareja|mama|papa|familiar|turno|pedido|trabajo|consulta))\b/],
  ['etiqueta_interna', /^\s*(?:consulta|mensaje|motivo|nombre|telefono|pedido|detalle|tratamiento|urgencia)\s*:/],
  ['pedido_al_equipo', /\b(?:respondanle|respondele|contactenl[oa]|contactal[oa]|llamenl[oa]|llamal[oa]|escribanle|escribile|avisenle|avisale)\b|\bpor favor (?:respond|contact|llam|escrib|avis)\w*/],
];

function splitSentences(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) { out.push({ text: line, blank: true }); continue; }
    const parts = line.split(/(?<=[.!?…])\s+(?=[A-ZÁÉÍÓÚÑ¿¡"“(])/);
    parts.forEach((p, i) => out.push({ text: p, lineEnd: i === parts.length - 1 }));
  }
  return out;
}

/**
 * Revisa un texto que va al cliente.
 * @returns {{ text: string, blocked: Array<{ rule: string, text: string }>, empty: boolean }}
 *   text = lo que sí se puede mandar ('' si no queda nada); blocked = oraciones quitadas.
 */
const _IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
function check(text) {
  if (!_IS_PROD && process.env.OUTBOUND_GUARD_TEST_THROW === '1') throw new Error('falla forzada del freno (prueba)');
  const original = String(text == null ? '' : text);
  if (!original.trim()) return { text: original, blocked: [], empty: false };
  const sentences = splitSentences(original);
  const hit = sentences.map((s) => {
    if (s.blank) return null;
    const n = strip(s.text);
    const rule = STRONG.find(([, re]) => re.test(n));
    return rule ? rule[0] : null;
  });
  if (!hit.some(Boolean)) return { text: original, blocked: [], empty: false };
  // Con una señal fuerte en el mensaje, las oraciones en tercera persona también se van.
  sentences.forEach((s, i) => {
    if (s.blank || hit[i]) return;
    const n = strip(s.text);
    const rule = WEAK.find(([, re]) => re.test(n));
    if (rule) hit[i] = rule[0];
  });
  const blocked = [];
  const lines = [];
  let cur = [];
  sentences.forEach((s, i) => {
    if (s.blank) { lines.push(''); return; }
    if (hit[i]) blocked.push({ rule: hit[i], text: s.text.trim() });
    else cur.push(s.text);
    if (s.lineEnd) { if (cur.length) lines.push(cur.join(' ')); cur = []; }
  });
  const clean = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const visible = clean.replace(/\[[A-Z_]+(?::[^\]]*)?\]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  // Si lo que queda es solo un saludo o un resto sin contenido, no se manda suelto.
  const leftover = visible.length < 12 || /^(hola|buenas|buenos dias|buenas tardes|buenas noches|dale|perfecto|listo|genial|claro|ok)$/.test(strip(clean).replace(/[^a-z ]/g, '').trim());
  return { text: leftover ? '' : clean, blocked, empty: leftover };
}

// Mensaje dividido en partes ("a ||| b"): cada parte se revisa por separado.
function checkSplit(reply) {
  const original = String(reply == null ? '' : reply);
  if (!original.includes('|||')) return check(original);
  const parts = original.split('|||').map((p) => check(p));
  const blocked = parts.flatMap((p) => p.blocked);
  if (!blocked.length) return { text: original, blocked: [], empty: false };
  const kept = parts.map((p) => p.text.trim()).filter(Boolean);
  return { text: kept.join(' ||| '), blocked, empty: kept.length === 0 };
}

module.exports = { check, checkSplit, FALLBACK };
