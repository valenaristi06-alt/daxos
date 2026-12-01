'use strict';

// Catálogo estructurado de un negocio (opcional, por negocio: businesses.catalog_json +
// catalog_guard_enabled). Con el catálogo como filas, el código puede:
//   1) verificar una respuesta del bot SIN llamar al modelo: que cada precio o cuota esté
//      pegado al producto correcto, que cada modelo ofrecido exista y que cada atributo
//      (batería, pantalla, estética, GB, garantía) sea el de esa unidad;
//   2) calcular un resumen exacto del catálogo (modelos, cantidades, más barato / más caro,
//      ofertas) para sumarlo a la información del bot.
// Nada de esto corre para un negocio sin la opción prendida.
//
// Fila: { model, capacity, color, condition: 'nuevo sellado'|'seminuevo', price, before,
//         installment, battery, screen, looks, warranty }   (null = dato no publicado)
// Montos como texto: "$6990" (pesos) o "USD 770".

const strip = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const squash = (s) => strip(s).replace(/\s+/g, ' ').trim();

// ── Montos ───────────────────────────────────────────────────────────────────
function moneyKey(raw) {
  if (raw == null) return null;
  const s = String(raw);
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return null;
  return `${/usd|u\$s|us\$|u\$d|d[oó]lar/i.test(s) ? 'USD' : 'UYU'}:${parseInt(digits, 10)}`;
}
const MONEY_RE = /(USD|U\$S|US\$|U\$D)\s?(\d{1,3}(?:[.,]\d{3})+|\d+)|\$\s?(\d{1,3}(?:[.,]\d{3})+|\d+)|(\d{1,3}(?:[.,]\d{3})+|\d{3,})\s?(d[oó]lares|usd|pesos)/gi;
function findMoney(text) {
  const out = [];
  let m;
  MONEY_RE.lastIndex = 0;
  while ((m = MONEY_RE.exec(text))) {
    const digits = (m[2] || m[3] || m[4] || '').replace(/[.,]/g, '');
    if (!digits) continue;
    const usd = !!m[1] || /d[oó]lares|usd/i.test(m[5] || '');
    out.push({ raw: m[0].trim(), key: `${usd ? 'USD' : 'UYU'}:${parseInt(digits, 10)}`, index: m.index });
  }
  return out;
}

// ── Modelos ──────────────────────────────────────────────────────────────────
// Nombre canónico: minúsculas, sin tildes, "samsung s24 ultra", "iphone 16 pro max".
function canonModel(name) {
  let s = squash(name).replace(/\bgalaxy\b/g, '').replace(/\bseries\b/g, 'serie').replace(/\s+/g, ' ').trim();
  if (/^(s|a)\d{2}\b/.test(s)) s = 'samsung ' + s;
  return s;
}
function lineOf(model) {
  const m = canonModel(model);
  if (m.startsWith('iphone')) return 'iPhone';
  if (m.startsWith('samsung')) return 'Samsung';
  if (m.includes('watch')) return 'Apple Watch';
  if (m.startsWith('macbook')) return 'MacBook';
  return 'Otros';
}
// Orden por generación (para "desde el … en adelante" y para listar): XS antes que 11.
function modelRank(model) {
  const m = canonModel(model);
  let base = 0;
  const num = /\b(\d{1,2})\b/.exec(m.replace(/^samsung s|^samsung a/, 'samsung '));
  if (/^iphone (x|xs|xr)\b/.test(m)) base = 10;
  else if (/^iphone se\b/.test(m)) base = 9;
  else if (num) base = parseInt(num[1], 10);
  const tier = /pro max|ultra/.test(m) ? 3 : /\bpro\b|plus/.test(m) ? 2 : /\bxs\b/.test(m) ? 1 : 0;
  return base * 10 + tier;
}

// Menciones de producto en un texto (ya normalizado con squash). Devuelve
// [{ canon, index, end, generic }] ordenadas por posición. generic = sin número/variante.
const MENTION_RES = [
  [/\biphones?\s*(1[0-9]|[5-9]|xs|xr|x|se)\b(?:\s*(pro\s*max|pro|plus|mini))?/g, (m) => `iphone ${m[1]}${m[2] ? ' ' + m[2].replace(/\s+/g, ' ') : ''}`],
  [/\b(?:samsung\s+)?(?:galaxy\s+)?([sa]\d{2})\b(?:\s*(ultra|plus|fe))?/g, (m) => `samsung ${m[1]}${m[2] ? ' ' + m[2] : ''}`],
  [/\bapple\s*watch(?:\s+(se|ultra(?:\s*\d+)?|serie\s*\d+))?/g, (m) => `apple watch${m[1] ? ' ' + m[1].replace(/\s+/g, ' ') : ''}`],
  [/\bmac\s?book(?:\s+(air|pro))?(?:\s+(m\d))?/g, (m) => `macbook${m[1] ? ' ' + m[1] : ''}${m[2] ? ' ' + m[2] : ''}`],
  [/\bairpods(?:\s+(pro|max))?(?:\s+(\d))?\b/g, (m) => `airpods${m[1] ? ' ' + m[1] : ''}${m[2] ? ' ' + m[2] : ''}`],
  [/\bficha(?:s)? de carga\b/g, () => 'ficha de carga'],
];
// Rubros / marcas que suelen preguntar y que solo valen si están en el catálogo.
const OTHER_PRODUCTS_RE = /\b(ipads?|tablets?|xiaomi|motorola|huawei|redmi|ps5|ps4|playstation|xbox|nintendo|consolas?|notebooks?|televisores?|smart ?tv|auriculares|fundas?|vidrios? templados?|parlantes?)\b/g;
// Forma corta dentro de una lista de iPhone: "el 11, 12, 13 Pro y 16 Pro Max".
const SHORT_IPHONE_RE = /(?:^|[\s,(])(?:el|los|del|al|y|e|o|u|hasta|desde|como)?\s*(1[0-9]|xs|xr)(?:\s+(pro\s*max|pro|plus|mini))?(?![\d%\/]|[.,]\d|\s*(?:cuotas?|meses|gb|mm|w\b|mil|dias|hs|horas|anos|unidades|equipos|opciones|colores|pagos|por ciento|sesiones))/g;

function findMentions(seg) {
  const out = [];
  for (const [re, fn] of MENTION_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(seg))) out.push({ canon: canonModel(fn(m)), index: m.index, end: m.index + m[0].length });
  }
  if (/\biphones?\b/.test(seg)) {
    SHORT_IPHONE_RE.lastIndex = 0;
    let m;
    while ((m = SHORT_IPHONE_RE.exec(seg))) {
      const start = m.index + m[0].search(/1[0-9]|xs|xr/);
      const end = m.index + m[0].length;
      if (out.some((o) => start >= o.index && start < o.end)) continue; // ya es parte de "iphone 13 pro"
      const before = seg.slice(Math.max(0, start - 14), start);
      if (/(oca|visa|mastercard|express|scotiabank|en|de|a)\s*$/.test(before) && !/(el|los|del|al|hasta|desde)\s*$/.test(before)) continue;
      out.push({ canon: canonModel(`iphone ${m[1]}${m[2] ? ' ' + m[2].replace(/\s+/g, ' ') : ''}`), index: start, end, short: true });
    }
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

// ── Índice del catálogo ──────────────────────────────────────────────────────
function parseCatalog(json) {
  if (!json) return null;
  let rows = json;
  if (typeof json === 'string') { try { rows = JSON.parse(json); } catch (_) { return null; } }
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const clean = rows.filter((r) => r && r.model && r.price).map((r) => ({
    model: String(r.model).trim(), capacity: r.capacity || null, color: r.color || null, condition: r.condition || null,
    price: r.price, before: r.before || null, installment: r.installment || null,
    battery: r.battery || null, screen: r.screen || null, looks: r.looks || null, warranty: r.warranty || null,
  }));
  if (!clean.length) return null;
  const idx = { rows: clean, models: new Map(), colors: new Set(), amountOwners: new Map() };
  for (const r of clean) {
    r._canon = canonModel(r.model);
    r._line = lineOf(r.model);
    r._amounts = [r.price, r.before, r.installment].map(moneyKey).filter(Boolean);
    if (!idx.models.has(r._canon)) idx.models.set(r._canon, []);
    idx.models.get(r._canon).push(r);
    if (r.color) for (const c of squash(r.color).split(/\s+o\s+|\s*\/\s*/)) idx.colors.add(c);
    for (const a of r._amounts) { if (!idx.amountOwners.has(a)) idx.amountOwners.set(a, []); idx.amountOwners.get(a).push(r); }
  }
  return idx;
}

// Filas que corresponden a una mención: modelo exacto, o prefijo ("macbook air" → M1 y M5).
function rowsForMention(idx, canon) {
  if (idx.models.has(canon)) return idx.models.get(canon);
  const out = [];
  for (const [m, rows] of idx.models) if (m.startsWith(canon + ' ')) out.push(...rows);
  return out;
}

const PHONE_LINES = ['iPhone', 'Samsung'];
const TRADE_IN_RE = /\bej\b|ejemplo|parte de pago|tu (equipo|iphone|celular|telefono)|el tuyo|modelo exacto/;
const NEG_RE = /\bno\b|\bni\b|\bsin\b|\btampoco\b|\bningun|confirma|consult|no figura|por el momento/;
const priceNum = (r) => parseInt(String(r.price).replace(/[^\d]/g, ''), 10);
const curOf = (r) => (moneyKey(r.price) || '').split(':')[0];

// ── Verificador ──────────────────────────────────────────────────────────────
// Devuelve [{ type, value, detail, segment }] (vacío = todo bien). segment = el texto
// original de la oración/renglón donde está el problema (para poder quitarlo).
function splitSegments(reply) {
  const segs = [];
  for (const line of String(reply).split('\n')) {
    if (!line.trim()) continue;
    // Oraciones dentro del renglón (los puntos de miles "$27.790" no cortan).
    for (const sen of line.split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ¿¡])/)) if (sen.trim()) segs.push(sen.trim());
  }
  return segs;
}

function checkReply(reply, idx) {
  if (!idx) return [];
  const violations = [];
  const add = (type, value, detail, segment) => { if (!violations.some((v) => v.type === type && v.value === value && v.segment === segment)) violations.push({ type, value, detail, segment }); };
  let ctxModel = null, ctxCap = null; // producto del que se viene hablando en renglones anteriores
  let ctxUnits = null;                // unidades exactas del renglón anterior (para "Batería 100%…" suelto debajo)

  for (const original of splitSegments(reply)) {
    if (/^\[[A-Z_]+(?::[^\]]*)?\]$/.test(original)) continue; // marcas internas
    const seg = squash(original);
    const mentions = findMentions(seg);
    const negated = NEG_RE.test(seg);
    const caps = [...new Set((seg.match(/\b\d{2,4}\s?gb\b/g) || []).map((c) => c.replace(/\s/g, '')))];
    const colors = [...idx.colors].filter((c) => new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(seg));
    const money = findMoney(original).map((a) => ({ ...a, index: squash(original.slice(0, a.index)).length }));

    // (a) Modelos y rubros que no existen en el catálogo: solo se pueden nombrar para decir
    //     que no están o que lo confirma el equipo.
    const valid = [];
    for (const m of mentions) {
      const rows = rowsForMention(idx, m.canon);
      if (rows.length) valid.push({ ...m, rows });
      // (el equipo del propio cliente —parte de pago, "ej: iPhone 12 Pro"— no es una oferta)
      else if (!negated && !TRADE_IN_RE.test(seg)) add('modelo', m.canon, `"${m.canon}" no está en el catálogo`, original);
    }
    OTHER_PRODUCTS_RE.lastIndex = 0;
    let om;
    while ((om = OTHER_PRODUCTS_RE.exec(seg))) {
      const word = om[1];
      const inCatalog = [...idx.models.keys()].some((k) => k.includes(word.replace(/s$/, '')));
      if (!inCatalog && !negated) add('rubro', word, `"${word}" no está en el catálogo`, original);
    }

    // (b) "Desde el iPhone 11 en adelante": el modelo nombrado tiene que ser el más viejo de su línea.
    const range = /desde (?:el |los )?(?:iphones? )?(1[0-9]|xs|xr|x)\b(?:\s+(pro max|pro))?[^.]{0,40}?(en adelante|hasta|para arriba)/.exec(seg);
    if (range) {
      const canon = canonModel(`iphone ${range[1]}${range[2] ? ' ' + range[2] : ''}`);
      const iph = [...idx.models.keys()].filter((k) => k.startsWith('iphone'));
      const oldest = iph.sort((a, b) => modelRank(a) - modelRank(b))[0];
      if (oldest && modelRank(canon) > modelRank(oldest)) add('rango', canon, `el más viejo publicado es ${idx.models.get(oldest)[0].model}, no ${canon}`, original);
    }

    const segModel = valid.length ? valid : (ctxModel ? [{ ...ctxModel, carried: true }] : []);
    const effCaps = caps.length ? caps : (valid.length === 0 && ctxCap ? [ctxCap] : []);
    const bind = (pos) => {
      if (!segModel.length) return null;
      const before = segModel.filter((m) => m.carried || m.index <= pos);
      return before.length ? before[before.length - 1] : segModel[0];
    };

    // (c) Capacidad que ese modelo no tiene.
    if (valid.length === 1 && caps.length === 1 && !negated) {
      const has = valid[0].rows.some((r) => r.capacity && squash(r.capacity).replace(/\s/g, '') === caps[0]);
      if (!has && valid[0].rows.some((r) => r.capacity)) add('capacidad', `${valid[0].canon} ${caps[0]}`, `no hay ${valid[0].rows[0].model} de ${caps[0].toUpperCase()}`, original);
    }

    // (d) Cada precio o cuota, pegado al producto correcto.
    const catalogMoney = money.filter((a) => idx.amountOwners.has(a.key));
    for (const a of catalogMoney) {
      const m = bind(a.index);
      if (!m) continue;
      let rows = m.rows.filter((r) => r._amounts.includes(a.key));
      if (rows.length && effCaps.length === 1) {
        const byCap = rows.filter((r) => !r.capacity || squash(r.capacity).replace(/\s/g, '') === effCaps[0]);
        if (!byCap.length) { add('precio', a.raw, `${a.raw} no es de ${m.rows[0].model} ${effCaps[0].toUpperCase()}`, original); continue; }
        rows = byCap;
      }
      if (rows.length && colors.length === 1 && catalogMoney.length === 1) {
        const byColor = rows.filter((r) => !r.color || squash(r.color).includes(colors[0]));
        if (!byColor.length) { add('precio', a.raw, `${a.raw} no es de ${m.rows[0].model} color ${colors[0]}`, original); continue; }
      }
      if (!rows.length) {
        const owners = [...new Set(idx.amountOwners.get(a.key).map((r) => r.model))].slice(0, 3).join(', ');
        add('precio', a.raw, `${a.raw} no es de ${m.canon} (es de: ${owners})`, original);
      }
    }

    // (d2) Precio + cuota del mismo renglón identifican la unidad: si se nombra un color, tiene
    //      que ser el de esa unidad ("iPhone 13 128GB Negro — $14190 (12 cuotas de $1310)" es el Azul).
    let jointUnits = null;
    if (valid.length === 1 && catalogMoney.length >= 1) {
      const keys = [...new Set(catalogMoney.map((a) => a.key))];
      let u = valid[0].rows.filter((r) => keys.every((k) => r._amounts.includes(k)));
      if (u.length && effCaps.length === 1) { const c = u.filter((r) => !r.capacity || squash(r.capacity).replace(/\s/g, '') === effCaps[0]); if (c.length) u = c; }
      if (u.length) {
        jointUnits = u;
        if (colors.length === 1 && !negated && !u.some((r) => !r.color || squash(r.color).includes(colors[0]))) {
          add('color', `${valid[0].canon} ${colors[0]}`, `${u[0].model} ${u[0].capacity || ''} a ${u[0].price} es color ${[...new Set(u.map((r) => r.color))].join(' / ')}, no ${colors[0]}`, original);
          jointUnits = null;
        } else if (colors.length === 1) {
          const c = u.filter((r) => r.color && squash(r.color).includes(colors[0]));
          if (c.length) jointUnits = c;
        }
      }
    }

    // (e) Atributos de la unidad: batería, pantalla, estética, garantía.
    const m0 = valid.length === 1 ? valid[0] : (valid.length === 0 && ctxModel ? ctxModel : null);
    if (m0) {
      // Renglón suelto de atributos debajo de una unidad ya identificada: se compara con ESA unidad.
      const loose = valid.length === 0 && catalogMoney.length === 0 && caps.length === 0 && colors.length === 0;
      let cand = jointUnits || (loose && ctxUnits ? ctxUnits : m0.rows);
      const narrow = (f) => { const n = cand.filter(f); if (n.length) cand = n; };
      if (effCaps.length === 1) narrow((r) => r.capacity && squash(r.capacity).replace(/\s/g, '') === effCaps[0]);
      if (colors.length === 1) narrow((r) => r.color && squash(r.color).includes(colors[0]));
      const priceKeys = catalogMoney.map((a) => a.key);
      if (priceKeys.length) narrow((r) => priceKeys.some((k) => r._amounts.includes(k)));
      const bothPE = /pantalla y estetica[^\d\n]{0,14}(\d{1,2})\/10/.exec(seg);
      const attrs = [
        ['bateria', 'battery', /bateria(?:\s+(?:al|de|del|en|esta en|esta al))?[\s:]*(\d{2,3})\s?%/.exec(seg) || /(\d{2,3})\s?%\s*(?:de\s+)?bateria/.exec(seg), (v) => `${v}%`],
        ['pantalla', 'screen', bothPE || /pantalla(?:\s+(?:de|en|esta))?[\s:]*(\d{1,2})\/10/.exec(seg), (v) => `${v}/10`],
        ['estetica', 'looks', bothPE || /estetica(?:\s+(?:de|en|esta))?[\s:]*(\d{1,2})\/10/.exec(seg), (v) => `${v}/10`],
      ];
      for (const [label, field, match, fmt] of attrs) {
        if (!match) continue;
        const val = fmt(match[1]);
        if (!cand.some((r) => r[field] === val)) {
          const real = [...new Set(cand.map((r) => r[field] || 'sin dato'))].join(' / ');
          add(label, `${label} ${val}`, `${m0.rows[0].model}: ${label} publicada = ${real}`, original);
        }
      }
      const w = /garantia/.test(seg) && /(\d{1,2})\s*meses/.exec(seg);
      if (w && !negated && !cand.some((r) => r.warranty && r.warranty.startsWith(`${w[1]} `))) {
        const real = [...new Set(cand.map((r) => r.warranty || 'sin dato'))].join(' / ');
        add('garantia', `garantía ${w[1]} meses`, `${m0.rows[0].model}: garantía publicada = ${real}`, original);
      }
    }

    // (f) "El más barato / el más caro": tiene que ser el de su línea (en esa moneda).
    const sup = /mas (barat|economic|accesible)/.test(seg) ? 'min' : /mas car[oa]\b/.test(seg) ? 'max' : null;
    if (sup && !negated && catalogMoney.length && segModel.length) {
      // Se revisa el primer monto de cada moneda ("en pesos es X a $…, y en dólares Y a USD …").
      const seenCur = new Set();
      for (const a of catalogMoney) {
        const cur = a.key.split(':')[0];
        if (seenCur.has(cur)) continue;
        seenCur.add(cur);
        const m = bind(a.index);
        // "el celular más barato" compara entre todas las líneas de celulares, no solo la del modelo.
        const phones = /\b(celular|celulares|telefono|telefonos|equipo|equipos)\b/.test(seg) && PHONE_LINES.includes(m.rows[0]._line);
        const inScope = (r) => (phones ? PHONE_LINES.includes(r._line) : r._line === m.rows[0]._line);
        const line = phones ? 'celulares' : m.rows[0]._line;
        const pool = idx.rows.filter((r) => inScope(r) && curOf(r) === cur).map(priceNum);
        if (!pool.length) continue;
        const target = sup === 'min' ? Math.min(...pool) : Math.max(...pool);
        const said = parseInt(a.key.split(':')[1], 10);
        // Solo si lo dicho es un precio de lista (no una cuota).
        if (pool.includes(said) && said !== target) {
          const best = idx.rows.find((r) => inScope(r) && curOf(r) === cur && priceNum(r) === target);
          add('extremo', a.raw, `el ${sup === 'min' ? 'más barato' : 'más caro'} de ${line} en ${cur === 'UYU' ? 'pesos' : 'dólares'} es ${describeRow(best)} a ${best.price}`, original);
        }
      }
    }

    // Contexto para los renglones que siguen ("Blanco: USD 1640" debajo del título).
    if (valid.length || catalogMoney.length) ctxUnits = jointUnits; // se renueva con cada renglón de producto
    if (valid.length) {
      ctxModel = valid[valid.length - 1];
      ctxCap = valid.length === 1 && caps.length === 1 && money.length === 0 ? caps[0] : null;
    } else if (caps.length) ctxCap = null;
  }
  return violations;
}

function buildCatalogNote(violations) {
  const list = violations.map((v) => `- ${v.detail}`).join('\n');
  return `CORRECCIÓN OBLIGATORIA: tu respuesta anterior tenía datos que no coinciden con la lista de equipos cargada:\n${list}\nRespondé de nuevo al último mensaje del cliente. Usá el nombre completo de cada equipo tal como figura en la lista, y para cada equipo solo su propio precio, cuota, batería, pantalla, estética y garantía. Si un dato dice "sin dato" o no figura, no lo afirmes: decí que lo confirma el equipo. No ofrezcas modelos que no estén en la lista.`;
}

// "Solo lo seguro": saca las oraciones/renglones con problemas y deriva lo que falta.
const DEFER_LINE = 'Lo demás te lo confirma el equipo.';
function removeSegments(reply, segments) {
  let out = String(reply);
  for (const s of segments) {
    const i = out.indexOf(s);
    if (i < 0) continue;
    // Se saca la oración entera que contiene el problema (nunca media frase colgando).
    let start = i, end = i + s.length;
    while (start > 0 && !/[.!?\n]/.test(out[start - 1])) start--;
    while (end < out.length && !/[.!?\n]/.test(out[end - 1]) ) { if (out[end] === '\n') break; end++; }
    while (start < i && /\s/.test(out[start])) start++;
    out = out.slice(0, start) + out.slice(end);
  }
  out = out.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\s*[—–:-]\s*$/gm, '').trim();
  const visible = out.replace(/\[[A-Z_]+(?::[^\]]*)?\]/g, '').replace(/[¿?¡!\s]/g, '');
  return { text: out, empty: visible.length < 12 };
}
function safeReply(reply, violations) {
  const r = removeSegments(reply, [...new Set(violations.map((v) => v.segment))]);
  if (r.empty) return { text: 'Eso te lo confirma el equipo.', gutted: true };
  // Una sola línea de derivación, aunque se recorte más de una vez.
  let lines = r.text.split('\n').filter((l) => l.trim() !== DEFER_LINE);
  const isMarker = (l) => /^\[[A-Z_]+(?::[^\]]*)?\]$/.test(l.trim());
  // Último renglón visible: si cierra con una pregunta al cliente, la derivación va antes.
  let last = lines.length - 1;
  // (un resto de un par de signos al final, que quedó de una oración quitada, no cuenta como renglón)
  const isScrap = (l) => l.replace(/[^\p{L}\p{N}]/gu, '').length < 3;
  while (last >= 0 && (!lines[last].trim() || isMarker(lines[last]) || isScrap(lines[last]))) { if (lines[last].trim() && !isMarker(lines[last])) lines[last] = ''; last--; }
  if (last < 0) return { text: 'Eso te lo confirma el equipo.', gutted: true };
  const q = /(^|[.!]\s+)(¿[^¿?]*\?)\s*$/.exec(lines[last]);
  if (q) {
    const before = lines[last].slice(0, q.index + (q[1] ? q[1].trimEnd().length : 0)).trimEnd();
    const head = [...lines.slice(0, last), before].join('\n').trim();
    const tail = lines.slice(last + 1);
    // Si solo quedó la pregunta, primero va la derivación.
    const defer = head.replace(/\s/g, '').length >= 12 ? DEFER_LINE : 'Eso te lo confirma el equipo.';
    const body = head.replace(/\s/g, '').length >= 12 ? `${head}\n\n${defer}` : defer;
    return { text: [`${body}\n\n${q[2]}`, ...tail].join('\n').replace(/\n{3,}/g, '\n\n').trim(), gutted: false };
  }
  return { text: `${lines.join('\n').trim()}\n\n${DEFER_LINE}`.replace(/\n{3,}/g, '\n\n'), gutted: false };
}

// Un renglón que nombra un modelo del catálogo con al menos un monto del catálogo y pasa el
// verificador: es un dato cargado.
// Con la respuesta completa (fullReply) también vale una oración sin modelo ("Podés pagarlo en
// 12 cuotas de $3390"): el modelo viene de los renglones anteriores y el verificador no la objeta.
function isVerifiedCatalogLine(segment, idx, fullReply = null) {
  const seg = squash(segment);
  const money = findMoney(segment);
  const hasAmount = money.length > 0 && money.every((a) => idx.amountOwners.has(a.key));
  if (!hasAmount) return false;
  const hasModel = findMentions(seg).some((m) => rowsForMention(idx, m.canon).length > 0);
  if (hasModel) return checkReply(segment, idx).length === 0;
  if (!fullReply || !String(fullReply).includes(segment)) return false;
  const upTo = String(fullReply).slice(0, String(fullReply).indexOf(segment) + segment.length);
  const hadModelBefore = findMentions(squash(upTo)).some((m) => rowsForMention(idx, m.canon).length > 0);
  return hadModelBefore && !checkReply(fullReply, idx).some((v) => segment.includes(v.segment) || v.segment.includes(segment));
}

// ── Resumen calculado ────────────────────────────────────────────────────────
function describeRow(r) {
  return [r.model, r.capacity, r.condition, r.color ? `color ${r.color}` : null].filter(Boolean).join(' ');
}
const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;

function buildSummary(idx) {
  if (!idx) return '';
  const LINES = ['iPhone', 'Samsung', 'Apple Watch', 'MacBook', 'Otros'];
  const out = [];
  out.push(`RESUMEN DEL CATÁLOGO — calculado automáticamente a partir de la lista de equipos (${plural(idx.rows.length, 'unidad', 'unidades')} en total). Es exacto: usalo para decir qué modelos hay, cuántos, cuál es el más barato o el más caro, y qué ofertas hay.`);
  out.push('');
  out.push('MODELOS PUBLICADOS (lista completa, del más viejo al más nuevo). Si un modelo no está en esta lista, no está publicado: no lo ofrezcas ni des datos de él.');
  for (const line of LINES) {
    const models = [...idx.models.entries()].filter(([, rows]) => rows[0]._line === line).sort((a, b) => modelRank(a[0]) - modelRank(b[0]));
    if (!models.length) continue;
    const parts = models.map(([, rows]) => {
      const conds = [...new Set(rows.map((r) => r.condition).filter(Boolean))].join(' y ');
      return `${rows[0].model} (${plural(rows.length, 'unidad', 'unidades')}${conds ? ', ' + conds : ''})`;
    });
    out.push(`${line}: ${parts.join('; ')}.`);
  }
  out.push('');
  out.push('MÁS BARATO Y MÁS CARO (los precios en pesos y en dólares no se comparan entre sí: no hay tipo de cambio cargado).');
  const extremes = (rows, label) => {
    for (const cur of ['UYU', 'USD']) {
      const pool = rows.filter((r) => curOf(r) === cur);
      if (!pool.length) continue;
      const min = pool.reduce((a, b) => (priceNum(b) < priceNum(a) ? b : a));
      const max = pool.reduce((a, b) => (priceNum(b) > priceNum(a) ? b : a));
      const curName = cur === 'UYU' ? 'en pesos' : 'en dólares';
      if (pool.length === 1) out.push(`${label} ${curName}: hay una sola unidad, ${describeRow(min)} a ${min.price}.`);
      else out.push(`${label} ${curName}: el más barato es ${describeRow(min)} a ${min.price}; el más caro es ${describeRow(max)} a ${max.price}.`);
    }
  };
  extremes(idx.rows, 'Todo el catálogo');
  const phoneRows = idx.rows.filter((r) => PHONE_LINES.includes(r._line));
  if (phoneRows.length && new Set(phoneRows.map((r) => r._line)).size > 1) extremes(phoneRows, 'Celulares (iPhone y Samsung juntos)');
  for (const line of LINES) {
    const rows = idx.rows.filter((r) => r._line === line);
    if (rows.length && line !== 'Otros') extremes(rows, line);
  }
  const offers = idx.rows.filter((r) => r.before);
  out.push('');
  if (offers.length) {
    out.push(`OFERTAS (${offers.length}):`);
    for (const r of offers) out.push(`${describeRow(r)}: ${r.price} (antes ${r.before}).`);
  } else out.push('OFERTAS: no hay ofertas publicadas.');
  return out.join('\n');
}

// Para un negocio: índice + resumen solo si la opción está prendida y hay catálogo.
const _cache = new Map(); // catalog_json → { idx, summary }
function catalogFor(business) {
  if (!business || !business.catalog_guard_enabled || !business.catalog_json) return null;
  const key = business.catalog_json;
  if (_cache.has(key)) return _cache.get(key);
  const idx = parseCatalog(key);
  const entry = idx ? { idx, summary: buildSummary(idx) } : null;
  if (_cache.size > 50) _cache.clear();
  _cache.set(key, entry);
  return entry;
}

module.exports = {
  parseCatalog, checkReply, buildCatalogNote, safeReply, removeSegments, buildSummary, catalogFor,
  canonModel, lineOf, modelRank, findMentions, findMoney, moneyKey, describeRow, DEFER_LINE, isVerifiedCatalogLine, squashText: squash,
};
