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

// Migrations up to and including this version were applied by hand before
// the runner existed. An existing database without a schema_migrations
// table is assumed to be at this version (and checked, see below).
const BASELINE_VERSION = '004';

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

async function tableExists(client, table) {
  const result = await client.query(
    `SELECT EXISTS (
       SELECT FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = $1
     )`,
    [table]
  );
  return result.rows[0].exists;
}

async function columnExists(client, table, column) {
  const result = await client.query(
    `SELECT EXISTS (
       SELECT FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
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

/**
 * First run of the migration runner against an existing database: record
 * the hand-applied migrations up to BASELINE_VERSION. Refuses (rather than
 * guessing) if the database looks older than that.
 */
async function baselineExistingDatabase(client, migrations) {
  // 004 (webauthn_challenges) was also created idempotently by older
  // versions of this script, so ensure it the same way
  await client.query(`
    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      scope TEXT NOT NULL,
      challenge TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_scope_challenge ON webauthn_challenges(scope, challenge);
    CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_expires_at ON webauthn_challenges(expires_at);
  `);

  // 003 is the latest earlier migration with a checkable footprint
  if (!(await columnExists(client, 'books', 'nyt_fetched_at'))) {
    throw new MigrationError(
      `Existing database predates migration 003 (books.nyt_fetched_at is missing). ` +
        `Apply migrations up to ${BASELINE_VERSION} by hand, then re-run.`
    );
  }

  const baseline = migrations.filter((m) => m.version <= BASELINE_VERSION);
  await client.query(CREATE_MIGRATIONS_TABLE);
  await recordMigrations(client, baseline);
  console.log(`Recorded hand-applied migrations up to ${BASELINE_VERSION} as baseline.`);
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
