'use strict';

// Demo de Copymas (Tarariras, Colonia) con el motor real. Ver src/demo-seeds.js.
//
// REGLA: acá va SOLO lo que Copymas publica. Fuentes, relevadas el 10/12/2026:
//   - www.copymas.com.uy: catálogo (nombre, precio, moneda, stock, etiquetas), ficha de cada
//     producto (código y garantía), preguntas frecuentes, contacto, horario y dirección.
//   - Instagram @copymasuy: biografía y publicaciones de octubre y noviembre de 2026.
// Lo que no publican (costo y plazo de envío, cuotas, medios de pago en el local, cambios y
// devoluciones, precios por mayor) NO se carga: el asistente lo deriva al equipo.
// El catálogo está en copymas-catalogo.json (una fila por producto, sin repetidos).

const CATALOG = require('./copymas-catalogo.json');

const VERSION = 2;
const NAME = 'Copymas';
const RELEVADO = '10/12/2026';

// "¿Qué hacés o vendés?"
const BUSINESS_CONTEXT = [
  'Copymas (en Instagram: Copymas UY, @copymasuy). Tienda de papelería, juguetería, bazar, electrodomésticos, tecnología, belleza, deportes, mochilas, cotillón y más. Tienda física en Tarariras (Colonia) y tienda online en www.copymas.com.uy. Envíos a todo el país.',
  'Dirección del local: Av. Artigas esquina Doelio Ricca, Tarariras, Colonia, Uruguay.',
  'Teléfono: 4574 4271. Celular y WhatsApp: 091 281 600.',
  'Horario del local: lunes a viernes de 8:30 a 19 h; sábados de 9 a 12:30 h.',
  'Redes: Instagram @copymasuy, Facebook copymasuy, TikTok @copymasuy, YouTube @Copymas-Tarariras.',
  'Compra online en www.copymas.com.uy: se paga con todas las tarjetas. No hace falta registrarse para comprar. No hay monto mínimo de compra. Se puede comprar desde el celular. El precio total que figura antes de finalizar la compra es el precio final; solo puede variar por sustituciones o cambios que acepten las dos partes.',
  'Retiro en el local: sí, se puede retirar el pedido en el local de Tarariras ("¡Te esperamos!").',
  'Envíos: a todos los departamentos del país y a domicilio. En la web: "Envíos express a todo Uruguay. ¡Llegamos rápido!". Algunos productos de la web tienen la etiqueta "envío gratis" (están marcados en la lista de productos).',
  'Compras desde el exterior: se procesan y se entregan dentro de Uruguay.',
  'Cancelar un envío: escribiendo al mail de confirmación del pedido (al ejecutivo de cuenta), o por teléfono o WhatsApp.',
  'Datos personales: protegidos por la Ley N° 18.331 de Protección de Datos Personales.',
  'Garantía: cada producto tiene la suya en su ficha de la web; cuando figura, está en la lista de productos.',
  'En cada producto de la web hay un botón "Consulta por WhatsApp" que manda este mensaje: "Hola, me interesa el producto [nombre del producto] Cod. [código]".',
  'Novedades publicadas en Instagram (fecha de la publicación):',
  '- 27/11/2026: llegaron los aires acondicionados AIWA con WiFi (se controlan desde el celular), de 12.000, 18.000 y 24.000 BTU. Con el Plan Redondo de UTE: $2.500 de descuento en la factura de luz comprando un equipo que cumpla con las condiciones del plan. Los precios de los aires no están publicados.',
  '- 25/11/2026: llegó la marca HAVIT: auriculares, mouse de colores, pulseras inteligentes y relojes digitales.',
  '- 19/11/2026: llegaron las agendas FW 2027.',
  '- 16/11/2026: llegó BRW Make Up: lapiceras, gloss, máscaras de pestañas y más.',
  '- 06/11/2026: nueva línea de descartables en el local: platos, vasos, cubiertos, bandejas y bolsas. Precios no publicados.',
  '- 05/11/2026: colección primavera de Hering en el local de Tarariras: Kids, Teens y Adultos. Precios no publicados.',
  '- 27/10/2026: nueva línea Apa La Papa: yerberas, neceseres, libretas y organizadores.',
  '- 21/10/2026: sector IBI CRAFT en el local: agendas, perforadoras y troqueladoras, guillotinas y materiales para scrapbooking.',
  '- 19/10/2026: llegó Xiaomi: smart bands, auriculares, parlantes, monopatines eléctricos y cargadores.',
  '- 17/10/2026: nueva línea AOC: cafeteras, secadores de pelo, planchitas, máquinas de cortar pelo, afeitadoras y jarras eléctricas.',
  '- 14/10/2026: llegaron los squishys.',
  '- 09/10/2026: colección Il Pomodoro de Mundo FW: delantales, manoplas, agarraderas, organizadores de menú semanal y sets para regalar.',
].join('\n');

// "Reglas para tu asistente" (instrucciones libres del dueño). El tono sale de cómo escribe
// Copymas en su web e Instagram: cercano, alegre, con voseo y "¡Te esperamos!".
const OWNER_RULES = [
  'Hablá como Copymas: cercano, alegre y con buena onda, en español de Uruguay con voseo (podés, vení, mirá, comprá). Mensajes cortos, como un WhatsApp, con los signos de apertura (¡ y ¿). Como mucho un emoji por mensaje y solo si suma.',
  'Si preguntan en general qué venden, contá en una línea las secciones (papelería, juguetería, bazar, electrodomésticos, tecnología, belleza, deportes, mochilas, cotillón) y preguntá qué está buscando. No mandes listas largas.',
  'Mostrá como máximo 5 productos por mensaje, primero los que están en stock. Usá el nombre como figura en la lista (lo podés acortar si queda claro cuál es) y el precio exacto con su moneda ($U o USD). Nunca conviertas dólares a pesos ni pesos a dólares.',
  'Si el producto que piden está AGOTADO, decilo claro, ofrecé hasta 3 parecidos que estén en stock en la misma sección (si hay) y decí que el equipo le confirma si vuelve a entrar.',
  'Si el mensaje es "Hola, me interesa el producto … Cod. …" (es el botón de la web), buscá ese producto por el código o el nombre y contestá corto: el precio, si está en stock y la garantía si figura. Cerrá preguntando si lo quiere.',
  'Si dice que lo quiere o pregunta cómo comprar: lo puede comprar en www.copymas.com.uy (con todas las tarjetas), retirarlo en el local de Tarariras o recibirlo con envío a todo el país. Si prefiere hacerlo por acá, pedile cuántas unidades y decile que el equipo le confirma la disponibilidad y cómo pagar.',
  'Si busca algo que no está en la lista, no digas que no lo tenemos: decí que en la web no figura y que el equipo le confirma si lo hay en el local.',
  'Si pregunta por el costo o la demora del envío, cuotas, medios de pago en el local, cambios, devoluciones o precios por mayor: eso no está publicado, decí que se lo confirma el equipo.',
  'Para regalos: si no lo dijo, preguntá para quién es (edad) y cuánto quiere gastar, y sugerí hasta 3 opciones en stock de la lista que entren en ese presupuesto.',
].join('\n');

// Horario del local (lunes=1 … sábado=6). Domingo no figura en la web.
const BUSINESS_HOURS = {
  1: [['08:30', '19:00']], 2: [['08:30', '19:00']], 3: [['08:30', '19:00']],
  4: [['08:30', '19:00']], 5: [['08:30', '19:00']], 6: [['09:00', '12:30']],
};

// Orden de las secciones: lo que más se consulta primero.
const CAT_ORDER = [
  'PAPELERIA', 'JUGUETERIA', 'ELECTRODOMESTICOS', 'COMPUTACION', 'CELULARES Y TELEFONIA',
  'BELLEZA Y CUIDADO PERSONAL', 'MOCHILAS Y EQUIPAJE', 'HOGAR, MUEBLES Y JARDIN', 'COTILLON Y FIESTAS',
  'JOYAS Y RELOJES', 'DEPORTES Y FITNESS', 'VERANO', 'HERRAMIENTAS', 'INSUMOS E IMPRESORAS',
  'CONSOLAS Y VIDEOJUEGOS', 'ROPA, CALZADO Y ACCESORIOS', 'ENERGIA', 'ANIMALES Y MASCOTAS',
];
const miles = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.'); // 1877 → "1.877"
const catRank = (c) => { const i = CAT_ORDER.indexOf(c); return i < 0 ? CAT_ORDER.length : i; };
const amount = (p) => parseFloat(String(p || '').replace(/\./g, '').replace(',', '.')) || 0;

function priceText(r) {
  if (!r.p) return 'precio a confirmar con el equipo';
  return r.m === 'USD' ? `USD ${r.p}` : `$U ${r.p}`;
}

function productLine(r) {
  const parts = [r.n, priceText(r)];
  if (r.a) parts.push(`antes ${r.m === 'USD' ? 'USD' : '$U'} ${r.a}`);
  if (r.k) parts.push(`Cód. ${r.k}`);
  if (r.g) parts.push(`garantía ${r.g}`);
  for (const f of r.f || []) parts.push(f);
  if (r.x) parts.push('AGOTADO');
  return parts.join(' | ');
}

// "Tus precios y servicios": todo el catálogo publicado, por sección y subsección.
function buildPricingInfo(rows = CATALOG) {
  const out = [];
  out.push(`LISTA DE PRODUCTOS PUBLICADOS EN www.copymas.com.uy (relevada el ${RELEVADO}). ${miles(rows.length)} productos.`);
  out.push('CÓMO LEER LA LISTA: cada línea es un producto: nombre | precio | código de la web | garantía (si figura) | etiquetas. Si la línea termina en "AGOTADO", en la web figura sin stock; si no, está en stock. Los precios tienen IVA incluido. "$U" son pesos uruguayos y "USD" dólares: cada producto se vende en la moneda que figura. "antes" es el precio anterior tachado en la web. "envío gratis" es la etiqueta que le pone la web a ese producto.');
  const cats = [...new Set(rows.map((r) => r.c))].sort((a, b) => catRank(a) - catRank(b) || a.localeCompare(b));
  for (const c of cats) {
    out.push('');
    out.push(`=== ${c} ===`);
    const inCat = rows.filter((r) => r.c === c);
    for (const s of [...new Set(inCat.map((r) => r.s))]) {
      out.push(`-- ${c} > ${s} --`);
      const list = inCat.filter((r) => r.s === s)
        .sort((a, b) => (a.x - b.x) || (a.m === b.m ? amount(a.p) - amount(b.p) : (a.m === 'USD' ? 1 : -1)) || a.n.localeCompare(b.n));
      for (const r of list) out.push(productLine(r));
    }
  }
  return out.join('\n');
}

// Pantalla de la demo: preguntas para probar (son de verdad: el botón de la web, el
// catálogo, un regalo y envíos) y notas de lo que no está publicado.
const DEMO_OPTIONS = {
  channel: 'WhatsApp',
  suggestions: [
    // El mensaje exacto que arma el botón "Consulta por WhatsApp" de la web.
    `Hola, me interesa el producto ${(CATALOG.find((r) => r.k === '52359') || {}).n} Cod. 52359`,
    '¿Tienen agendas 2027? ¿Cuánto salen?',
    'Busco un regalo para una nena de 8 años, hasta $1.500',
    '¿Hacen envíos a Montevideo? ¿Cuánto sale el envío?',
  ],
  notes: [
    `Todo lo que responde sale de lo que Copymas publica en su web y en Instagram (relevado el ${RELEVADO}): ${miles(CATALOG.length)} productos con precio, stock y garantía, horarios, envíos y retiro.`,
    'Lo que no está publicado no lo inventa: costo y plazo de envío, cuotas, medios de pago en el local, cambios y devoluciones, y precios por mayor. Dice que lo confirma el equipo y te avisa.',
    'En Instagram (17/10) publicaron envío gratis en compras de más de $2.000. No lo cargué porque no sé si sigue vigente: con Daxos se agrega en un minuto.',
    'Los avisos que te llegarían a vos aparecen en el recuadro naranja.',
  ],
};

const PRICING_INFO = buildPricingInfo();

module.exports = {
  VERSION, NAME, BUSINESS_CONTEXT, OWNER_RULES, PRICING_INFO, BUSINESS_HOURS, DEMO_OPTIONS,
  // Revisor de afirmaciones apagado: con un catálogo tan grande recorta respuestas buenas.
  CLAIMS_CHECK: false, CATALOG, buildPricingInfo, productLine,
};
