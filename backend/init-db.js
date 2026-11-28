const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

// Creates the schema on a fresh database and applies pending migrations
// from migrations/ on an existing one, recording each in schema_migrations.
//
// This runs as the Fly.io release_command on every deploy, in a fresh
// machine. A cold or just-waking Postgres can drop the first connection
// attempts, and a failed release command aborts the entire deploy — so
// every attempt here must tolerate transient connection errors. A failed
// *migration* also aborts the deploy (by design: the new code needs it),
// and because each migration runs in its own transaction it leaves nothing
// half-applied, so the next deploy simply retries it.
const MAX_ATTEMPTS = 10;
const RETRY_DELAY_MS = 5000;

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

// Migrations 001–004 were applied by hand before this runner existed — and
// not necessarily all of them (production turned out to be missing 003).
// The first time the runner meets an existing database without a
// schema_migrations table, it inspects each one's footprint: present →
// recorded as applied; absent → left pending and applied normally below;
// partially present → refuse, since neither recording nor re-running it is
// safe. Footprints list every column/table the migration creates.
const LEGACY_FOOTPRINTS = {
  '001': [
    ['users', 'is_initial_user'],
    ['books', 'user_id'],
    ['invitation_tokens', null],
  ],
  // 002 is a data-only cleanup with no footprint. It is idempotent, so it is
  // simply left pending and (re)run.
  '002': null,
  '003': [
    'description',
    'description_source',
    'description_url',
    'description_fetched_at',
    'wikipedia_url',
    'wikipedia_reception',
    'wikipedia_fetched_at',
    'nyt_reviews',
    'nyt_fetched_at',
  ].map((column) => ['books', column]),
  '004': [['webauthn_challenges', null]],
};

// Arbitrary constant: serializes concurrent runs (e.g. two deploys).
const ADVISORY_LOCK_KEY = 4815162342;

class MigrationError extends Error {}

/** Numbered migration files in order: [{ version: '005', file: '005_x.sql' }] */
function listMigrations() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d+_.*\.sql$/.test(file))
    .sort()
    .map((file) => ({ version: file.split('_')[0], file }));
}

// Both lookups resolve names through search_path, exactly like the
// unqualified names in schema.sql and the migrations do.
async function tableExists(client, table) {
  const result = await client.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table]);
  return result.rows[0].exists;
}

async function columnExists(client, table, column) {
  const result = await client.query(
    `SELECT EXISTS (
       SELECT FROM pg_attribute
       WHERE attrelid = to_regclass($1) AND attname = $2 AND attnum > 0 AND NOT attisdropped
     )`,
    [table, column]
  );
  return result.rows[0].exists;
}

const CREATE_MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;

async function recordMigrations(client, migrations) {
  for (const { version, file } of migrations) {
    await client.query(
      'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [version, file]
    );
  }
}

async function createFreshSchema(client, migrations) {
  console.log('Fresh database: applying schema.sql...');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

  // schema.sql is the complete current schema, so every existing migration
  // is already reflected in it
  await client.query('BEGIN');
  try {
    await client.query(schema);
    await client.query(CREATE_MIGRATIONS_TABLE);
    await recordMigrations(client, migrations);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  console.log(`Database initialized (${migrations.length} migrations marked as applied).`);
}

/** 'applied' | 'missing' | { partial: [present items], missing: [absent items] } */
async function footprintStatus(client, footprint) {
  const present = [];
  const absent = [];
  for (const [table, column] of footprint) {
    const label = column ? `${table}.${column}` : table;
    const exists = column
      ? await columnExists(client, table, column)
      : await tableExists(client, table);
    (exists ? present : absent).push(label);
  }
  if (absent.length === 0) return 'applied';
  if (present.length === 0) return 'missing';
  return { present, absent };
}

/**
 * First run of the migration runner against an existing database: record
 * which legacy (hand-applied) migrations are actually present. The rest
 * stay pending and are applied by applyPendingMigrations.
 */
async function baselineExistingDatabase(client, migrations) {
  const recorded = [];
  const pending = [];

  for (const migration of migrations) {
    if (!(migration.version in LEGACY_FOOTPRINTS)) continue;
    const footprint = LEGACY_FOOTPRINTS[migration.version];
    const status = footprint ? await footprintStatus(client, footprint) : 'missing';

    if (status === 'applied') {
      recorded.push(migration);
    } else if (status === 'missing') {
      pending.push(migration.file);
    } else {
      throw new MigrationError(
        `Migration ${migration.file} looks partially applied ` +
          `(present: ${status.present.join(', ')}; missing: ${status.absent.join(', ')}). ` +
          `Fix the schema by hand, then re-run.`
      );
    }
  }

  await client.query(CREATE_MIGRATIONS_TABLE);
  await recordMigrations(client, recorded);
  console.log(
    `Baseline: found ${recorded.map((m) => m.version).join(', ') || 'none'} already applied` +
      (pending.length ? `; will apply ${pending.join(', ')}.` : '.')
  );
}

async function applyPendingMigrations(client, migrations) {
  const applied = new Set(
    (await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version)
  );
  const pending = migrations.filter((m) => !applied.has(m.version));

  if (pending.length === 0) {
    console.log('Database schema is up to date.');
    return;
  }

  for (const { version, file } of pending) {
    console.log(`Applying migration ${file}...`);
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
        version,
        file,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      // Not a connection problem: retrying in a loop won't help
      throw new MigrationError(`Migration ${file} failed and was rolled back: ${error.message}`);
    }
  }
  console.log(`Applied ${pending.length} migration(s).`);
}

async function initDatabase() {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
  });

  try {
    console.log('Connecting to database...');
    await client.connect();
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);

    const migrations = listMigrations();

    if (!(await tableExists(client, 'books'))) {
      await createFreshSchema(client, migrations);
      return;
    }

    if (!(await tableExists(client, 'schema_migrations'))) {
      await baselineExistingDatabase(client, migrations);
    }

    await applyPendingMigrations(client, migrations);
  } finally {
    // Ending the session also releases the advisory lock
    await client.end().catch(() => {});
  }
}

async function main() {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await initDatabase();
      return;
    } catch (error) {
      if (error instanceof MigrationError) {
        console.error(error.message);
        process.exit(1);
      }
      console.error(
        `Database init attempt ${attempt}/${MAX_ATTEMPTS} failed: ${error.message}`
      );
      if (attempt === MAX_ATTEMPTS) {
        console.error('Error initializing database:', error);
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
}

main();
