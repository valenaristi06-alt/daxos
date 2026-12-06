'use strict';
/**
 * Catálogo del socio (src/partner-catalog.js): un negocio creado por el socio (Pupi) trae de allá,
 * para cada mensaje, las propiedades que coinciden con lo que pide el cliente.
 *
 *  1. lookup: sin configurar no hace nada; manda la clave, el mail y los últimos mensajes; un
 *     socio caído o lento no rompe nada; "sin catálogo" no se vuelve a preguntar.
 *  2. El bloque va en el contexto dinámico del mensaje (no en el bloque fijo).
 *  3. Verificador: un precio y un enlace del bloque pasan; un precio inventado se detecta.
 *
 * Offline: el socio es un fetch de mentira. Con PARTNER_CATALOG_LIVE_URL (un Pupi corriendo) se suma
 * una prueba contra el socio de verdad.
 *
 * Run: node scripts/test-partner-catalog.js
 */

const fs = require('fs');
const { execSync } = require('child_process');
const DB_DIR = '/tmp/test-partner-catalog';
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;

const partnerCatalog = require('../src/partner-catalog');
const { buildSources, findUngrounded } = require('../src/grounding');
const { buildSystemPrompt } = require('../src/claude');

let passed = 0, failed = 0;
function ok(label, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${extra ? ' — ' + extra : ''}`); failed++; }
}

const BIZ = { id: 77, name: 'Inmobiliaria de Prueba', crm_user_id: 'u-123', business_context: 'Inmobiliaria en Punta del Este.' };
const BLOQUE = [
  'PROPIEDADES DEL NEGOCIO (del sistema, al día; son las únicas de las que podés hablar en este mensaje)',
  '',
  'El cliente busca apartamento en venta en Mansa de 2 dormitorios o más hasta USD 300.000. Hay 23 publicadas.',
  '- Ref. 31180 | Venta de apartamento primera línea playa mansa | apartamento en Mansa, Punta del Este | 2 dormitorios | 2 baños | 53 m2 | Venta USD 290.000 | https://inmo.example.uy/propiedad/31180/apartamento/primera-linea',
  '- Ref. 5658 | Oportunidad sobre el mar | apartamento en Mansa, Punta del Este | 2 dormitorios | 2 baños | 70 m2 | Venta USD 230.000 | https://inmo.example.uy/propiedad/5658/apartamento/oportunidad',
].join('\n');

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return handler(calls.length); };
  f.calls = calls;
  return f;
}
const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

(async () => {
  console.log('\n1. lookup');
  {
    delete process.env.PARTNER_CATALOG_URL; delete process.env.PARTNER_CRM_KEY;
    const f0 = fakeFetch(() => json(200, { catalogo: true, texto: BLOQUE }));
    ok('sin PARTNER_CATALOG_URL no está activo', partnerCatalog.enabled() === false);
    ok('sin configurar no llama a nadie', (await partnerCatalog.lookup({ business: BIZ, ownerEmail: 'a@b.uy', customerTexts: ['hola'], fetchImpl: f0 })) === null && f0.calls.length === 0);

    process.env.PARTNER_CRM_KEY = 'clave-del-socio';
    process.env.PARTNER_CATALOG_URL = 'http://inseguro.example.uy/api';
    ok('una dirección sin https no vale', partnerCatalog.enabled() === false);
    process.env.PARTNER_CATALOG_URL = 'https://socio.example.uy/api/daxos/propiedades';
    ok('con dirección https y clave está activo', partnerCatalog.enabled() === true);

    const f1 = fakeFetch(() => json(200, { catalogo: true, total: 23, refs: [31180, 5658], texto: BLOQUE }));
    const r = await partnerCatalog.lookup({ business: BIZ, ownerEmail: 'Duena@Inmo.uy', customerTexts: ['hola', '[media:image]', 'tenés algo de 2 dorm en la mansa hasta 300 mil?'], fetchImpl: f1 });
    ok('devuelve el bloque, las referencias y el total', r && r.text === BLOQUE && r.refs.length === 2 && r.total === 23);
    const c = f1.calls[0];
    ok('manda la clave del socio', c.init.headers.Authorization === 'Bearer clave-del-socio');
    ok('manda el mail de la cuenta en minúsculas y el id del socio', c.body.email === 'duena@inmo.uy' && c.body.crm_user_id === 'u-123');
    ok('manda lo que escribió el cliente, sin las marcas de archivos', JSON.stringify(c.body.mensajes) === JSON.stringify(['hola', 'tenés algo de 2 dorm en la mansa hasta 300 mil?']));

    ok('un negocio que no es del socio no pregunta', (await partnerCatalog.lookup({ business: { id: 5, name: 'X' }, ownerEmail: 'a@b.uy', customerTexts: ['hola'], fetchImpl: f1 })) === null && f1.calls.length === 1);
    ok('socio con error → sin bloque', (await partnerCatalog.lookup({ business: BIZ, ownerEmail: 'a@b.uy', customerTexts: ['hola'], fetchImpl: fakeFetch(() => json(500, {})) })) === null);
    ok('socio caído → sin bloque', (await partnerCatalog.lookup({ business: BIZ, ownerEmail: 'a@b.uy', customerTexts: ['hola'], fetchImpl: async () => { throw new Error('ECONNREFUSED'); } })) === null);
    ok('respuesta sin texto → sin bloque', (await partnerCatalog.lookup({ business: BIZ, ownerEmail: 'a@b.uy', customerTexts: ['hola'], fetchImpl: fakeFetch(() => json(200, { catalogo: true, texto: '' })) })) === null);

    const f2 = fakeFetch(() => json(200, { catalogo: false }));
    const otro = { id: 78, name: 'Peluquería', crm_user_id: 'u-9' };
    await partnerCatalog.lookup({ business: otro, ownerEmail: 'p@p.uy', customerTexts: ['hola'], fetchImpl: f2 });
    await partnerCatalog.lookup({ business: otro, ownerEmail: 'p@p.uy', customerTexts: ['precio?'], fetchImpl: f2 });
    ok('"sin catálogo" se recuerda: no se vuelve a preguntar', f2.calls.length === 1);
    partnerCatalog._reset();
  }

  console.log('\n2. El bloque en el contexto del mensaje');
  {
    const NOW = new Date('2026-12-05T18:00:00Z');
    const con = buildSystemPrompt(BIZ, null, null, { now: NOW, partnerCatalog: { text: BLOQUE, refs: [31180], total: 23 } });
    const sin = buildSystemPrompt(BIZ, null, null, { now: NOW });
    ok('va en el contexto dinámico', con.dynamicText.includes('Ref. 31180') && con.dynamicText.includes('USD 290.000'));
    ok('no toca el bloque fijo (el que se guarda en caché)', con.staticText === sin.staticText);
    ok('sin catálogo, el contexto queda como siempre', !sin.dynamicText.includes('PROPIEDADES DEL NEGOCIO'));
  }

  console.log('\n3. Verificador de datos');
  {
    const rc = { partnerCatalog: { text: BLOQUE } };
    const src = buildSources({ business: BIZ, runtimeCtx: rc, userTexts: ['tenés algo de 2 dorm en la mansa hasta 300 mil?'] });
    const buena = 'Sí, tengo dos opciones en la Mansa. Una de 2 dormitorios en primera línea a USD 290.000: https://inmo.example.uy/propiedad/31180/apartamento/primera-linea\nY otra de 70 m2 a USD 230.000: https://inmo.example.uy/propiedad/5658/apartamento/oportunidad';
    const v = findUngrounded(buena, src);
    ok('precios y enlaces del bloque pasan', v.length === 0, JSON.stringify(v));
    const mala = findUngrounded('Tengo una de 2 dormitorios a USD 199.000.', src);
    ok('un precio que no está en el bloque se detecta', mala.some(x => x.type === 'precio'), JSON.stringify(mala));
    const sinBloque = findUngrounded(buena, buildSources({ business: BIZ, userTexts: ['tenés algo de 2 dorm en la mansa hasta 300 mil?'] }));
    ok('sin el bloque, esos mismos precios NO pasan (el bloque es lo que los habilita)', sinBloque.some(x => x.type === 'precio'));
  }

  if (process.env.PARTNER_CATALOG_LIVE_URL) {
    console.log('\n4. Contra el socio de verdad');
    process.env.PARTNER_CATALOG_URL = process.env.PARTNER_CATALOG_LIVE_URL;
    process.env.PARTNER_CRM_KEY = process.env.PARTNER_CATALOG_LIVE_KEY || process.env.PARTNER_CRM_KEY;
    partnerCatalog._reset();
    const email = process.env.PARTNER_CATALOG_LIVE_EMAIL;
    const r = await partnerCatalog.lookup({ business: BIZ, ownerEmail: email, customerTexts: ['hola', 'busco apartamento para comprar en la mansa, 2 dormitorios, hasta 300 mil'] });
    ok('el socio devuelve propiedades', !!r && r.refs.length > 0, r ? '' : 'sin respuesta');
    if (r) {
      console.log(r.text.split('\n').slice(0, 5).map(l => '      ' + l.slice(0, 170)).join('\n'));
      const src = buildSources({ business: BIZ, runtimeCtx: { partnerCatalog: r }, userTexts: ['busco apartamento para comprar en la mansa, 2 dormitorios, hasta 300 mil'] });
      const linea = r.text.split('\n').find(l => l.startsWith('- Ref.'));
      const precio = (linea.match(/Venta (USD [\d.]+)/) || [])[1];
      const enlace = (linea.match(/https?:\/\/\S+/) || [])[0];
      const reply = `Tengo esta opción a ${precio}: ${enlace}`;
      ok('una respuesta con un precio y un enlace reales pasa el verificador', findUngrounded(reply, src).length === 0, JSON.stringify(findUngrounded(reply, src)));
      ok('y una con un precio inventado no', findUngrounded('Tengo una a USD 123.456.', src).some(x => x.type === 'precio'));
      const otra = await partnerCatalog.lookup({ business: { id: 79, crm_user_id: 'u-x' }, ownerEmail: 'nadie@otro-negocio.uy', customerTexts: ['hola'] });
      ok('una cuenta sin propiedades no trae bloque', otra === null);
    }
  }

  console.log(`\nResultados: ${passed} pasaron, ${failed} fallaron`);
  process.exit(failed ? 1 : 0);
})();
