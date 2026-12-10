'use strict';

// Demos públicas que se cargan solas al arrancar el servidor (motor real, ver src/demo-public.js).
//
// Cada demo tiene un módulo de datos en src/demo-data/ con SOLO lo que el negocio publica.
// Al arrancar, si los datos cambiaron desde la última vez (huella del contenido), se crea o
// se actualiza el negocio demo con las mismas funciones que usa el panel. El link (slug) se
// crea una sola vez, al azar, y no está en el repositorio: sale en los logs del servidor.
// Correrlo de nuevo con los mismos datos no hace nada.
//
// Solo corre en producción (o con DEMO_SEEDS=1): en las pruebas se llama a mano.

const crypto = require('crypto');
const db = require('./db');

const DAYS = 21;

const SEEDS = [
  { key: 'copymas', email: 'copymas@demo.invalid', phone: '59890000001', load: () => require('./demo-data/copymas') },
];

function fingerprint(data) {
  const raw = JSON.stringify({
    n: data.NAME, c: data.BUSINESS_CONTEXT, p: data.PRICING_INFO, r: data.OWNER_RULES,
    h: data.BUSINESS_HOURS, o: data.DEMO_OPTIONS, g: data.CLAIMS_CHECK, v: data.VERSION,
  });
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

// Crea o actualiza una demo. Devuelve { id, slug, expiresAt, changed }.
function seedOne(seed, { force = false, log = console.log } = {}) {
  const data = seed.load();
  const version = `demo_seed:${seed.key}:${fingerprint(data)}`;
  let user = db.getUserByEmail(seed.email);
  const existing = user && user.business_id ? db.getBusinessById(user.business_id) : null;
  if (!force && existing && existing.is_demo && db.isMigrationApplied(version)) {
    return { id: existing.id, slug: existing.demo_slug, expiresAt: existing.demo_expires_at, changed: false };
  }

  if (!user) {
    // Contraseña imposible de usar: nadie entra al panel con esta cuenta. El mail .invalid
    // no recibe nada; el dueño de mentira existe para que el motor arme los avisos al dueño.
    user = db.createUser(seed.email, '!demo-' + crypto.randomBytes(24).toString('hex'));
  }
  db.setUserPhone(user.id, seed.phone);

  const biz = db.upsertBusiness({
    ...(existing || {}),
    id: existing ? existing.id : undefined,
    name: data.NAME,
    business_context: data.BUSINESS_CONTEXT,
    pricing_info: data.PRICING_INFO,
    owner_rules: data.OWNER_RULES,
    business_hours: data.BUSINESS_HOURS ? JSON.stringify(data.BUSINESS_HOURS) : null,
    website_url: null,
    response_mode: 'texto',
  });
  if (!existing) db.setUserBusiness(user.id, biz.id);
  db.setPlanCortesia(biz.id, 1);
  db.setReplyGuards(biz.id, { catalogRows: null, catalogGuard: false, claimsCheck: !!data.CLAIMS_CHECK });

  const slug = (existing && existing.demo_slug) || crypto.randomBytes(18).toString('base64url');
  const expiresAt = (existing && existing.demo_expires_at && Date.parse(existing.demo_expires_at) > Date.now())
    ? existing.demo_expires_at
    : new Date(Date.now() + DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.setDemoConfig(biz.id, { slug, expiresAt });
  db.setDemoOptions(biz.id, data.DEMO_OPTIONS || null);
  db.markMigrationApplied(version);

  log(`[demo-seed] ${seed.key}: ${existing ? 'actualizada' : 'creada'} id=${biz.id} link=/demo/${slug} vence=${expiresAt} admin=/admin/demo/${slug}`);
  return { id: biz.id, slug, expiresAt, changed: true };
}

function run(opts = {}) {
  const out = [];
  for (const seed of SEEDS) {
    try {
      out.push({ key: seed.key, ...seedOne(seed, opts) });
    } catch (err) {
      (opts.onError || console.error)(`[demo-seed] ${seed.key} falló: ${err.message}`);
    }
  }
  return out;
}

function shouldRunOnStartup(env = process.env) {
  if (env.DEMO_SEEDS === '0') return false;
  return env.DEMO_SEEDS === '1' || env.NODE_ENV === 'production' || !!env.RAILWAY_ENVIRONMENT;
}

module.exports = { run, seedOne, shouldRunOnStartup, fingerprint, SEEDS };
