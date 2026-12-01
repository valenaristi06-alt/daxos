'use strict';
// Datos de Tecnoventas para la demo pública. Tomados de tecnoventas.com.uy el 30/11/2026.
// REGLA: acá va SOLO lo publicado. No se agrega ni se completa nada. Lo que no está
// publicado (dirección exacta, horario fijo, costo de envío, tipo de cambio, accesorios,
// garantía de AirPods / ficha de carga / MacBook Air M5, consolas) NO se carga: el bot
// tiene que decir que el equipo lo confirma, como con cualquier cliente real.
// Se cargan en los mismos campos que llena un cliente en el panel:
//   name, business_context ("¿Qué hacés o vendés?") y pricing_info ("Tus precios y servicios").

// Sellados: [producto, variantes[[color, precio, cuota12]], garantía]
const SELLADOS = [
  ['iPhone 18 Pro Max 256GB', [['Blanco', 'USD 1640', '$6250'], ['Bordo', 'USD 1690', '$6440'], ['Negro', 'USD 1690', '$6440']], 'garantía 12 meses'],
  ['Samsung S26 Ultra 512GB', [['Negro', 'USD 1390', '$5300']], 'garantía 6 meses'],
  ['Apple Watch SE 40mm', [['Plata', 'USD 250', '$950']], 'garantía 12 meses'],
  ['Apple Watch SE 44mm', [['Negro', 'USD 290', '$1110']], 'garantía 12 meses'],
  ['Apple Watch Serie 10 42mm', [['Plata', 'USD 450', '$1710']], 'garantía 12 meses'],
  ['Apple Watch Ultra 4 49mm', [['Negro', 'USD 990', '$3770']], 'garantía 12 meses'],
  ['AirPods Pro 2', [['Blanco', '$1490', '$140']], 'garantía no publicada'],
  ['Ficha de carga 20W', [[null, 'USD 40', '$150']], 'garantía no publicada'],
  ['MacBook Air M5 512GB', [['Celeste o Dorado', 'USD 1450', '$5530']], 'garantía no publicada'],
];

// Seminuevos: [producto, color, precio, antes (si está en oferta), cuota12, batería, pantalla, estética]
// Cada fila es una unidad distinta. null = dato no publicado.
const SEMINUEVOS = [
  ['iPhone 11 64GB', 'Negro', '$6990', null, '$650', '99%', '10/10', null],
  ['iPhone 11 128GB', 'Negro', '$10590', '$11090', '$980', '100%', '10/10', '9/10'],
  ['iPhone 11 128GB', 'Negro', '$10290', null, '$950', '100%', '10/10', '10/10'],
  ['iPhone 12 64GB', 'Negro', '$11290', null, '$1040', '87%', null, '8/10'],
  ['iPhone 13 128GB', 'Azul', '$14190', null, '$1310', '87%', '10/10', '10/10'],
  ['iPhone 13 128GB', 'Azul', '$14190', null, '$1310', '100%', '8/10', '8/10'],
  ['iPhone 13 128GB', 'Negro', '$13590', null, '$1260', '100%', '7/10', '7/10'],
  ['iPhone 13 256GB', 'Blanco', '$13990', null, '$1290', '100%', '7/10', '8/10'],
  ['iPhone 13 Pro 128GB', 'Dorado', '$20190', null, '$1870', '100%', '10/10', '10/10'],
  ['iPhone 13 Pro 256GB', 'Dorado', '$23490', null, '$2170', '87%', null, '10/10'],
  ['iPhone 13 Pro Max 256GB', 'Azul', '$23990', '$24490', '$2220', '89%', null, '9/10'],
  ['iPhone 13 Pro Max 512GB', 'Negro', '$26790', null, '$2480', '100%', null, '9/10'],
  ['iPhone 14 Pro 128GB', 'Dorado', '$25290', null, '$2340', '100%', '10/10', '10/10'],
  ['iPhone 14 Pro 128GB', 'Negro', '$19890', '$20390', '$1840', '100%', '10/10', '10/10'],
  ['iPhone 14 Pro 128GB', 'Negro', '$25090', null, '$2320', '91%', null, '8/10'],
  ['iPhone 14 Pro 256GB', 'Blanco', '$25590', null, '$2370', '100%', '9/10', '9/10'],
  ['iPhone 14 Pro Max 128GB', 'Púrpura', '$19390', null, '$1790', '86%', '10/10', '10/10'],
  ['iPhone 14 Pro Max 256GB', 'Púrpura', '$26790', null, '$2480', '88%', '10/10', '10/10'],
  ['iPhone 15 128GB', 'Celeste', '$23790', '$24290', '$2200', '100%', '10/10', '10/10'],
  ['iPhone 15 128GB', 'Negro', '$24090', null, '$2230', '88%', null, '8/10'],
  ['iPhone 15 128GB', 'Rosado', '$22490', null, '$2080', '90%', null, '6/10'],
  ['iPhone 15 Pro 128GB', 'Natural', '$27790', null, '$2570', '84%', '10/10', '10/10'],
  ['iPhone 15 Pro 128GB', 'Negro', '$28390', null, '$2630', '87%', null, '9/10'],
  ['iPhone 15 Pro 128GB', 'Azul', '$29690', null, '$2750', '89%', null, '10/10'],
  ['iPhone 15 Pro 128GB', 'Blanco', '$29890', null, '$2760', '90%', null, '8/10'],
  ['iPhone 15 Pro 256GB', 'Azul', '$28390', null, '$2630', '87%', '10/10', '10/10'],
  ['iPhone 16 128GB', 'Blanco', '$27190', null, '$2520', '88%', '9/10', '10/10'],
  ['iPhone 16 128GB', 'Blanco', '$27590', null, '$2550', '88%', '10/10', '10/10'],
  ['iPhone 16 128GB', 'Blanco', '$26790', null, '$2480', '87%', '10/10', '10/10'],
  ['iPhone 16 128GB', 'Rosado', '$28390', null, '$2630', '88%', '10/10', '10/10'],
  ['iPhone 16 128GB', 'Verde', '$27890', '$28390', '$2580', '91%', '8/10', '10/10'],
  ['iPhone 16 Pro 128GB', 'Blanco', '$32790', null, '$3030', '88%', '10/10', '10/10'],
  ['iPhone 16 Pro 128GB', 'Titanio desierto', '$34190', null, '$3160', '91%', null, '10/10'],
  ['iPhone 16 Pro 128GB', 'Titanio desierto', '$34190', null, '$3160', '93%', null, '8/10'],
  ['iPhone 16 Pro 128GB', 'Titanio desierto', '$34190', null, '$3160', '90%', null, '10/10'],
  ['iPhone 16 Pro Max 256GB', 'Negro', '$36690', null, '$3390', '89%', '10/10', '10/10'],
  ['iPhone XS 256GB', 'Dorado', '$7190', null, '$670', '76%', null, '10/10'],
  ['MacBook Air M1 256GB', 'Gris', 'USD 770', 'USD 780', '$2930', '94%', '10/10', '9/10'],
  ['Samsung S23 Ultra 256GB', 'Verde', 'USD 575', null, '$2190', null, '10/10', '10/10'],
  ['Samsung S23 Ultra 512GB', 'Negro', 'USD 590', null, '$2250', null, '10/10', '8/10'],
  ['Samsung S24 Ultra 256GB', 'Gris', 'USD 695', null, '$2650', null, '10/10', '10/10'],
];

const NAME = 'Tecnoventas';

// "¿Qué hacés o vendés?"
const BUSINESS_CONTEXT = [
  'Tecnoventas. Tienda online de celulares iPhone y Samsung, nuevos sellados y seminuevos. También Apple Watch, MacBook y AirPods. Solo equipos originales Apple y Samsung; verificamos el IMEI y el número de serie se puede consultar.',
  'Entrega: retiro en Montevideo o Tarariras (Colonia). También entrega en persona coordinada o envío a todo Uruguay por la agencia que prefiera el cliente. Despacho por lo general el mismo día; fuera de horario, al día siguiente.',
  'Horario: no manejamos un horario fijo de atención: se puede escribir cuando quieras (los fines de semana podemos demorar más en responder). Los encuentros y la atención presencial se coordinan por mensaje.',
  'Parte de pago: aceptamos iPhone como parte de pago. Hay que mandar modelo, GB, % de batería y foto. La cotización es estimada; el valor final se da después de revisar el equipo.',
  'Ver el equipo antes de comprar: sí, con un encuentro coordinado por mensaje.',
  'Cómo comprar: 1) elegir equipo, 2) escribirnos, 3) elegir cómo pagar, 4) coordinar la entrega.',
].join('\n');

// "Reglas para tu asistente" (instrucciones libres del dueño).
const OWNER_RULES = 'Si preguntan en general qué equipos hay, no listes todo: contá qué modelos hay y preguntá cuál busca o qué presupuesto tiene. Mostrá como máximo 5 equipos por mensaje. Si un dato no está en la información, no lo afirmes ni lo niegues: decí que lo confirma el equipo.';

// "Tus precios y servicios". Secciones separadas (sellados / seminuevos), un título por
// modelo, una línea por unidad con el nombre completo escrito siempre igual, sin
// abreviaturas, y "sin dato" donde algo no está publicado.
const modelOf = (prod) => prod.replace(/\s+\d+(GB|mm|W)$/, '');
const capacityOf = (prod) => (/\s(\d+(?:GB|mm|W))$/.exec(prod) || [])[1] || null;
const { modelRank } = require('../../src/catalog');
const num = (price) => parseInt(String(price).replace(/[^\d]/g, ''), 10);

// El catálogo como datos ordenados: una fila por unidad (se guarda en catalog_json).
function buildCatalogRows() {
  const rows = [];
  for (const [prod, variants, warranty] of SELLADOS) {
    for (const [color, price, c12] of variants) {
      rows.push({ model: modelOf(prod), capacity: capacityOf(prod), color: color || null, condition: 'nuevo sellado', price, before: null,
        installment: c12, battery: null, screen: null, looks: null, warranty: /no publicada/.test(warranty) ? null : warranty.replace(/^garantía\s+/, '') });
    }
  }
  for (const [prod, color, price, before, c12, bat, pan, est] of SEMINUEVOS) {
    rows.push({ model: modelOf(prod), capacity: capacityOf(prod), color, condition: 'seminuevo', price, before: before || null,
      installment: c12, battery: bat || null, screen: pan || null, looks: est || null, warranty: '3 meses' });
  }
  return rows;
}
function groupByModel(rows, nameIdx = 0) {
  const groups = [];
  for (const r of rows) {
    const m = modelOf(r[nameIdx]);
    let g = groups.find((x) => x.model === m);
    if (!g) groups.push(g = { model: m, rows: [] });
    g.rows.push(r);
  }
  return groups;
}
const orNone = (v) => v || 'sin dato';

function buildPricingInfo() {
  const out = [];
  out.push('PAGOS: transferencia bancaria sin recargo; efectivo sin recargo; Mercado Pago 11% adicional. Cuotas por Mercado Pago: OCA 12, Mastercard 6, Visa 10, Scotiabank 12, American Express 12. Antes de confirmar la compra se pasa el total.');
  out.push('GARANTÍA: iPhone sellados 12 meses; equipos Samsung 6 meses; seminuevos 3 meses. Cubre defectos de fabricación o fallas de hardware. No cubre golpes, caídas, contacto con líquidos ni uso inadecuado.');
  out.push('');
  out.push('CÓMO LEER LA LISTA: hay dos secciones, EQUIPOS NUEVOS SELLADOS y EQUIPOS SEMINUEVOS. Cada línea es una unidad distinta, con su nombre completo. "12 cuotas" es el valor en pesos de cada cuota pagando en 12 cuotas con Mercado Pago. "Sin dato" significa que ese dato no está publicado.');
  out.push('');
  out.push('=== EQUIPOS NUEVOS SELLADOS ===');
  for (const g of groupByModel(SELLADOS)) {
    out.push('');
    out.push(`${g.model} (nuevo sellado)`);
    for (const [prod, variants, warranty] of g.rows) {
      const w = /no publicada/.test(warranty) ? 'sin dato' : warranty.replace(/^garantía\s+/, '');
      for (const [color, price, c12] of variants) {
        out.push(`${prod} nuevo sellado, color ${orNone(color)}: ${price}. 12 cuotas de ${c12}. Garantía: ${w}.`);
      }
    }
  }
  out.push('');
  out.push('=== EQUIPOS SEMINUEVOS (todos con garantía de 3 meses) ===');
  // Modelos del más viejo al más nuevo; dentro de cada modelo, las unidades por precio.
  for (const g of groupByModel(SEMINUEVOS).sort((a, b) => modelRank(a.model) - modelRank(b.model))) {
    out.push('');
    out.push(`${g.model} (seminuevo)`);
    const sorted = [...g.rows].sort((a, b) => (/USD/.test(a[2]) === /USD/.test(b[2]) ? num(a[2]) - num(b[2]) : 0));
    for (const [prod, color, price, before, c12, bat, pan, est] of sorted) {
      const p = before ? `OFERTA ${price} (antes ${before})` : price;
      out.push(`${prod} seminuevo, color ${color}: ${p}. 12 cuotas de ${c12}. Batería: ${orNone(bat)}. Pantalla: ${orNone(pan)}. Estética: ${orNone(est)}.`);
    }
  }
  out.push('');
  out.push('IMPORTANTE: el iPhone 18 Pro Max y el iPhone 16 Pro Max son equipos distintos. El iPhone 18 Pro Max es nuevo sellado y está en dólares. El iPhone 16 Pro Max es seminuevo y está en pesos.');
  return out.join('\n');
}

// Todos los montos que existen en los datos (para verificar que el bot no inventa precios).
// Normalizados a "USD:<n>" o "UYU:<n>".
function normMoney(raw) {
  const usd = /usd|u\$s|us\$|d[oó]lar/i.test(raw);
  const digits = raw.replace(/[^\d]/g, '');
  return digits ? `${usd ? 'USD' : 'UYU'}:${parseInt(digits, 10)}` : null;
}
function allowedAmounts() {
  const set = new Set();
  const add = (v) => { if (v) set.add(normMoney(v)); };
  for (const [, variants] of SELLADOS) for (const [, price, c12] of variants) { add(price); add(c12); }
  for (const r of SEMINUEVOS) { add(r[2]); add(r[3]); add(r[4]); }
  return set;
}

module.exports = {
  NAME, BUSINESS_CONTEXT, OWNER_RULES, PRICING_INFO: buildPricingInfo(), CATALOG_ROWS: buildCatalogRows(), SELLADOS, SEMINUEVOS, allowedAmounts, normMoney,
};
