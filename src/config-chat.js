'use strict';

// Lógica pura del chat configurador (Fase 2). Sin red ni modelo acá: el lector
// (Fase 1) produce el borrador; este módulo decide qué falta preguntar o confirmar,
// arma lo que se ve en el panel al instante (formFill) y aplica sin pisar nada.

const hours = require('./hours');
const { findPrices } = require('./pricecap');

// Etiquetas de pantalla por campo (nombre del panel).
const FIELD_LABELS = {
  name: 'Nombre del negocio',
  business_context: '¿Qué hacés o vendés?',
  website_url: 'Sitio web',
  pricing_info: 'Tus precios y servicios',
  business_hours: 'Horario de atención',
  business_hours_text: 'Horario (a confirmar)',
  after_hours_instructions: 'Qué hacer cuando cerrados',
  urgent_phone: 'Teléfono de urgencias',
  sales_examples: 'Mensajes tuyos reales',
  'style_profile.tono': 'Tono',
  'style_profile.uso_emojis': 'Emojis',
  'survey_answers.largo_mensajes': 'Largo de los mensajes',
  owner_rules: 'Instrucciones libres',
  reference_docs: 'Preguntas frecuentes',
  'survey_answers.objeciones_precio': 'Qué decís cuando es caro',
  turnos: 'Turnos o visitas',
  user_phone: 'Tu número personal',
  nunca_decir: 'Qué no debe decir nunca',
  pagos_entregas: 'Pagos y entregas',
  da_precios: '¿Das precios?',
  booking_enabled: 'Turnos o visitas',
};

const SOURCE_LABELS = {
  web: 'de tu web', audio: 'de tu audio', imagen: 'de tus capturas',
  texto: 'de lo que escribiste', respuesta: 'me lo dijiste', derivado: 'lo supuse',
};

// Tabla: qué campo del borrador va a qué campo del panel (clave plana del formulario).
// La usan formFill (vista previa), applyRows (base) y los tests.
const PANEL_MAP = {
  name: 'name',
  business_context: 'business_context',
  website_url: 'website_url',
  pricing_info: 'pricing_info',
  business_hours: 'business_hours',
  after_hours_instructions: 'after_hours_instructions',
  urgent_phone: 'urgent_phone',
  sales_examples: 'sales_examples',
  'style_profile.tono': 'style_profile.tono',
  'style_profile.uso_emojis': 'style_profile.uso_emojis',
  'survey_answers.objeciones_precio': 'survey_answers.objeciones_precio',
  'survey_answers.largo_mensajes': 'survey_answers.largo_mensajes',
  owner_rules: 'owner_rules',
  pagos_entregas: 'owner_rules',
  nunca_decir: 'owner_rules',
  reference_docs: 'owner_rules',
  user_phone: 'owner_phone',
  turnos: 'booking_enabled',
};

// Bloque del panel de cada clave plana (para "Completé: Horarios, Reglas").
const PANEL_BLOCK = {
  name: 'Tu negocio', business_context: 'Tu negocio', website_url: 'Tu negocio', pricing_info: 'Precios',
  business_hours: 'Horarios', after_hours_instructions: 'Horarios', urgent_phone: 'Horarios',
  sales_examples: 'Cómo habla', 'style_profile.tono': 'Cómo habla', 'style_profile.uso_emojis': 'Cómo habla', 'survey_answers.largo_mensajes': 'Cómo habla',
  owner_rules: 'Reglas', 'survey_answers.objeciones_precio': 'Cómo actúa', booking_enabled: 'Cómo actúa',
  owner_phone: 'Cuándo avisarte',
};

// Agrupación como el panel (resumen "Esto es lo que entendí").
const BLOCKS = [
  { title: 'Tu negocio', fields: ['name', 'business_context', 'website_url', 'pricing_info'] },
  { title: 'Horarios', fields: ['business_hours', 'business_hours_text', 'after_hours_instructions', 'urgent_phone'] },
  { title: 'Cómo habla', fields: ['sales_examples', 'style_profile.tono', 'style_profile.uso_emojis', 'survey_answers.largo_mensajes'] },
  { title: 'Reglas', fields: ['owner_rules', 'reference_docs', 'nunca_decir', 'pagos_entregas'] },
  { title: 'Cómo actúa', fields: ['survey_answers.objeciones_precio', 'turnos'] },
  { title: 'Cuándo avisarte', fields: ['user_phone'] },
];

// Campos de texto que se SUMAN (nunca se reemplazan) al juntar mensajes o al aplicar.
const APPEND_FIELDS = new Set(['business_context', 'owner_rules', 'reference_docs']);

const isConfirmField = (f) => /^confirmar\.\d+$/.test(f);
// Pendiente de confirmación: no se muestra en el panel ni se aplica hasta que el dueño diga.
function isGated(r) {
  return isConfirmField(r.field) || (r.field === 'pricing_info' && !!r.needs_confirm);
}

function rowValue(r) {
  if (r.field === 'sales_examples') {
    if (Array.isArray(r.value)) return r.value;
    try { const v = JSON.parse(r.value); if (Array.isArray(v)) return v; } catch (_) {}
    return String(r.value || '').split(/\n\n+|\n/).map((s) => s.trim()).filter(Boolean);
  }
  return r.value;
}

function draftToMap(rows) {
  const m = {};
  for (const r of rows || []) m[r.field] = rowValue(r);
  return m;
}

function _norm(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean).join('\n\n');
  return String(v).trim();
}

// Suma líneas nuevas sin repetir las que ya están.
function appendUnique(current, add) {
  const cur = _norm(current);
  const lines = _norm(add).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  const have = new Set(cur.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean));
  const fresh = lines.filter((l) => !have.has(l.trim().toLowerCase()));
  if (!fresh.length) return cur;
  return cur ? cur + '\n' + fresh.join('\n') : fresh.join('\n');
}

// Junta el borrador previo con lo nuevo de un mensaje. Nada se pierde: los textos largos
// se suman, los [CONFIRMAR] se renumeran, el resto (nombre, horario…) toma lo último.
function mergeDraft(prev, incoming) {
  const out = (prev || []).map((r) => ({ ...r }));
  const byField = {};
  out.forEach((r, i) => { byField[r.field] = i; });
  let nextConfirm = out.filter((r) => isConfirmField(r.field)).reduce((mx, r) => Math.max(mx, parseInt(r.field.split('.')[1], 10)), 0);
  for (let r of incoming || []) {
    // Horario: SIEMPRE estructurado. Texto que no se convierte con seguridad → se pregunta.
    if (r.field === 'business_hours' && r.value !== 'sin_horario' && !hours.isValidHoursJSON(r.value)) {
      const p = hours.parseHoursText(String(r.value || ''));
      r = p.ok ? { ...r, value: p.value, needs_confirm: 0 } : { ...r, field: 'business_hours_text' };
    }
    if (isConfirmField(r.field)) {
      const dup = out.find((x) => isConfirmField(x.field) && _norm(x.value) === _norm(r.value));
      if (!dup) out.push({ ...r, field: `confirmar.${++nextConfirm}` });
      continue;
    }
    const i = byField[r.field];
    if (i == null) { byField[r.field] = out.push({ ...r }) - 1; continue; }
    if (APPEND_FIELDS.has(r.field)) {
      out[i] = { ...out[i], value: appendUnique(out[i].value, r.value) };
    } else if (r.field === 'sales_examples') {
      const a = rowValue(out[i]), b = rowValue(r);
      out[i] = { ...out[i], value: JSON.stringify([...new Set([...a, ...b])]) };
    } else {
      out[i] = { ...r };
    }
  }
  // Si ya hay horario estructurado, el texto de horario pendiente sobra.
  if (out.some((r) => r.field === 'business_hours' && hours.isValidHoursJSON(r.value))) {
    return out.filter((r) => r.field !== 'business_hours_text');
  }
  return out;
}

// ── Preguntas ────────────────────────────────────────────────────────────────

const HOURS_TEXT = '¿En qué días y horario atendés? Marcá los días y poné desde/hasta.';

// Preguntas en orden. has(draftMap, ctx) === true → ya lo sabe, no se pregunta.
const QUESTIONS = [
  { id: 'que_vende', field: 'business_context', text: '¿Qué vendés o qué servicio das?', type: 'text', has: (d) => !!d.business_context },
  { id: 'horario', field: 'business_hours', text: HOURS_TEXT, type: 'hours', has: (d) => hours.isValidHoursJSON(d.business_hours) || d.business_hours === 'sin_horario' },
  { id: 'da_precios', field: 'da_precios', text: '¿Podés dar precios?', type: 'buttons', options: ['Sí', 'Algunos', 'No'], has: (d) => !!d.pricing_info || !!d.da_precios },
  { id: 'lista_precios', field: 'pricing_info', text: 'Pasame tus precios (lista, foto o PDF).', type: 'text', has: (d) => !!d.pricing_info || d.da_precios === 'No', onlyIf: (d) => d.da_precios === 'Sí' || d.da_precios === 'Algunos' },
  { id: 'celular', field: 'user_phone', text: '¿A qué celular te aviso cuando tengas que atender vos?', type: 'text', has: (d, ctx) => !!ctx.userPhone || !!d.user_phone },
  { id: 'pagos', field: 'pagos_entregas', text: '¿Cómo te pagan y cómo entregás?', type: 'text', has: (d) => !!d.pagos_entregas || /env[íi]os?:|medios de pago:|pago/i.test(d.owner_rules || '') },
  { id: 'turnos', field: 'turnos', text: '¿Recibís turnos o visitas?', type: 'buttons', options: ['Que agende', 'Que me avise', 'No'], has: (d, ctx) => !!d.turnos || ctx.bookingEnabled },
  // Si el dueño ya dio reglas de lo que NO hacer ("No diagnostiques…"), no se vuelve a preguntar.
  { id: 'nunca', field: 'nunca_decir', text: '¿Hay algo que tu asistente nunca deba decir?', type: 'buttons', options: ['Nada en especial'], freeText: true, has: (d) => !!d.nunca_decir || /(^|\n)\s*-?\s*(no|nunca)\s/i.test(d.owner_rules || '') },
  // Si ya contó cómo quiere que hable (tono), los mensajes de ejemplo son opcionales.
  { id: 'mensajes', field: 'sales_examples', text: 'Pasame 3 mensajes que ya le mandaste a clientes, o un audio hablando como les hablás.', type: 'text', has: (d, ctx) => (Array.isArray(d.sales_examples) && d.sales_examples.length > 0) || !!d['style_profile.tono'] || ctx.hasSalesExamples },
];

function _q(q) {
  return { id: q.id, field: q.field, text: q.text, type: q.type, options: q.options || null, freeText: !!q.freeText, prefill: q.prefill || null };
}

// Próxima pregunta: primero lo que hay que CONFIRMAR (precios, [CONFIRMAR]), de a una;
// después lo que falta. null = no falta nada.
function nextQuestion(rows, ctx = {}) {
  rows = rows || [];
  const d = draftToMap(rows);
  const price = rows.find((r) => r.field === 'pricing_info' && r.needs_confirm);
  if (price) {
    return _q({ id: 'confirmar_precios', field: 'confirm:pricing_info', type: 'buttons',
      text: `Entendí estos precios:\n${String(price.value).slice(0, 1200)}\n¿Están bien?`,
      options: ['Sí, están bien', 'Corregir', 'No dar precios'], prefill: String(price.value) });
  }
  const conf = rows.filter((r) => isConfirmField(r.field))
    .sort((a, b) => parseInt(a.field.split('.')[1], 10) - parseInt(b.field.split('.')[1], 10))[0];
  if (conf) {
    // "[CONFIRMAR precio]" sin el dato → hay que completarlo (no se puede decir "está bien").
    const missing = /\(([^)]*)a confirmar\)$/.exec(conf.value);
    if (missing) {
      const subject = conf.value.replace(/\s*\([^)]*a confirmar\)$/, '').trim();
      const what = missing[1].trim() || 'dato';
      return _q({ id: conf.field.replace('.', '_'), field: `confirm:${conf.field}`, type: 'buttons',
        text: `Marcaste para confirmar el ${what} de: «${subject}». ¿Cuál es?`,
        options: ['Completar', 'Sacarlo'], prefill: `${subject}: ` });
    }
    return _q({ id: conf.field.replace('.', '_'), field: `confirm:${conf.field}`, type: 'buttons',
      text: `Esto lo marcaste para confirmar:\n«${conf.value}»\n¿Está bien así?`,
      options: ['Sí, está bien', 'Corregir', 'Sacarlo'], prefill: String(conf.value) });
  }
  for (const q of QUESTIONS) {
    if (q.onlyIf && !q.onlyIf(d)) continue;
    if (q.has(d, ctx)) continue;
    if (q.id === 'horario' && d.business_hours_text) {
      return _q({ ...q, text: `Entendí este horario: «${d.business_hours_text}», pero no lo pude pasar a días y horas sin adivinar. Marcá los días y poné desde/hasta.` });
    }
    return _q(q);
  }
  return null;
}

// Una línea confirmada → a qué campo va. Horario si se puede convertir, precio si tiene
// precio, urgencias si habla de urgencias con un teléfono; si no, a las reglas.
function classifyConfirmed(line) {
  const t = String(line || '').trim();
  const h = hours.parseHoursText(t);
  if (h.ok) return { field: 'business_hours', value: h.value };
  if (findPrices(t).length) return { field: 'pricing_info', value: t };
  if (/urgenc/i.test(t) && /\d{6,}|\d{2,4}[\s-]\d{3,4}/.test(t)) {
    const phone = (t.match(/\+?\d[\d\s-]{6,}\d/) || [])[0];
    if (phone) return { field: 'urgent_phone', value: phone.trim() };
  }
  return { field: 'owner_rules', value: t };
}

// Respuesta del dueño a una pregunta → nuevo borrador. { rows } o { error }.
function answer(rows, field, value) {
  rows = (rows || []).map((r) => ({ ...r }));
  const v = typeof value === 'string' ? value.trim() : value;
  const upsert = (f, val, extra = {}) => {
    const i = rows.findIndex((r) => r.field === f);
    const row = { field: f, value: val, source: 'respuesta', confidence: 1, needs_confirm: 0, ...extra };
    if (i >= 0) rows[i] = { ...rows[i], ...row }; else rows.push(row);
  };
  const drop = (f) => { rows = rows.filter((r) => r.field !== f); };
  const mergeInto = (f, val) => {
    if (f === 'business_hours') {
      const cur = rows.find((r) => r.field === 'business_hours');
      upsert('business_hours', hours.mergeHours(cur && cur.value, val));
      drop('business_hours_text');
    } else if (f === 'pricing_info' || f === 'owner_rules') {
      const cur = rows.find((r) => r.field === f);
      upsert(f, appendUnique(cur && cur.value, val), cur ? { needs_confirm: cur.needs_confirm } : {});
    } else upsert(f, val);
  };

  if (field === 'confirm:pricing_info') {
    const cur = rows.find((r) => r.field === 'pricing_info');
    if (!cur) return { rows };
    if (v === 'Sí, están bien') cur.needs_confirm = 0;
    else if (v === 'No dar precios') { drop('pricing_info'); upsert('da_precios', 'No'); }
    else if (v) { cur.value = v; cur.needs_confirm = 0; cur.source = 'respuesta'; }
    return { rows };
  }
  const m = /^confirm:(confirmar\.\d+)$/.exec(field);
  if (m) {
    const cur = rows.find((r) => r.field === m[1]);
    if (!cur) return { rows };
    drop(m[1]);
    if (v === 'Sacarlo' || !v) return { rows };
    const line = v === 'Sí, está bien' ? cur.value : v;
    const c = classifyConfirmed(line);
    mergeInto(c.field, c.value);
    return { rows };
  }
  if (field === 'business_hours') {
    if (v === 'sin_horario') { drop('business_hours_text'); upsert('business_hours', 'sin_horario'); return { rows }; }
    const err = hours.validateHoursJSON(v);
    if (err) return { error: 'Ese horario no es válido. Revisá los días y las horas.' };
    drop('business_hours_text');
    upsert('business_hours', hours.canonicalHours(v));
    return { rows };
  }
  if (field === 'sales_examples') {
    const list = Array.isArray(v) ? v : String(v || '').split(/\n\n+|\n/).map((s) => s.trim()).filter(Boolean);
    if (list.length) upsert('sales_examples', JSON.stringify(list)); else drop('sales_examples');
    return { rows };
  }
  if (v == null || v === '') { drop(field); return { rows }; }
  // El dueño escribió sus precios → ya están confirmados.
  upsert(field, String(v));
  return { rows };
}

// ── Valores reales ───────────────────────────────────────────────────────────

// Borrador → valores del panel, SIN lo pendiente de confirmar. Devuelve
// { flat: {clave_plana: valor}, origin: {clave_plana: 'de tu web'…} }.
function toPanelValues(rows) {
  const ok = (rows || []).filter((r) => !isGated(r));
  const by = {};
  for (const r of ok) by[r.field] = r;
  const flat = {}, origin = {};
  const label = (r) => SOURCE_LABELS[r.source] || 'de lo que contaste';
  const put = (key, val, r) => { if (_norm(val) === '') return; flat[key] = val; origin[key] = label(r); };

  for (const f of ['name', 'business_context', 'website_url', 'pricing_info', 'after_hours_instructions', 'urgent_phone']) {
    if (by[f]) put(f, String(by[f].value).trim(), by[f]);
  }
  if (by.business_hours && hours.isValidHoursJSON(by.business_hours.value)) {
    put('business_hours', hours.canonicalHours(by.business_hours.value), by.business_hours);
  }
  if (by.sales_examples) put('sales_examples', rowValue(by.sales_examples), by.sales_examples);
  for (const f of ['style_profile.tono', 'style_profile.uso_emojis', 'survey_answers.objeciones_precio', 'survey_answers.largo_mensajes']) {
    if (by[f]) put(f, by[f].value, by[f]);
  }
  // Reglas = reglas del lector + pagos/entregas + "nunca decir" + preguntas frecuentes.
  const rulesParts = [];
  let rulesSrc = null;
  if (by.owner_rules) { rulesParts.push(String(by.owner_rules.value).trim()); rulesSrc = by.owner_rules; }
  if (by.pagos_entregas) { rulesParts.push(`Pagos y entregas: ${by.pagos_entregas.value}`); rulesSrc = rulesSrc || by.pagos_entregas; }
  if (by.nunca_decir && by.nunca_decir.value !== 'Nada en especial') { rulesParts.push(`Nunca digas: ${by.nunca_decir.value}`); rulesSrc = rulesSrc || by.nunca_decir; }
  if (by.reference_docs) { rulesParts.push(`Preguntas frecuentes:\n${String(by.reference_docs.value).trim()}`); rulesSrc = rulesSrc || by.reference_docs; }
  if (rulesParts.length) put('owner_rules', rulesParts.filter(Boolean).join('\n'), rulesSrc);
  if (by.user_phone) put('owner_phone', String(by.user_phone.value).trim(), by.user_phone);
  if (by.turnos) { flat.booking_enabled = by.turnos.value === 'Que agende'; origin.booking_enabled = label(by.turnos); }
  return { flat, origin };
}

// Lo que se llena en el panel al instante + "Completé: Horarios, Reglas".
function formFill(rows) {
  const { flat, origin } = toPanelValues(rows);
  const fields = {};
  for (const [k, v] of Object.entries(flat)) {
    fields[k] = { value: k === 'sales_examples' ? v.join('\n\n') : v, origin: origin[k] };
  }
  const blocks = [];
  for (const k of Object.keys(fields)) { const b = PANEL_BLOCK[k]; if (b && !blocks.includes(b)) blocks.push(b); }
  const order = ['Tu negocio', 'Horarios', 'Precios', 'Cómo habla', 'Reglas', 'Cómo actúa', 'Cuándo avisarte'];
  blocks.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return { fields, blocks };
}

// "Esto es lo que entendí": agrupado como el panel, con origen por dato.
function summary(rows) {
  const byField = {};
  for (const r of rows || []) byField[r.field] = r;
  const shown = (f, r) => (f === 'business_hours' && hours.isValidHoursJSON(r.value) ? hours.describeHours(r.value)
    : f === 'sales_examples' ? rowValue(r).join(' / ') : r.value);
  return BLOCKS.map((b) => ({
    title: b.title,
    items: b.fields.filter((f) => byField[f] && byField[f].value !== 'sin_horario').map((f) => ({
      field: f,
      label: FIELD_LABELS[f] || f,
      value: shown(f, byField[f]),
      source: SOURCE_LABELS[byField[f].source] || byField[f].source || '',
      needs_confirm: !!byField[f].needs_confirm,
    })),
  })).filter((b) => b.items.length > 0);
}

// Valor actual del panel por clave plana.
function currentPanelValue(key, biz, userPhone) {
  if (!biz) return null;
  if (key === 'owner_phone') return userPhone || null;
  if (key.startsWith('style_profile.')) return biz.style_profile && biz.style_profile[key.slice(14)];
  if (key.startsWith('survey_answers.')) return biz.survey_answers && biz.survey_answers[key.slice(15)];
  if (key === 'booking_enabled') return biz.booking_enabled ? true : null;
  return biz[key];
}

function _same(key, a, b) {
  if (key === 'business_hours') {
    try { return hours.canonicalHours(a) === hours.canonicalHours(b); } catch (_) { return _norm(a) === _norm(b); }
  }
  return _norm(a) === _norm(b);
}

// Cambios que REEMPLAZARÍAN algo que ya tenés (para elegir). Los campos vacíos y los
// textos que se suman (qué hacés, reglas) no se preguntan: no pisan nada.
function changePlan(rows, currentBiz, currentUserPhone) {
  const { flat } = toPanelValues(rows);
  const changes = [];
  for (const [key, to] of Object.entries(flat)) {
    if (APPEND_FIELDS.has(key)) continue;
    if (key === 'booking_enabled') continue;
    const from = currentPanelValue(key, currentBiz, currentUserPhone);
    if (_norm(from) === '' || _same(key, from, to)) continue;
    const show = (v) => (key === 'business_hours' && hours.isValidHoursJSON(v) ? hours.describeHours(v) : _norm(v));
    changes.push({ field: key, label: FIELD_LABELS[key === 'owner_phone' ? 'user_phone' : key] || key, from: show(from), to: show(to) });
  }
  return changes;
}

// Aplica a la base. Nunca pisa: vacío → se llena; texto que se suma → se suma;
// distinto → solo si está en acceptedFields. deps = { getBusinessById, upsertBusiness,
// setUserPhone, setBookingEnabled, setStyleProfile, userId, userPhone }.
function applyRows(businessId, rows, acceptedFields, deps) {
  const { flat, origin } = toPanelValues(rows);
  const accept = new Set(acceptedFields || []);
  const current = deps.getBusinessById(businessId) || {};
  const applied = [], skipped = [];
  const bizPatch = {};
  let survey = null;
  for (const [key, val] of Object.entries(flat)) {
    const cur = currentPanelValue(key, current, deps.userPhone);
    let next;
    if (APPEND_FIELDS.has(key)) next = appendUnique(cur, val);
    else if (_norm(cur) === '' || _same(key, cur, val) || accept.has(key)) next = val;
    else { skipped.push(key); continue; }
    if (key !== 'booking_enabled' && _same(key, cur, next)) continue;
    if (key === 'owner_phone') deps.setUserPhone(deps.userId, String(next));
    else if (key === 'booking_enabled') { if (!!current.booking_enabled !== !!next) deps.setBookingEnabled(businessId, !!next); else continue; }
    else if (key.startsWith('style_profile.')) deps.setStyleProfile(businessId, { [key.slice(14)]: next });
    else if (key.startsWith('survey_answers.')) survey = { ...(survey || current.survey_answers || {}), [key.slice(15)]: next };
    else bizPatch[key] = next;
    applied.push({ field: key, origin: origin[key] });
  }
  if (Object.keys(bizPatch).length || survey) {
    deps.upsertBusiness({ ...current, ...bizPatch, ...(survey ? { survey_answers: survey } : {}), id: businessId });
  }
  return { applied, skipped };
}

// Después de aplicar, en el borrador queda solo lo que sigue pendiente de confirmar.
function remainingAfterApply(rows) {
  return (rows || []).filter((r) => isGated(r) || r.field === 'business_hours_text');
}

module.exports = {
  FIELD_LABELS, SOURCE_LABELS, BLOCKS, QUESTIONS, PANEL_MAP, PANEL_BLOCK, APPEND_FIELDS,
  draftToMap, mergeDraft, appendUnique, nextQuestion, answer, classifyConfirmed,
  toPanelValues, formFill, summary, changePlan, applyRows, remainingAfterApply, isGated,
};
