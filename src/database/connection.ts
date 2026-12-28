import { Pool, types as pgTypes } from 'pg';

// COUNT(*) returns int8 which pg returns as string; normalize to number.
pgTypes.setTypeParser(20, (value: string) => parseInt(value, 10));

let pool: Pool | null = null;
let initPromise: Promise<void> | null = null;

export function getDb(): Pool {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        'DATABASE_URL is not set. Add your PostgreSQL connection string (e.g. Neon/Supabase) to the DATABASE_URL environment variable.'
      );
    }
    const needsSsl = !/localhost|127\.0\.0\.1|::1/.test(url);
    pool = new Pool({
      connectionString: url,
      max: 10,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    });
  }
  return pool;
}

function toPgPlaceholders(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export interface SqlExecutor {
  query<T = Record<string, unknown>>(sqlText: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sqlText: string, params?: unknown[]): Promise<T | undefined>;
  execute(sqlText: string, params?: unknown[]): Promise<void>;
}

function toExecutor(executor: { query(sqlText: string, params: unknown[]): Promise<{ rows: unknown[] }> }): SqlExecutor {
  return {
    query: async <T>(sqlText: string, params: unknown[] = []) =>
      (await executor.query(toPgPlaceholders(sqlText), params)).rows as T[],
    queryOne: async <T>(sqlText: string, params: unknown[] = []) =>
      (await executor.query(toPgPlaceholders(sqlText), params)).rows[0] as T | undefined,
    execute: async (sqlText: string, params: unknown[] = []) => {
      await executor.query(toPgPlaceholders(sqlText), params);
    },
  };
}

export async function query<T = Record<string, unknown>>(sqlText: string, params: unknown[] = []): Promise<T[]> {
  await ensureInit();
  return (await getDb().query(toPgPlaceholders(sqlText), params)).rows as T[];
}

export async function queryOne<T = Record<string, unknown>>(sqlText: string, params: unknown[] = []): Promise<T | undefined> {
  await ensureInit();
  const res = await getDb().query(toPgPlaceholders(sqlText), params);
  return res.rows[0] as T | undefined;
}

export async function execute(sqlText: string, params: unknown[] = []): Promise<void> {
  await ensureInit();
  await getDb().query(toPgPlaceholders(sqlText), params);
}

export async function transaction<T>(fn: (sql: SqlExecutor) => Promise<T>): Promise<T> {
  await ensureInit();
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(toExecutor(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function quote(column: string): string {
  return `"${column}"`;
}

/**
 * Bulk-insert many rows in a handful of chunked multi-row INSERT statements.
 * This avoids one network round-trip per row (important on serverless/latency).
 * Each row array must have one value per column, in the same order.
 */
export async function insertMany(
  executor: { execute(sqlText: string, params: unknown[]): Promise<void> },
  table: string,
  columns: string[],
  rows: unknown[][],
  chunkSize = 250
): Promise<void> {
  const colList = columns.map(quote).join(', ');
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
    await executor.execute(
      `INSERT INTO ${quote(table)} (${colList}) VALUES ${placeholders}`,
      chunk.flat()
    );
  }
}

/**
 * Bulk-update rows for (table, set columns) keyed by a WHERE column.
 * Each column value is sent as one array parameter, expanded via UNNEST
 * (avoids VALUES-alias typing issues). The last value in each row array is
 * the value for the where column. `types` maps column names to a PG element
 * cast (e.g. 'double precision') for non-text columns.
 */
export async function bulkUpdate(
  executor: { execute(sqlText: string, params: unknown[]): Promise<void> },
  table: string,
  columns: string[],
  whereColumn: string,
  rows: unknown[][],
  types: Record<string, string> = {},
  chunkSize = 200
): Promise<void> {
  if (rows.length === 0) return;
  const rowNames = [...columns, whereColumn];
  const setClause = columns.map((c) => `${quote(c)} = v.${quote(c)}`).join(', ');
  const unnestArgs = rowNames
    .map((n) => `?::${types[n] ? types[n] + '[]' : 'text[]'}`)
    .join(', ');
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const columnsByIndex = rowNames.map((_, ci) => chunk.map((r) => r[ci]));
    await executor.execute(
      `UPDATE ${quote(table)} SET ${setClause}
       FROM (SELECT * FROM UNNEST(${unnestArgs})) AS v(${rowNames.map(quote).join(', ')})
       WHERE ${quote(table)}.${quote(whereColumn)} = v.${quote(whereColumn)}`,
      columnsByIndex
    );
  }
}

async function ensureInit(): Promise<void> {
  if (!initPromise) {
    initPromise = initializeDatabase().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

async function initializeDatabase(): Promise<void> {
  const client = await getDb().connect();
  try {
    await client.query(SCHEMA_SQL);

    const settings = await client.query('SELECT id FROM settings LIMIT 1');
    if (settings.rowCount === 0) {
      await client.query(
        `INSERT INTO settings (id, date_tolerance_days, amount_tolerance, auto_match_threshold, review_threshold, currency)
         VALUES ('default', 7, 10, 95, 70, 'INR')`
      );
    }

    // No default account is seeded: the first sign-up creates the administrator
    // (see /api/auth/signup). Accounts left over from pre-auth builds (legacy
    // "demo-hash" or plaintext passwords) are locked so they can never verify;
    // the first-run sign-up flow can claim such an account by using its email.
    await client.query(
      `UPDATE users SET password_hash = 'locked:' || id
       WHERE password_hash = 'demo-hash'
          OR position(':' in password_hash) = 0
          OR password_hash LIKE 'demo-hash:%'`
    );
  } finally {
    client.release();
  }
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'viewer',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    invoice_date TEXT,
    due_date TEXT,
    invoice_amount DOUBLE PRECISION NOT NULL,
    tax DOUBLE PRECISION NOT NULL DEFAULT 0,
    total_amount DOUBLE PRECISION NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    reference_number TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    match_status TEXT NOT NULL DEFAULT 'unmatched',
    paid_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
    outstanding DOUBLE PRECISION NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS bank_transactions (
    id TEXT PRIMARY KEY,
    transaction_id TEXT,
    transaction_date TEXT,
    description TEXT NOT NULL,
    reference_number TEXT,
    payer_name TEXT,
    amount DOUBLE PRECISION NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    transaction_type TEXT NOT NULL DEFAULT 'credit',
    bank_account TEXT NOT NULL DEFAULT 'primary',
    status TEXT NOT NULL DEFAULT 'completed',
    match_status TEXT NOT NULL DEFAULT 'unmatched',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS payment_transactions (
    id TEXT PRIMARY KEY,
    payment_id TEXT,
    order_id TEXT,
    transaction_id TEXT,
    customer_name TEXT,
    payment_date TEXT,
    amount DOUBLE PRECISION NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    payment_method TEXT NOT NULL,
    gateway TEXT NOT NULL,
    reference_number TEXT,
    status TEXT NOT NULL DEFAULT 'completed',
    match_status TEXT NOT NULL DEFAULT 'unmatched',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS reconciliation_runs (
    id TEXT PRIMARY KEY,
    run_date TEXT NOT NULL,
    records_processed INTEGER NOT NULL DEFAULT 0,
    matches_found INTEGER NOT NULL DEFAULT 0,
    review_required INTEGER NOT NULL DEFAULT 0,
    unmatched_count INTEGER NOT NULL DEFAULT 0,
    processing_time_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS reconciliation_results (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    invoice_id TEXT,
    bank_transaction_id TEXT,
    payment_transaction_id TEXT,
    match_type TEXT NOT NULL DEFAULT 'unmatched',
    confidence_score DOUBLE PRECISION NOT NULL DEFAULT 0,
    reference_similarity DOUBLE PRECISION NOT NULL DEFAULT 0,
    amount_similarity DOUBLE PRECISION NOT NULL DEFAULT 0,
    customer_similarity DOUBLE PRECISION NOT NULL DEFAULT 0,
    date_similarity DOUBLE PRECISION NOT NULL DEFAULT 0,
    description_similarity DOUBLE PRECISION NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    ai_explanation TEXT DEFAULT '',
    allocated_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
    is_manual BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (run_id) REFERENCES reconciliation_runs(id),
    FOREIGN KEY (invoice_id) REFERENCES invoices(id),
    FOREIGN KEY (bank_transaction_id) REFERENCES bank_transactions(id),
    FOREIGN KEY (payment_transaction_id) REFERENCES payment_transactions(id)
  );

  CREATE TABLE IF NOT EXISTS exceptions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'medium',
    status TEXT NOT NULL DEFAULT 'open',
    owner TEXT DEFAULT '',
    amount DOUBLE PRECISION NOT NULL DEFAULT 0,
    invoice_id TEXT,
    payment_id TEXT,
    bank_transaction_id TEXT,
    description TEXT NOT NULL,
    run_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS ai_insights (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    evidence TEXT NOT NULL,
    impact TEXT NOT NULL,
    recommended_action TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    action TEXT NOT NULL,
    record_type TEXT NOT NULL,
    record_id TEXT NOT NULL,
    old_value TEXT DEFAULT '',
    new_value TEXT DEFAULT '',
    timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL DEFAULT 'info',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS settings (
    id TEXT PRIMARY KEY,
    date_tolerance_days INTEGER NOT NULL DEFAULT 7,
    amount_tolerance DOUBLE PRECISION NOT NULL DEFAULT 10,
    auto_match_threshold DOUBLE PRECISION NOT NULL DEFAULT 95,
    review_threshold DOUBLE PRECISION NOT NULL DEFAULT 70,
    currency TEXT NOT NULL DEFAULT 'INR',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_invoices_invoice_id ON invoices(invoice_id);
  CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_name);
  CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
  CREATE INDEX IF NOT EXISTS idx_invoices_match_status ON invoices(match_status);
  CREATE INDEX IF NOT EXISTS idx_bank_txn_transaction_id ON bank_transactions(transaction_id);
  CREATE INDEX IF NOT EXISTS idx_bank_txn_date ON bank_transactions(transaction_date);
  CREATE INDEX IF NOT EXISTS idx_bank_txn_reference ON bank_transactions(reference_number);
  CREATE INDEX IF NOT EXISTS idx_bank_txn_match_status ON bank_transactions(match_status);
  CREATE INDEX IF NOT EXISTS idx_pay_txn_payment_id ON payment_transactions(payment_id);
  CREATE INDEX IF NOT EXISTS idx_pay_txn_transaction_id ON payment_transactions(transaction_id);
  CREATE INDEX IF NOT EXISTS idx_pay_txn_date ON payment_transactions(payment_date);
  CREATE INDEX IF NOT EXISTS idx_pay_txn_reference ON payment_transactions(reference_number);
  CREATE INDEX IF NOT EXISTS idx_pay_txn_match_status ON payment_transactions(match_status);
  CREATE INDEX IF NOT EXISTS idx_recon_results_run ON reconciliation_results(run_id);
  CREATE INDEX IF NOT EXISTS idx_recon_results_status ON reconciliation_results(status);
  CREATE INDEX IF NOT EXISTS idx_exceptions_status ON exceptions(status);
  CREATE INDEX IF NOT EXISTS idx_exceptions_type ON exceptions(type);
  CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp);
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);

  -- Idempotent migrations for databases created before these columns existed
  ALTER TABLE reconciliation_results ADD COLUMN IF NOT EXISTS allocated_amount DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE reconciliation_results ADD COLUMN IF NOT EXISTS is_manual BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE exceptions ADD COLUMN IF NOT EXISTS run_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_exceptions_run ON exceptions(run_id);
  CREATE INDEX IF NOT EXISTS idx_recon_results_manual ON reconciliation_results(is_manual);
`;