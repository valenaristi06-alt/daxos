const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// AES-256-GCM helpers — key must be 32-byte hex in ENCRYPTION_KEY env var
const ENC_KEY = process.env.ENCRYPTION_KEY
  ? Buffer.from(process.env.ENCRYPTION_KEY, 'hex')
  : null;

function encrypt(plaintext) {
  if (!plaintext) return null;
  if (!ENC_KEY) throw new Error('ENCRYPTION_KEY not set');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decrypt(ciphertext) {
  if (!ciphertext) return null;
  if (!ENC_KEY) throw new Error('ENCRYPTION_KEY not set');
  const [ivHex, tagHex, encHex] = ciphertext.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return decipher.update(Buffer.from(encHex, 'hex')) + decipher.final('utf8');
}

const DB_DIR = process.env.DB_DIR || path.join(__dirname, '../data');
fs.mkdirSync(DB_DIR, { recursive: true });

const db = new Database(path.join(DB_DIR, 'daxos.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// Non-businesses tables (no migration needed)
db.exec(`
  CREATE TABLE IF NOT EXISTS error_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    context    TEXT NOT NULL,
    message    TEXT NOT NULL,
    stack      TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS runtime_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id   INTEGER REFERENCES businesses(id),
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL REFERENCES businesses(id),
    customer_id TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    role            TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
    content         TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS processed_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL,
    msg_id      TEXT    NOT NULL,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE(business_id, msg_id)
  )
`);

// Businesses table: create or migrate to latest schema
const wnCol = db.prepare("PRAGMA table_info(businesses)").all().find(c => c.name === 'whatsapp_number');
if (!wnCol) {
  db.exec(`
    CREATE TABLE businesses (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      name            TEXT NOT NULL,
      whatsapp_number TEXT UNIQUE,
      sales_examples  TEXT,
      survey_answers  TEXT,
      style_profile   TEXT,
      response_mode   TEXT NOT NULL DEFAULT 'texto',
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
} else if (wnCol.notnull === 1) {
  // Multi-statement exec doesn't work reliably for DDL — use separate calls.
  // Must also recreate FK-dependent tables since SQLite doesn't update FK refs on rename.
  db.pragma('foreign_keys = OFF');
  db.exec('ALTER TABLE conversations RENAME TO _conversations_tmp');
  db.exec('ALTER TABLE businesses RENAME TO _businesses_tmp');
  db.exec(`CREATE TABLE businesses (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL,
    whatsapp_number TEXT UNIQUE,
    sales_examples  TEXT,
    survey_answers  TEXT,
    response_mode   TEXT NOT NULL DEFAULT 'texto',
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.exec('INSERT INTO businesses SELECT * FROM _businesses_tmp');
  db.exec('DROP TABLE _businesses_tmp');
  db.exec(`CREATE TABLE conversations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL REFERENCES businesses(id),
    customer_id TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.exec('INSERT INTO conversations SELECT * FROM _conversations_tmp');
  db.exec('DROP TABLE _conversations_tmp');
  db.pragma('foreign_keys = ON');
}

// Add new nullable columns if missing — safe ALTER TABLE
const businessCols = db.prepare("PRAGMA table_info(businesses)").all().map(c => c.name);
if (!businessCols.includes('style_profile'))    db.exec('ALTER TABLE businesses ADD COLUMN style_profile TEXT');
if (!businessCols.includes('voice_id'))         db.exec('ALTER TABLE businesses ADD COLUMN voice_id TEXT');
if (!businessCols.includes('voice_consent_at')) db.exec('ALTER TABLE businesses ADD COLUMN voice_consent_at TEXT');
if (!businessCols.includes('consent_text'))     db.exec('ALTER TABLE businesses ADD COLUMN consent_text TEXT');
if (!businessCols.includes('consent_by'))       db.exec('ALTER TABLE businesses ADD COLUMN consent_by TEXT');
if (!businessCols.includes('plan'))             db.exec("ALTER TABLE businesses ADD COLUMN plan TEXT NOT NULL DEFAULT 'arranque'");
if (!businessCols.includes('trial_ends_at'))    db.exec('ALTER TABLE businesses ADD COLUMN trial_ends_at TEXT');
if (!businessCols.includes('pause_keywords'))    db.exec('ALTER TABLE businesses ADD COLUMN pause_keywords TEXT');
if (!businessCols.includes('response_delay'))    db.exec('ALTER TABLE businesses ADD COLUMN response_delay INTEGER NOT NULL DEFAULT 5');

const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (!userCols.includes('phone')) db.exec('ALTER TABLE users ADD COLUMN phone TEXT');

// silent=1: message was saved during a business's silent window.
// Excluded from the history sent to Claude; still visible in the owner's panel.
const msgCols = db.prepare("PRAGMA table_info(messages)").all().map(c => c.name);
if (!msgCols.includes('silent')) db.exec('ALTER TABLE messages ADD COLUMN silent INTEGER NOT NULL DEFAULT 0');

const convCols = db.prepare("PRAGMA table_info(conversations)").all().map(c => c.name);
if (!convCols.includes('needs_attention'))      db.exec('ALTER TABLE conversations ADD COLUMN needs_attention INTEGER NOT NULL DEFAULT 0');
if (!convCols.includes('label'))                db.exec('ALTER TABLE conversations ADD COLUMN label TEXT');
if (!convCols.includes('booking_state'))        db.exec('ALTER TABLE conversations ADD COLUMN booking_state TEXT');
if (!convCols.includes('paused_at'))            db.exec('ALTER TABLE conversations ADD COLUMN paused_at INTEGER');
if (!convCols.includes('auto_resumed_at'))      db.exec('ALTER TABLE conversations ADD COLUMN auto_resumed_at INTEGER');
if (!convCols.includes('needs_human'))          db.exec('ALTER TABLE conversations ADD COLUMN needs_human INTEGER NOT NULL DEFAULT 0');
if (!convCols.includes('human_paused_at'))      db.exec('ALTER TABLE conversations ADD COLUMN human_paused_at INTEGER');
// silent=1: conversation was created/updated during a business's silent window.
// Excluded from trial conversation count. Cleared when the bot actually replies after the window.
if (!convCols.includes('silent'))               db.exec('ALTER TABLE conversations ADD COLUMN silent INTEGER NOT NULL DEFAULT 0');

const bizCols = db.prepare("PRAGMA table_info(businesses)").all().map(c => c.name);
if (!bizCols.includes('document_path'))         db.exec('ALTER TABLE businesses ADD COLUMN document_path TEXT');
if (!bizCols.includes('document_name'))         db.exec('ALTER TABLE businesses ADD COLUMN document_name TEXT');
if (!bizCols.includes('plan_expires_at'))        db.exec('ALTER TABLE businesses ADD COLUMN plan_expires_at TEXT');
if (!bizCols.includes('plan_paid_at'))           db.exec('ALTER TABLE businesses ADD COLUMN plan_paid_at TEXT');
if (!bizCols.includes('subscription_status'))    db.exec("ALTER TABLE businesses ADD COLUMN subscription_status TEXT NOT NULL DEFAULT 'active'");
if (!bizCols.includes('business_context'))       db.exec('ALTER TABLE businesses ADD COLUMN business_context TEXT');
if (!bizCols.includes('website_url'))            db.exec('ALTER TABLE businesses ADD COLUMN website_url TEXT');
if (!bizCols.includes('website_summary'))        db.exec('ALTER TABLE businesses ADD COLUMN website_summary TEXT');
if (!bizCols.includes('pricing_info'))           db.exec('ALTER TABLE businesses ADD COLUMN pricing_info TEXT');
if (!bizCols.includes('waba_id'))                db.exec('ALTER TABLE businesses ADD COLUMN waba_id TEXT');
if (!bizCols.includes('phone_number_id'))         db.exec('ALTER TABLE businesses ADD COLUMN phone_number_id TEXT');
if (!bizCols.includes('wa_access_token'))         db.exec('ALTER TABLE businesses ADD COLUMN wa_access_token TEXT');
if (!bizCols.includes('wa_payment_confirmed'))    db.exec('ALTER TABLE businesses ADD COLUMN wa_payment_confirmed INTEGER NOT NULL DEFAULT 0');
if (!bizCols.includes('booking_enabled'))         db.exec('ALTER TABLE businesses ADD COLUMN booking_enabled INTEGER NOT NULL DEFAULT 0');
if (!bizCols.includes('weekly_summary_enabled'))  db.exec('ALTER TABLE businesses ADD COLUMN weekly_summary_enabled INTEGER NOT NULL DEFAULT 1');
if (!bizCols.includes('wa_provider'))             db.exec("ALTER TABLE businesses ADD COLUMN wa_provider TEXT NOT NULL DEFAULT 'meta'");
if (!bizCols.includes('human_resume_timeout'))    db.exec('ALTER TABLE businesses ADD COLUMN human_resume_timeout INTEGER NOT NULL DEFAULT 7200');
if (!bizCols.includes('business_hours_start'))    db.exec('ALTER TABLE businesses ADD COLUMN business_hours_start TEXT');
if (!bizCols.includes('business_hours_end'))      db.exec('ALTER TABLE businesses ADD COLUMN business_hours_end TEXT');
if (!bizCols.includes('kapso_customer_id'))       db.exec('ALTER TABLE businesses ADD COLUMN kapso_customer_id TEXT');
if (!bizCols.includes('sales_script'))            db.exec('ALTER TABLE businesses ADD COLUMN sales_script TEXT');
if (!bizCols.includes('kapso_setup_link_id'))     db.exec('ALTER TABLE businesses ADD COLUMN kapso_setup_link_id TEXT');
// plan_cortesia: permanent free access granted outside of MercadoPago — client pays by other means.
// When set, the account is never blocked by trial expiry or message limits.
if (!bizCols.includes('plan_cortesia'))              db.exec('ALTER TABLE businesses ADD COLUMN plan_cortesia INTEGER NOT NULL DEFAULT 0');
if (!bizCols.includes('kapso_connect_started_at'))   db.exec('ALTER TABLE businesses ADD COLUMN kapso_connect_started_at TEXT');
if (!bizCols.includes('kapso_incomplete_alerted_at')) db.exec('ALTER TABLE businesses ADD COLUMN kapso_incomplete_alerted_at TEXT');
if (!bizCols.includes('wa_connected_at'))             db.exec('ALTER TABLE businesses ADD COLUMN wa_connected_at TEXT');
// silent_until: UTC datetime; while now < silent_until the bot saves messages but does not reply.
// Set by admin via POST /admin/api/silent/:id. Calculated in JS, stored as UTC ISO string.
if (!bizCols.includes('silent_until'))               db.exec('ALTER TABLE businesses ADD COLUMN silent_until TEXT');

db.exec('CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages (conversation_id, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_conv_business ON conversations (business_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_conv_biz_cust  ON conversations (business_id, customer_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_biz_phone_id   ON businesses    (phone_number_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS business_images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL REFERENCES businesses(id),
    label       TEXT NOT NULL,
    file_path   TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS business_documents (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL REFERENCES businesses(id),
    name        TEXT NOT NULL,
    text        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Migrate sales_script → business_documents (idempotent: only runs while sales_script IS NOT NULL)
{
  const bizWithScript = db.prepare('SELECT id, sales_script FROM businesses WHERE sales_script IS NOT NULL').all();
  const insertDoc = db.prepare('INSERT INTO business_documents (business_id, name, text) VALUES (?, ?, ?)');
  const clearScript = db.prepare('UPDATE businesses SET sales_script = NULL WHERE id = ?');
  for (const biz of bizWithScript) {
    insertDoc.run(biz.id, 'Guion de ventas', biz.sales_script);
    clearScript.run(biz.id);
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS tags (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL REFERENCES businesses(id),
    name        TEXT NOT NULL,
    color       TEXT NOT NULL DEFAULT '#6b7280',
    is_default  INTEGER NOT NULL DEFAULT 0,
    UNIQUE(business_id, name)
  );
  CREATE TABLE IF NOT EXISTS conversation_tags (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    tag_id          INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (conversation_id, tag_id)
  );
`);

const DEFAULT_TAGS = [
  { name: 'Nuevo',            color: '#3b82f6' },
  { name: 'En conversación',  color: '#eab308' },
  { name: 'Compró',           color: '#22c55e' },
  { name: 'Perdido',          color: '#6b7280' },
];

function ensureDefaultTags(businessId) {
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO tags (business_id, name, color, is_default) VALUES (?, ?, ?, 1)'
  );
  for (const t of DEFAULT_TAGS) stmt.run(businessId, t.name, t.color);
}

// Seed existing businesses on startup
db.prepare('SELECT id FROM businesses').all().forEach(b => ensureDefaultTags(b.id));

db.exec(`
  CREATE TABLE IF NOT EXISTS pending_bookings (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id     INTEGER NOT NULL REFERENCES businesses(id),
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    customer_phone  TEXT NOT NULL,
    client_name     TEXT NOT NULL,
    reason          TEXT NOT NULL,
    slots           TEXT NOT NULL,
    slot_code       TEXT NOT NULL UNIQUE,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK(status IN ('pending','confirmed','rejected','expired')),
    confirmed_slot  TEXT,
    notified_at     TEXT,
    reminder_sent_at TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS pending_payments (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    mp_payment_id   TEXT NOT NULL UNIQUE,
    payer_email     TEXT NOT NULL,
    amount          REAL,
    currency        TEXT,
    paid_at         TEXT,
    raw_json        TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS claude_usage (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id           INTEGER NOT NULL REFERENCES businesses(id),
    conversation_id       INTEGER REFERENCES conversations(id),
    model                 TEXT NOT NULL,
    input_tokens          INTEGER NOT NULL DEFAULT 0,
    output_tokens         INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
    cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
    tts_chars             INTEGER,
    created_at            TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
// Conteo de conversaciones de la prueba gratis (getTrialConversationCount) en cada mensaje.
db.exec('CREATE INDEX IF NOT EXISTS idx_claude_usage_biz_time ON claude_usage (business_id, created_at)');

db.exec(`
  CREATE TABLE IF NOT EXISTS payments (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id     INTEGER NOT NULL REFERENCES businesses(id),
    mp_payment_id   TEXT NOT NULL UNIQUE,
    amount          REAL,
    currency        TEXT,
    paid_at         TEXT,
    raw_json        TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ── Schema migrations (run-once) ──
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

(function runMigrations() {
  const applied = version => !!db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version);

  if (!applied('002_trial_starts_at')) {
    const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
    if (!cols.includes('trial_starts_at')) {
      db.exec('ALTER TABLE businesses ADD COLUMN trial_starts_at TEXT');
    }

    // Exclude review@daxos.lat — COALESCE(-1) so subquery null doesn't break WHERE
    const reviewId = db.prepare(`
      SELECT b.id FROM businesses b
      JOIN users u ON u.business_id = b.id
      WHERE u.email = 'review@daxos.lat'
    `).get()?.id ?? -1;

    // Businesses WITH phone_number_id: approximate trial_starts_at from existing trial_ends_at
    const withPhone = db.prepare(`
      UPDATE businesses
      SET trial_starts_at = datetime(trial_ends_at, '-14 days')
      WHERE phone_number_id IS NOT NULL
        AND trial_ends_at IS NOT NULL
        AND id != ?
    `).run(reviewId);

    // Businesses WITHOUT phone_number_id: clock hasn't started — clear both dates
    const withoutPhone = db.prepare(`
      UPDATE businesses
      SET trial_starts_at = NULL, trial_ends_at = NULL
      WHERE phone_number_id IS NULL
        AND id != ?
    `).run(reviewId);

    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('002_trial_starts_at');
    console.log(`[migration 002] trial_starts_at added. With phone: ${withPhone.changes} rows. Without phone: ${withoutPhone.changes} rows. Excluded review id: ${reviewId === -1 ? 'not found (none excluded)' : reviewId}`);
  }

  if (!applied('003_plan_cortesia_valentin')) {
    // Grant permanent free Arranque access to valentin@daxos.lat — pays outside the system.
    const result = db.prepare(`
      UPDATE businesses SET plan_cortesia = 1
      WHERE id = (
        SELECT b.id FROM businesses b
        JOIN users u ON u.business_id = b.id
        WHERE u.email = 'valentin@daxos.lat'
        LIMIT 1
      )
    `).run();
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('003_plan_cortesia_valentin');
    console.log(`[migration 003] plan_cortesia set for valentin@daxos.lat: ${result.changes} row(s) updated`);
  }

  if (!applied('004_claude_usage_split_cache')) {
    const usageCols = db.prepare('PRAGMA table_info(claude_usage)').all().map(c => c.name);
    const needed5m = !usageCols.includes('cache_write_5m_tokens');
    const needed1h = !usageCols.includes('cache_write_1h_tokens');
    if (needed5m) db.exec('ALTER TABLE claude_usage ADD COLUMN cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0');
    if (needed1h) db.exec('ALTER TABLE claude_usage ADD COLUMN cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0');
    // Copy historical cache_write_tokens → cache_write_5m_tokens so old cost stays correct
    if (needed5m || needed1h) {
      const migrated = db.prepare(
        'UPDATE claude_usage SET cache_write_5m_tokens = cache_write_tokens WHERE cache_write_5m_tokens = 0 AND cache_write_1h_tokens = 0 AND cache_write_tokens > 0'
      ).run();
      console.log(`[migration 004] claude_usage split cache columns added. Migrated ${migrated.changes} rows.`);
    }
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('004_claude_usage_split_cache');
  }

  if (!applied('005_trial_grace')) {
    const bizC  = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
    const convC = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
    if (!bizC.includes('trial_warned_at'))          db.exec('ALTER TABLE businesses ADD COLUMN trial_warned_at TEXT');
    if (!bizC.includes('trial_grace_started_at'))   db.exec('ALTER TABLE businesses ADD COLUMN trial_grace_started_at TEXT');
    // trial_grace_notified_at: ISO UTC of last trial-related email sent to owner (1/day throttle)
    if (!bizC.includes('trial_grace_notified_at'))  db.exec('ALTER TABLE businesses ADD COLUMN trial_grace_notified_at TEXT');
    if (!convC.includes('trial_ended_notified_at')) db.exec('ALTER TABLE conversations ADD COLUMN trial_ended_notified_at TEXT');
    // paused_reason: 'trial' for trial-end pauses; NULL for manual/human pauses
    if (!convC.includes('paused_reason'))           db.exec('ALTER TABLE conversations ADD COLUMN paused_reason TEXT');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('005_trial_grace');
    console.log('[migration 005] trial grace columns added');
  }

  if (!applied('007_pause_keyword')) {
    const bizC7  = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
    const convC7 = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
    if (!bizC7.includes('pause_reply_text'))      db.exec('ALTER TABLE businesses ADD COLUMN pause_reply_text TEXT');
    if (!convC7.includes('pause_reply_count'))    db.exec('ALTER TABLE conversations ADD COLUMN pause_reply_count INTEGER NOT NULL DEFAULT 0');
    if (!convC7.includes('pause_last_reply_at'))  db.exec('ALTER TABLE conversations ADD COLUMN pause_last_reply_at INTEGER');
    if (!convC7.includes('pause_notified_at'))    db.exec('ALTER TABLE conversations ADD COLUMN pause_notified_at INTEGER');
    if (!convC7.includes('pause_followup_sent'))  db.exec('ALTER TABLE conversations ADD COLUMN pause_followup_sent INTEGER');
    if (!convC7.includes('pause_24h_sent'))       db.exec('ALTER TABLE conversations ADD COLUMN pause_24h_sent INTEGER');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('007_pause_keyword');
    console.log('[migration 007] pause_keyword columns added');
  }

  if (!applied('006_billing')) {
    const bizC6 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
    if (!bizC6.includes('billing_requires_invoice')) db.exec('ALTER TABLE businesses ADD COLUMN billing_requires_invoice INTEGER NOT NULL DEFAULT 0');
    if (!bizC6.includes('billing_legal_name'))       db.exec('ALTER TABLE businesses ADD COLUMN billing_legal_name TEXT');
    if (!bizC6.includes('billing_rut'))              db.exec('ALTER TABLE businesses ADD COLUMN billing_rut TEXT');
    if (!bizC6.includes('billing_address'))          db.exec('ALTER TABLE businesses ADD COLUMN billing_address TEXT');
    if (!bizC6.includes('billing_email'))            db.exec('ALTER TABLE businesses ADD COLUMN billing_email TEXT');
    if (!bizC6.includes('billing_updated_at'))       db.exec('ALTER TABLE businesses ADD COLUMN billing_updated_at TEXT');
    // billing_notified_at: last time admin was emailed about this business's billing data (1/day throttle, DB-persisted)
    if (!bizC6.includes('billing_notified_at'))      db.exec('ALTER TABLE businesses ADD COLUMN billing_notified_at TEXT');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('006_billing');
    console.log('[migration 006] billing columns added');
  }

  if (!applied('008_wa_silence')) {
    const bizC8 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
    if (!bizC8.includes('wa_silence_alerted_at')) db.exec('ALTER TABLE businesses ADD COLUMN wa_silence_alerted_at INTEGER');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('008_wa_silence');
    console.log('[migration 008] wa_silence_alerted_at added');
  }

  if (!applied('009_wa_health')) {
    const bizC9 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
    if (!bizC9.includes('wa_health_alerted_at')) db.exec('ALTER TABLE businesses ADD COLUMN wa_health_alerted_at INTEGER');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('009_wa_health');
    console.log('[migration 009] wa_health_alerted_at added');
  }

  if (!applied('010_lote3')) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS spending_counters (
        business_id      INTEGER NOT NULL,
        date             TEXT    NOT NULL,
        anthropic_calls  INTEGER NOT NULL DEFAULT 0,
        elevenlabs_chars INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (business_id, date)
      )
    `);
    const convC10 = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
    if (!convC10.includes('spending_cap_notified_at'))
      db.exec('ALTER TABLE conversations ADD COLUMN spending_cap_notified_at INTEGER');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('010_lote3');
    console.log('[migration 010] spending_counters + spending_cap_notified_at');
  }

  if (!applied('011_lote3_password_reset')) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT    NOT NULL UNIQUE,
        expires_at TEXT    NOT NULL,
        used       INTEGER NOT NULL DEFAULT 0,
        created_at TEXT    NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('011_lote3_password_reset');
    console.log('[migration 011] password_reset_tokens');
  }

  if (!applied('012_excluded_contacts')) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS excluded_contacts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        phone       TEXT NOT NULL,
        source      TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(business_id, phone)
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS excluded_contacts_audit (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        phone       TEXT NOT NULL,
        action      TEXT NOT NULL CHECK(action IN ('add', 'remove')),
        source      TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec('CREATE INDEX IF NOT EXISTS idx_excluded_biz_phone ON excluded_contacts (business_id, phone)');
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('012_excluded_contacts');
    console.log('[migration 012] excluded_contacts tables created');
  }

  if (!applied('013_urgent_keywords')) {
    db.exec(`ALTER TABLE businesses ADD COLUMN urgent_keywords TEXT`);
    db.exec(`ALTER TABLE businesses ADD COLUMN urgent_alert_enabled INTEGER NOT NULL DEFAULT 0`);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('013_urgent_keywords');
    console.log('[migration 013] urgent_keywords + urgent_alert_enabled added to businesses');
  }

  if (!applied('014_business_hours')) {
    db.exec(`ALTER TABLE businesses ADD COLUMN business_hours TEXT`);
    db.exec(`ALTER TABLE businesses ADD COLUMN after_hours_instructions TEXT`);
    db.exec(`ALTER TABLE businesses ADD COLUMN urgent_phone TEXT`);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('014_business_hours');
    console.log('[migration 014] business_hours + after_hours_instructions + urgent_phone added to businesses');
  }

  if (!applied('015_owner_rules')) {
    db.exec(`ALTER TABLE businesses ADD COLUMN owner_rules TEXT`);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('015_owner_rules');
    console.log('[migration 015] owner_rules added to businesses');
  }

  if (!applied('016_plan_cortesia_valentin_v2')) {
    try {
      // Migration 003 ran when valentin@daxos.lat didn't exist yet (0 rows). Re-apply now.
      const result = db.prepare(`
        UPDATE businesses SET plan_cortesia = 1
        WHERE id = (
          SELECT b.id FROM businesses b
          JOIN users u ON u.business_id = b.id
          WHERE u.email = 'valentin@daxos.lat'
          LIMIT 1
        )
      `).run();
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('016_plan_cortesia_valentin_v2');
      console.log('[migration 016] plan_cortesia v2 for valentin@daxos.lat:', result.changes, 'row(s)');
    } catch (e) {
      console.error('[migration 016] failed (non-fatal):', e.message);
    }
  }

  // NOTE: feature/agenda uses key '017_agenda'. This key is '017_spending_caps_mvd' — distinct.
  // When merging feature/agenda into main AFTER this branch, rename its migration to '018_agenda'.
  if (!applied('017_spending_caps_mvd')) {
    try {
      const scCols = db.prepare('PRAGMA table_info(spending_counters)').all().map(c => c.name);
      if (!scCols.includes('preview_calls'))
        db.exec('ALTER TABLE spending_counters ADD COLUMN preview_calls INTEGER NOT NULL DEFAULT 0');
      const bizCols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols.includes('spending_cap_owner_notified_at'))
        db.exec('ALTER TABLE businesses ADD COLUMN spending_cap_owner_notified_at TEXT');
      const convCaps = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
      if (!convCaps.includes('paused_reason'))
        db.exec("ALTER TABLE conversations ADD COLUMN paused_reason TEXT");
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('017_spending_caps_mvd');
      console.log('[migration 017] preview_calls + spending_cap_owner_notified_at + paused_reason (if missing) added');
    } catch (e) {
      console.error('[migration 017] failed (non-fatal):', e.message);
    }
  }

  // Migration 018: owner alert log for rate-limiting bot-stopped notifications
  try {
    if (!applied('018_owner_alerts')) {
      db.exec(`CREATE TABLE IF NOT EXISTS owner_alert_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id INTEGER NOT NULL,
        conversation_id INTEGER,
        kind TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      )`);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('018_owner_alerts');
      console.log('[migration 018] owner_alert_log table created');
    }
  } catch (e) { console.warn('[migration 018] owner_alert_log:', e.message); }

  // Migration 019: audit log for runtime_config changes
  try {
    if (!applied('019_runtime_config_audit')) {
      db.exec(`CREATE TABLE IF NOT EXISTS runtime_config_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        changed_by TEXT,
        changed_at INTEGER NOT NULL
      )`);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('019_runtime_config_audit');
      console.log('[migration 019] runtime_config_audit table created');
    }
  } catch (e) { console.warn('[migration 019] runtime_config_audit:', e.message); }

  // Migration 020: audit log for test-mail calls
  try {
    if (!applied('020_mail_test_log')) {
      db.exec(`CREATE TABLE IF NOT EXISTS mail_test_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        called_at  INTEGER NOT NULL,
        result     TEXT NOT NULL
      )`);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('020_mail_test_log');
      console.log('[migration 020] mail_test_log table created');
    }
  } catch (e) { console.warn('[migration 020] mail_test_log:', e.message); }

  // Migration 021: agenda tables + business columns for appointment scheduling
  try {
    if (!applied('021_agenda')) {
      const bizCols021 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols021.includes('agenda_enabled'))
        db.exec('ALTER TABLE businesses ADD COLUMN agenda_enabled INTEGER NOT NULL DEFAULT 0');
      if (!bizCols021.includes('agenda_slot_min'))
        db.exec('ALTER TABLE businesses ADD COLUMN agenda_slot_min INTEGER NOT NULL DEFAULT 30');
      if (!bizCols021.includes('agenda_cancel_min_before'))
        db.exec('ALTER TABLE businesses ADD COLUMN agenda_cancel_min_before INTEGER NOT NULL DEFAULT 120');

      db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_services (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          business_id  INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          name         TEXT NOT NULL,
          duration_min INTEGER NOT NULL DEFAULT 30,
          sort_order   INTEGER NOT NULL DEFAULT 0,
          active       INTEGER NOT NULL DEFAULT 1,
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(business_id, name)
        );

        CREATE TABLE IF NOT EXISTS agenda_appointments (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          business_id         INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          conversation_id     INTEGER REFERENCES conversations(id),
          service_id          INTEGER REFERENCES agenda_services(id),
          customer_phone      TEXT NOT NULL,
          client_name         TEXT,
          notes               TEXT,
          starts_at           TEXT NOT NULL,
          ends_at             TEXT NOT NULL,
          status              TEXT NOT NULL DEFAULT 'confirmed'
                              CHECK(status IN ('confirmed','cancelled')),
          cancelled_by        TEXT CHECK(cancelled_by IN ('client','owner')),
          cancel_reason       TEXT,
          client_notified_at  TEXT,
          owner_notified_at   TEXT,
          wa_notify_status    TEXT,
          wa_notify_reason    TEXT,
          reminder_sent_at    TEXT,
          created_at          TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_apt_biz_start
        ON agenda_appointments (business_id, starts_at)
        WHERE status = 'confirmed';

        CREATE INDEX IF NOT EXISTS idx_apt_phone
        ON agenda_appointments (business_id, customer_phone, starts_at);
      `);
      const aptCols021 = db.prepare('PRAGMA table_info(agenda_appointments)').all().map(c => c.name);
      if (!aptCols021.includes('wa_notify_reason'))
        db.exec('ALTER TABLE agenda_appointments ADD COLUMN wa_notify_reason TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('021_agenda');
      console.log('[migration 021] agenda tables + business columns created');
    }
  } catch (e) { console.warn('[migration 021] agenda:', e.message); }

  // Migration 022: per-business voice model and stability overrides
  try {
    if (!applied('022_voice_config')) {
      const bizCols022 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols022.includes('voice_tts_model'))
        db.exec('ALTER TABLE businesses ADD COLUMN voice_tts_model TEXT');
      if (!bizCols022.includes('voice_stability'))
        db.exec('ALTER TABLE businesses ADD COLUMN voice_stability REAL');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('022_voice_config');
      console.log('[migration 022] voice_tts_model + voice_stability added to businesses');
    }
  } catch (e) { console.warn('[migration 022] voice_config:', e.message); }

  // Auto-pause when the owner writes from the WhatsApp app (coexistence).
  // owner_pause_hours: per-business hours of owner silence before auto-resume (NULL = default 24).
  // owner_paused_at: timestamp of the owner's last message in a chat (clock for auto-resume).
  if (!applied('023_owner_pause')) {
    try {
      const bizCols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols.includes('owner_pause_hours'))
        db.exec('ALTER TABLE businesses ADD COLUMN owner_pause_hours INTEGER');
      const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
      if (!convCols.includes('owner_paused_at'))
        db.exec('ALTER TABLE conversations ADD COLUMN owner_paused_at INTEGER');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('023_owner_pause');
      console.log('[migration 023] owner_pause_hours + owner_paused_at added');
    } catch (e) {
      console.error('[migration 023] failed (non-fatal):', e.message);
    }
  }

  // Soft-delete conversations from the panel. deleted_at NULL = visible (current behavior).
  // Messages are kept so trial/grace/spend-cap/billing counters never drop.
  if (!applied('024_conv_soft_delete')) {
    try {
      const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
      if (!convCols.includes('deleted_at'))
        db.exec('ALTER TABLE conversations ADD COLUMN deleted_at INTEGER');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('024_conv_soft_delete');
      console.log('[migration 024] conversations.deleted_at added');
    } catch (e) {
      console.error('[migration 024] failed (non-fatal):', e.message);
    }
  }

  // Per-business cap on distinct prices quoted to a single customer over 30 days.
  // NULL = no cap (current behavior). Admin-only, no panel UI.
  if (!applied('025_price_cap')) {
    try {
      const bizCols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols.includes('max_prices_per_client'))
        db.exec('ALTER TABLE businesses ADD COLUMN max_prices_per_client INTEGER');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('025_price_cap');
      console.log('[migration 025] max_prices_per_client added');
    } catch (e) {
      console.error('[migration 025] failed (non-fatal):', e.message);
    }
  }

  // Stores the contradiction warning computed when owner_rules is saved. NULL = none.
  if (!applied('026_owner_rules_warning')) {
    try {
      const bizCols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols.includes('owner_rules_warning'))
        db.exec('ALTER TABLE businesses ADD COLUMN owner_rules_warning TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('026_owner_rules_warning');
      console.log('[migration 026] owner_rules_warning added');
    } catch (e) {
      console.error('[migration 026] failed (non-fatal):', e.message);
    }
  }

  // Owner-controlled master switch: bot_paused=1 means the assistant replies to no
  // customer (saves incoming messages, sends nothing). Default 0 = current behavior.
  // bot_paused_at: ISO UTC when it was paused (NULL while active).
  if (!applied('027_bot_paused')) {
    try {
      const bizCols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols.includes('bot_paused'))
        db.exec('ALTER TABLE businesses ADD COLUMN bot_paused INTEGER NOT NULL DEFAULT 0');
      if (!bizCols.includes('bot_paused_at'))
        db.exec('ALTER TABLE businesses ADD COLUMN bot_paused_at TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('027_bot_paused');
      console.log('[migration 027] bot_paused + bot_paused_at added');
    } catch (e) {
      console.error('[migration 027] failed (non-fatal):', e.message);
    }
  }

  // Borrador del chat configurador (Fase 1). Tabla aparte: vacía no cambia nada en
  // producción (ninguna lectura de negocio la consulta). No toca la config real.
  if (!applied('028_config_drafts')) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS config_drafts (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id  INTEGER NOT NULL REFERENCES businesses(id),
        field        TEXT NOT NULL,
        value        TEXT,
        source       TEXT,
        confidence   REAL,
        needs_confirm INTEGER NOT NULL DEFAULT 0,
        status       TEXT NOT NULL DEFAULT 'pending',
        created_at   TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_config_drafts_biz ON config_drafts(business_id, status)');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('028_config_drafts');
      console.log('[migration 028] config_drafts created');
    } catch (e) {
      console.error('[migration 028] failed (non-fatal):', e.message);
    }
  }

  // Flag por negocio del chat configurador (Fase 2). La columna queda DEFAULT 0 (negocios
  // viejos no cambian), pero todo negocio NUEVO nace con el flag en 1: los INSERT de
  // upsertBusiness y createCrmBusiness lo setean explícito. El admin lo puede apagar.
  if (!applied('029_config_chat_flag')) {
    try {
      const bizCols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols.includes('config_chat_enabled'))
        db.exec('ALTER TABLE businesses ADD COLUMN config_chat_enabled INTEGER NOT NULL DEFAULT 0');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('029_config_chat_flag');
      console.log('[migration 029] config_chat_enabled added');
    } catch (e) {
      console.error('[migration 029] failed (non-fatal):', e.message);
    }
  }

  // Migration 030: partner CRM plan. Businesses created & billed by an external CRM.
  // crm_user_id: opaque id of the user in the partner CRM (unique → idempotent creation).
  // crm_conv_cap / crm_spend_cap_usd: per-business monthly caps (NULL = fall back to env default / no cap).
  // audio_enabled: audio is OFF by default for crm; this per-business flag turns it on.
  // partner_login_tokens: single-use, 60s links that log the owner into their panel.
  if (!applied('030_partner_crm')) {
    try {
      const bizCols030 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols030.includes('crm_user_id'))
        db.exec('ALTER TABLE businesses ADD COLUMN crm_user_id TEXT');
      if (!bizCols030.includes('crm_conv_cap'))
        db.exec('ALTER TABLE businesses ADD COLUMN crm_conv_cap INTEGER');
      if (!bizCols030.includes('crm_spend_cap_usd'))
        db.exec('ALTER TABLE businesses ADD COLUMN crm_spend_cap_usd REAL');
      if (!bizCols030.includes('audio_enabled'))
        db.exec('ALTER TABLE businesses ADD COLUMN audio_enabled INTEGER NOT NULL DEFAULT 0');
      if (!bizCols030.includes('crm_cap_owner_notified_at'))
        db.exec('ALTER TABLE businesses ADD COLUMN crm_cap_owner_notified_at TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_biz_crm_user_id ON businesses(crm_user_id) WHERE crm_user_id IS NOT NULL');
      db.exec(`CREATE TABLE IF NOT EXISTS partner_login_tokens (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id),
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        used       INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('030_partner_crm');
      console.log('[migration 030] partner_crm columns + partner_login_tokens created');
    } catch (e) {
      console.error('[migration 030] failed (non-fatal):', e.message);
    }
  }

  // Migration 031: monthly audio spend cap. audio_cap_notified_month stores the 'YYYY-MM'
  // of the last "hit the monthly audio cap" notice sent to the owner (one per month).
  if (!applied('031_audio_monthly_cap')) {
    try {
      const bizCols031 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols031.includes('audio_cap_notified_month'))
        db.exec('ALTER TABLE businesses ADD COLUMN audio_cap_notified_month TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('031_audio_monthly_cap');
      console.log('[migration 031] audio_cap_notified_month added');
    } catch (e) {
      console.error('[migration 031] failed (non-fatal):', e.message);
    }
  }

  // Migration 032: embedded mode (Daxos shown inside the partner CRM).
  // partner_login_tokens gains mode ('enter' | 'embed') and theme (JSON from the CRM).
  // embed_sessions: token-based sessions for the iframe — third-party cookies are blocked
  // on Safari/iPhone, so the embed authenticates with a bearer token instead.
  if (!applied('032_embed')) {
    try {
      const pltCols = db.prepare('PRAGMA table_info(partner_login_tokens)').all().map(c => c.name);
      if (!pltCols.includes('mode'))  db.exec("ALTER TABLE partner_login_tokens ADD COLUMN mode TEXT NOT NULL DEFAULT 'enter'");
      if (!pltCols.includes('theme')) db.exec('ALTER TABLE partner_login_tokens ADD COLUMN theme TEXT');
      db.exec(`CREATE TABLE IF NOT EXISTS embed_sessions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id),
        token_hash TEXT NOT NULL UNIQUE,
        theme      TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('032_embed');
      console.log('[migration 032] partner_login_tokens mode/theme + embed_sessions created');
    } catch (e) {
      console.error('[migration 032] failed (non-fatal):', e.message);
    }
  }

  // Migration 033: trial emails are now sent once per business and per stage, tracked in
  // owner_alert_log ('trial_email_warning' | 'trial_email_grace' | 'trial_email_ended').
  // Notices that already went out under the old "one per day" logic are recorded here, so
  // the first real run of the daily job does not send them a second time. Data only.
  //   warning → trial_warned_at is set
  //   grace   → a notice was sent on/after the day grace started
  //   ended   → a client already got the "trial ended" reply (the owner was notified then)
  if (!applied('033_trial_email_backfill')) {
    try {
      const toMs = v => { if (!v) return null; const t = String(v); const ms = Date.parse(t.includes('T') ? t : t.replace(' ', 'T') + 'Z'); return Number.isFinite(ms) ? ms : null; };
      const nowSec = Math.floor(Date.now() / 1000);
      const ins = db.prepare('INSERT INTO owner_alert_log (business_id, conversation_id, kind, sent_at) VALUES (?, NULL, ?, ?)');
      const firstEnded = db.prepare('SELECT MIN(trial_ended_notified_at) AS at FROM conversations WHERE business_id = ? AND trial_ended_notified_at IS NOT NULL');
      const rows = db.prepare("SELECT id, trial_warned_at, trial_grace_started_at, trial_grace_notified_at FROM businesses WHERE plan = 'arranque' AND trial_starts_at IS NOT NULL").all();
      const count = { warning: 0, grace: 0, ended: 0 };
      db.transaction(() => {
        for (const b of rows) {
          const notified = toMs(b.trial_grace_notified_at);
          const graceStart = toMs(b.trial_grace_started_at);
          const endedAt = toMs(firstEnded.get(b.id)?.at);
          if (b.trial_warned_at) { ins.run(b.id, 'trial_email_warning', nowSec); count.warning++; }
          if (graceStart != null && notified != null && notified >= graceStart) { ins.run(b.id, 'trial_email_grace', nowSec); count.grace++; }
          if (endedAt != null && notified != null && notified >= endedAt) { ins.run(b.id, 'trial_email_ended', nowSec); count.ended++; }
        }
        db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('033_trial_email_backfill');
      })();
      console.log(`[migration 033] trial email history recorded: warning=${count.warning} grace=${count.grace} ended=${count.ended}`);
    } catch (e) {
      console.error('[migration 033] failed (non-fatal):', e.message);
    }
  }

  // Migration 034: photos, audios and documents a client sends are kept so the owner can
  // see them in the panel / embed. The file lives on disk (DB_DIR/media/<business>/…);
  // the row only keeps its kind, type, original name and path.
  if (!applied('034_message_media')) {
    try {
      const msgCols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
      if (!msgCols.includes('media_kind')) db.exec('ALTER TABLE messages ADD COLUMN media_kind TEXT');
      if (!msgCols.includes('media_mime')) db.exec('ALTER TABLE messages ADD COLUMN media_mime TEXT');
      if (!msgCols.includes('media_name')) db.exec('ALTER TABLE messages ADD COLUMN media_name TEXT');
      if (!msgCols.includes('media_path')) db.exec('ALTER TABLE messages ADD COLUMN media_path TEXT');
      // WhatsApp profile name of the client, for the chat list.
      const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
      if (!convCols.includes('contact_name')) db.exec('ALTER TABLE conversations ADD COLUMN contact_name TEXT');
      // Text of an agenda notice that could not reach the client (owner sends it by hand).
      const aptCols = db.prepare('PRAGMA table_info(agenda_appointments)').all().map(c => c.name);
      if (aptCols.length && !aptCols.includes('client_notice_text')) db.exec('ALTER TABLE agenda_appointments ADD COLUMN client_notice_text TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('034_message_media');
      console.log('[migration 034] messages media columns added');
    } catch (e) {
      console.error('[migration 034] failed (non-fatal):', e.message);
    }
  }

  // Migration 035: owner-tunable voice. Speed and tone are simple presets the clinic picks
  // in the panel; pronunciations is a JSON list of {de, a} replacements applied before TTS
  // ("HIFU" → "jifu"). NULL everywhere = the voice keeps sounding as before.
  if (!applied('035_voice_style')) {
    try {
      const bizCols035 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols035.includes('voice_speed'))          db.exec('ALTER TABLE businesses ADD COLUMN voice_speed TEXT');
      if (!bizCols035.includes('voice_tone'))           db.exec('ALTER TABLE businesses ADD COLUMN voice_tone TEXT');
      if (!bizCols035.includes('voice_pronunciations')) db.exec('ALTER TABLE businesses ADD COLUMN voice_pronunciations TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('035_voice_style');
      console.log('[migration 035] voice_speed + voice_tone + voice_pronunciations added');
    } catch (e) {
      console.error('[migration 035] failed (non-fatal):', e.message);
    }
  }

  // Migration 036: voice instructions + audio spend tracking. voice_instructions is the owner's
  // free text ("hablá más rápido, tono cercano"); voice_instructions_summary is what Daxos
  // understood from it, shown back to the owner. spending_counters gains the real audio cost
  // (every take + transcription, previews included) and the daily preview count.
  if (!applied('036_voice_instructions')) {
    try {
      const bizCols036 = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!bizCols036.includes('voice_instructions'))         db.exec('ALTER TABLE businesses ADD COLUMN voice_instructions TEXT');
      if (!bizCols036.includes('voice_instructions_summary')) db.exec('ALTER TABLE businesses ADD COLUMN voice_instructions_summary TEXT');
      const spCols036 = db.prepare('PRAGMA table_info(spending_counters)').all().map(c => c.name);
      if (!spCols036.includes('audio_cost_usd')) db.exec('ALTER TABLE spending_counters ADD COLUMN audio_cost_usd REAL NOT NULL DEFAULT 0');
      if (!spCols036.includes('voice_previews')) db.exec('ALTER TABLE spending_counters ADD COLUMN voice_previews INTEGER NOT NULL DEFAULT 0');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('036_voice_instructions');
      console.log('[migration 036] voice_instructions + audio_cost_usd + voice_previews added');
    } catch (e) {
      console.error('[migration 036] failed (non-fatal):', e.message);
    }
  }

  // Migration 037: Daxos's own number (business 6, Vale's clone) moves from the fixed v4 turbo
  // model to the natural-voice recipe. Clears the v4-era model and stability override only if
  // they are still set, so a later manual choice is never undone.
  if (!applied('037_daxos_voice_recipe')) {
    try {
      const r = db.prepare(`
        UPDATE businesses SET voice_tts_model = NULL, voice_stability = NULL
        WHERE id = 6 AND voice_id = 'qRJbiqbavxXPG4xzVAYS'
          AND (voice_tts_model IS NOT NULL OR voice_stability IS NOT NULL)
      `).run();
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('037_daxos_voice_recipe');
      console.log(`[migration 037] Daxos voice → natural recipe: ${r.changes} row(s)`);
    } catch (e) {
      console.error('[migration 037] failed (non-fatal):', e.message);
    }
  }

  // Horarios guardados como texto libre (el configurador viejo los escribía así). El panel y
  // la agenda solo entienden JSON por día. Se convierten los que se pueden convertir con
  // seguridad; los que no, quedan como están (no se pierde nada) y se listan en el log para
  // revisarlos a mano (scripts/report-hours-text.js da el mismo listado).
  if (!applied('038_business_hours_text_to_json')) {
    try {
      const hoursLib = require('./hours');
      const rows = db.prepare("SELECT id, name, business_hours FROM businesses WHERE business_hours IS NOT NULL AND TRIM(business_hours) != ''").all();
      const upd = db.prepare('UPDATE businesses SET business_hours = ? WHERE id = ?');
      let converted = 0; const pending = [];
      for (const r of rows) {
        if (hoursLib.isValidHoursJSON(r.business_hours)) continue;
        const p = hoursLib.parseHoursText(r.business_hours);
        if (p.ok) { upd.run(p.value, r.id); converted++; }
        else pending.push(r);
      }
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('038_business_hours_text_to_json');
      console.log(`[migration 038] business_hours texto → JSON: ${converted} convertido(s), ${pending.length} para revisar`);
      for (const r of pending) console.log(`[migration 038] REVISAR negocio id=${r.id} nombre=${JSON.stringify(r.name)} horario=${JSON.stringify(String(r.business_hours).slice(0, 120))}`);
    } catch (e) {
      console.error('[migration 038] failed (non-fatal):', e.message);
    }
  }

  // ── Migration 039: agenda — the DATABASE rejects overlapping appointments ──
  // Until now only the code checked overlaps (createAppointment / reschedule*), and the only DB guard was a
  // unique index on (business_id, starts_at): two confirmed appointments with different start times could
  // overlap if a write ever skipped those functions. These triggers make it impossible from any path:
  // a confirmed appointment cannot overlap another confirmed one of the same business, taking duration
  // into account. Ranges are half-open [starts_at, ends_at): back-to-back appointments are allowed.
  // Appointments have no person/resource column, so the rule is per business.
  // Idempotent: IF NOT EXISTS. Existing rows are not modified; pre-existing overlaps are only reported.
  if (!applied('039_agenda_no_overlap')) {
    try {
      const overlapWhere = `
        NEW.status = 'confirmed' AND EXISTS (
          SELECT 1 FROM agenda_appointments a
          WHERE a.business_id = NEW.business_id AND a.status = 'confirmed' AND a.id != NEW.id
            AND a.starts_at < NEW.ends_at AND a.ends_at > NEW.starts_at
        )`;
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_apt_range_insert
        BEFORE INSERT ON agenda_appointments
        WHEN NEW.ends_at <= NEW.starts_at
        BEGIN SELECT RAISE(ABORT, 'BAD_APPOINTMENT_RANGE'); END;

        CREATE TRIGGER IF NOT EXISTS trg_apt_range_update
        BEFORE UPDATE OF starts_at, ends_at ON agenda_appointments
        WHEN NEW.ends_at <= NEW.starts_at
        BEGIN SELECT RAISE(ABORT, 'BAD_APPOINTMENT_RANGE'); END;

        CREATE TRIGGER IF NOT EXISTS trg_apt_no_overlap_insert
        BEFORE INSERT ON agenda_appointments
        WHEN ${overlapWhere.replace('AND a.id != NEW.id', '')}
        BEGIN SELECT RAISE(ABORT, 'SLOT_TAKEN'); END;

        CREATE TRIGGER IF NOT EXISTS trg_apt_no_overlap_update
        BEFORE UPDATE OF starts_at, ends_at, status, business_id ON agenda_appointments
        WHEN ${overlapWhere}
        BEGIN SELECT RAISE(ABORT, 'SLOT_TAKEN'); END;
      `);
      const pre = db.prepare(`
        SELECT COUNT(*) AS n FROM agenda_appointments a
        JOIN agenda_appointments b
          ON a.business_id = b.business_id AND a.id < b.id
         AND a.status = 'confirmed' AND b.status = 'confirmed'
         AND a.starts_at < b.ends_at AND b.starts_at < a.ends_at
      `).get().n;
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('039_agenda_no_overlap');
      console.log(`[migration 039] agenda overlap triggers created; pre-existing overlapping pairs: ${pre}`);
    } catch (e) {
      console.error('[migration 039] failed (non-fatal):', e.message);
    }
  }

  // Demo pública con el motor real: un negocio marcado como demo (sin WhatsApp, fuera de
  // métricas de clientes) con un link difícil de adivinar y fecha de vencimiento.
  // Todo NULL/0 por defecto: los negocios existentes no cambian.
  if (!applied('040_public_demo')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('is_demo'))         db.exec('ALTER TABLE businesses ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0');
      if (!cols.includes('demo_slug'))       db.exec('ALTER TABLE businesses ADD COLUMN demo_slug TEXT');
      if (!cols.includes('demo_expires_at')) db.exec('ALTER TABLE businesses ADD COLUMN demo_expires_at TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_demo_slug ON businesses(demo_slug) WHERE demo_slug IS NOT NULL');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('040_public_demo');
      console.log('[migration 040] public demo columns added');
    } catch (e) {
      console.error('[migration 040] failed (non-fatal):', e.message);
    }
  }

  // Controles extra de respuesta, por negocio y apagados por defecto (los negocios
  // existentes no cambian): catálogo estructurado + verificador de productos y resumen
  // calculado (catalog_guard_enabled), y control de afirmaciones no cargadas
  // (claims_check_enabled).
  if (!applied('041_reply_guards')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('catalog_json'))          db.exec('ALTER TABLE businesses ADD COLUMN catalog_json TEXT');
      if (!cols.includes('catalog_guard_enabled')) db.exec('ALTER TABLE businesses ADD COLUMN catalog_guard_enabled INTEGER NOT NULL DEFAULT 0');
      if (!cols.includes('claims_check_enabled'))  db.exec('ALTER TABLE businesses ADD COLUMN claims_check_enabled INTEGER NOT NULL DEFAULT 0');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('041_reply_guards');
      console.log('[migration 041] reply guard columns added');
    } catch (e) {
      console.error('[migration 041] failed (non-fatal):', e.message);
    }
  }

  // ── Migration 042: agenda — the assistant confirms on its own (level 2) ──
  // - businesses.agenda_auto_confirm: NULL = never chosen, 1 = the assistant confirms appointments on
  //   its own, 0 = every request stays pending until the owner confirms (level 1).
  // - businesses.agenda_legacy: 1 for businesses that ALREADY had the agenda on when this migration
  //   ran. While agenda_auto_confirm is NULL they keep the previous flow untouched; nothing is turned
  //   on for them.
  // - businesses.agenda_capacity: how many appointments fit at the same time (default 1 = as before).
  // - agenda_blocks: time ranges the owner blocked (no appointment can be given inside).
  // - agenda_appointments.confirmed_by: 'bot' | 'owner' (NULL = before this migration).
  // - pending_bookings.agenda_meta: structured slot of a pending request, so that when the owner
  //   confirms it the appointment lands in the agenda.
  // - Overlap triggers of 039 become capacity-aware: an appointment is rejected only when the
  //   business is already at capacity at some moment of its range, or the range touches a block.
  //   With capacity 1 the rule is exactly the one of 039.
  if (!applied('042_agenda_auto_confirm')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('agenda_auto_confirm')) db.exec('ALTER TABLE businesses ADD COLUMN agenda_auto_confirm INTEGER');
      if (!cols.includes('agenda_capacity'))     db.exec('ALTER TABLE businesses ADD COLUMN agenda_capacity INTEGER NOT NULL DEFAULT 1');
      if (!cols.includes('agenda_legacy')) {
        db.exec('ALTER TABLE businesses ADD COLUMN agenda_legacy INTEGER NOT NULL DEFAULT 0');
        db.exec('UPDATE businesses SET agenda_legacy = 1 WHERE agenda_enabled = 1');
      }
      const aptCols = db.prepare('PRAGMA table_info(agenda_appointments)').all().map(c => c.name);
      if (aptCols.length && !aptCols.includes('confirmed_by')) db.exec('ALTER TABLE agenda_appointments ADD COLUMN confirmed_by TEXT');
      const pbCols = db.prepare('PRAGMA table_info(pending_bookings)').all().map(c => c.name);
      if (pbCols.length && !pbCols.includes('agenda_meta')) db.exec('ALTER TABLE pending_bookings ADD COLUMN agenda_meta TEXT');

      const full = (excl) => `
        NEW.status = 'confirmed' AND EXISTS (
          SELECT 1 FROM (
            SELECT NEW.starts_at AS p
            UNION
            SELECT a.starts_at FROM agenda_appointments a
            WHERE a.business_id = NEW.business_id AND a.status = 'confirmed' ${excl ? 'AND a.id != NEW.id' : ''}
              AND a.starts_at > NEW.starts_at AND a.starts_at < NEW.ends_at
          ) pts
          WHERE (
            SELECT COUNT(*) FROM agenda_appointments b
            WHERE b.business_id = NEW.business_id AND b.status = 'confirmed' ${excl ? 'AND b.id != NEW.id' : ''}
              AND b.starts_at <= pts.p AND b.ends_at > pts.p
          ) >= (SELECT COALESCE(MAX(agenda_capacity), 1) FROM businesses WHERE id = NEW.business_id)
        )`;
      const blocked = `
        NEW.status = 'confirmed' AND EXISTS (
          SELECT 1 FROM agenda_blocks k
          WHERE k.business_id = NEW.business_id AND k.starts_at < NEW.ends_at AND k.ends_at > NEW.starts_at
        )`;
      db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_blocks (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          starts_at   TEXT NOT NULL,
          ends_at     TEXT NOT NULL,
          reason      TEXT,
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK (ends_at > starts_at)
        );
        CREATE INDEX IF NOT EXISTS idx_agenda_blocks_biz ON agenda_blocks (business_id, starts_at);

        -- Was UNIQUE (one appointment per start time). With capacity > 1 two appointments may start
        -- together; the capacity triggers below are the rule now.
        DROP INDEX IF EXISTS idx_apt_biz_start;
        CREATE INDEX IF NOT EXISTS idx_apt_biz_start ON agenda_appointments (business_id, starts_at);

        DROP TRIGGER IF EXISTS trg_apt_no_overlap_insert;
        DROP TRIGGER IF EXISTS trg_apt_no_overlap_update;

        CREATE TRIGGER IF NOT EXISTS trg_apt_capacity_insert
        BEFORE INSERT ON agenda_appointments
        BEGIN
          SELECT RAISE(ABORT, 'SLOT_BLOCKED') WHERE ${blocked};
          SELECT RAISE(ABORT, 'SLOT_TAKEN') WHERE ${full(false)};
        END;

        CREATE TRIGGER IF NOT EXISTS trg_apt_capacity_update
        BEFORE UPDATE OF starts_at, ends_at, status, business_id ON agenda_appointments
        BEGIN
          SELECT RAISE(ABORT, 'SLOT_BLOCKED') WHERE ${blocked};
          SELECT RAISE(ABORT, 'SLOT_TAKEN') WHERE ${full(true)};
        END;
      `);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('042_agenda_auto_confirm');
      const legacy = db.prepare('SELECT COUNT(*) AS n FROM businesses WHERE agenda_legacy = 1').get().n;
      console.log(`[migration 042] agenda auto-confirm, capacity and blocks ready; businesses that already had the agenda on (left untouched): ${legacy}`);
    } catch (e) {
      console.error('[migration 042] failed (non-fatal):', e.message);
    }
  }

  // 043: flyers por negocio (apagado por defecto). Con el interruptor prendido el asistente
  // puede mandar hasta 3 imágenes por respuesta y cada imagen una sola vez por conversación.
  if (!applied('043_flyers')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('flyers_enabled')) db.exec('ALTER TABLE businesses ADD COLUMN flyers_enabled INTEGER NOT NULL DEFAULT 0');
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_sent_images (
          conversation_id INTEGER NOT NULL,
          image_id        INTEGER NOT NULL,
          label           TEXT,
          sent_at         TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (conversation_id, image_id)
        )
      `);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('043_flyers');
      console.log('[migration 043] flyers switch and per-conversation sent images ready');
    } catch (e) {
      console.error('[migration 043] failed (non-fatal):', e.message);
    }
  }

  // 044: "solo anuncios" por negocio (off por defecto) y marca permanente de los contactos
  // cuyo primer mensaje llegó desde un anuncio de Meta. Ver src/ads-only.js.
  if (!applied('044_ads_only')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('ads_only_mode')) db.exec("ALTER TABLE businesses ADD COLUMN ads_only_mode TEXT NOT NULL DEFAULT 'off'");
      db.exec(`
        CREATE TABLE IF NOT EXISTS ad_contacts (
          business_id INTEGER NOT NULL,
          customer_id TEXT NOT NULL,
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (business_id, customer_id)
        )
      `);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('044_ads_only');
      console.log('[migration 044] ads-only switch and ad contacts ready');
    } catch (e) {
      console.error('[migration 044] failed (non-fatal):', e.message);
    }
  }

  // 045: propiedades del socio (Pupi) mandadas como foto en cada conversación, para no repetirlas.
  // Ver src/partner-catalog.js (tarjetas).
  if (!applied('045_partner_cards')) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_sent_partner_cards (
          conversation_id INTEGER NOT NULL,
          ref             INTEGER NOT NULL,
          title           TEXT,
          sent_at         TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (conversation_id, ref)
        )
      `);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('045_partner_cards');
      console.log('[migration 045] partner cards sent per conversation ready');
    } catch (e) {
      console.error('[migration 045] failed (non-fatal):', e.message);
    }
  }

  // 046: tope de conversaciones de la prueba gratis por negocio. NULL = el general
  // (TRIAL_CONV_LIMIT en server.js). Lo pone a mano el administrador; el dueño no lo puede cambiar.
  // Nombre distinto de 'trial_conv_limit' (el campo calculado que ve el panel) a propósito.
  if (!applied('046_trial_conv_limit')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('trial_conv_limit_override')) db.exec('ALTER TABLE businesses ADD COLUMN trial_conv_limit_override INTEGER');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('046_trial_conv_limit');
      console.log('[migration 046] per-business trial conversation limit ready');
    } catch (e) {
      console.error('[migration 046] failed (non-fatal):', e.message);
    }
  }

  // 047: canal Instagram (mensajes directos). ig_enabled lo prende el administrador: mientras
  // Meta no apruebe la app para cualquier cuenta, solo las cuentas agregadas a la app pueden
  // conectarse, así que el botón se muestra solo a esos negocios. El token va cifrado.
  if (!applied('047_instagram')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      const add = (name, type) => { if (!cols.includes(name)) db.exec(`ALTER TABLE businesses ADD COLUMN ${name} ${type}`); };
      add('ig_enabled', 'INTEGER NOT NULL DEFAULT 0');
      add('ig_user_id', 'TEXT');            // id de la cuenta profesional (el de los webhooks)
      add('ig_app_user_id', 'TEXT');        // id que devuelve el login (puede ser distinto)
      add('ig_username', 'TEXT');
      add('ig_access_token', 'TEXT');       // cifrado (encrypt)
      add('ig_token_expires_at', 'TEXT');   // ISO UTC
      add('ig_token_refreshed_at', 'TEXT'); // ISO UTC
      add('ig_token_status', 'TEXT');       // 'ok' | 'expired'
      add('ig_connected_at', 'TEXT');
      add('ig_requested_at', 'TEXT');       // el dueño tocó "Quiero conectar Instagram"
      db.exec('CREATE INDEX IF NOT EXISTS idx_biz_ig_user_id ON businesses (ig_user_id)');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('047_instagram');
      console.log('[migration 047] instagram channel columns ready');
    } catch (e) {
      console.error('[migration 047] failed (non-fatal):', e.message);
    }
  }

  // 048: una sola vez — Dental Center (negocio 13). Hace lo mismo que el comando de consola
  // acordado con Valentín el 9/12 (ver commit 00f6278): tope de 300 en su prueba gratis, se
  // borra la gracia que abrió el conteo viejo, vuelven a salir los avisos reales de fin de
  // prueba y el asistente vuelve a contestar en los chats que se cortaron. Solo si sigue en
  // prueba gratis; si no existe o ya pagó, no toca nada.
  if (!applied('048_trial_reset_biz13')) {
    try {
      const b = db.prepare('SELECT id, plan, plan_cortesia, plan_paid_at FROM businesses WHERE id = 13').get();
      if (b && ['arranque', 'crecimiento'].includes(b.plan) && !b.plan_cortesia && !b.plan_paid_at) {
        const r = db.transaction(() => {
          db.prepare('UPDATE businesses SET trial_grace_started_at = NULL, trial_conv_limit_override = 300 WHERE id = 13').run();
          const alerts = db.prepare("DELETE FROM owner_alert_log WHERE business_id = 13 AND kind IN ('trial_email_grace', 'trial_email_ended')").run().changes;
          const convs = db.prepare("UPDATE conversations SET needs_attention = 0, paused_at = NULL, paused_reason = NULL WHERE business_id = 13 AND paused_reason = 'trial'").run().changes;
          return { alerts, convs };
        })();
        console.log(`[migration 048] business 13: trial limit 300, grace cleared, alerts reset=${r.alerts}, convs reactivated=${r.convs}`);
      } else {
        console.log('[migration 048] business 13 not on free trial — nothing to do');
      }
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('048_trial_reset_biz13');
    } catch (e) {
      console.error('[migration 048] failed (non-fatal):', e.message);
    }
  }

  // Demo pública: opciones de pantalla por demo (preguntas sugeridas, canal del cartel y
  // notas de lo que el negocio no publica). JSON en texto; NULL = lo de siempre.
  if (!applied('049_demo_options')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('demo_options')) db.exec('ALTER TABLE businesses ADD COLUMN demo_options TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('049_demo_options');
      console.log('[migration 049] demo_options column ready');
    } catch (e) {
      console.error('[migration 049] failed (non-fatal):', e.message);
    }
  }

  // Recordatorios de turnos (el día anterior). Apagados por defecto, por negocio.
  // - businesses.agenda_reminders_enabled: 1 = se mandan.
  // - businesses.agenda_reminder_template: nombre de la plantilla de WhatsApp aprobada por Meta
  //   (hace falta para escribirle a quien no escribió en las últimas 24 h).
  // - agenda_appointments.reminder_error: por qué no salió el recordatorio (no se reintenta).
  if (!applied('050_agenda_reminders')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('agenda_reminders_enabled')) db.exec('ALTER TABLE businesses ADD COLUMN agenda_reminders_enabled INTEGER NOT NULL DEFAULT 0');
      if (!cols.includes('agenda_reminder_template')) db.exec('ALTER TABLE businesses ADD COLUMN agenda_reminder_template TEXT');
      const aptCols = db.prepare('PRAGMA table_info(agenda_appointments)').all().map(c => c.name);
      if (aptCols.length && !aptCols.includes('reminder_error')) db.exec('ALTER TABLE agenda_appointments ADD COLUMN reminder_error TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('050_agenda_reminders');
      console.log('[migration 050] agenda reminders ready');
    } catch (e) {
      console.error('[migration 050] failed (non-fatal):', e.message);
    }
  }
  // Tratamientos que agenda el equipo, no el asistente (por ejemplo extracciones): palabras
  // separadas por coma. Si el cliente pide turno para algo de esto, el asistente no ofrece
  // horarios ni anota el turno: avisa al equipo (src/agenda-flow.js).
  if (!applied('051_agenda_team_only')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('agenda_team_only')) db.exec('ALTER TABLE businesses ADD COLUMN agenda_team_only TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('051_agenda_team_only');
      console.log('[migration 051] agenda_team_only ready');
    } catch (e) {
      console.error('[migration 051] failed (non-fatal):', e.message);
    }
  }
  // Pagos de Mercado Pago hechos con otro mail que el de la cuenta de Daxos.
  // - businesses.mp_payer_emails: mails de Mercado Pago que pagan por ese negocio (separados por
  //   coma). Un pago con uno de esos mails se asigna solo.
  // - pending_payments.assigned_*: un pago retenido que el admin asignó a mano.
  if (!applied('052_mp_payer_emails')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('mp_payer_emails')) db.exec('ALTER TABLE businesses ADD COLUMN mp_payer_emails TEXT');
      const pcols = db.prepare('PRAGMA table_info(pending_payments)').all().map(c => c.name);
      if (!pcols.includes('assigned_business_id')) db.exec('ALTER TABLE pending_payments ADD COLUMN assigned_business_id INTEGER');
      if (!pcols.includes('assigned_at')) db.exec('ALTER TABLE pending_payments ADD COLUMN assigned_at TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('052_mp_payer_emails');
      console.log('[migration 052] mp payer emails ready');
    } catch (e) {
      console.error('[migration 052] failed (non-fatal):', e.message);
    }
  }
  // Días especiales del negocio (feriados, cierres, días con otro horario): ver src/hours.js.
  if (!applied('053_special_days')) {
    try {
      const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c => c.name);
      if (!cols.includes('special_days')) db.exec('ALTER TABLE businesses ADD COLUMN special_days TEXT');
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('053_special_days');
      console.log('[migration 053] special days ready');
    } catch (e) {
      console.error('[migration 053] failed (non-fatal):', e.message);
    }
  }
  // Sobreturnos: el dueño puede cargar, desde su panel, un turno encima de otro (un paciente que
  // "pasa un minuto"). Ese turno queda marcado (over_capacity = 1) y es el único que se saltea la
  // regla de lugar; el asistente nunca los crea. Las reglas de la 042 se rearman para que:
  //  - un turno marcado no se frene por estar encima de otro (los horarios bloqueados sí lo frenan);
  //  - achicar un turno que ya estaba (sin moverlo) nunca se frene: achicar no puede pisar a nadie,
  //    y sin esto no se podría acortar un turno que tiene un sobreturno encima.
  // El turno marcado sigue ocupando lugar: nadie más entra en ese horario.
  if (!applied('054_agenda_over_capacity')) {
    try {
      const full = (isUpdate) => `
        NEW.status = 'confirmed' AND NEW.over_capacity = 0
        ${isUpdate ? `AND NOT (OLD.status = 'confirmed' AND OLD.business_id = NEW.business_id
                              AND NEW.starts_at >= OLD.starts_at AND NEW.ends_at <= OLD.ends_at)` : ''}
        AND EXISTS (
          SELECT 1 FROM (
            SELECT NEW.starts_at AS p
            UNION
            SELECT a.starts_at FROM agenda_appointments a
            WHERE a.business_id = NEW.business_id AND a.status = 'confirmed' ${isUpdate ? 'AND a.id != NEW.id' : ''}
              AND a.starts_at > NEW.starts_at AND a.starts_at < NEW.ends_at
          ) pts
          WHERE (
            SELECT COUNT(*) FROM agenda_appointments b
            WHERE b.business_id = NEW.business_id AND b.status = 'confirmed' ${isUpdate ? 'AND b.id != NEW.id' : ''}
              AND b.starts_at <= pts.p AND b.ends_at > pts.p
          ) >= (SELECT COALESCE(MAX(agenda_capacity), 1) FROM businesses WHERE id = NEW.business_id)
        )`;
      const blocked = `
        NEW.status = 'confirmed' AND EXISTS (
          SELECT 1 FROM agenda_blocks k
          WHERE k.business_id = NEW.business_id AND k.starts_at < NEW.ends_at AND k.ends_at > NEW.starts_at
        )`;
      // Todo junto o nada: si algo falla, quedan las reglas de antes.
      db.transaction(() => {
        const cols = db.prepare('PRAGMA table_info(agenda_appointments)').all().map(c => c.name);
        if (!cols.includes('over_capacity')) db.exec('ALTER TABLE agenda_appointments ADD COLUMN over_capacity INTEGER NOT NULL DEFAULT 0');
        db.exec(`
          DROP TRIGGER IF EXISTS trg_apt_capacity_insert;
          DROP TRIGGER IF EXISTS trg_apt_capacity_update;

          CREATE TRIGGER trg_apt_capacity_insert
          BEFORE INSERT ON agenda_appointments
          BEGIN
            SELECT RAISE(ABORT, 'SLOT_BLOCKED') WHERE ${blocked};
            SELECT RAISE(ABORT, 'SLOT_TAKEN') WHERE ${full(false)};
          END;

          CREATE TRIGGER trg_apt_capacity_update
          BEFORE UPDATE OF starts_at, ends_at, status, business_id ON agenda_appointments
          BEGIN
            SELECT RAISE(ABORT, 'SLOT_BLOCKED') WHERE ${blocked};
            SELECT RAISE(ABORT, 'SLOT_TAKEN') WHERE ${full(true)};
          END;
        `);
        db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run('054_agenda_over_capacity');
      })();
      console.log('[migration 054] sobreturnos (over_capacity) ready');
    } catch (e) {
      console.error('[migration 054] failed (non-fatal):', e.message);
    }
  }



})();

db.exec(`CREATE TABLE IF NOT EXISTS es_pending (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL UNIQUE REFERENCES businesses(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// --- demo generator tables ---

db.exec(`CREATE TABLE IF NOT EXISTS demos (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  slug              TEXT NOT NULL UNIQUE,
  data_json         TEXT NOT NULL,
  source_url        TEXT NOT NULL,
  whatsapp_contacto TEXT,
  ip                TEXT,
  msg_count         INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at        TEXT NOT NULL
)`);

db.exec(`CREATE TABLE IF NOT EXISTS demo_costs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  demo_id    INTEGER REFERENCES demos(id),
  event      TEXT NOT NULL,
  in_tokens  INTEGER NOT NULL DEFAULT 0,
  out_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

db.exec(`CREATE TABLE IF NOT EXISTS demo_flow_sessions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  phone               TEXT NOT NULL UNIQUE,
  state               TEXT NOT NULL,
  demo_slug           TEXT,
  followup_sent       INTEGER NOT NULL DEFAULT 0,
  followup_eligible_at TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// --- spending caps ---

// America/Montevideo is UTC-3 with no DST since 2015.
function _getMvdDateStr() {
  return new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
}

function incrementAnthropicCall(businessId) {
  const date = _getMvdDateStr();
  db.prepare(`
    INSERT INTO spending_counters (business_id, date, anthropic_calls) VALUES (?, ?, 1)
    ON CONFLICT(business_id, date) DO UPDATE SET anthropic_calls = anthropic_calls + 1
  `).run(businessId, date);
}

function incrementElevenLabsChars(businessId, chars) {
  const date = _getMvdDateStr();
  db.prepare(`
    INSERT INTO spending_counters (business_id, date, elevenlabs_chars) VALUES (?, ?, ?)
    ON CONFLICT(business_id, date) DO UPDATE SET elevenlabs_chars = elevenlabs_chars + ?
  `).run(businessId, date, chars, chars);
}

// Real audio spend in USD (all takes + transcription), previews included.
function addAudioCost(businessId, usd) {
  if (!(usd > 0)) return;
  const date = _getMvdDateStr();
  db.prepare(`
    INSERT INTO spending_counters (business_id, date, audio_cost_usd) VALUES (?, ?, ?)
    ON CONFLICT(business_id, date) DO UPDATE SET audio_cost_usd = audio_cost_usd + ?
  `).run(businessId, date, usd, usd);
}

// Sum of audio_cost_usd for the current calendar month (Montevideo dates, 'YYYY-MM-DD').
function getMonthlyAudioCostUsd(businessId) {
  const month = _getMvdDateStr().slice(0, 7);
  const r = db.prepare(
    "SELECT COALESCE(SUM(audio_cost_usd), 0) AS usd FROM spending_counters WHERE business_id = ? AND substr(date, 1, 7) = ?"
  ).get(businessId, month);
  return r ? r.usd : 0;
}

// Counts one "Escuchar prueba" for today and returns the new count.
function incrementVoicePreviews(businessId) {
  const date = _getMvdDateStr();
  db.prepare(`
    INSERT INTO spending_counters (business_id, date, voice_previews) VALUES (?, ?, 1)
    ON CONFLICT(business_id, date) DO UPDATE SET voice_previews = voice_previews + 1
  `).run(businessId, date);
  return db.prepare('SELECT voice_previews FROM spending_counters WHERE business_id = ? AND date = ?')
    .get(businessId, date).voice_previews;
}

function getVoicePreviewsToday(businessId) {
  const r = db.prepare('SELECT voice_previews FROM spending_counters WHERE business_id = ? AND date = ?')
    .get(businessId, _getMvdDateStr());
  return r ? r.voice_previews : 0;
}

function setVoiceInstructions(businessId, { voice_instructions, voice_instructions_summary }) {
  db.prepare('UPDATE businesses SET voice_instructions = ?, voice_instructions_summary = ? WHERE id = ?')
    .run(voice_instructions ?? null, voice_instructions_summary ?? null, businessId);
}

// Owner pasted a voice_id that exists in the Daxos ElevenLabs account. Consent says so.
function setVoiceIdByOwner(businessId, voiceId, ownerEmail) {
  db.prepare(`
    UPDATE businesses
    SET voice_id = ?, voice_consent_at = datetime('now'), consent_text = ?, consent_by = ?
    WHERE id = ?
  `).run(voiceId, 'Voz de ElevenLabs elegida por el dueño con su voice_id', ownerEmail, businessId);
}

function getSpendingToday(businessId) {
  const date = _getMvdDateStr();
  return db.prepare(
    'SELECT anthropic_calls, elevenlabs_chars FROM spending_counters WHERE business_id = ? AND date = ?'
  ).get(businessId, date) || { anthropic_calls: 0, elevenlabs_chars: 0 };
}

function incrementPreviewCall(businessId) {
  const date = _getMvdDateStr();
  db.prepare(`
    INSERT INTO spending_counters (business_id, date, preview_calls) VALUES (?, ?, 1)
    ON CONFLICT(business_id, date) DO UPDATE SET preview_calls = preview_calls + 1
  `).run(businessId, date);
}

function getPreviewSpendingToday(businessId) {
  const date = _getMvdDateStr();
  return (db.prepare(
    'SELECT preview_calls FROM spending_counters WHERE business_id = ? AND date = ?'
  ).get(businessId, date) || { preview_calls: 0 }).preview_calls;
}

function setSpendingCapOwnerNotified(businessId, uyDate) {
  db.prepare('UPDATE businesses SET spending_cap_owner_notified_at = ? WHERE id = ?').run(uyDate, businessId);
}

// Marks conversation needs_attention without permanently silencing the bot.
// paused_reason='spending_cap' lets processIncomingMessage auto-resume when cap resets.
// Only applies when needs_attention=0 — never overwrites a pause set by another reason.
function setSpendingCapNeedsAttention(convId) {
  db.prepare("UPDATE conversations SET needs_attention = 1, paused_at = unixepoch(), paused_reason = 'spending_cap' WHERE id = ? AND needs_attention = 0").run(convId);
}

function getConvAssistantCountLastHour(convId) {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  return (db.prepare(
    `SELECT COUNT(*) as cnt FROM messages WHERE conversation_id = ? AND role = 'assistant' AND created_at >= ?`
  ).get(convId, since) || { cnt: 0 }).cnt;
}

function setSpendingCapNotified(convId) {
  db.prepare('UPDATE conversations SET spending_cap_notified_at = unixepoch() WHERE id = ?').run(convId);
}

// --- password reset ---

function createPasswordResetToken(userId, tokenHash, expiresAt) {
  db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ? AND used = 0').run(userId);
  db.prepare(
    'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)'
  ).run(userId, tokenHash, expiresAt);
}

function getPasswordResetToken(tokenHash) {
  return db.prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ?').get(tokenHash) || null;
}

function markPasswordResetTokenUsed(id) {
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE id = ?').run(id);
}

function changeUserPassword(userId, passwordHash) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
}

// --- businesses ---

function deserializeBusiness(row) {
  return {
    ...row,
    sales_examples: row.sales_examples ? JSON.parse(row.sales_examples) : null,
    survey_answers: row.survey_answers ? JSON.parse(row.survey_answers) : null,
    style_profile: row.style_profile ? JSON.parse(row.style_profile) : null,
    wa_access_token: ENC_KEY ? decrypt(row.wa_access_token) : row.wa_access_token,
  };
}

function saveWabaCredentials(businessId, { wabaId, phoneNumberId, accessToken = null, provider = 'meta' }) {
  // Only start the trial clock on first connection — don't reset if already connected
  const existing = db.prepare('SELECT trial_starts_at, phone_number_id FROM businesses WHERE id = ?').get(businessId);

  // Guard: never overwrite an already-connected number — use clearWabaCredentials first
  if (existing?.phone_number_id) {
    logError('saveWabaCredentials-blocked', {
      message: `biz ${businessId} already has phone_number_id=${existing.phone_number_id} — skipping overwrite with ${phoneNumberId}`,
      stack: '',
    });
    return;
  }

  const encToken = accessToken ? encrypt(accessToken) : null;
  if (existing && !existing.trial_starts_at) {
    db.prepare(`
      UPDATE businesses
      SET waba_id = ?, phone_number_id = ?, wa_access_token = ?, wa_provider = ?,
          trial_starts_at = datetime('now'),
          trial_ends_at   = datetime('now', '+14 days'),
          wa_connected_at = datetime('now')
      WHERE id = ?
    `).run(wabaId, phoneNumberId, encToken, provider, businessId);
  } else {
    db.prepare(`
      UPDATE businesses
      SET waba_id = ?, phone_number_id = ?, wa_access_token = ?, wa_provider = ?,
          wa_connected_at = datetime('now')
      WHERE id = ?
    `).run(wabaId, phoneNumberId, encToken, provider, businessId);
  }
}

function clearWabaCredentials(businessId) {
  const prev = db.prepare('SELECT phone_number_id, waba_id, wa_provider, wa_connected_at, kapso_customer_id, kapso_setup_link_id FROM businesses WHERE id = ?').get(businessId);
  db.prepare(`
    UPDATE businesses
    SET phone_number_id = NULL, waba_id = NULL, wa_access_token = NULL, wa_provider = 'meta',
        wa_connected_at = NULL,
        kapso_customer_id = NULL, kapso_setup_link_id = NULL,
        kapso_connect_started_at = NULL, kapso_incomplete_alerted_at = NULL
    WHERE id = ?
  `).run(businessId);
  return prev || null;
}

function setUserPhone(userId, phone) {
  db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone || null, userId);
}

function setStyleProfile(businessId, profile) {
  const row = db.prepare('SELECT style_profile FROM businesses WHERE id = ?').get(businessId);
  const existing = row?.style_profile ? JSON.parse(row.style_profile) : {};
  const merged = { ...existing, ...profile };
  db.prepare('UPDATE businesses SET style_profile = ? WHERE id = ?')
    .run(JSON.stringify(merged), businessId);
}

function setWebsiteSummary(businessId, summary) {
  db.prepare('UPDATE businesses SET website_summary = ? WHERE id = ?').run(summary, businessId);
}

function saveVoiceConsent(businessId, { voiceId, consentText, consentBy }) {
  db.prepare(`
    UPDATE businesses
    SET voice_id = ?, voice_consent_at = datetime('now'), consent_text = ?, consent_by = ?
    WHERE id = ?
  `).run(voiceId, consentText, consentBy, businessId);
}

function setVoiceStyle(businessId, { voice_speed, voice_tone, voice_pronunciations }) {
  db.prepare(`
    UPDATE businesses SET voice_speed = ?, voice_tone = ?, voice_pronunciations = ? WHERE id = ?
  `).run(voice_speed ?? null, voice_tone ?? null, voice_pronunciations ?? null, businessId);
}

// Admin only: point a business at a voice that already exists in the ElevenLabs account
// (e.g. Daxos's own number using the same clone as the videos). The consent record says so.
function setVoiceIdByAdmin(businessId, voiceId) {
  db.prepare(`
    UPDATE businesses
    SET voice_id = ?, voice_consent_at = datetime('now'), consent_text = ?, consent_by = 'admin'
    WHERE id = ?
  `).run(voiceId, 'Voz existente asignada por admin', businessId);
}

function setVoiceConfig(businessId, { voice_tts_model, voice_stability }) {
  db.prepare(`
    UPDATE businesses SET voice_tts_model = ?, voice_stability = ? WHERE id = ?
  `).run(voice_tts_model ?? null, voice_stability ?? null, businessId);
}

const stmtGetBusinessById = db.prepare('SELECT * FROM businesses WHERE id = ?');

function getBusinessById(id) {
  const row = stmtGetBusinessById.get(id);
  if (!row) return null;
  return deserializeBusiness(row);
}

function markConversationPaused(conversationId) {
  db.prepare('UPDATE conversations SET needs_attention = 1, paused_at = unixepoch() WHERE id = ?').run(conversationId);
}

function markConversationPausedByKeyword(conversationId) {
  db.prepare(`
    UPDATE conversations SET
      needs_attention = 1, paused_at = unixepoch(), paused_reason = 'keyword',
      pause_reply_count = 1, pause_last_reply_at = unixepoch()
    WHERE id = ?
  `).run(conversationId);
}

function recordKeywordPauseReply(conversationId) {
  db.prepare(`
    UPDATE conversations SET
      pause_reply_count = pause_reply_count + 1,
      pause_last_reply_at = unixepoch()
    WHERE id = ?
  `).run(conversationId);
}

function setPauseNotifiedAt(conversationId) {
  db.prepare('UPDATE conversations SET pause_notified_at = unixepoch() WHERE id = ?').run(conversationId);
}

function setPauseFollowupSent(conversationId) {
  db.prepare('UPDATE conversations SET pause_followup_sent = unixepoch() WHERE id = ?').run(conversationId);
}

function setPause24hSent(conversationId) {
  db.prepare('UPDATE conversations SET pause_24h_sent = unixepoch() WHERE id = ?').run(conversationId);
}

function markConversationResumed(conversationId) {
  db.prepare(`
    UPDATE conversations SET
      needs_attention = 0, paused_at = NULL, needs_human = 0, human_paused_at = NULL,
      paused_reason = NULL, owner_paused_at = NULL,
      pause_notified_at = NULL, pause_followup_sent = NULL, pause_24h_sent = NULL,
      pause_reply_count = 0, pause_last_reply_at = NULL
    WHERE id = ?
  `).run(conversationId);
}

function resetConversation(convId, businessId, userId) {
  const conv = db.prepare('SELECT id FROM conversations WHERE id = ? AND business_id = ?').get(convId, businessId);
  if (!conv) throw new Error(`reset_not_found:conv=${convId} biz=${businessId}`);
  db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
    try { db.prepare('DELETE FROM conversation_sent_images WHERE conversation_id = ?').run(convId); } catch (_) {}
    try { db.prepare('DELETE FROM conversation_sent_partner_cards WHERE conversation_id = ?').run(convId); } catch (_) {}
    db.prepare(`UPDATE conversations SET
      needs_attention = 0, needs_human = 0,
      paused_reason = NULL, paused_at = NULL, auto_resumed_at = NULL, owner_paused_at = NULL,
      human_paused_at = NULL, silent = 0,
      pause_reply_count = 0, pause_last_reply_at = NULL,
      pause_notified_at = NULL, pause_followup_sent = NULL, pause_24h_sent = NULL,
      spending_cap_notified_at = NULL, trial_ended_notified_at = NULL,
      booking_state = NULL, label = NULL
    WHERE id = ?`).run(convId);
    db.prepare('INSERT INTO error_log (context, message, stack) VALUES (?, ?, ?)').run(
      'conv-reset',
      `conv_id=${convId} business_id=${businessId} user_id=${userId}`,
      ''
    );
  })();
}

function setNeedsHuman(conversationId, val) {
  db.prepare('UPDATE conversations SET needs_human = ? WHERE id = ?').run(val ? 1 : 0, conversationId);
}

// Called when a human actively takes over from the panel — pauses bot, starts human-timeout clock.
// Clears paused_at so the 24h auto-resume job doesn't interfere.
function setHumanPaused(conversationId) {
  db.prepare('UPDATE conversations SET needs_attention = 1, paused_at = NULL, human_paused_at = unixepoch(), needs_human = 0 WHERE id = ?').run(conversationId);
}

// Called when the owner sends a message from the panel — silences the bot silently.
// Uses paused_reason='owner_reply' so:
//   • NO notification email is sent (the owner clearly knows — they just wrote)
//   • The 24h auto-resume job (autoResumeExpiredConversations) DOES pick this up
//     because paused_reason='owner_reply' is NOT in the excluded list ('trial')
//   • getKeywordPausedNeedingFollowup / getKeywordPausedNeeding24h only query
//     paused_reason='keyword', so the 30-min and 24-h reminder emails WILL NOT fire.
//   • human_paused_at is set so the human-timeout-resume job can still auto-resume it.
function setOwnerReplyPaused(conversationId) {
  db.prepare(`UPDATE conversations SET
    needs_attention = 1, paused_at = unixepoch(), human_paused_at = unixepoch(),
    paused_reason = 'owner_reply', needs_human = 0
  WHERE id = ?`).run(conversationId);
}

// Resumes a human-paused conversation (timeout or business-hours triggered).
function clearHumanPause(conversationId) {
  db.prepare('UPDATE conversations SET needs_attention = 0, paused_at = NULL, human_paused_at = NULL, needs_human = 0, auto_resumed_at = unixepoch() WHERE id = ?').run(conversationId);
}

// Owner wrote from the WhatsApp app (coexistence echo). Pause the bot and (re)start
// the owner-silence clock. Each new owner message resets owner_paused_at. Uses its own
// paused_reason/column so neither the human-resume nor the generic auto-resume job touches it.
function setOwnerPaused(conversationId) {
  db.prepare(`
    UPDATE conversations SET
      needs_attention = 1, paused_reason = 'owner', owner_paused_at = unixepoch(),
      paused_at = NULL, human_paused_at = NULL, needs_human = 0
    WHERE id = ?
  `).run(conversationId);
}

// Auto-resume owner-paused chats after the per-business silence window (default 24h).
// nowSec is injectable so the scheduled job and tests can drive the clock.
function autoResumeOwnerPaused(nowSec = Math.floor(Date.now() / 1000)) {
  const info = db.prepare(`
    UPDATE conversations SET needs_attention = 0, paused_reason = NULL, owner_paused_at = NULL, auto_resumed_at = unixepoch()
    WHERE needs_attention = 1 AND paused_reason = 'owner' AND owner_paused_at IS NOT NULL
      AND (? - owner_paused_at) >= COALESCE(
        (SELECT b.owner_pause_hours FROM businesses b WHERE b.id = conversations.business_id), 24
      ) * 3600
  `).run(nowSec);
  return info.changes;
}

function getConversationsNeedingHumanResume() {
  return db.prepare(`
    SELECT c.id, c.human_paused_at, b.human_resume_timeout, b.business_hours_start, b.business_hours_end, b.business_hours
    FROM conversations c
    JOIN businesses b ON b.id = c.business_id
    WHERE c.needs_attention = 1 AND c.human_paused_at IS NOT NULL
  `).all();
}

function getKeywordPausedNeedingFollowup() {
  const cutoff = Math.floor(Date.now() / 1000) - 30 * 60;
  return db.prepare(`
    SELECT c.id, c.pause_notified_at, c.customer_id,
           b.name AS business_name, u.email AS owner_email
    FROM conversations c
    JOIN businesses b ON b.id = c.business_id
    JOIN users u ON u.business_id = b.id
    WHERE c.needs_attention = 1
      AND c.paused_reason = 'keyword'
      AND c.pause_notified_at IS NOT NULL
      AND c.pause_followup_sent IS NULL
      AND c.pause_notified_at <= ?
  `).all(cutoff);
}

function getKeywordPausedNeeding24h() {
  const cutoff = Math.floor(Date.now() / 1000) - 24 * 60 * 60;
  return db.prepare(`
    SELECT c.id, c.pause_notified_at, c.customer_id,
           b.name AS business_name, u.email AS owner_email
    FROM conversations c
    JOIN businesses b ON b.id = c.business_id
    JOIN users u ON u.business_id = b.id
    WHERE c.needs_attention = 1
      AND c.paused_reason = 'keyword'
      AND c.pause_notified_at IS NOT NULL
      AND c.pause_24h_sent IS NULL
      AND c.pause_notified_at <= ?
  `).all(cutoff);
}

function autoResumeExpiredConversations() {
  const cutoff = Math.floor(Date.now() / 1000) - 12 * 60 * 60;
  const result = db.prepare(
    "UPDATE conversations SET needs_attention = 0, paused_at = NULL, paused_reason = NULL, auto_resumed_at = unixepoch() WHERE needs_attention = 1 AND paused_at IS NOT NULL AND paused_at < ? AND (paused_reason IS NULL OR paused_reason NOT IN ('trial'))"
  ).run(cutoff);
  return result.changes;
}

function upsertBusiness({ id, name, whatsapp_number = null, sales_examples = null, survey_answers = null, business_context = null, website_url = null, response_mode = 'texto', pause_keywords = null, pause_reply_text = null, response_delay = 5, pricing_info = null, urgent_keywords = null, urgent_alert_enabled = 0, business_hours = null, after_hours_instructions = null, urgent_phone = null, owner_rules = null }) {
  const serialized = {
    name,
    whatsapp_number: whatsapp_number || null,
    sales_examples: sales_examples != null ? JSON.stringify(sales_examples) : null,
    survey_answers: survey_answers != null ? JSON.stringify(survey_answers) : null,
    business_context: business_context || null,
    website_url: website_url || null,
    response_mode,
    pause_keywords: pause_keywords || null,
    pause_reply_text: pause_reply_text || null,
    response_delay: Number(response_delay) || 5,
    pricing_info: pricing_info || null,
    urgent_keywords: urgent_keywords || null,
    urgent_alert_enabled: urgent_alert_enabled ? 1 : 0,
    business_hours: business_hours || null,
    after_hours_instructions: after_hours_instructions || null,
    urgent_phone: urgent_phone || null,
    owner_rules: owner_rules || null,
  };

  if (id) {
    db.prepare(`
      UPDATE businesses SET name=@name, whatsapp_number=@whatsapp_number,
        sales_examples=@sales_examples, survey_answers=@survey_answers,
        business_context=@business_context, website_url=@website_url,
        response_mode=@response_mode, pause_keywords=@pause_keywords,
        pause_reply_text=@pause_reply_text,
        response_delay=@response_delay, pricing_info=@pricing_info,
        urgent_keywords=@urgent_keywords, urgent_alert_enabled=@urgent_alert_enabled,
        business_hours=@business_hours, after_hours_instructions=@after_hours_instructions,
        urgent_phone=@urgent_phone, owner_rules=@owner_rules
      WHERE id=@id
    `).run({ ...serialized, id });
    return getBusinessById(id);
  }

  if (whatsapp_number) {
    db.prepare(`
      INSERT INTO businesses (name, whatsapp_number, sales_examples, survey_answers, business_context, website_url, response_mode, response_delay, pricing_info, config_chat_enabled)
      VALUES (@name, @whatsapp_number, @sales_examples, @survey_answers, @business_context, @website_url, @response_mode, @response_delay, @pricing_info, 1)
      ON CONFLICT(whatsapp_number) DO UPDATE SET
        name=excluded.name, sales_examples=excluded.sales_examples,
        survey_answers=excluded.survey_answers, business_context=excluded.business_context,
        website_url=excluded.website_url, response_mode=excluded.response_mode,
        response_delay=excluded.response_delay, pricing_info=excluded.pricing_info
    `).run(serialized);
    // Look the row up by its unique number. lastInsertRowid is NOT reliable here: when the
    // statement takes the UPDATE branch it still holds the rowid of whatever was inserted
    // last on this connection (a log line, a migration row…), i.e. another table's id.
    const rowId = db.prepare('SELECT id FROM businesses WHERE whatsapp_number = ?').get(whatsapp_number).id;
    return getBusinessById(rowId);
  }

  const result = db.prepare(`
    INSERT INTO businesses (name, sales_examples, survey_answers, business_context, website_url, response_mode, pause_keywords, pause_reply_text, response_delay, pricing_info, urgent_keywords, urgent_alert_enabled, business_hours, after_hours_instructions, urgent_phone, owner_rules, config_chat_enabled)
    VALUES (@name, @sales_examples, @survey_answers, @business_context, @website_url, @response_mode, @pause_keywords, @pause_reply_text, @response_delay, @pricing_info, @urgent_keywords, @urgent_alert_enabled, @business_hours, @after_hours_instructions, @urgent_phone, @owner_rules, 1)
  `).run(serialized);
  ensureDefaultTags(result.lastInsertRowid);
  return getBusinessById(result.lastInsertRowid);
}

const stmtGetBusinessByPhone = db.prepare('SELECT * FROM businesses WHERE whatsapp_number = ?');
const stmtGetBusinessByPhoneNumberId = db.prepare('SELECT * FROM businesses WHERE phone_number_id = ?');

function getBusinessByWhatsappNumber(number) {
  const row = stmtGetBusinessByPhone.get(String(number));
  if (!row) return null;
  return deserializeBusiness(row);
}

function getBusinessByPhoneNumberId(phoneNumberId) {
  const row = stmtGetBusinessByPhoneNumberId.get(String(phoneNumberId));
  if (!row) return null;
  return deserializeBusiness(row);
}

const stmtGetBusinessByWabaId = db.prepare('SELECT * FROM businesses WHERE waba_id = ? LIMIT 1');
function getBusinessByWabaId(wabaId) {
  const row = stmtGetBusinessByWabaId.get(String(wabaId));
  if (!row) return null;
  return deserializeBusiness(row);
}

// ── Instagram (mensajes directos) ───────────────────────────────────────────
// El token nunca viaja dentro del objeto negocio: se lee con getInstagramToken.

// Negocio dueño de una cuenta de Instagram. Los webhooks traen el id de la cuenta
// profesional; el login puede devolver otro id, así que se busca por los dos.
function getBusinessByIgUserId(igId) {
  if (!igId) return null;
  const row = db.prepare('SELECT * FROM businesses WHERE ig_user_id = ? OR ig_app_user_id = ? LIMIT 1').get(String(igId), String(igId));
  return row ? deserializeBusiness(row) : null;
}

function getInstagramToken(businessId) {
  const row = db.prepare('SELECT ig_access_token FROM businesses WHERE id = ?').get(businessId);
  if (!row || !row.ig_access_token) return null;
  return ENC_KEY ? decrypt(row.ig_access_token) : row.ig_access_token;
}

// Guarda la conexión. Si el negocio todavía no empezó la prueba gratis (nunca conectó
// WhatsApp), la prueba empieza ahora, igual que al conectar WhatsApp.
function saveInstagramConnection(businessId, { igUserId, appUserId = null, username = null, token, expiresAt = null }) {
  const enc = token ? (ENC_KEY ? encrypt(token) : token) : null;
  const nowIso = new Date().toISOString();
  db.prepare(`
    UPDATE businesses SET
      ig_user_id = ?, ig_app_user_id = ?, ig_username = ?, ig_access_token = ?,
      ig_token_expires_at = ?, ig_token_refreshed_at = ?, ig_token_status = 'ok', ig_connected_at = ?,
      trial_starts_at = COALESCE(trial_starts_at, datetime('now')),
      trial_ends_at   = CASE WHEN trial_starts_at IS NULL THEN datetime('now', '+14 days') ELSE trial_ends_at END
    WHERE id = ?
  `).run(String(igUserId), appUserId ? String(appUserId) : null, username, enc, expiresAt, nowIso, nowIso, businessId);
}

function updateInstagramToken(businessId, token, expiresAt) {
  const enc = ENC_KEY ? encrypt(token) : token;
  db.prepare("UPDATE businesses SET ig_access_token = ?, ig_token_expires_at = ?, ig_token_refreshed_at = ?, ig_token_status = 'ok' WHERE id = ?")
    .run(enc, expiresAt, new Date().toISOString(), businessId);
}

function setInstagramTokenStatus(businessId, status) {
  db.prepare('UPDATE businesses SET ig_token_status = ? WHERE id = ?').run(status, businessId);
}

// Desconectar: se borra el token y la cuenta; las conversaciones quedan.
function clearInstagramConnection(businessId) {
  db.prepare(`
    UPDATE businesses SET ig_user_id = NULL, ig_app_user_id = NULL, ig_username = NULL, ig_access_token = NULL,
      ig_token_expires_at = NULL, ig_token_refreshed_at = NULL, ig_token_status = NULL, ig_connected_at = NULL
    WHERE id = ?
  `).run(businessId);
}

function setInstagramEnabled(businessId, enabled) {
  db.prepare('UPDATE businesses SET ig_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

// Devuelve true solo la primera vez que el negocio lo pide (para avisar al administrador una vez).
function markInstagramRequested(businessId) {
  return db.prepare('UPDATE businesses SET ig_requested_at = ? WHERE id = ? AND ig_requested_at IS NULL')
    .run(new Date().toISOString(), businessId).changes > 0;
}

// Para el panel de administración: negocios que pidieron, tienen habilitado o conectaron Instagram.
function getInstagramAdminList() {
  return db.prepare(`
    SELECT b.id, b.name, b.ig_enabled, b.ig_username, b.ig_connected_at, b.ig_requested_at, b.ig_token_status,
           b.ig_token_expires_at, (b.ig_access_token IS NOT NULL) AS ig_connected, u.email AS owner_email
    FROM businesses b LEFT JOIN users u ON u.business_id = b.id
    WHERE b.ig_enabled = 1 OR b.ig_requested_at IS NOT NULL OR b.ig_access_token IS NOT NULL
    ORDER BY COALESCE(b.ig_requested_at, b.ig_connected_at) DESC
  `).all();
}

// Negocios con Instagram conectado y token vigente (para renovar el token antes de que venza).
function getInstagramConnectedBusinesses() {
  return db.prepare("SELECT id, ig_user_id, ig_token_expires_at, ig_token_refreshed_at, ig_token_status FROM businesses WHERE ig_access_token IS NOT NULL").all();
}

function getBusinessByUserId(userId) {
  const row = db.prepare(`
    SELECT b.* FROM businesses b
    INNER JOIN users u ON u.business_id = b.id
    WHERE u.id = ?
  `).get(userId);
  if (!row) return null;
  return deserializeBusiness(row);
}

function setUserBusiness(userId, businessId) {
  db.prepare('UPDATE users SET business_id = ? WHERE id = ?').run(businessId, userId);
}

// A user who just registered has no business row until the first "Guardar todo". The
// configurador needs one (it's the flag holder and the draft owner), so it creates an
// empty one on first open: blank name (the owner fills it in chat or in the form),
// default plan, configurador on. Idempotent: returns the existing business if linked.
const _ensureBusinessForUserTxn = db.transaction((userId) => {
  const user = db.prepare('SELECT id, business_id FROM users WHERE id = ?').get(userId);
  if (!user) return null;
  if (user.business_id) return user.business_id;
  const businessId = db.prepare("INSERT INTO businesses (name, config_chat_enabled) VALUES ('', 1)").run().lastInsertRowid;
  ensureDefaultTags(businessId);
  db.prepare('UPDATE users SET business_id = ? WHERE id = ?').run(businessId, userId);
  return businessId;
});
function ensureBusinessForUser(userId) {
  return _ensureBusinessForUserTxn(userId);
}

function getUserByBusinessId(businessId) {
  return db.prepare('SELECT * FROM users WHERE business_id = ?').get(businessId) || null;
}

// --- partner CRM ---

function getBusinessByCrmUserId(crmUserId) {
  const row = db.prepare('SELECT * FROM businesses WHERE crm_user_id = ?').get(String(crmUserId));
  if (!row) return null;
  return deserializeBusiness(row);
}

// Creates a brand-new crm-plan business + its owner user, atomically, and links them.
// Only ever called when neither crm_user_id nor the email already exist (caller enforces that).
// plan='crm', subscription_status='active' → never caught by the trial gate or MP billing.
const _createCrmBusinessTxn = db.transaction(({ crmUserId, name, email, passwordHash, convCap, spendCap, audioEnabled }) => {
  const bizInfo = db.prepare(`
    INSERT INTO businesses (name, plan, subscription_status, crm_user_id, crm_conv_cap, crm_spend_cap_usd, audio_enabled, config_chat_enabled)
    VALUES (?, 'crm', 'active', ?, ?, ?, ?, 1)
  `).run(
    name,
    String(crmUserId),
    convCap != null ? convCap : null,
    spendCap != null ? spendCap : null,
    audioEnabled ? 1 : 0,
  );
  const businessId = bizInfo.lastInsertRowid;
  ensureDefaultTags(businessId);
  const userInfo = db.prepare('INSERT INTO users (email, password_hash, business_id) VALUES (?, ?, ?)')
    .run(email, passwordHash, businessId);
  return { businessId, userId: userInfo.lastInsertRowid };
});

function createCrmBusiness({ crmUserId, name, email, passwordHash, convCap = null, spendCap = null, audioEnabled = false }) {
  const { businessId } = _createCrmBusinessTxn({ crmUserId, name, email, passwordHash, convCap, spendCap, audioEnabled });
  return getBusinessById(businessId);
}

function createPartnerLoginToken(userId, tokenHash, expiresAtEpoch, mode = 'enter', theme = null) {
  // One pending link per user at a time — issuing a new one invalidates older unused links.
  db.prepare('DELETE FROM partner_login_tokens WHERE user_id = ? AND used = 0').run(userId);
  db.prepare('INSERT INTO partner_login_tokens (user_id, token_hash, expires_at, mode, theme) VALUES (?, ?, ?, ?, ?)')
    .run(userId, tokenHash, expiresAtEpoch, mode, theme ? JSON.stringify(theme) : null);
}

function getPartnerLoginToken(tokenHash) {
  return db.prepare('SELECT * FROM partner_login_tokens WHERE token_hash = ?').get(tokenHash) || null;
}

function markPartnerLoginTokenUsed(id) {
  db.prepare('UPDATE partner_login_tokens SET used = 1 WHERE id = ?').run(id);
}

// --- embed sessions (token-based, no third-party cookies) ---

function createEmbedSession(userId, tokenHash, theme, expiresAtEpoch) {
  db.prepare('INSERT INTO embed_sessions (user_id, token_hash, theme, expires_at) VALUES (?, ?, ?, ?)')
    .run(userId, tokenHash, theme ? JSON.stringify(theme) : null, expiresAtEpoch);
}

function getEmbedSession(tokenHash) {
  return db.prepare('SELECT * FROM embed_sessions WHERE token_hash = ?').get(tokenHash) || null;
}

function purgeExpiredEmbedSessions() {
  return db.prepare('DELETE FROM embed_sessions WHERE expires_at < ?').run(Math.floor(Date.now() / 1000)).changes;
}

// Distinct conversations that received a customer message since the start of the current
// calendar month (UTC). Mirrors getTrialConversationCount but anchored to the month.
function getMonthlyConvCount(businessId) {
  return db.prepare(`
    SELECT COUNT(DISTINCT m.conversation_id) as n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user'
      AND m.created_at >= strftime('%Y-%m-01 00:00:00', 'now') AND c.silent = 0
  `).get(businessId).n;
}

// Raw token/char sums for the current calendar month (UTC). Cost is computed by the
// caller using the same Anthropic/ElevenLabs prices as /admin/api/costos.
function getMonthlyUsage(businessId) {
  return db.prepare(`
    SELECT
      COALESCE(SUM(input_tokens), 0)          AS input_tokens,
      COALESCE(SUM(output_tokens), 0)         AS output_tokens,
      COALESCE(SUM(cache_read_tokens), 0)     AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0)    AS cache_write_tokens,
      COALESCE(SUM(cache_write_5m_tokens), 0) AS cache_write_5m_tokens,
      COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
      COALESCE(SUM(tts_chars), 0)             AS tts_chars
    FROM claude_usage
    WHERE business_id = ? AND created_at >= strftime('%Y-%m-01 00:00:00', 'now')
  `).get(businessId);
}

function setCrmCapOwnerNotified(businessId, dayStr) {
  db.prepare('UPDATE businesses SET crm_cap_owner_notified_at = ? WHERE id = ?').run(dayStr, businessId);
}

// Records that the owner was told the monthly audio cap was reached (stores 'YYYY-MM').
function setAudioCapNotifiedMonth(businessId, monthStr) {
  db.prepare('UPDATE businesses SET audio_cap_notified_month = ? WHERE id = ?').run(monthStr, businessId);
}

// Per-CRM-account usage for a calendar month ('YYYY-MM', UTC). One row per business that
// has a crm_user_id. Cost is computed by the caller from these raw sums. conversations =
// distinct conversations that got a customer message that month (same count as the cap gate).
function getPartnerUsageByMonth(monthStr) {
  const businesses = db.prepare('SELECT id, crm_user_id FROM businesses WHERE crm_user_id IS NOT NULL ORDER BY id').all();
  const usageStmt = db.prepare(`
    SELECT
      COUNT(*)                                            AS replies,
      COALESCE(SUM(input_tokens), 0)                      AS input_tokens,
      COALESCE(SUM(output_tokens), 0)                     AS output_tokens,
      COALESCE(SUM(cache_read_tokens), 0)                 AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0)                AS cache_write_tokens,
      COALESCE(SUM(cache_write_5m_tokens), 0)             AS cache_write_5m_tokens,
      COALESCE(SUM(cache_write_1h_tokens), 0)             AS cache_write_1h_tokens,
      COALESCE(SUM(tts_chars), 0)                         AS tts_chars,
      SUM(CASE WHEN tts_chars IS NOT NULL THEN 1 ELSE 0 END) AS audio_replies
    FROM claude_usage
    WHERE business_id = ? AND strftime('%Y-%m', created_at) = ?
  `);
  const convStmt = db.prepare(`
    SELECT COUNT(DISTINCT m.conversation_id) AS n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user'
      AND strftime('%Y-%m', m.created_at) = ? AND c.silent = 0
  `);
  return businesses.map((b) => {
    const u = usageStmt.get(b.id, monthStr);
    const conv = convStmt.get(b.id, monthStr);
    return { crm_user_id: b.crm_user_id, conversations: conv.n, ...u };
  });
}

// Set the monthly caps for a crm business (CRM pushes these on subscribe / plan change).
function setCrmQuota(businessId, convCap, spendCapUsd) {
  db.prepare('UPDATE businesses SET crm_conv_cap = ?, crm_spend_cap_usd = ? WHERE id = ?')
    .run(convCap, spendCapUsd, businessId);
}

// --- conversations ---

const stmtGetConversationsByBusiness = db.prepare(`
  SELECT c.*,
    (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id) AS last_msg_at,
    (SELECT m.content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
  FROM conversations c
  WHERE c.business_id = ? AND c.deleted_at IS NULL
  ORDER BY last_msg_at DESC, c.created_at DESC
`);
const stmtGetTagsForConversation = db.prepare(`
  SELECT t.id, t.name, t.color FROM tags t
  JOIN conversation_tags ct ON ct.tag_id = t.id
  WHERE ct.conversation_id = ?
`);

function getConversationsByBusinessId(businessId) {
  const convs = stmtGetConversationsByBusiness.all(businessId);
  if (convs.length === 0) return [];
  const placeholders = convs.map(() => '?').join(',');
  const allTags = db.prepare(
    `SELECT ct.conversation_id, t.id, t.name, t.color
     FROM conversation_tags ct JOIN tags t ON t.id = ct.tag_id
     WHERE ct.conversation_id IN (${placeholders})`
  ).all(...convs.map(c => c.id));
  const byConv = new Map();
  for (const r of allTags) {
    if (!byConv.has(r.conversation_id)) byConv.set(r.conversation_id, []);
    byConv.get(r.conversation_id).push({ id: r.id, name: r.name, color: r.color });
  }
  return convs.map(c => ({ ...c, tags: byConv.get(c.id) || [] }));
}

function getTagsByBusiness(businessId) {
  return db.prepare('SELECT * FROM tags WHERE business_id = ? ORDER BY is_default DESC, id ASC').all(businessId);
}

function createTag(businessId, name, color) {
  const result = db.prepare(
    'INSERT INTO tags (business_id, name, color, is_default) VALUES (?, ?, ?, 0)'
  ).run(businessId, name, color);
  return { id: result.lastInsertRowid, business_id: businessId, name, color, is_default: 0 };
}

function deleteTag(businessId, tagId) {
  const tag = db.prepare('SELECT * FROM tags WHERE id = ? AND business_id = ?').get(tagId, businessId);
  if (!tag) return false;
  if (tag.is_default) return 'default';
  db.prepare('DELETE FROM tags WHERE id = ?').run(tagId);
  return true;
}

function setConversationTags(conversationId, tagIds) {
  db.prepare('DELETE FROM conversation_tags WHERE conversation_id = ?').run(conversationId);
  const ins = db.prepare('INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)');
  for (const tid of tagIds) ins.run(conversationId, tid);
}

function getConversationTags(conversationId) {
  return stmtGetTagsForConversation.all(conversationId);
}

const stmtGetConversationById = db.prepare('SELECT * FROM conversations WHERE id = ?');

function getConversationById(id) {
  return stmtGetConversationById.get(id) || null;
}

const stmtGetConversation = db.prepare(`
  SELECT * FROM conversations WHERE business_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 1
`);
const stmtCreateConversation = db.prepare(`
  INSERT INTO conversations (business_id, customer_id) VALUES (?, ?)
`);

function getOrCreateConversation(business_id, customer_id) {
  let row = stmtGetConversation.get(business_id, customer_id);
  if (row) {
    // A new message resurrects a panel-deleted chat (same row keeps counters intact).
    if (row.deleted_at != null) {
      db.prepare('UPDATE conversations SET deleted_at = NULL WHERE id = ?').run(row.id);
      row = { ...row, deleted_at: null };
    }
    return row;
  }
  const result = stmtCreateConversation.run(business_id, customer_id);
  return { id: result.lastInsertRowid, business_id, customer_id };
}

// Panel-only soft delete. Keeps messages so billing/trial/spend-cap counters never drop.
function softDeleteConversation(convId, businessId) {
  const info = db.prepare('UPDATE conversations SET deleted_at = unixepoch() WHERE id = ? AND business_id = ? AND deleted_at IS NULL').run(convId, businessId);
  return info.changes > 0;
}

function getConversationCountByBusinessId(businessId) {
  return db.prepare('SELECT COUNT(*) as count FROM conversations WHERE business_id = ?').get(businessId).count;
}

const stmtLastCustomerMsg = db.prepare(`
  SELECT c.customer_id, m.content, m.created_at as msg_at
  FROM messages m
  JOIN conversations c ON c.id = m.conversation_id
  WHERE c.business_id = ? AND m.role = 'user'
  ORDER BY m.created_at DESC
  LIMIT 1
`);

function getLastCustomerMessage(businessId) {
  return stmtLastCustomerMsg.get(businessId) || null;
}

// --- messages ---

const stmtAddMessage = db.prepare(`
  INSERT INTO messages (conversation_id, role, content, silent) VALUES (?, ?, ?, ?)
`);

function addMessage(conversation_id, role, content, silent = 0) {
  const result = stmtAddMessage.run(conversation_id, role, content, silent ? 1 : 0);
  return result.lastInsertRowid;
}

const stmtLastUserMsgAt = db.prepare(
  `SELECT created_at FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1`
);
function getLastUserMessageAt(conversationId) {
  return stmtLastUserMsgAt.get(conversationId)?.created_at ?? null;
}

const stmtGetHistory = db.prepare(`
  SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?
`);
const stmtGetHistoryExcludeSilent = db.prepare(`
  SELECT * FROM messages WHERE conversation_id = ? AND silent = 0 ORDER BY created_at ASC LIMIT ?
`);

// Panel / embed thread: the LATEST `limit` messages, oldest first (getConversationHistory
// returns the first N, which hides the newest messages of a long chat).
function getConversationMessagesForPanel(conversationId, limit = 500) {
  return db.prepare(
    `SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)
     ORDER BY created_at ASC, id ASC`
  ).all(conversationId, limit);
}

function setMessageMedia(messageId, { kind, mime, name, path: filePath }) {
  db.prepare('UPDATE messages SET media_kind = ?, media_mime = ?, media_name = ?, media_path = ? WHERE id = ?')
    .run(kind, mime || null, name || null, filePath, messageId);
}

function getMessageMedia(messageId) {
  return db.prepare('SELECT id, conversation_id, media_kind, media_mime, media_name, media_path FROM messages WHERE id = ?').get(messageId);
}

// Last message the client sent to this business from this number (any conversation).
// Phones are compared by digits, so "598 99…" and "59899…" match.
function getLastUserMessageAtForPhone(businessId, phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return null;
  const row = db.prepare(`SELECT MAX(m.created_at) AS at FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND REPLACE(REPLACE(REPLACE(c.customer_id, '+', ''), ' ', ''), '-', '') = ?`).get(businessId, digits);
  return row ? row.at : null;
}

function setAppointmentNoticeText(id, text) {
  db.prepare("UPDATE agenda_appointments SET client_notice_text = ?, updated_at = datetime('now') WHERE id = ?").run(text, id);
}

function setConversationContactName(businessId, customerId, name) {
  const clean = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  if (!clean) return;
  db.prepare('UPDATE conversations SET contact_name = ? WHERE business_id = ? AND customer_id = ? AND deleted_at IS NULL AND (contact_name IS NULL OR contact_name != ?)')
    .run(clean, businessId, customerId, clean);
}

// Chat deleted / reset from the panel: its files go too. Clears the references and
// returns the paths to unlink (the message text stays, counters never drop).
function takeConversationMedia(conversationId) {
  const rows = db.prepare('SELECT id, media_path FROM messages WHERE conversation_id = ? AND media_path IS NOT NULL').all(conversationId);
  if (rows.length) db.prepare('UPDATE messages SET media_path = NULL WHERE conversation_id = ? AND media_path IS NOT NULL').run(conversationId);
  return rows.map(r => r.media_path);
}

// Media files older than `days` are deleted from disk; the row keeps the text ("[imagen]")
// and loses the file reference. Returns the paths to unlink.
function takeExpiredMessageMedia(days = 90) {
  const rows = db.prepare(
    `SELECT id, media_path FROM messages WHERE media_path IS NOT NULL AND created_at < datetime('now', ?)`
  ).all(`-${days} days`);
  if (rows.length) {
    const clear = db.prepare('UPDATE messages SET media_path = NULL WHERE id = ?');
    db.transaction(() => { for (const r of rows) clear.run(r.id); })();
  }
  return rows.map(r => r.media_path);
}

// The LATEST `limit` messages, oldest first — what the model needs to answer the last message.
const stmtGetRecentHistory = db.prepare(`
  SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)
  ORDER BY created_at ASC, id ASC
`);
function getRecentConversationHistory(conversation_id, limit = 60) {
  return stmtGetRecentHistory.all(conversation_id, limit);
}

function getConversationHistory(conversation_id, limit = 50, { excludeSilent = false } = {}) {
  if (excludeSilent) return stmtGetHistoryExcludeSilent.all(conversation_id, limit);
  return stmtGetHistory.all(conversation_id, limit);
}

// Assistant (outgoing) message texts for a conversation over the last N days.
// Used by the per-customer price cap to count distinct prices already quoted.
function getAssistantMessagesSince(conversationId, days = 30) {
  return db.prepare(
    `SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant' AND created_at >= datetime('now', ?) ORDER BY created_at ASC`
  ).all(conversationId, `-${days} days`).map(r => r.content);
}

// Admin-only: set the per-customer price cap (NULL clears it → no cap).
function setMaxPricesPerClient(businessId, val) {
  db.prepare('UPDATE businesses SET max_prices_per_client = ? WHERE id = ?').run(val == null ? null : Math.max(0, parseInt(val, 10) || 0), businessId);
}

// Persist the owner_rules contradiction warning (NULL = no conflict).
// Admin: reglas del asistente y tratamientos que agenda el equipo.
function setBusinessOwnerRules(businessId, rules) {
  db.prepare("UPDATE businesses SET owner_rules = ? WHERE id = ?").run(rules || null, businessId);
}
function setAgendaTeamOnly(businessId, words) {
  db.prepare('UPDATE businesses SET agenda_team_only = ? WHERE id = ?').run(words || null, businessId);
}
function setBusinessSpecialDays(businessId, json) {
  db.prepare('UPDATE businesses SET special_days = ? WHERE id = ?').run(json || null, businessId);
}

// Admin: horario de todas las semanas (JSON ya validado por quien llama).
function setBusinessHours(businessId, json) {
  db.prepare('UPDATE businesses SET business_hours = ? WHERE id = ?').run(json || null, businessId);
}

// Admin: corrige un pedazo de un texto del negocio (por ejemplo un horario escrito a mano en la
// descripción). Busca en los textos que lee el asistente; el pedazo tiene que aparecer UNA sola
// vez en total, así no se cambia algo sin querer. dry: no guarda, solo dice qué pasaría.
const ADMIN_TEXT_FIELDS = ['business_context', 'after_hours_instructions', 'pricing_info'];
function adminReplaceBusinessText(businessId, find, replace, { dry = false } = {}) {
  const row = db.prepare(`SELECT ${ADMIN_TEXT_FIELDS.join(', ')} FROM businesses WHERE id = ?`).get(businessId);
  if (!row) return { ok: false, why: 'no_business' };
  const hits = ADMIN_TEXT_FIELDS.map((f) => ({ field: f, text: typeof row[f] === 'string' ? row[f] : '' }))
    .map((x) => ({ ...x, count: x.text.split(find).length - 1 })).filter((x) => x.count > 0);
  const total = hits.reduce((n, x) => n + x.count, 0);
  if (total === 0) return { ok: false, why: 'not_found' };
  if (total > 1) return { ok: false, why: 'many', count: total };
  const { field, text } = hits[0];
  const at = text.indexOf(find);
  const next = text.slice(0, at) + replace + text.slice(at + find.length);
  const around = (t, i, len) => t.slice(Math.max(0, i - 40), i + len + 40).replace(/\s+/g, ' ').trim();
  if (!dry) db.prepare(`UPDATE businesses SET ${field} = ? WHERE id = ?`).run(next, businessId);
  return { ok: true, field, before: around(text, at, find.length), after: around(next, at, replace.length), length: next.length };
}

// Admin: mensajes recientes de un negocio que contienen un texto, y los últimos mensajes de una
// conversación. Para revisar qué contestó el asistente y a qué.
function adminFindMessages(businessId, text, sinceIso, limit = 20) {
  const like = `%${String(text).replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  return db.prepare(`
    SELECT m.id, m.conversation_id, m.role, m.created_at, substr(m.content, 1, 300) AS content
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.created_at >= ? AND m.content LIKE ? ESCAPE '\\'
    ORDER BY m.id DESC LIMIT ?
  `).all(businessId, sinceIso, like, limit);
}
function adminConversationTail(conversationId, limit = 40) {
  const conv = db.prepare('SELECT id, business_id FROM conversations WHERE id = ?').get(conversationId);
  if (!conv) return null;
  const messages = db.prepare(`
    SELECT * FROM (SELECT id, role, created_at, substr(content, 1, 900) AS content FROM messages
                   WHERE conversation_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC
  `).all(conversationId, limit);
  return { id: conv.id, business_id: conv.business_id, messages };
}

function setOwnerRulesWarning(businessId, warning) {
  db.prepare('UPDATE businesses SET owner_rules_warning = ? WHERE id = ?').run(warning || null, businessId);
}

// Per-business owner-silence window before auto-resume (NULL = default 24h).
function setOwnerPauseHours(businessId, hours) {
  const v = hours == null || hours === '' ? null : Math.max(1, Math.min(168, parseInt(hours, 10) || 24));
  db.prepare('UPDATE businesses SET owner_pause_hours = ? WHERE id = ?').run(v, businessId);
}

function setConversationLabel(conversationId, label) {
  db.prepare('UPDATE conversations SET label = ? WHERE id = ?').run(label || null, conversationId);
}

function setBusinessDocument(businessId, documentPath, documentName) {
  db.prepare('UPDATE businesses SET document_path = ?, document_name = ? WHERE id = ?')
    .run(documentPath, documentName, businessId);
}

function clearBusinessDocument(businessId) {
  db.prepare('UPDATE businesses SET document_path = NULL, document_name = NULL WHERE id = ?')
    .run(businessId);
}

function getDailyConversationStats(businessId) {
  const rows = db.prepare(`
    SELECT date(created_at) as day, COUNT(*) as count
    FROM conversations
    WHERE business_id = ?
      AND created_at >= date('now', '-6 days')
    GROUP BY date(created_at)
    ORDER BY day ASC
  `).all(businessId);

  const map = {};
  rows.forEach(r => { map[r.day] = r.count; });

  const result = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - i);
    const day = d.toISOString().slice(0, 10);
    result.push({ day, count: map[day] || 0 });
  }
  return result;
}

function getTodayStats(businessId) {
  const messages24h = db.prepare(`
    SELECT COUNT(*) as count FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.created_at >= datetime('now', '-1 day')
  `).get(businessId).count;

  const uniqueClientsToday = db.prepare(`
    SELECT COUNT(DISTINCT c.customer_id) as count FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND date(m.created_at, '-3 hours') = date('now', '-3 hours')
  `).get(businessId).count;

  const pausedToday = db.prepare(`
    SELECT COUNT(*) as count FROM conversations c
    WHERE c.business_id = ? AND c.needs_attention = 1
    AND EXISTS (
      SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND date(m.created_at, '-3 hours') = date('now', '-3 hours')
    )
  `).get(businessId).count;

  const resolvedToday = db.prepare(`
    SELECT COUNT(*) as count FROM conversations c
    WHERE c.business_id = ? AND c.needs_attention = 0
    AND EXISTS (
      SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND date(m.created_at, '-3 hours') = date('now', '-3 hours')
    )
  `).get(businessId).count;

  return { messages24h, uniqueClientsToday, pausedToday, resolvedToday };
}

function getDailyMessageStats(businessId) {
  const rows = db.prepare(`
    SELECT date(m.created_at, '-3 hours') as day, COUNT(*) as count
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.created_at >= date('now', '-3 hours', '-6 days')
    GROUP BY date(m.created_at, '-3 hours')
    ORDER BY day ASC
  `).all(businessId);

  const map = {};
  rows.forEach(r => { map[r.day] = r.count; });

  const result = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
    d.setUTCDate(d.getUTCDate() - i);
    const day = d.toISOString().slice(0, 10);
    result.push({ day, count: map[day] || 0 });
  }
  return result;
}

// --- users ---

const stmtCreateUser = db.prepare(`
  INSERT INTO users (email, password_hash) VALUES (?, ?)
`);
const stmtGetUserByEmail = db.prepare('SELECT * FROM users WHERE email = ?');
const stmtGetUserById = db.prepare('SELECT * FROM users WHERE id = ?');

function createUser(email, passwordHash) {
  const result = stmtCreateUser.run(email, passwordHash);
  return stmtGetUserById.get(result.lastInsertRowid);
}

function getUserByEmail(email) {
  return stmtGetUserByEmail.get(email) || null;
}

function changeUserEmail(oldEmail, newEmail) {
  return db.prepare('UPDATE users SET email = ? WHERE email = ?').run(newEmail, oldEmail);
}

function setPlanCortesia(businessId, value) {
  db.prepare('UPDATE businesses SET plan_cortesia = ? WHERE id = ?').run(value ? 1 : 0, businessId);
}

function getUserById(id) {
  return stmtGetUserById.get(id) || null;
}

function upgradePlan(businessId, plan, paidAt, expiresAt) {
  db.prepare(`
    UPDATE businesses SET plan = ?, plan_paid_at = ?, plan_expires_at = ?, subscription_status = 'active' WHERE id = ?
  `).run(plan, paidAt, expiresAt, businessId);
  const resumed = resumeTrialPausedConversations(businessId);
  if (resumed > 0) console.log(`[upgradePlan] reactivated ${resumed} trial-paused conversation(s) for business ${businessId}`);
}

function setSubscriptionStatus(businessId, status) {
  db.prepare('UPDATE businesses SET subscription_status = ? WHERE id = ?').run(status, businessId);
}

function savePayment({ businessId, mpPaymentId, amount, currency, paidAt, rawJson }) {
  db.prepare(`
    INSERT OR IGNORE INTO payments
      (business_id, mp_payment_id, amount, currency, paid_at, raw_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(businessId, mpPaymentId, amount ?? null, currency ?? null, paidAt ?? null, rawJson ?? null);
}

function savePendingPayment({ mpPaymentId, payerEmail, amount, currency, paidAt, rawJson }) {
  db.prepare(`
    INSERT OR IGNORE INTO pending_payments
      (mp_payment_id, payer_email, amount, currency, paid_at, raw_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(mpPaymentId, payerEmail, amount ?? null, currency ?? null, paidAt ?? null, rawJson ?? null);
}

function getPendingPayments() {
  return db.prepare('SELECT * FROM pending_payments ORDER BY created_at DESC').all();
}

// Mails de Mercado Pago que pagan por un negocio (además del mail de su cuenta de Daxos).
function getBusinessIdByPayerEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null;
  const row = db.prepare(`SELECT id FROM businesses
    WHERE ',' || REPLACE(LOWER(COALESCE(mp_payer_emails, '')), ' ', '') || ',' LIKE '%,' || ? || ',%' LIMIT 1`).get(e);
  return row ? row.id : null;
}
function addMpPayerEmail(businessId, email) {
  const e = String(email || '').trim().toLowerCase();
  const row = db.prepare('SELECT mp_payer_emails FROM businesses WHERE id = ?').get(businessId);
  if (!row || !e) return;
  const list = String(row.mp_payer_emails || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!list.includes(e)) list.push(e);
  db.prepare('UPDATE businesses SET mp_payer_emails = ? WHERE id = ?').run(list.join(', '), businessId);
}
function getUnassignedPendingPayments() {
  return db.prepare(`SELECT id, mp_payment_id, payer_email, amount, currency, paid_at, created_at
    FROM pending_payments WHERE assigned_business_id IS NULL ORDER BY created_at DESC LIMIT 50`).all();
}
// Asigna un pago retenido a un negocio: lo anota como pago y marca el retenido como asignado.
// Devuelve el retenido, o null si no existe o ya estaba asignado.
const assignPendingPayment = db.transaction((mpPaymentId, businessId) => {
  const p = db.prepare('SELECT * FROM pending_payments WHERE mp_payment_id = ? AND assigned_business_id IS NULL').get(String(mpPaymentId));
  if (!p) return null;
  db.prepare("UPDATE pending_payments SET assigned_business_id = ?, assigned_at = datetime('now') WHERE id = ?").run(businessId, p.id);
  savePayment({ businessId, mpPaymentId: p.mp_payment_id, amount: p.amount, currency: p.currency, paidAt: p.paid_at, rawJson: p.raw_json });
  return p;
});

function isPaymentProcessed(mpPaymentId) {
  return !!db.prepare('SELECT 1 FROM payments WHERE mp_payment_id = ? LIMIT 1').get(String(mpPaymentId));
}

// True when the payment was already handled: applied to a business or held for manual review.
function isPaymentKnown(mpPaymentId) {
  const id = String(mpPaymentId);
  return isPaymentProcessed(id) || !!db.prepare('SELECT 1 FROM pending_payments WHERE mp_payment_id = ? LIMIT 1').get(id);
}

// ── Vigilancia (src/watch.js) ──
// Bot replies of a business newer than a message id and a date (oldest first).
function getRepliesForAudit(businessId, afterMessageId, sinceIso) {
  return db.prepare(`
    SELECT m.id, m.conversation_id, m.content, m.created_at
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'assistant' AND m.id > ? AND m.created_at >= ?
      AND COALESCE(m.silent, 0) = 0 AND m.content IS NOT NULL AND m.content != ''
    ORDER BY m.id ASC LIMIT 200
  `).all(businessId, afterMessageId || 0, sinceIso);
}

function getMessagesBefore(conversationId, messageId, limit = 60) {
  return db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .all(conversationId, messageId, limit).reverse();
}

// Conversations the bot should have answered: last message is the client's, between minMinutes
// and maxMinutes old, and nothing is holding the bot back in that conversation.
function getUnansweredConversations(businessId, minMinutes, maxMinutes) {
  return db.prepare(`
    SELECT c.id, c.customer_id
    FROM conversations c
    JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE conversation_id = c.id)
    WHERE c.business_id = ? AND c.deleted_at IS NULL
      AND m.role = 'user'
      AND m.created_at <= datetime('now', ?) AND m.created_at >= datetime('now', ?)
      AND COALESCE(c.needs_attention, 0) = 0 AND COALESCE(c.needs_human, 0) = 0 AND COALESCE(c.silent, 0) = 0
      AND c.paused_at IS NULL AND c.human_paused_at IS NULL AND c.owner_paused_at IS NULL
  `).all(businessId, `-${minMinutes} minutes`, `-${maxMinutes} minutes`);
}

function setWaPaymentConfirmed(businessId) {
  db.prepare('UPDATE businesses SET wa_payment_confirmed = 1 WHERE id = ?').run(businessId);
}

function setBookingEnabled(businessId, enabled) {
  db.prepare('UPDATE businesses SET booking_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

function getTrialMessageCount(businessId, trialStartsAt) {
  return db.prepare(`
    SELECT COUNT(*) as n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND m.created_at >= ?
  `).get(businessId, trialStartsAt).n;
}

// Conversaciones que cuentan para la prueba gratis: solo las que atendió el asistente
// (tienen uso de IA registrado desde el inicio de la prueba). No cuentan las que atendió
// solo el dueño (recordatorios, turnos confirmados a mano) ni las silenciadas.
// datetime(?) normaliza la fecha de inicio: trial_starts_at viene como 'AAAA-MM-DD HH:MM:SS'
// y trial_grace_started_at como ISO ('...T...Z'); sin normalizar, la comparación de texto falla
// el mismo día.
function getTrialConversationCount(businessId, trialStartsAt) {
  return db.prepare(`
    SELECT COUNT(DISTINCT cu.conversation_id) as n FROM claude_usage cu
    JOIN conversations c ON c.id = cu.conversation_id
    WHERE cu.business_id = ? AND cu.created_at >= datetime(?) AND c.silent = 0
  `).get(businessId, trialStartsAt).n;
}

function setTrialWarnedAt(businessId, isoUtc) {
  db.prepare('UPDATE businesses SET trial_warned_at = ? WHERE id = ?').run(isoUtc, businessId);
}

function setTrialGraceStartedAt(businessId, isoUtc) {
  db.prepare('UPDATE businesses SET trial_grace_started_at = ? WHERE id = ?').run(isoUtc, businessId);
}

function setTrialGraceNotifiedAt(businessId, isoUtc) {
  db.prepare('UPDATE businesses SET trial_grace_notified_at = ? WHERE id = ?').run(isoUtc, businessId);
}

// ── Trial emails: once per business and per stage ────────────────────────────
// Stages: 'warning' (trial about to end), 'grace' (trial over, bot still answering),
// 'ended' (bot stopped). Stored in owner_alert_log as kind 'trial_email_<stage>'.
// Only entries after the current trial start count, so a restarted trial notifies again.
function _trialStartEpoch(trialStartsAt) {
  if (!trialStartsAt) return 0;
  const str = String(trialStartsAt);
  const ms = Date.parse(str.includes('T') ? str : str.replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function trialEmailAlreadySent(businessId, stage, trialStartsAt) {
  return !!db.prepare(
    'SELECT 1 FROM owner_alert_log WHERE business_id = ? AND kind = ? AND sent_at >= ? LIMIT 1'
  ).get(businessId, `trial_email_${stage}`, _trialStartEpoch(trialStartsAt));
}

// Atomic check-and-mark. Returns true only for the caller that gets to send.
const claimTrialEmail = db.transaction((businessId, stage, trialStartsAt) => {
  if (trialEmailAlreadySent(businessId, stage, trialStartsAt)) return false;
  db.prepare('INSERT INTO owner_alert_log (business_id, conversation_id, kind, sent_at) VALUES (?, NULL, ?, ?)')
    .run(businessId, `trial_email_${stage}`, Math.floor(Date.now() / 1000));
  return true;
});

// Undo a claim when the email could not be sent, so the next run retries.
function releaseTrialEmail(businessId, stage, trialStartsAt) {
  db.prepare('DELETE FROM owner_alert_log WHERE business_id = ? AND kind = ? AND sent_at >= ?')
    .run(businessId, `trial_email_${stage}`, _trialStartEpoch(trialStartsAt));
}

function setTrialEndedNotifiedAt(convId, isoUtc) {
  db.prepare('UPDATE conversations SET trial_ended_notified_at = ? WHERE id = ?').run(isoUtc, convId);
}

function markConversationPausedByTrial(convId) {
  db.prepare("UPDATE conversations SET needs_attention = 1, paused_at = unixepoch(), paused_reason = 'trial' WHERE id = ?").run(convId);
}

// Partner CRM monthly cap pause — auto-resumes next month once the cap check passes again.
function markConversationPausedByCrmCap(convId) {
  db.prepare("UPDATE conversations SET needs_attention = 1, paused_at = unixepoch(), paused_reason = 'crm_cap' WHERE id = ?").run(convId);
}

function resumeTrialPausedConversations(businessId) {
  return db.prepare(
    "UPDATE conversations SET needs_attention = 0, paused_at = NULL, paused_reason = NULL WHERE business_id = ? AND paused_reason = 'trial'"
  ).run(businessId).changes;
}

function setBillingData(businessId, { billing_requires_invoice, billing_legal_name, billing_rut, billing_address, billing_email }) {
  db.prepare(`
    UPDATE businesses SET
      billing_requires_invoice = ?,
      billing_legal_name = ?,
      billing_rut = ?,
      billing_address = ?,
      billing_email = ?,
      billing_updated_at = datetime('now')
    WHERE id = ?
  `).run(
    billing_requires_invoice ? 1 : 0,
    billing_legal_name || null,
    billing_rut || null,
    billing_address || null,
    billing_email || null,
    businessId
  );
}

function setBillingNotifiedAt(businessId, isoUtc) {
  db.prepare('UPDATE businesses SET billing_notified_at = ? WHERE id = ?').run(isoUtc, businessId);
}

// Free trial: a business on one of these plans that has not paid, is not cortesía, is not a
// demo and has a trial start date. A trial can run on Crecimiento too (sales can move a
// trial up a plan without giving it away). Never crm (partner), a_medida, cortesía or demo.
const TRIAL_PLANS = ['arranque', 'crecimiento'];
function isOnFreeTrial(b) {
  return !!b && TRIAL_PLANS.includes(b.plan) && !b.plan_cortesia && !b.plan_paid_at && !!b.trial_starts_at && !b.is_demo;
}

// Returns all businesses in free trial (isOnFreeTrial) with owner contact info.
function getTrialBusinesses() {
  return db.prepare(`
    SELECT b.*, u.email AS owner_email, u.phone AS owner_phone
    FROM businesses b
    LEFT JOIN users u ON u.business_id = b.id
    WHERE b.plan IN (${TRIAL_PLANS.map(() => '?').join(', ')}) AND b.plan_cortesia = 0 AND b.plan_paid_at IS NULL
      AND b.trial_starts_at IS NOT NULL AND COALESCE(b.is_demo, 0) = 0
  `).all(...TRIAL_PLANS).map(row => ({ ...deserializeBusiness(row), owner_email: row.owner_email, owner_phone: row.owner_phone }));
}

// --- admin queries (read-only) ---

function getAllBusinesses() {
  return db.prepare(`
    SELECT
      b.id, b.name, b.plan, b.plan_cortesia, b.trial_ends_at, b.plan_expires_at, b.subscription_status,
      b.created_at, b.whatsapp_number, b.response_mode, b.voice_id, b.website_url,
      b.billing_requires_invoice,
      CASE WHEN b.billing_legal_name IS NOT NULL AND b.billing_rut IS NOT NULL AND b.billing_address IS NOT NULL AND b.billing_email IS NOT NULL THEN 1 ELSE 0 END AS billing_complete,
      u.email as owner_email,
      (SELECT COUNT(*) FROM conversations c WHERE c.business_id = b.id) as conv_count,
      (SELECT COUNT(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = b.id) as msg_count,
      (SELECT m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = b.id ORDER BY m.created_at DESC LIMIT 1) as last_msg_at,
      (SELECT COUNT(*) FROM payments p WHERE p.business_id = b.id AND p.paid_at >= datetime('now', '-35 days')) as has_recent_payment
    FROM businesses b
    LEFT JOIN users u ON u.business_id = b.id
    ORDER BY b.created_at DESC
  `).all();
}

function getGlobalStats() {
  // Los negocios demo (is_demo) no son clientes: quedan fuera de todos los contadores.
  const totalBusinesses    = db.prepare('SELECT COUNT(*) as n FROM businesses WHERE is_demo = 0').get().n;
  const cortesiaCount      = db.prepare(`SELECT COUNT(*) as n FROM businesses WHERE plan_cortesia = 1 AND is_demo = 0`).get().n;
  const trialCount         = db.prepare(`SELECT COUNT(*) as n FROM businesses WHERE plan = 'arranque' AND plan_cortesia = 0 AND is_demo = 0`).get().n;
  const payingCount        = db.prepare(`SELECT COUNT(DISTINCT business_id) as n FROM payments WHERE paid_at >= datetime('now', '-35 days')`).get().n;
  const _notDemo = 'conversation_id NOT IN (SELECT c.id FROM conversations c JOIN businesses b ON b.id = c.business_id WHERE b.is_demo = 1)';
  const totalMessages      = db.prepare(`SELECT COUNT(*) as n FROM messages WHERE ${_notDemo}`).get().n;
  const messagesThisMonth  = db.prepare(`SELECT COUNT(*) as n FROM messages WHERE created_at >= date('now','start of month') AND ${_notDemo}`).get().n;
  const aiRepliesThisMonth = db.prepare(`SELECT COUNT(*) as n FROM messages WHERE role='assistant' AND created_at >= date('now','start of month') AND ${_notDemo}`).get().n;
  const voiceRepliesThisMonth = db.prepare(`
    SELECT COUNT(*) as n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    JOIN businesses b ON b.id = c.business_id
    WHERE m.role = 'assistant' AND b.voice_id IS NOT NULL
      AND m.created_at >= date('now','start of month')
  `).get().n;
  const revenueRow = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) as total, currency
    FROM payments
    WHERE created_at >= date('now','start of month')
    GROUP BY currency ORDER BY total DESC LIMIT 1
  `).get();
  const revenueThisMonth = revenueRow
    ? { amount: Math.round(revenueRow.total), currency: revenueRow.currency || 'UYU' }
    : { amount: 0, currency: 'UYU' };
  return { totalBusinesses, cortesiaCount, trialCount, payingCount, totalMessages, messagesThisMonth, aiRepliesThisMonth, voiceRepliesThisMonth, revenueThisMonth };
}

function getBusinessAdminMetrics(businessId) {
  const conversations    = db.prepare('SELECT COUNT(*) as n FROM conversations WHERE business_id = ?').get(businessId).n;
  const totalMessages    = db.prepare(`SELECT COUNT(*) as n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ?`).get(businessId).n;
  const aiReplies        = db.prepare(`SELECT COUNT(*) as n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ? AND m.role = 'assistant'`).get(businessId).n;
  const paused           = db.prepare('SELECT COUNT(*) as n FROM conversations WHERE business_id = ? AND needs_attention = 1').get(businessId).n;
  const messagesThisMonth = db.prepare(`SELECT COUNT(*) as n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.business_id = ? AND m.created_at >= date('now','start of month')`).get(businessId).n;
  return { conversations, totalMessages, aiReplies, paused, messagesThisMonth };
}

// --- demo pública (motor real) ---

function getDemoBusinessBySlug(slug) {
  if (!slug) return null;
  const row = db.prepare('SELECT * FROM businesses WHERE demo_slug = ? AND is_demo = 1').get(String(slug));
  return row ? deserializeBusiness(row) : null;
}

function setDemoConfig(businessId, { slug, expiresAt }) {
  db.prepare('UPDATE businesses SET is_demo = 1, demo_slug = ?, demo_expires_at = ? WHERE id = ?').run(slug, expiresAt, businessId);
}

// Marcas de "esto ya se hizo" (tabla schema_migrations). Las usan las demos que se cargan
// al arrancar (src/demo-seeds.js) para no repetir el trabajo con los mismos datos.
function isMigrationApplied(version) {
  return !!db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(String(version));
}
function markMigrationApplied(version) {
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(String(version));
}

// Opciones de pantalla de una demo: { suggestions: [..], channel: 'WhatsApp'|'Instagram', notes: [..] }.
// null las borra (la demo vuelve a lo de siempre).
function setDemoOptions(businessId, options) {
  const json = options ? JSON.stringify(options) : null;
  db.prepare('UPDATE businesses SET demo_options = ? WHERE id = ? AND is_demo = 1').run(json, businessId);
}

// Mensajes del visitante desde `sinceUtc` ('YYYY-MM-DD HH:MM:SS'). customerPrefix = solo las
// conversaciones de un visitante ('demo-<id>-'); null = toda la demo.
function countDemoUserMessages(businessId, sinceUtc, customerPrefix = null) {
  const base = `SELECT COUNT(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND m.created_at >= ?`;
  if (customerPrefix == null) return db.prepare(base).get(businessId, sinceUtc).n;
  return db.prepare(base + ' AND substr(c.customer_id, 1, ?) = ?').get(businessId, sinceUtc, customerPrefix.length, customerPrefix).n;
}

function getDemoMessages(businessId, customerId) {
  return db.prepare(`SELECT m.role, m.content, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND c.customer_id = ? AND m.role IN ('user', 'assistant') ORDER BY m.id`).all(businessId, customerId);
}

// Para leer qué preguntó el lead: todas las conversaciones de la demo, de la más nueva a la más vieja.
function getDemoTranscripts(businessId) {
  const convs = db.prepare(`SELECT c.id, c.customer_id, c.needs_human, c.needs_attention,
      (SELECT MIN(created_at) FROM messages WHERE conversation_id = c.id) AS started_at,
      (SELECT MAX(created_at) FROM messages WHERE conversation_id = c.id) AS last_at
    FROM conversations c WHERE c.business_id = ? ORDER BY last_at DESC`).all(businessId);
  const msgs = db.prepare(`SELECT role, content, created_at FROM messages WHERE conversation_id = ? AND role IN ('user', 'assistant') ORDER BY id`);
  return convs.filter(c => c.started_at).map(c => ({ ...c, messages: msgs.all(c.id) }));
}

// Controles extra de respuesta (por negocio). catalogRows = array de filas o null.
function setReplyGuards(businessId, { catalogRows = null, catalogGuard = false, claimsCheck = false } = {}) {
  db.prepare('UPDATE businesses SET catalog_json = ?, catalog_guard_enabled = ?, claims_check_enabled = ? WHERE id = ?')
    .run(catalogRows ? JSON.stringify(catalogRows) : null, catalogGuard ? 1 : 0, claimsCheck ? 1 : 0, businessId);
}

function getPlanCounts() {
  return db.prepare('SELECT plan, COUNT(*) as count FROM businesses WHERE is_demo = 0 GROUP BY plan').all();
}

// --- pending_bookings ---

function generateBookingCode() {
  // Two uppercase letters, e.g. "AB". 676 combinations — sufficient for one business's open bookings.
  return Array.from({ length: 2 }, () =>
    String.fromCharCode(65 + Math.floor(Math.random() * 26))
  ).join('');
}

function createBooking({ businessId, conversationId, customerPhone, clientName, reason, slots, agendaMeta = null }) {
  // slots: string[] — up to 3 free-text options the client proposed
  let code;
  let attempts = 0;
  do {
    code = generateBookingCode();
    attempts++;
    if (attempts > 50) throw new Error('Could not generate unique booking code after 50 attempts');
  } while (db.prepare("SELECT 1 FROM pending_bookings WHERE slot_code = ? AND status = 'pending'").get(code));

  const result = db.prepare(`
    INSERT INTO pending_bookings
      (business_id, conversation_id, customer_phone, client_name, reason, slots, slot_code, agenda_meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(businessId, conversationId, customerPhone, clientName, reason, JSON.stringify(slots), code,
    agendaMeta ? JSON.stringify(agendaMeta) : null);

  console.log(`[booking] created id=${result.lastInsertRowid} code=${code} business=${businessId} customer=${customerPhone}`);
  return getBookingById(result.lastInsertRowid);
}

function getBookingById(id) {
  const row = db.prepare('SELECT * FROM pending_bookings WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, slots: JSON.parse(row.slots) };
}

function getBookingByCode(code) {
  const row = db.prepare("SELECT * FROM pending_bookings WHERE slot_code = ? AND status = 'pending'").get(code.toUpperCase());
  if (!row) return null;
  return { ...row, slots: JSON.parse(row.slots) };
}

function getPendingBookingsByBusiness(businessId) {
  return db.prepare(`
    SELECT * FROM pending_bookings WHERE business_id = ? AND status = 'pending' ORDER BY created_at ASC
  `).all(businessId).map(r => ({ ...r, slots: JSON.parse(r.slots) }));
}

function confirmBooking(bookingId, confirmedSlot) {
  db.prepare(`
    UPDATE pending_bookings
    SET status = 'confirmed', confirmed_slot = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(confirmedSlot, bookingId);
  console.log(`[booking] confirmed id=${bookingId} slot="${confirmedSlot}"`);
}

function rejectBooking(bookingId) {
  db.prepare(`
    UPDATE pending_bookings
    SET status = 'rejected', updated_at = datetime('now')
    WHERE id = ?
  `).run(bookingId);
  console.log(`[booking] rejected id=${bookingId}`);
}

function expireBooking(bookingId) {
  db.prepare(`
    UPDATE pending_bookings
    SET status = 'expired', updated_at = datetime('now')
    WHERE id = ?
  `).run(bookingId);
  console.log(`[booking] expired id=${bookingId}`);
}

function cancelBooking(bookingId) {
  db.prepare(`
    UPDATE pending_bookings
    SET status = 'rejected', updated_at = datetime('now')
    WHERE id = ? AND status = 'pending'
  `).run(bookingId);
  console.log(`[booking] cancelled-by-client id=${bookingId}`);
}

// ── Agenda ────────────────────────────────────────────────────────────────────

function createAgendaService(businessId, { name, durationMin = 30, sortOrder = 0 }) {
  return db.prepare(`
    INSERT INTO agenda_services (business_id, name, duration_min, sort_order)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(business_id, name) DO UPDATE SET
      duration_min = excluded.duration_min,
      sort_order   = excluded.sort_order,
      active       = 1
  `).run(businessId, name, durationMin, sortOrder);
}

// Admin: carga o corrige un servicio por nombre (sin distinguir mayúsculas). Si ya existe, le
// cambia la duración y lo deja activo; si no, lo agrega al final.
function upsertAgendaServiceByName(businessId, name, durationMin) {
  const row = db.prepare('SELECT id FROM agenda_services WHERE business_id = ? AND LOWER(name) = LOWER(?)').get(businessId, name);
  if (row) {
    db.prepare("UPDATE agenda_services SET name = ?, duration_min = ?, active = 1, updated_at = datetime('now') WHERE id = ?").run(name, durationMin, row.id);
    return { id: row.id, created: false };
  }
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM agenda_services WHERE business_id = ?').get(businessId).m;
  const r = db.prepare('INSERT INTO agenda_services (business_id, name, duration_min, sort_order) VALUES (?, ?, ?, ?)').run(businessId, name, durationMin, max + 1);
  return { id: r.lastInsertRowid, created: true };
}

// Cambia el nombre de un servicio sin tocar sus turnos (los turnos lo siguen por id).
// Devuelve { ok } o { ok: false, why: 'not_found' | 'name_taken' }.
function renameAgendaService(businessId, oldName, newName, durationMin) {
  const row = db.prepare('SELECT id FROM agenda_services WHERE business_id = ? AND active = 1 AND LOWER(name) = LOWER(?)').get(businessId, oldName);
  if (!row) return { ok: false, why: 'not_found' };
  const clash = db.prepare('SELECT id FROM agenda_services WHERE business_id = ? AND active = 1 AND LOWER(name) = LOWER(?) AND id != ?').get(businessId, newName, row.id);
  if (clash) return { ok: false, why: 'name_taken' };
  db.prepare("UPDATE agenda_services SET name = ?, duration_min = ?, updated_at = datetime('now') WHERE id = ?").run(newName, durationMin, row.id);
  return { ok: true, id: row.id };
}

function getAgendaServices(businessId) {
  return db.prepare(`
    SELECT * FROM agenda_services
    WHERE business_id = ? AND active = 1
    ORDER BY sort_order, id
  `).all(businessId);
}

function getAgendaServiceById(id, businessId) {
  return db.prepare(`
    SELECT * FROM agenda_services WHERE id = ? AND business_id = ? AND active = 1
  `).get(id, businessId);
}

function getFutureAppointmentsForService(serviceId, businessId) {
  const now = new Date().toISOString();
  return db.prepare(`
    SELECT id FROM agenda_appointments
    WHERE service_id = ? AND business_id = ? AND status = 'confirmed' AND starts_at > ?
  `).all(serviceId, businessId, now);
}

function deactivateAgendaService(serviceId, businessId) {
  db.prepare(`
    UPDATE agenda_services SET active = 0
    WHERE id = ? AND business_id = ?
  `).run(serviceId, businessId);
}

function getAppointmentById(id) {
  return db.prepare(`
    SELECT aa.*, ags.name AS service_name, ags.duration_min AS service_duration_min
    FROM agenda_appointments aa
    LEFT JOIN agenda_services ags ON ags.id = aa.service_id
    WHERE aa.id = ?
  `).get(id);
}

function getUpcomingAppointmentsForPhone(businessId, customerPhone) {
  const now = new Date().toISOString();
  return db.prepare(`
    SELECT aa.*, ags.name AS service_name
    FROM agenda_appointments aa
    LEFT JOIN agenda_services ags ON ags.id = aa.service_id
    WHERE aa.business_id = ? AND aa.customer_phone = ?
      AND aa.status = 'confirmed' AND aa.starts_at > ?
    ORDER BY aa.starts_at
    LIMIT 5
  `).all(businessId, customerPhone, now);
}

// How many appointments fit at the same time (Configuración → Turnos). 1 = one at a time.
function getAgendaCapacity(businessId) {
  const row = db.prepare('SELECT agenda_capacity FROM businesses WHERE id = ?').get(businessId);
  const n = Number(row?.agenda_capacity);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

function getAgendaBlocksInRange(businessId, fromUtc, toUtc) {
  return db.prepare(`
    SELECT id, starts_at, ends_at, reason FROM agenda_blocks
    WHERE business_id = ? AND starts_at < ? AND ends_at > ?
    ORDER BY starts_at
  `).all(businessId, toUtc, fromUtc);
}

function createAgendaBlock(businessId, { startsAt, endsAt, reason = null }) {
  const r = db.prepare('INSERT INTO agenda_blocks (business_id, starts_at, ends_at, reason) VALUES (?, ?, ?, ?)')
    .run(businessId, startsAt, endsAt, reason || null);
  return db.prepare('SELECT id, starts_at, ends_at, reason FROM agenda_blocks WHERE id = ?').get(r.lastInsertRowid);
}

function deleteAgendaBlock(id, businessId) {
  return db.prepare('DELETE FROM agenda_blocks WHERE id = ? AND business_id = ?').run(id, businessId).changes > 0;
}

// Throws SLOT_BLOCKED / SLOT_TAKEN when [startsAt, endsAt) cannot take one more confirmed
// appointment: it touches a blocked range, or the business is already at capacity at some moment
// of the range. Same rule as the triggers of migration 042 (those are the last line of defence).
function assertSlotAvailable(businessId, startsAt, endsAt, excludeId = null) {
  const block = db.prepare(`
    SELECT id FROM agenda_blocks WHERE business_id = ? AND starts_at < ? AND ends_at > ?
  `).get(businessId, endsAt, startsAt);
  if (block) throw Object.assign(new Error('SLOT_BLOCKED'), { blockId: block.id });
  const overlapping = db.prepare(`
    SELECT id, starts_at, ends_at FROM agenda_appointments
    WHERE business_id = ? AND status = 'confirmed' AND starts_at < ? AND ends_at > ? AND id != ?
  `).all(businessId, endsAt, startsAt, excludeId ?? -1);
  const capacity = getAgendaCapacity(businessId);
  const points = [startsAt, ...overlapping.map(a => a.starts_at).filter(p => p > startsAt)];
  for (const p of points) {
    const busy = overlapping.filter(a => a.starts_at <= p && a.ends_at > p);
    if (busy.length >= capacity) throw Object.assign(new Error('SLOT_TAKEN'), { conflictId: busy[0].id });
  }
}

function getConfirmedAppointmentsInRange(businessId, fromUtc, toUtc) {
  return db.prepare(`
    SELECT id, starts_at, ends_at FROM agenda_appointments
    WHERE business_id = ? AND status = 'confirmed'
      AND starts_at < ? AND ends_at > ?
    ORDER BY starts_at
  `).all(businessId, toUtc, fromUtc);
}

function getAppointmentsForBusiness(businessId, fromUtc, toUtc) {
  return db.prepare(`
    SELECT aa.*, ags.name AS service_name
    FROM agenda_appointments aa
    LEFT JOIN agenda_services ags ON ags.id = aa.service_id
    WHERE aa.business_id = ?
      AND aa.starts_at >= ? AND aa.starts_at < ?
    ORDER BY aa.starts_at
  `).all(businessId, fromUtc, toUtc);
}

// Clientes que el negocio ya conoce, para que el chat de la agenda encuentre el celular por el
// nombre: los de turnos anteriores y los contactos de las conversaciones. Más reciente primero.
function getAgendaKnownClients(businessId) {
  return db.prepare(`
    SELECT name, phone, MAX(last) AS last FROM (
      SELECT client_name AS name, customer_phone AS phone, MAX(starts_at) AS last
      FROM agenda_appointments
      WHERE business_id = ? AND client_name IS NOT NULL AND TRIM(client_name) != ''
      GROUP BY client_name, customer_phone
      UNION ALL
      SELECT contact_name AS name, customer_id AS phone, MAX(created_at) AS last
      FROM conversations
      WHERE business_id = ? AND contact_name IS NOT NULL AND TRIM(contact_name) != '' AND deleted_at IS NULL
      GROUP BY contact_name, customer_id
    )
    GROUP BY name, phone
    ORDER BY last DESC
    LIMIT 3000
  `).all(businessId, businessId);
}

// Base de clientes de la agenda: una fila por teléfono (hay nombres repetidos; el teléfono es lo
// que distingue). Nombre = el del turno más reciente; "names" = todos los nombres usados con ese
// teléfono (una madre que agenda a sus hijos, por ejemplo).
function getAgendaClients(businessId) {
  const nowIso = new Date().toISOString();
  return db.prepare(`
    SELECT a.customer_phone AS phone,
      (SELECT x.client_name FROM agenda_appointments x WHERE x.business_id = a.business_id AND x.customer_phone = a.customer_phone
         AND x.client_name IS NOT NULL AND TRIM(x.client_name) != '' ORDER BY x.starts_at DESC LIMIT 1) AS name,
      (SELECT GROUP_CONCAT(n, ' | ') FROM (SELECT DISTINCT TRIM(y.client_name) AS n FROM agenda_appointments y
         WHERE y.business_id = a.business_id AND y.customer_phone = a.customer_phone AND y.client_name IS NOT NULL AND TRIM(y.client_name) != '')) AS names,
      SUM(CASE WHEN a.status = 'confirmed' THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN a.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
      MIN(CASE WHEN a.status = 'confirmed' AND a.starts_at >= ? THEN a.starts_at END) AS next_at,
      MAX(CASE WHEN a.status = 'confirmed' AND a.starts_at < ? THEN a.starts_at END) AS last_at
    FROM agenda_appointments a
    WHERE a.business_id = ?
    GROUP BY a.customer_phone
    ORDER BY name COLLATE NOCASE
    LIMIT 5000
  `).all(nowIso, nowIso, businessId);
}

function getAgendaClientAppointments(businessId, phone) {
  return db.prepare(`
    SELECT a.id, a.client_name, a.notes, a.starts_at, a.ends_at, a.status, a.reminder_sent_at, s.name AS service_name
    FROM agenda_appointments a LEFT JOIN agenda_services s ON s.id = a.service_id
    WHERE a.business_id = ? AND a.customer_phone = ?
    ORDER BY a.starts_at DESC LIMIT 200
  `).all(businessId, phone);
}

// ── Recordatorios ────────────────────────────────────────────────────────────
function setAgendaReminders(businessId, { enabled, template } = {}) {
  if (enabled !== undefined) db.prepare('UPDATE businesses SET agenda_reminders_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
  if (template !== undefined) db.prepare('UPDATE businesses SET agenda_reminder_template = ? WHERE id = ?').run(template || null, businessId);
}
function getBusinessesWithAgendaReminders() {
  return db.prepare('SELECT * FROM businesses WHERE agenda_reminders_enabled = 1 AND agenda_enabled = 1').all();
}
// Turnos confirmados de un rango que todavía no tuvieron recordatorio (ni intento fallido).
function getAppointmentsNeedingReminder(businessId, fromUtc, toUtc) {
  return db.prepare(`
    SELECT a.id, a.customer_phone, a.client_name, a.starts_at, a.created_at, a.confirmed_by, s.name AS service_name
    FROM agenda_appointments a LEFT JOIN agenda_services s ON s.id = a.service_id
    WHERE a.business_id = ? AND a.status = 'confirmed' AND a.starts_at >= ? AND a.starts_at < ?
      AND a.reminder_sent_at IS NULL AND a.reminder_error IS NULL
    ORDER BY a.starts_at
  `).all(businessId, fromUtc, toUtc);
}
function markAppointmentReminder(ids, { sentAt = null, error = null }) {
  const st = db.prepare(`UPDATE agenda_appointments SET reminder_sent_at = COALESCE(?, reminder_sent_at), reminder_error = ?, updated_at = datetime('now') WHERE id = ?`);
  for (const id of ids) st.run(sentAt, error ? String(error).slice(0, 300) : null, id);
}
function countAgendaReminderStats(businessId, fromUtc, toUtc) {
  return db.prepare(`
    SELECT SUM(CASE WHEN reminder_sent_at IS NOT NULL THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN reminder_error IS NOT NULL THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN reminder_sent_at IS NULL AND reminder_error IS NULL THEN 1 ELSE 0 END) AS pending
    FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed' AND starts_at >= ? AND starts_at < ?
  `).get(businessId, fromUtc, toUtc);
}

// `allowOverlap`: sobreturno. Solo lo pasa el panel del dueño cuando él confirmó que lo quiere
// encima de otro turno. Si el horario está libre se guarda como un turno común; si está ocupado
// se guarda marcado (over_capacity = 1). Un horario bloqueado se respeta siempre.
const createAppointment = db.transaction(({
  businessId, conversationId, serviceId, customerPhone,
  clientName, notes, startsAt, endsAt, confirmedBy = null, allowOverlap = false,
}) => {
  let over = 0;
  try {
    assertSlotAvailable(businessId, startsAt, endsAt);
  } catch (e) {
    if (!(allowOverlap === true && e.message === 'SLOT_TAKEN')) throw e;
    over = 1;
  }
  const r = db.prepare(`
    INSERT INTO agenda_appointments
      (business_id, conversation_id, service_id, customer_phone,
       client_name, notes, starts_at, ends_at, confirmed_by, over_capacity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    businessId, conversationId ?? null, serviceId ?? null, customerPhone,
    clientName ?? null, notes ?? null, startsAt, endsAt, confirmedBy ?? null, over,
  );
  console.log(`[agenda] created id=${r.lastInsertRowid} biz=${businessId} phone=${customerPhone} starts=${startsAt}${over ? ' sobreturno=1' : ''}`);
  return getAppointmentById(r.lastInsertRowid);
});

// Carga en bloque de turnos y bloqueos ya armados (src/agenda-import.js). Cada turno pasa por las
// mismas reglas que uno cargado a mano (lugar y bloqueos); el que no entra queda anotado con el
// motivo y los demás siguen. Con apply=false hace todo y lo deshace: sirve para revisar antes.
// No manda ningún aviso. Volver a correrla no duplica: saltea lo que ya está.
const _DRY_RUN = Symbol('dry-run');
// `shorten`: si un turno nuevo empieza dentro de uno que ya estaba (empezó antes y todavía no
// terminó), el que ya estaba se acorta para terminar cuando empieza el nuevo. Así se intercala
// un paciente en la segunda mitad de un turno largo. Nunca lo deja en menos de 5 minutos.
function importAgendaPlan(businessId, plan, { apply = false, shorten = false } = {}) {
  const out = { created: [], skipped: [], failed: [], shortened: [], blocks: 0, blocksSkipped: 0 };
  const run = db.transaction(() => {
    const exists = db.prepare(`SELECT id FROM agenda_appointments WHERE business_id = ? AND status = 'confirmed' AND starts_at = ? AND customer_phone = ?`);
    const before = db.prepare(`SELECT id, client_name, starts_at, ends_at FROM agenda_appointments
      WHERE business_id = ? AND status = 'confirmed' AND starts_at < ? AND ends_at > ?`);
    // Una transacción por turno: si el turno nuevo no entra, lo acortado vuelve a como estaba.
    const addOne = db.transaction((a) => {
      const cut = [];
      if (shorten) {
        for (const p of before.all(businessId, a.startsAt, a.startsAt)) {
          if (new Date(a.startsAt) - new Date(p.starts_at) < 5 * 60_000) continue;
          db.prepare("UPDATE agenda_appointments SET ends_at = ?, updated_at = datetime('now') WHERE id = ?").run(a.startsAt, p.id);
          cut.push({ id: p.id, name: p.client_name, startsAt: p.starts_at, oldEndsAt: p.ends_at, endsAt: a.startsAt });
        }
      }
      const apt = createAppointment({ businessId, conversationId: null, serviceId: null, customerPhone: a.phone,
        clientName: a.name, notes: a.notes || null, startsAt: a.startsAt, endsAt: a.endsAt, confirmedBy: 'owner' });
      return { apt, cut };
    });
    for (const a of plan.appointments) {
      if (exists.get(businessId, a.startsAt, a.phone)) { out.skipped.push(a); continue; }
      try {
        const { apt, cut } = addOne(a);
        out.created.push({ ...a, id: apt.id });
        out.shortened.push(...cut);
      } catch (e) {
        out.failed.push({ ...a, reason: e.message === 'SLOT_TAKEN' ? 'ya hay un turno en ese horario' : e.message === 'SLOT_BLOCKED' ? 'ese horario está bloqueado' : e.message });
      }
    }
    const blockExists = db.prepare('SELECT id FROM agenda_blocks WHERE business_id = ? AND starts_at = ? AND reason = ?');
    for (const b of plan.blocks) {
      if (blockExists.get(businessId, b.startsAt, b.reason)) { out.blocksSkipped++; continue; }
      createAgendaBlock(businessId, { startsAt: b.startsAt, endsAt: b.endsAt, reason: b.reason });
      out.blocks++;
    }
    if (!apply) throw _DRY_RUN;
  });
  try { run(); } catch (e) { if (e !== _DRY_RUN) throw e; }
  return out;
}

function cancelAppointment(id, cancelledBy, reason = null) {
  const r = db.prepare(`
    UPDATE agenda_appointments
    SET status = 'cancelled',
        cancelled_by = ?,
        cancel_reason = ?,
        updated_at = datetime('now')
    WHERE id = ? AND status = 'confirmed'
  `).run(cancelledBy, reason, id);
  console.log(`[agenda] cancelled id=${id} by=${cancelledBy} rows=${r.changes}`);
  return r.changes > 0;
}

const rescheduleAppointment = db.transaction(({
  oldId, businessId, customerPhone, conversationId, serviceId,
  clientName, notes, startsAt, endsAt, confirmedBy = null,
}) => {
  const old = db.prepare(`
    SELECT id FROM agenda_appointments
    WHERE id = ? AND business_id = ? AND customer_phone = ? AND status = 'confirmed'
  `).get(oldId, businessId, customerPhone);
  if (!old) {
    throw Object.assign(new Error('APPOINTMENT_NOT_FOUND'), { appointmentId: oldId });
  }
  assertSlotAvailable(businessId, startsAt, endsAt, oldId);
  // Free the old slot first, then book the new one (same transaction: if the insert fails, the old one
  // stays confirmed). This way the new time may overlap the appointment being moved (e.g. 10:00 → 10:15).
  db.prepare(`
    UPDATE agenda_appointments
    SET status = 'cancelled', cancelled_by = 'client',
        cancel_reason = 'rescheduled', updated_at = datetime('now')
    WHERE id = ?
  `).run(oldId);
  const r = db.prepare(`
    INSERT INTO agenda_appointments
      (business_id, conversation_id, service_id, customer_phone,
       client_name, notes, starts_at, ends_at, confirmed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    businessId, conversationId ?? null, serviceId ?? null, customerPhone,
    clientName ?? null, notes ?? null, startsAt, endsAt, confirmedBy ?? null,
  );
  console.log(`[agenda] rescheduled oldId=${oldId} → newId=${r.lastInsertRowid} biz=${businessId}`);
  return getAppointmentById(r.lastInsertRowid);
});

function setAgendaEnabled(businessId, enabled) {
  db.prepare('UPDATE businesses SET agenda_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

// First activation of the agenda: the assistant confirms on its own by default. Businesses that
// already had the agenda on before migration 042 (agenda_legacy) are never switched from here.
function applyAgendaActivationDefaults(businessId) {
  return db.prepare(`
    UPDATE businesses SET agenda_auto_confirm = 1
    WHERE id = ? AND agenda_auto_confirm IS NULL AND agenda_legacy = 0
  `).run(businessId).changes > 0;
}

function setAgendaAutoConfirm(businessId, enabled) {
  db.prepare('UPDATE businesses SET agenda_auto_confirm = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

function setAgendaCapacity(businessId, capacity) {
  db.prepare('UPDATE businesses SET agenda_capacity = ? WHERE id = ?').run(capacity, businessId);
}

function setAgendaServiceDuration(serviceId, businessId, durationMin) {
  return db.prepare(`
    UPDATE agenda_services SET duration_min = ?, updated_at = datetime('now')
    WHERE id = ? AND business_id = ? AND active = 1
  `).run(durationMin, serviceId, businessId).changes > 0;
}

function setAgendaCancelMinBefore(businessId, minutes) {
  db.prepare('UPDATE businesses SET agenda_cancel_min_before = ? WHERE id = ?').run(minutes, businessId);
}

// Cambia la duración, el servicio, la nota, el nombre o el celular de un turno confirmado. La
// hora de inicio no cambia (para eso está "Mover"), así que no hay que avisarle nada al cliente.
const updateAppointmentDetails = db.transaction((id, businessId, { endsAt, serviceId, notes, clientName, customerPhone } = {}) => {
  const apt = db.prepare("SELECT * FROM agenda_appointments WHERE id = ? AND business_id = ? AND status = 'confirmed'").get(id, businessId);
  if (!apt) throw Object.assign(new Error('APPOINTMENT_NOT_FOUND'), { appointmentId: id });
  if (endsAt !== undefined && endsAt !== apt.ends_at) {
    if (endsAt <= apt.starts_at) throw new Error('BAD_DURATION');
    if (endsAt > apt.ends_at) assertSlotAvailable(businessId, apt.starts_at, endsAt, id);
    db.prepare("UPDATE agenda_appointments SET ends_at = ?, updated_at = datetime('now') WHERE id = ?").run(endsAt, id);
  }
  if (serviceId !== undefined) db.prepare("UPDATE agenda_appointments SET service_id = ?, updated_at = datetime('now') WHERE id = ?").run(serviceId, id);
  if (notes !== undefined) db.prepare("UPDATE agenda_appointments SET notes = ?, updated_at = datetime('now') WHERE id = ?").run(notes || null, id);
  if (clientName !== undefined) db.prepare("UPDATE agenda_appointments SET client_name = ?, updated_at = datetime('now') WHERE id = ?").run(clientName || null, id);
  if (customerPhone !== undefined && customerPhone !== apt.customer_phone) {
    // Otro celular es otra persona: el turno deja de estar atado a la conversación del número
    // anterior, y el recordatorio (si ya había salido al número equivocado) vuelve a quedar
    // pendiente para que le llegue al número correcto.
    db.prepare(`UPDATE agenda_appointments SET customer_phone = ?, conversation_id = NULL, reminder_sent_at = NULL,
      reminder_error = NULL, updated_at = datetime('now') WHERE id = ?`).run(customerPhone, id);
  }
  return getAppointmentById(id);
});

const rescheduleAppointmentByOwner = db.transaction(({
  oldId, businessId, serviceId, startsAt, endsAt,
}) => {
  const old = db.prepare(`
    SELECT id, customer_phone, conversation_id, client_name, notes
    FROM agenda_appointments
    WHERE id = ? AND business_id = ? AND status = 'confirmed'
  `).get(oldId, businessId);
  if (!old) throw Object.assign(new Error('APPOINTMENT_NOT_FOUND'), { appointmentId: oldId });

  assertSlotAvailable(businessId, startsAt, endsAt, oldId);

  // Same order as rescheduleAppointment: free the old slot, then book the new one (one transaction).
  db.prepare(`
    UPDATE agenda_appointments
    SET status = 'cancelled', cancelled_by = 'owner',
        cancel_reason = 'rescheduled', updated_at = datetime('now')
    WHERE id = ?
  `).run(oldId);

  const r = db.prepare(`
    INSERT INTO agenda_appointments
      (business_id, conversation_id, service_id, customer_phone, client_name, notes, starts_at, ends_at, confirmed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner')
  `).run(businessId, old.conversation_id ?? null, serviceId ?? null, old.customer_phone,
    old.client_name ?? null, old.notes ?? null, startsAt, endsAt);

  console.log(`[agenda] owner-rescheduled oldId=${oldId} → newId=${r.lastInsertRowid} biz=${businessId}`);
  return getAppointmentById(r.lastInsertRowid);
});

// The customer said their name: put it on their upcoming appointments that have no name or that
// carry the previous one (e.g. the WhatsApp profile name). A name the owner typed by hand that is
// different is left alone.
function setUpcomingAppointmentsClientName(businessId, customerPhone, name, previousName = null) {
  return db.prepare(`
    UPDATE agenda_appointments SET client_name = ?, updated_at = datetime('now')
    WHERE business_id = ? AND customer_phone = ? AND status = 'confirmed' AND starts_at > ?
      AND (client_name IS NULL OR client_name = '' OR client_name = ?)
  `).run(name, businessId, customerPhone, new Date().toISOString(), previousName ?? '').changes;
}

function updateAppointmentNotification(id, fields = {}) {
  const { clientNotifiedAt, ownerNotifiedAt, waNotifyStatus, waNotifyReason, reminderSentAt } = fields;
  if (clientNotifiedAt !== undefined)
    db.prepare(`UPDATE agenda_appointments SET client_notified_at = ?, updated_at = datetime('now') WHERE id = ?`).run(clientNotifiedAt, id);
  if (ownerNotifiedAt !== undefined)
    db.prepare(`UPDATE agenda_appointments SET owner_notified_at = ?, updated_at = datetime('now') WHERE id = ?`).run(ownerNotifiedAt, id);
  if (waNotifyStatus !== undefined)
    db.prepare(`UPDATE agenda_appointments SET wa_notify_status = ?, updated_at = datetime('now') WHERE id = ?`).run(waNotifyStatus, id);
  if (waNotifyReason !== undefined)
    db.prepare(`UPDATE agenda_appointments SET wa_notify_reason = ?, updated_at = datetime('now') WHERE id = ?`).run(waNotifyReason, id);
  if (reminderSentAt !== undefined)
    db.prepare(`UPDATE agenda_appointments SET reminder_sent_at = ?, updated_at = datetime('now') WHERE id = ?`).run(reminderSentAt, id);
}

// ── End Agenda ─────────────────────────────────────────────────────────────────

function markBookingNotified(bookingId) {
  db.prepare(`
    UPDATE pending_bookings SET notified_at = datetime('now'), updated_at = datetime('now') WHERE id = ?
  `).run(bookingId);
}

function markBookingReminderSent(bookingId) {
  db.prepare(`
    UPDATE pending_bookings SET reminder_sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?
  `).run(bookingId);
}

// Returns bookings that should trigger a timeout action.
// firstTimeoutMinutes: minutes before sending reminder (default 240 = 4h)
// expireMinutes: minutes before expiring after reminder (default 120 = 2h)
function getBookingsNeedingTimeout({ firstTimeoutMinutes = 240, expireMinutes = 120 } = {}) {
  return db.prepare(`
    SELECT * FROM pending_bookings
    WHERE status = 'pending'
      AND (
        (notified_at IS NOT NULL AND reminder_sent_at IS NULL
          AND notified_at <= datetime('now', ? || ' minutes'))
        OR
        (reminder_sent_at IS NOT NULL
          AND reminder_sent_at <= datetime('now', ? || ' minutes'))
      )
    ORDER BY created_at ASC
  `).all(`-${firstTimeoutMinutes}`, `-${expireMinutes}`)
    .map(r => ({ ...r, slots: JSON.parse(r.slots) }));
}

// --- booking_state on conversations ---

function setBookingState(conversationId, state) {
  db.prepare('UPDATE conversations SET booking_state = ? WHERE id = ?')
    .run(state ? JSON.stringify(state) : null, conversationId);
}

function getBookingState(conversationId) {
  const row = db.prepare('SELECT booking_state FROM conversations WHERE id = ?').get(conversationId);
  if (!row?.booking_state) return null;
  return JSON.parse(row.booking_state);
}

// --- silent window ---

function setSilentUntil(businessId, isoUtc) {
  db.prepare('UPDATE businesses SET silent_until = ? WHERE id = ?').run(isoUtc, businessId);
}

function clearSilentUntil(businessId) {
  db.prepare('UPDATE businesses SET silent_until = NULL WHERE id = ?').run(businessId);
}

function setConversationSilent(conversationId, val) {
  db.prepare('UPDATE conversations SET silent = ? WHERE id = ?').run(val ? 1 : 0, conversationId);
}

// --- excluded contacts ---

const EXCLUDED_CONTACTS_LIMIT = 500;

function normalizeContactPhone(phone) {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, '');
  // Uruguay local 9 digits with leading 0: 098323308 → 59898323308
  if (digits.startsWith('0') && digits.length === 9) {
    digits = '598' + digits.slice(1);
  // Uruguay mobile 8 digits without leading 0: 98323308 → 59898323308
  } else if (digits.startsWith('9') && digits.length === 8) {
    digits = '598' + digits;
  }
  return digits || null;
}

function isPhoneExcluded(businessId, normalizedPhone) {
  return !!db.prepare(
    'SELECT 1 FROM excluded_contacts WHERE business_id = ? AND phone = ? LIMIT 1'
  ).get(businessId, normalizedPhone);
}

function addExcludedContact(businessId, rawPhone, source) {
  const phone = normalizeContactPhone(rawPhone);
  if (!phone) return { ok: false, error: 'phone_invalid' };
  const existing = db.prepare(
    'SELECT 1 FROM excluded_contacts WHERE business_id = ? AND phone = ? LIMIT 1'
  ).get(businessId, phone);
  if (existing) return { ok: true, duplicate: true };
  const count = db.prepare(
    'SELECT COUNT(*) as n FROM excluded_contacts WHERE business_id = ?'
  ).get(businessId).n;
  if (count >= EXCLUDED_CONTACTS_LIMIT) return { ok: false, error: 'limit_reached' };
  db.transaction(() => {
    db.prepare(
      'INSERT OR IGNORE INTO excluded_contacts (business_id, phone, source) VALUES (?, ?, ?)'
    ).run(businessId, phone, source || null);
    db.prepare(
      'INSERT INTO excluded_contacts_audit (business_id, phone, action, source) VALUES (?, ?, ?, ?)'
    ).run(businessId, phone, 'add', source || null);
  })();
  return { ok: true };
}

function removeExcludedContact(businessId, rawPhone, source) {
  const phone = normalizeContactPhone(rawPhone);
  if (!phone) return { ok: false, error: 'phone_invalid' };
  const row = db.prepare(
    'SELECT 1 FROM excluded_contacts WHERE business_id = ? AND phone = ?'
  ).get(businessId, phone);
  if (!row) return { ok: false, error: 'not_found' };
  db.transaction(() => {
    db.prepare(
      'DELETE FROM excluded_contacts WHERE business_id = ? AND phone = ?'
    ).run(businessId, phone);
    db.prepare(
      'INSERT INTO excluded_contacts_audit (business_id, phone, action, source) VALUES (?, ?, ?, ?)'
    ).run(businessId, phone, 'remove', source || null);
  })();
  return { ok: true };
}

function getExcludedContacts(businessId) {
  return db.prepare(
    'SELECT id, phone, source, created_at FROM excluded_contacts WHERE business_id = ? ORDER BY created_at DESC'
  ).all(businessId);
}

function bulkAddExcludedContacts(businessId, rawPhones, source) {
  let added = 0, duplicates = 0, invalid = 0, limitReached = false;
  const currentCount = db.prepare(
    'SELECT COUNT(*) as n FROM excluded_contacts WHERE business_id = ?'
  ).get(businessId).n;
  let available = EXCLUDED_CONTACTS_LIMIT - currentCount;
  for (const raw of rawPhones) {
    if (available <= 0) { limitReached = true; break; }
    const phone = normalizeContactPhone(raw);
    if (!phone) { invalid++; continue; }
    const existing = db.prepare(
      'SELECT 1 FROM excluded_contacts WHERE business_id = ? AND phone = ? LIMIT 1'
    ).get(businessId, phone);
    if (existing) { duplicates++; continue; }
    db.transaction(() => {
      db.prepare(
        'INSERT OR IGNORE INTO excluded_contacts (business_id, phone, source) VALUES (?, ?, ?)'
      ).run(businessId, phone, source || null);
      db.prepare(
        'INSERT INTO excluded_contacts_audit (business_id, phone, action, source) VALUES (?, ?, ?, ?)'
      ).run(businessId, phone, 'add', source || null);
    })();
    added++;
    available--;
  }
  return { added, duplicates, invalid, limitReached };
}

// --- owner alert log ---

// Returns true if an alert of this kind was sent for this conv in the last windowSeconds
function ownerAlertRecentlySent(conversationId, kind, windowSeconds) {
  const cutoff = Math.floor(Date.now() / 1000) - windowSeconds;
  const row = db.prepare(
    'SELECT 1 FROM owner_alert_log WHERE conversation_id = ? AND kind = ? AND sent_at > ? LIMIT 1'
  ).get(conversationId, kind, cutoff);
  return !!row;
}

// Returns true if an admin alert of this kind was sent for this business in the last windowSeconds
function adminAlertRecentlySent(businessId, kind, windowSeconds) {
  const cutoff = Math.floor(Date.now() / 1000) - windowSeconds;
  const row = db.prepare(
    'SELECT 1 FROM owner_alert_log WHERE business_id = ? AND conversation_id IS NULL AND kind = ? AND sent_at > ? LIMIT 1'
  ).get(businessId, kind, cutoff);
  return !!row;
}

function recordOwnerAlert(businessId, conversationId, kind) {
  db.prepare(
    'INSERT INTO owner_alert_log (business_id, conversation_id, kind, sent_at) VALUES (?, ?, ?, ?)'
  ).run(businessId, conversationId ?? null, kind, Math.floor(Date.now() / 1000));
}

// Returns true if any owner alert of this kind was sent for this business (any conv) in the last windowSeconds
function businessOwnerAlertRecentlySent(businessId, kind, windowSeconds) {
  const cutoff = Math.floor(Date.now() / 1000) - windowSeconds;
  const row = db.prepare(
    'SELECT 1 FROM owner_alert_log WHERE business_id = ? AND kind = ? AND sent_at > ? LIMIT 1'
  ).get(businessId, kind, cutoff);
  return !!row;
}

function recordRuntimeConfigAudit(key, oldValue, newValue, changedBy) {
  db.prepare(
    'INSERT INTO runtime_config_audit (key, old_value, new_value, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)'
  ).run(key, oldValue ?? null, newValue ?? null, changedBy ?? null, Math.floor(Date.now() / 1000));
}

function getLastMailTest() {
  return db.prepare('SELECT called_at FROM mail_test_log ORDER BY id DESC LIMIT 1').get() || null;
}

function recordMailTest(result) {
  db.prepare('INSERT INTO mail_test_log (called_at, result) VALUES (?, ?)').run(
    Math.floor(Date.now() / 1000),
    JSON.stringify(result)
  );
}

module.exports = {
  setUserPhone,
  setStyleProfile,
  setWebsiteSummary,
  saveVoiceConsent,
  setVoiceConfig,
  setVoiceStyle,
  setVoiceIdByAdmin,
  setVoiceInstructions,
  setVoiceIdByOwner,
  addAudioCost,
  getMonthlyAudioCostUsd,
  incrementVoicePreviews,
  getVoicePreviewsToday,
  createUser,
  getUserByEmail,
  changeUserEmail,
  setPlanCortesia,
  getUserById,
  getUserByBusinessId,
  getBusinessByCrmUserId,
  createCrmBusiness,
  createPartnerLoginToken,
  getPartnerLoginToken,
  markPartnerLoginTokenUsed,
  createEmbedSession,
  getEmbedSession,
  purgeExpiredEmbedSessions,
  getMonthlyConvCount,
  getMonthlyUsage,
  setCrmCapOwnerNotified,
  setAudioCapNotifiedMonth,
  setCrmQuota,
  getPartnerUsageByMonth,
  markConversationPausedByCrmCap,
  upsertBusiness,
  getBusinessById,
  getBusinessByWhatsappNumber,
  getBusinessByPhoneNumberId, getBusinessByWabaId,
  getBusinessByIgUserId, getInstagramToken, saveInstagramConnection, updateInstagramToken,
  setInstagramTokenStatus, clearInstagramConnection, setInstagramEnabled, getInstagramConnectedBusinesses,
  markInstagramRequested, getInstagramAdminList,
  getBusinessByUserId,
  setUserBusiness,
  ensureBusinessForUser,
  getConversationsByBusinessId,
  getConversationCountByBusinessId,
  getLastCustomerMessage,
  getConversationById,
  getOrCreateConversation,
  addMessage,
  getLastUserMessageAt,
  getConversationHistory, getRecentConversationHistory, isOnFreeTrial, TRIAL_PLANS,
  getConversationMessagesForPanel,
  setMessageMedia,
  getMessageMedia,
  takeExpiredMessageMedia,
  takeConversationMedia,
  setConversationContactName,
  getLastUserMessageAtForPhone,
  setAppointmentNoticeText,
  markConversationPaused,
  markConversationResumed,
  resetConversation,
  setNeedsHuman,
  setHumanPaused,
  setOwnerReplyPaused,
  clearHumanPause,
  setOwnerPaused, autoResumeOwnerPaused, setOwnerPauseHours, softDeleteConversation,
  getAssistantMessagesSince, setMaxPricesPerClient, setOwnerRulesWarning,
  getConversationsNeedingHumanResume,
  autoResumeExpiredConversations,
  getDailyConversationStats,
  getTodayStats,
  getDailyMessageStats,
  setConversationLabel,
  setBusinessDocument,
  clearBusinessDocument,
  upgradePlan,
  setSubscriptionStatus,
  savePayment,
  savePendingPayment,
  isPaymentProcessed, isPaymentKnown, getRepliesForAudit, getMessagesBefore, getUnansweredConversations,
  getPendingPayments,
  getAllBusinesses,
  getGlobalStats,
  getBusinessAdminMetrics,
  getPlanCounts,
  setReplyGuards, getDemoBusinessBySlug, setDemoConfig, setDemoOptions, isMigrationApplied, markMigrationApplied, countDemoUserMessages, getDemoMessages, getDemoTranscripts,
  saveWabaCredentials,
  clearWabaCredentials,
  setWaPaymentConfirmed,
  setBookingEnabled,
  getTrialMessageCount,
  getTrialConversationCount,
  setTrialWarnedAt,
  setTrialGraceStartedAt,
  setTrialGraceNotifiedAt,
  setTrialEndedNotifiedAt,
  markConversationPausedByTrial,
  resumeTrialPausedConversations,
  getTrialBusinesses,
  trialEmailAlreadySent,
  claimTrialEmail,
  releaseTrialEmail,
  setBillingData,
  setBillingNotifiedAt,
  createBooking,
  getBookingById,
  getBookingByCode,
  getPendingBookingsByBusiness,
  confirmBooking,
  rejectBooking,
  cancelBooking,
  expireBooking,
  // agenda
  getAgendaCapacity, getAgendaBlocksInRange, createAgendaBlock, deleteAgendaBlock, assertSlotAvailable,
  setUpcomingAppointmentsClientName,
  applyAgendaActivationDefaults, setAgendaAutoConfirm, setAgendaCapacity, setAgendaServiceDuration,
  createAgendaService,
  getAgendaServices,
  getAgendaServiceById,
  getFutureAppointmentsForService,
  deactivateAgendaService,
  getAppointmentById,
  getUpcomingAppointmentsForPhone,
  getConfirmedAppointmentsInRange,
  getAppointmentsForBusiness,
  setBusinessOwnerRules, setAgendaTeamOnly,
  setBusinessSpecialDays, setBusinessHours, adminReplaceBusinessText, adminFindMessages, adminConversationTail, upsertAgendaServiceByName, renameAgendaService, updateAppointmentDetails,
  getBusinessIdByPayerEmail, addMpPayerEmail, getUnassignedPendingPayments, assignPendingPayment,
  importAgendaPlan, getAgendaClients, getAgendaClientAppointments, setAgendaReminders, getBusinessesWithAgendaReminders,
  getAppointmentsNeedingReminder, markAppointmentReminder, countAgendaReminderStats,
  getAgendaKnownClients,
  createAppointment,
  cancelAppointment,
  rescheduleAppointment,
  setAgendaEnabled,
  setAgendaCancelMinBefore,
  rescheduleAppointmentByOwner,
  updateAppointmentNotification,
  markBookingNotified,
  markBookingReminderSent,
  getBookingsNeedingTimeout,
  setBookingState,
  getBookingState,
  setWeeklySummaryEnabled,
  setBotPaused,
  setConfigChatEnabled,
  saveConfigDraft,
  getConfigDraft,
  clearConfigDraft,
  getWeeklyStats,
  getReportMessageStats, getReportCustomerMessageTimes, getReportAiReplyTimes, getReportAppointments, getReportFirstActivity,
  getBusinessesWithWeeklySummary,
  setRuntimeConfig,
  getRuntimeConfig,
  logError,
  getRecentErrors, getErrorsFiltered,
  checkpoint,
  backupToFile,
  closeDb,
  setKapsoCustomerId,
  setKapsoSetupLinkId,
  setKapsoConnectStartedAt,
  setKapsoIncompleteAlertedAt,
  getBusinessesWithIncompleteKapso,
  getBusinessByKapsoCustomerId,
  getBusinessDocuments,
  getBusinessDocumentTexts,
  addBusinessDocument,
  deleteBusinessDocument,
  addBusinessImage,
  getBusinessImages,
  deleteBusinessImage,
  setFlyersEnabled,
  setAdsOnlyMode,
  isAdContact,
  markAdContact,
  hasConversationWith,
  getSentImages,
  markImageSent,
  getSentPartnerCards,
  markPartnerCardSent,
  appendToMessage,
  getTagsByBusiness,
  createTag,
  deleteTag,
  setConversationTags,
  getConversationTags,
  ensureDefaultTags,
  tryMarkProcessed,
  deleteProcessedMessage,
  purgeOldProcessedMessages,
  setSilentUntil,
  clearSilentUntil,
  setConversationSilent,
  normalizeContactPhone,
  isPhoneExcluded,
  addExcludedContact,
  removeExcludedContact,
  getExcludedContacts,
  bulkAddExcludedContacts,
  logClaudeUsage,
  setClaudeUsageTtsChars,
  getClaudeUsageDailySummary,
  getClaudeUsageByBusiness,
  markConversationPausedByKeyword,
  recordKeywordPauseReply,
  setPauseNotifiedAt,
  setPauseFollowupSent,
  setPause24hSent,
  getKeywordPausedNeedingFollowup,
  getKeywordPausedNeeding24h,
  getConnectedBusinesses,
  setWaSilenceAlertedAt,
  clearWaSilenceAlertedAt,
  setWaHealthAlertedAt,
  clearWaHealthAlertedAt,
  purgeOldErrorLog,
  getLastWebhookInboundAt,
  getRecentWaStatusFailed,
  insertEsPending, getActivePendingBusinesses, deleteEsPending, cleanExpiredEsPending,
  incrementAnthropicCall,
  incrementElevenLabsChars,
  getSpendingToday,
  incrementPreviewCall,
  getPreviewSpendingToday,
  setSpendingCapOwnerNotified,
  setSpendingCapNeedsAttention,
  getConvAssistantCountLastHour,
  setSpendingCapNotified,
  createPasswordResetToken,
  getPasswordResetToken,
  markPasswordResetTokenUsed,
  changeUserPassword,
  // demo generator
  createDemo,
  getDemo,
  patchDemo,
  incrementDemoMsgCount,
  getDemoDailyCountByIp,
  getDemoDailyCountByPhone,
  getDemoDailyGlobalCount,
  logDemoCost,
  getDemoFlowSession,
  upsertDemoFlowSession,
  deleteDemoFlowSession,
  getDemosForFollowup,
  getUserByPhone,
  ownerAlertRecentlySent,
  adminAlertRecentlySent,
  recordOwnerAlert,
  businessOwnerAlertRecentlySent,
  recordRuntimeConfigAudit,
  getLastMailTest,
  recordMailTest,
};

function setWeeklySummaryEnabled(businessId, enabled) {
  db.prepare('UPDATE businesses SET weekly_summary_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

// Owner master switch. paused=true → bot replies to no customer. Scoped by caller to
// the owner's own business, so one business can never pause another.
function setBotPaused(businessId, paused) {
  db.prepare('UPDATE businesses SET bot_paused = ?, bot_paused_at = ? WHERE id = ?')
    .run(paused ? 1 : 0, paused ? new Date().toISOString() : null, businessId);
}

// Flag del chat configurador (Fase 2). Lo prende/apaga un admin por negocio.
function setConfigChatEnabled(businessId, enabled) {
  db.prepare('UPDATE businesses SET config_chat_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

// ─── Borrador del configurador (Fase 1) ───────────────────────────────────────
// Reemplaza el borrador 'pending' del negocio por el nuevo set de filas.
// No toca businesses/users: el "Aplicar" es Fase 2.
function saveConfigDraft(businessId, rows) {
  const del = db.prepare("DELETE FROM config_drafts WHERE business_id = ? AND status = 'pending'");
  const ins = db.prepare(
    "INSERT INTO config_drafts (business_id, field, value, source, confidence, needs_confirm) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const tx = db.transaction((bid, rws) => {
    del.run(bid);
    for (const r of rws) {
      const value = r.value == null ? null : (typeof r.value === 'string' ? r.value : JSON.stringify(r.value));
      ins.run(bid, r.field, value, r.source || null, r.confidence == null ? null : r.confidence, r.needs_confirm ? 1 : 0);
    }
  });
  tx(businessId, rows || []);
}

function getConfigDraft(businessId) {
  return db.prepare("SELECT * FROM config_drafts WHERE business_id = ? AND status = 'pending' ORDER BY id").all(businessId);
}

function clearConfigDraft(businessId) {
  db.prepare('DELETE FROM config_drafts WHERE business_id = ?').run(businessId);
}

function addBusinessImage(businessId, label, filePath) {
  return db.prepare(
    'INSERT INTO business_images (business_id, label, file_path) VALUES (?, ?, ?)'
  ).run(businessId, label, filePath);
}

function getBusinessImages(businessId) {
  return db.prepare(
    'SELECT id, label, file_path, created_at FROM business_images WHERE business_id = ? ORDER BY created_at ASC'
  ).all(businessId);
}

// "Solo anuncios" (interruptor por negocio, ver src/ads-only.js).
function setAdsOnlyMode(businessId, mode) {
  const m = ['off', 'registro', 'on'].includes(mode) ? mode : 'off';
  db.prepare('UPDATE businesses SET ads_only_mode = ? WHERE id = ?').run(m, businessId);
}

// True when this contact is recorded as "its first message came from a Meta ad".
function isAdContact(businessId, customerId) {
  try {
    return !!db.prepare('SELECT 1 FROM ad_contacts WHERE business_id = ? AND customer_id = ?').get(businessId, String(customerId));
  } catch (_) { return false; }
}

function markAdContact(businessId, customerId) {
  db.prepare('INSERT OR IGNORE INTO ad_contacts (business_id, customer_id) VALUES (?, ?)').run(businessId, String(customerId));
}

// True when the business already has a conversation with this contact (even a deleted one).
function hasConversationWith(businessId, customerId) {
  return !!db.prepare('SELECT 1 FROM conversations WHERE business_id = ? AND customer_id = ? LIMIT 1').get(businessId, String(customerId));
}

// Flyers (interruptor por negocio): qué imágenes ya se mandaron en una conversación.
function setFlyersEnabled(businessId, enabled) {
  db.prepare('UPDATE businesses SET flyers_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, businessId);
}

function getSentImages(conversationId) {
  try {
    return db.prepare('SELECT image_id, label FROM conversation_sent_images WHERE conversation_id = ?').all(conversationId);
  } catch (_) { return []; }
}

// Propiedades del socio ya mandadas como tarjeta en esta conversación, en el orden en que salieron.
function getSentPartnerCards(conversationId) {
  try {
    return db.prepare('SELECT ref, title FROM conversation_sent_partner_cards WHERE conversation_id = ? ORDER BY rowid').all(conversationId);
  } catch (_) { return []; }
}

function markPartnerCardSent(conversationId, ref, title) {
  db.prepare('INSERT OR IGNORE INTO conversation_sent_partner_cards (conversation_id, ref, title) VALUES (?, ?, ?)')
    .run(conversationId, ref, title || null);
}

// Suma texto al final de un mensaje ya guardado (las tarjetas que salieron después de la respuesta).
function appendToMessage(messageId, extra) {
  if (!messageId || !extra) return;
  db.prepare('UPDATE messages SET content = content || ? WHERE id = ?').run(String(extra), messageId);
}

function markImageSent(conversationId, imageId, label) {
  db.prepare('INSERT OR IGNORE INTO conversation_sent_images (conversation_id, image_id, label) VALUES (?, ?, ?)')
    .run(conversationId, imageId, label || null);
}

function deleteBusinessImage(businessId, imageId) {
  const row = db.prepare(
    'SELECT file_path FROM business_images WHERE id = ? AND business_id = ?'
  ).get(imageId, businessId);
  if (!row) return null;
  db.prepare('DELETE FROM business_images WHERE id = ? AND business_id = ?').run(imageId, businessId);
  return row.file_path;
}

const DOC_CAP_CHARS = 12000;

function getBusinessDocuments(businessId) {
  return db.prepare(
    'SELECT id, name, length(text) AS charCount, created_at FROM business_documents WHERE business_id = ? ORDER BY created_at ASC'
  ).all(businessId);
}

function getBusinessDocumentTexts(businessId) {
  return db.prepare(
    'SELECT name, text FROM business_documents WHERE business_id = ? ORDER BY created_at ASC'
  ).all(businessId);
}

function addBusinessDocument(businessId, name, text) {
  const { total } = db.prepare(
    'SELECT COALESCE(SUM(length(text)), 0) AS total FROM business_documents WHERE business_id = ?'
  ).get(businessId);
  if (total + text.length > DOC_CAP_CHARS) {
    return { error: 'cap_exceeded', remaining: DOC_CAP_CHARS - total };
  }
  const result = db.prepare(
    'INSERT INTO business_documents (business_id, name, text) VALUES (?, ?, ?)'
  ).run(businessId, name, text);
  return { id: result.lastInsertRowid };
}

function deleteBusinessDocument(businessId, docId) {
  const row = db.prepare(
    'SELECT id FROM business_documents WHERE id = ? AND business_id = ?'
  ).get(docId, businessId);
  if (!row) return false;
  db.prepare('DELETE FROM business_documents WHERE id = ? AND business_id = ?').run(docId, businessId);
  return true;
}

function setKapsoCustomerId(businessId, kapsoCustomerId) {
  db.prepare('UPDATE businesses SET kapso_customer_id = ? WHERE id = ?').run(kapsoCustomerId, businessId);
}

function setKapsoSetupLinkId(businessId, setupLinkId) {
  db.prepare('UPDATE businesses SET kapso_setup_link_id = ? WHERE id = ?').run(setupLinkId, businessId);
}

function getBusinessByKapsoCustomerId(kapsoCustomerId) {
  return db.prepare('SELECT * FROM businesses WHERE kapso_customer_id = ?').get(kapsoCustomerId);
}

function setKapsoConnectStartedAt(businessId) {
  db.prepare('UPDATE businesses SET kapso_connect_started_at = datetime(\'now\') WHERE id = ? AND kapso_connect_started_at IS NULL').run(businessId);
}

function setKapsoIncompleteAlertedAt(businessId) {
  db.prepare('UPDATE businesses SET kapso_incomplete_alerted_at = datetime(\'now\') WHERE id = ?').run(businessId);
}

function getBusinessesWithIncompleteKapso() {
  return db.prepare(`
    SELECT b.* FROM businesses b
    WHERE b.kapso_customer_id IS NOT NULL
      AND b.phone_number_id IS NULL
      AND b.kapso_connect_started_at IS NOT NULL
      AND b.kapso_connect_started_at <= datetime('now', '-30 minutes')
      AND b.kapso_incomplete_alerted_at IS NULL
  `).all();
}

function getWeeklyStats(businessId) {
  const since = "datetime('now', '-7 days')";
  const aiReplies = db.prepare(`
    SELECT COUNT(*) as n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'assistant' AND m.created_at >= ${since}
  `).get(businessId).n;

  const escalated = db.prepare(`
    SELECT COUNT(DISTINCT c.id) as n FROM conversations c
    JOIN messages m ON m.conversation_id = c.id
    WHERE c.business_id = ? AND c.needs_attention = 1
      AND (c.paused_reason IS NULL OR c.paused_reason != 'owner_reply')
      AND m.created_at >= ${since}
  `).get(businessId).n;

  // Average seconds between consecutive user→assistant message pairs in the same conversation
  const avgSeconds = db.prepare(`
    SELECT AVG(diff) as avg FROM (
      SELECT (julianday(a.created_at) - julianday(u.created_at)) * 86400 as diff
      FROM messages u
      JOIN messages a ON a.conversation_id = u.conversation_id AND a.id = (
        SELECT id FROM messages
        WHERE conversation_id = u.conversation_id AND role = 'assistant' AND id > u.id
        ORDER BY id ASC LIMIT 1
      )
      JOIN conversations c ON c.id = u.conversation_id
      WHERE c.business_id = ? AND u.role = 'user' AND u.created_at >= ${since}
        AND (julianday(a.created_at) - julianday(u.created_at)) * 86400 < 120
    )
  `).get(businessId).avg;

  const autoResumed = db.prepare(`
    SELECT COUNT(*) as n FROM conversations
    WHERE business_id = ? AND auto_resumed_at >= unixepoch('now', '-7 days')
  `).get(businessId).n;

  return { aiReplies, escalated, avgSeconds: avgSeconds ? Math.round(avgSeconds) : null, autoResumed };
}

// ── Informe mensual (panel del dueño) ─────────────────────────────────────────
// Números crudos de un rango [desde, hasta). Los mensajes y el uso de IA guardan la hora como
// 'AAAA-MM-DD HH:MM:SS' en UTC; los turnos, como ISO con Z. Nunca se devuelve nada de costos.
function getReportMessageStats(businessId, fromSql, toSql) {
  // Conversaciones: la misma cuenta que el tope del plan (clientes distintos que escribieron).
  const conversations = db.prepare(`
    SELECT COUNT(DISTINCT m.conversation_id) AS n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND c.silent = 0 AND m.created_at >= ? AND m.created_at < ?
  `).get(businessId, fromSql, toSql).n;
  const customerMessages = db.prepare(`
    SELECT COUNT(*) AS n FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND c.silent = 0 AND m.created_at >= ? AND m.created_at < ?
  `).get(businessId, fromSql, toSql).n;
  // Personas que escribieron por primera vez: su primer mensaje cae en el rango.
  const newContacts = db.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT MIN(m.created_at) AS first_at FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.business_id = ? AND m.role = 'user' AND c.silent = 0
      GROUP BY m.conversation_id
    ) WHERE first_at >= ? AND first_at < ?
  `).get(businessId, fromSql, toSql).n;
  // Respuestas del asistente: una fila de uso por respuesta en una conversación (lo que escribe
  // el dueño a mano también se guarda como 'assistant', por eso no se cuenta por mensajes).
  const aiReplies = db.prepare(`
    SELECT COUNT(*) AS n FROM claude_usage u
    JOIN conversations c ON c.id = u.conversation_id
    WHERE u.business_id = ? AND c.business_id = u.business_id AND c.silent = 0 AND u.created_at >= ? AND u.created_at < ?
  `).get(businessId, fromSql, toSql).n;
  // Cuánto tarda en contestar: del mensaje del cliente a la respuesta siguiente (hasta 2 minutos;
  // más que eso es una conversación en pausa, no el asistente).
  const avg = db.prepare(`
    SELECT AVG(diff) AS avg FROM (
      SELECT (julianday(a.created_at) - julianday(u.created_at)) * 86400 AS diff
      FROM messages u
      JOIN conversations c ON c.id = u.conversation_id
      JOIN messages a ON a.conversation_id = u.conversation_id AND a.id = (
        SELECT id FROM messages
        WHERE conversation_id = u.conversation_id AND role = 'assistant' AND id > u.id
        ORDER BY id ASC LIMIT 1
      )
      WHERE c.business_id = ? AND u.role = 'user' AND c.silent = 0 AND u.created_at >= ? AND u.created_at < ?
        AND (julianday(a.created_at) - julianday(u.created_at)) * 86400 < 120
    )
  `).get(businessId, fromSql, toSql).avg;
  return { conversations, customerMessages, newContacts, aiReplies, avgReplySeconds: avg == null ? null : Math.max(1, Math.round(avg)) };
}
// Hora de cada mensaje de cliente y de cada respuesta del asistente del rango (para saber qué
// se contestó fuera del horario de atención).
function getReportCustomerMessageTimes(businessId, fromSql, toSql) {
  return db.prepare(`
    SELECT m.conversation_id, m.created_at FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND c.silent = 0 AND m.created_at >= ? AND m.created_at < ?
    ORDER BY m.created_at ASC LIMIT 200000
  `).all(businessId, fromSql, toSql);
}
function getReportAiReplyTimes(businessId, fromSql, toSql) {
  return db.prepare(`
    SELECT u.conversation_id, u.created_at FROM claude_usage u
    JOIN conversations c ON c.id = u.conversation_id
    WHERE u.business_id = ? AND c.business_id = u.business_id AND c.silent = 0 AND u.created_at >= ? AND u.created_at < ?
    ORDER BY u.created_at ASC LIMIT 200000
  `).all(businessId, fromSql, toSql);
}
// Turnos cuya fecha cae en el rango (confirmados y cancelados), con el nombre del servicio.
function getReportAppointments(businessId, fromIso, toIso) {
  return db.prepare(`
    SELECT a.id, a.status, a.cancelled_by, a.cancel_reason, a.conversation_id, a.starts_at, a.reminder_sent_at, s.name AS service_name
    FROM agenda_appointments a LEFT JOIN agenda_services s ON s.id = a.service_id
    WHERE a.business_id = ? AND a.starts_at >= ? AND a.starts_at < ?
  `).all(businessId, fromIso, toIso);
}
// Desde cuándo hay algo para mostrar: el primer mensaje de un cliente o el primer turno.
function getReportFirstActivity(businessId) {
  const m = db.prepare(`
    SELECT MIN(m.created_at) AS t FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.business_id = ? AND m.role = 'user' AND c.silent = 0
  `).get(businessId).t;
  const a = db.prepare('SELECT MIN(starts_at) AS t FROM agenda_appointments WHERE business_id = ?').get(businessId).t;
  return { firstMessageAt: m || null, firstAppointmentAt: a || null };
}

function getBusinessesWithWeeklySummary() {
  return db.prepare('SELECT * FROM businesses WHERE weekly_summary_enabled = 1 AND phone_number_id IS NOT NULL').all().map(b => ({
    ...b,
    wa_access_token: b.wa_access_token && ENC_KEY ? decrypt(b.wa_access_token) : b.wa_access_token,
  }));
}

function setRuntimeConfig(key, value) {
  db.prepare('INSERT OR REPLACE INTO runtime_config (key, value) VALUES (?, ?)').run(key, value);
}

function getRuntimeConfig(key) {
  const row = db.prepare('SELECT value FROM runtime_config WHERE key = ?').get(key);
  return row ? row.value : null;
}

function logError(context, err) {
  try {
    db.prepare('INSERT INTO error_log (context, message, stack) VALUES (?, ?, ?)').run(
      context,
      String(err?.message ?? err),
      String(err?.stack ?? '')
    );
  } catch (_) {}
}

// Audit contexts are high-volume and excluded from default error views.
// Query explicitly with ?context=agenda-audit to inspect them.
const _AUDIT_CONTEXTS = ['agenda-audit'];
const _AUDIT_EXCLUDE  = _AUDIT_CONTEXTS.map(c => `'${c}'`).join(', ');

function getRecentErrors(limit = 20) {
  return db.prepare(`SELECT * FROM error_log WHERE context NOT IN (${_AUDIT_EXCLUDE}) ORDER BY id DESC LIMIT ?`).all(limit);
}

const stmtErrorsAll     = db.prepare(`SELECT id, context, message, created_at FROM error_log WHERE context NOT IN (${_AUDIT_EXCLUDE}) ORDER BY id DESC LIMIT ?`);
const stmtErrorsByCtx   = db.prepare('SELECT id, context, message, created_at FROM error_log WHERE context = ? ORDER BY id DESC LIMIT ?');
function getErrorsFiltered(context, limit) {
  return context
    ? stmtErrorsByCtx.all(context, limit)
    : stmtErrorsAll.all(limit);
}

function checkpoint() {
  return db.pragma('wal_checkpoint(FULL)');
}

function backupToFile(destPath) {
  return db.backup(destPath);
}

function closeDb() {
  db.close();
}

// ── Webhook deduplication ────────────────────────────────────────────────────

const stmtMarkProcessed   = db.prepare('INSERT OR IGNORE INTO processed_messages (business_id, msg_id) VALUES (?, ?)');
const stmtDeleteProcessed = db.prepare('DELETE FROM processed_messages WHERE business_id = ? AND msg_id = ?');

function tryMarkProcessed(businessId, msgId) {
  return stmtMarkProcessed.run(businessId, msgId).changes === 1;
}

function deleteProcessedMessage(businessId, msgId) {
  stmtDeleteProcessed.run(businessId, msgId);
}

function purgeOldProcessedMessages() {
  db.prepare("DELETE FROM processed_messages WHERE created_at < datetime('now', '-7 days')").run();
}

// ── Claude usage logging ─────────────────────────────────────────────────────

function logClaudeUsage(businessId, conversationId, model, usage, write5m = 0, write1h = 0) {
  return db.prepare(`
    INSERT INTO claude_usage
      (business_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens,
       cache_write_tokens, cache_write_5m_tokens, cache_write_1h_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    businessId,
    conversationId ?? null,
    model,
    usage.input_tokens ?? 0,
    usage.output_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0,
    usage.cache_creation_input_tokens ?? 0,
    write5m,
    write1h
  ).lastInsertRowid;
}

function setClaudeUsageTtsChars(usageId, chars) {
  if (!usageId) return;
  db.prepare('UPDATE claude_usage SET tts_chars = ? WHERE id = ?').run(chars, usageId);
}

function getClaudeUsageDailySummary(days = 7) {
  return db.prepare(`
    SELECT
      date(created_at)                                          AS day,
      COUNT(*)                                                  AS replies,
      SUM(input_tokens)                                         AS input_tokens,
      SUM(output_tokens)                                        AS output_tokens,
      SUM(cache_read_tokens)                                    AS cache_read_tokens,
      SUM(cache_write_tokens)                                   AS cache_write_tokens,
      SUM(cache_write_5m_tokens)                               AS cache_write_5m_tokens,
      SUM(cache_write_1h_tokens)                               AS cache_write_1h_tokens,
      SUM(CASE WHEN tts_chars IS NOT NULL THEN 1 ELSE 0 END)   AS audio_replies,
      SUM(COALESCE(tts_chars, 0))                              AS total_tts_chars
    FROM claude_usage
    WHERE created_at >= datetime('now', ?)
    GROUP BY date(created_at)
    ORDER BY day DESC
  `).all(`-${days} days`);
}

function getClaudeUsageByBusiness(days = 30) {
  return db.prepare(`
    SELECT
      date(u.created_at)                                          AS day,
      u.business_id,
      b.name                                                      AS business_name,
      COUNT(*)                                                    AS replies,
      SUM(u.input_tokens)                                         AS input_tokens,
      SUM(u.output_tokens)                                        AS output_tokens,
      SUM(u.cache_read_tokens)                                    AS cache_read_tokens,
      SUM(u.cache_write_tokens)                                   AS cache_write_tokens,
      SUM(u.cache_write_5m_tokens)                               AS cache_write_5m_tokens,
      SUM(u.cache_write_1h_tokens)                               AS cache_write_1h_tokens,
      SUM(CASE WHEN u.tts_chars IS NOT NULL THEN 1 ELSE 0 END)   AS audio_replies,
      SUM(COALESCE(u.tts_chars, 0))                              AS total_tts_chars
    FROM claude_usage u
    JOIN businesses b ON b.id = u.business_id
    WHERE u.created_at >= datetime('now', ?)
    GROUP BY date(u.created_at), u.business_id
    ORDER BY day DESC, u.business_id
  `).all(`-${days} days`);
}

function getConnectedBusinesses() {
  return db.prepare(
    'SELECT id, name, whatsapp_number, phone_number_id, wa_connected_at, wa_silence_alerted_at, wa_health_alerted_at FROM businesses WHERE phone_number_id IS NOT NULL'
  ).all();
}

function setWaSilenceAlertedAt(businessId, epochSec) {
  db.prepare('UPDATE businesses SET wa_silence_alerted_at = ? WHERE id = ?').run(epochSec, businessId);
}

function clearWaSilenceAlertedAt(businessId) {
  db.prepare('UPDATE businesses SET wa_silence_alerted_at = NULL WHERE id = ?').run(businessId);
}

function setWaHealthAlertedAt(businessId, epochSec) {
  db.prepare('UPDATE businesses SET wa_health_alerted_at = ? WHERE id = ?').run(epochSec, businessId);
}

function clearWaHealthAlertedAt(businessId) {
  db.prepare('UPDATE businesses SET wa_health_alerted_at = NULL WHERE id = ?').run(businessId);
}

function purgeOldErrorLog() {
  return db.prepare(`DELETE FROM error_log WHERE created_at < datetime('now', '-30 days')`).run();
}

function getLastWebhookInboundAt(businessId) {
  const row = db.prepare(
    `SELECT created_at FROM error_log WHERE context = 'webhook-lookup' AND message LIKE ? AND message LIKE '%found=true%' ORDER BY id DESC LIMIT 1`
  ).get(`%business_id=${businessId}%`);
  return row?.created_at ?? null;
}

function getRecentWaStatusFailed(phoneNumberId) {
  const rows = db.prepare(
    `SELECT message, created_at FROM error_log WHERE context = 'wa-status-failed' AND message LIKE ? AND created_at > datetime('now', '-1 day') ORDER BY id DESC LIMIT 10`
  ).all(`%phone_number_id=${phoneNumberId}%`);
  return rows.map(r => {
    const code  = (r.message.match(/code=(\S+)/)          || [])[1] ?? null;
    const title = (r.message.match(/title=(.*?)(?:\s+msg=|\s+details=|$)/) || [])[1]?.trim() ?? null;
    return { code, title, at: r.created_at };
  });
}

const stmtInsertEsPending  = db.prepare('INSERT OR REPLACE INTO es_pending (business_id) VALUES (?)');
const stmtGetActivePending = db.prepare("SELECT business_id FROM es_pending WHERE created_at >= datetime('now', '-20 minutes')");
const stmtDeleteEsPending  = db.prepare('DELETE FROM es_pending WHERE business_id = ?');
const stmtCleanEsPending   = db.prepare("DELETE FROM es_pending WHERE created_at < datetime('now', '-20 minutes')");

function insertEsPending(businessId)  { stmtInsertEsPending.run(Number(businessId)); }
function getActivePendingBusinesses() { return stmtGetActivePending.all(); }
function deleteEsPending(businessId)  { stmtDeleteEsPending.run(Number(businessId)); }
function cleanExpiredEsPending()      { stmtCleanEsPending.run(); }

// ─── Demo generator ──────────────────────────────────────────────────────────

function createDemo({ slug, dataJson, sourceUrl, whatsappContacto, ip, durationMs, expiresAt }) {
  db.prepare(`
    INSERT INTO demos (slug, data_json, source_url, whatsapp_contacto, ip, duration_ms, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(slug, dataJson, sourceUrl, whatsappContacto ?? null, ip ?? null, durationMs ?? null, expiresAt);
  return db.prepare('SELECT * FROM demos WHERE slug = ?').get(slug);
}

function getDemo(slug) {
  return db.prepare('SELECT * FROM demos WHERE slug = ?').get(slug) || null;
}

function patchDemo(slug, dataJson) {
  db.prepare('UPDATE demos SET data_json = ? WHERE slug = ?').run(dataJson, slug);
}

function incrementDemoMsgCount(slug) {
  db.prepare('UPDATE demos SET msg_count = msg_count + 1 WHERE slug = ?').run(slug);
}

function getDemoDailyCountByIp(ip) {
  return db.prepare(
    "SELECT COUNT(*) as n FROM demos WHERE ip = ? AND datetime(created_at) >= datetime('now', '-1 day')"
  ).get(ip)?.n ?? 0;
}

function getDemoDailyCountByPhone(phone) {
  return db.prepare(
    "SELECT COUNT(*) as n FROM demos WHERE whatsapp_contacto = ? AND datetime(created_at) >= datetime('now', '-1 day')"
  ).get(phone)?.n ?? 0;
}

function getDemoDailyGlobalCount() {
  return db.prepare(
    "SELECT COUNT(*) as n FROM demos WHERE datetime(created_at) >= datetime('now', '-1 day')"
  ).get()?.n ?? 0;
}

function logDemoCost({ demoId, event, inTokens, outTokens }) {
  db.prepare('INSERT INTO demo_costs (demo_id, event, in_tokens, out_tokens) VALUES (?, ?, ?, ?)')
    .run(demoId ?? null, event, inTokens ?? 0, outTokens ?? 0);
}

function getDemoFlowSession(phone) {
  return db.prepare('SELECT * FROM demo_flow_sessions WHERE phone = ?').get(phone) || null;
}

function upsertDemoFlowSession(phone, state, demoSlug, extra = {}) {
  const now = new Date().toISOString();
  const existing = getDemoFlowSession(phone);
  if (existing) {
    db.prepare(`
      UPDATE demo_flow_sessions SET state = ?, demo_slug = ?, followup_sent = ?,
      followup_eligible_at = ?, updated_at = ? WHERE phone = ?
    `).run(
      state,
      demoSlug ?? existing.demo_slug,
      extra.followup_sent ?? existing.followup_sent,
      extra.followup_eligible_at ?? existing.followup_eligible_at,
      now, phone
    );
  } else {
    db.prepare(`
      INSERT INTO demo_flow_sessions (phone, state, demo_slug, followup_eligible_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(phone, state, demoSlug ?? null, extra.followup_eligible_at ?? null, now, now);
  }
  return getDemoFlowSession(phone);
}

function deleteDemoFlowSession(phone) {
  db.prepare('DELETE FROM demo_flow_sessions WHERE phone = ?').run(phone);
}

// Returns sessions eligible for follow-up: state=listo, not sent, 2h elapsed, still within 22h
function getDemosForFollowup() {
  return db.prepare(`
    SELECT * FROM demo_flow_sessions
    WHERE state = 'listo'
      AND followup_sent = 0
      AND followup_eligible_at IS NOT NULL
      AND datetime(followup_eligible_at) <= datetime('now')
      AND datetime(created_at) >= datetime('now', '-22 hours')
  `).all();
}

// Match sender phone to a registered business owner (last 8 digits, tolerates local/intl formats)
function getUserByPhone(phone) {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return null;
  const suffix = digits.slice(-8);
  const users = db.prepare("SELECT * FROM users WHERE phone IS NOT NULL AND phone != ''").all();
  return users.find(u => u.phone && u.phone.replace(/\D/g, '').endsWith(suffix)) || null;
}
