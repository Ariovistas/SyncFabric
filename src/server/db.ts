// Storage adapter: real PostgreSQL either way.
//  - default: PGlite, PostgreSQL compiled to WASM, embedded in-process (no install needed)
//  - DATABASE_URL: an external PostgreSQL server via node-postgres (needed for 2+ replicas)

import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: 'pglite' | 'postgres';
  /** Run fn in one transaction (BEGIN ... COMMIT, ROLLBACK on throw). */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export async function openPglite(dataDir?: string): Promise<Db> {
  const db = await PGlite.create(dataDir ? { dataDir } : {});
  return {
    kind: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await db.query<T>(sql, params)).rows;
    },
    tx(fn) {
      return db.transaction((t) =>
        fn({
          async query<T>(sql: string, params: unknown[] = []) {
            return (await t.query<T>(sql, params)).rows;
          },
        }),
      );
    },
    async exec(sql) {
      await db.exec(sql);
    },
    close: () => db.close(),
  };
}

export async function openPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  await pool.query('select 1');
  return {
    kind: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({
          async query<T>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params)).rows as T[];
          },
        });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

export function openDb(opts: { databaseUrl?: string; dataDir?: string }): Promise<Db> {
  return opts.databaseUrl ? openPostgres(opts.databaseUrl) : openPglite(opts.dataDir);
}

/** Latest schema this build writes. Readiness requires at least MIN_COMPATIBLE_SCHEMA. */
export const SCHEMA_VERSION = 2;
export const MIN_COMPATIBLE_SCHEMA = 2;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATION_1 = `
CREATE TABLE IF NOT EXISTS schema_version (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS principals (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  token_hash text UNIQUE
);
CREATE TABLE IF NOT EXISTS workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  owner_id text NOT NULL REFERENCES principals(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  title text NOT NULL,
  active_gen integer NOT NULL DEFAULT 1 CHECK (active_gen > 0),
  head integer NOT NULL DEFAULT 0 CHECK (head >= 0),
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS document_members (
  doc_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES principals(id),
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  PRIMARY KEY (doc_id, user_id)
);
CREATE TABLE IF NOT EXISTS actors (
  doc_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  gen integer NOT NULL CHECK (gen > 0),
  id uuid NOT NULL,
  user_id text NOT NULL REFERENCES principals(id),
  last_n integer NOT NULL DEFAULT 0 CHECK (last_n >= 0),
  lease_until timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, gen, id)
);
CREATE TABLE IF NOT EXISTS events (
  doc_id uuid NOT NULL,
  gen integer NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  actor uuid NOT NULL,
  n integer NOT NULL CHECK (n > 0),
  clock integer NOT NULL CHECK (clock > 0),
  envelope text NOT NULL,
  sha256 text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, gen, seq),
  UNIQUE (doc_id, gen, actor, n),
  FOREIGN KEY (doc_id, gen, actor) REFERENCES actors(doc_id, gen, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS tickets (
  hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES principals(id),
  doc_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS tickets_expiry ON tickets (expires_at);
CREATE TABLE IF NOT EXISTS audit (
  id serial PRIMARY KEY,
  user_id text NOT NULL,
  doc_id uuid,
  event_type text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  metadata text NOT NULL DEFAULT '{}'
);
`;

const MIGRATION_2 = `
ALTER TABLE documents ADD COLUMN IF NOT EXISTS policy_rev integer NOT NULL DEFAULT 1;
ALTER TABLE principals ADD COLUMN IF NOT EXISTS operator boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS generations (
  doc_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  gen integer NOT NULL CHECK (gen > 0),
  status text NOT NULL CHECK (status IN ('active', 'archived')),
  final_head integer CHECK (final_head >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  PRIMARY KEY (doc_id, gen)
);
INSERT INTO generations (doc_id, gen, status)
  SELECT id, active_gen, 'active' FROM documents ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS snapshots (
  doc_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  gen integer NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  format text NOT NULL,
  state text NOT NULL,
  sha256 text NOT NULL,
  digest text NOT NULL,
  bytes integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, gen, seq)
);
CREATE TABLE IF NOT EXISTS outbox (
  id bigserial PRIMARY KEY,
  doc_id uuid NOT NULL,
  gen integer NOT NULL,
  seq integer NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (doc_id, gen, seq),
  FOREIGN KEY (doc_id, gen, seq) REFERENCES events(doc_id, gen, seq) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (next_attempt) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS invites (
  hash text PRIMARY KEY,
  doc_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  created_by text NOT NULL REFERENCES principals(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  used_by text REFERENCES principals(id)
);
CREATE INDEX IF NOT EXISTS invites_expiry ON invites (expires_at);
CREATE TABLE IF NOT EXISTS replicas (
  name text PRIMARY KEY,
  started_at timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  stats text NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS actors_lease ON actors (lease_until);
INSERT INTO principals (id, display_name, token_hash) VALUES ('syncfabric', 'SyncFabric server', NULL)
  ON CONFLICT (id) DO NOTHING;
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'core tables', sql: MIGRATION_1 },
  { version: 2, name: 'generations, snapshots, outbox, invites, replicas', sql: MIGRATION_2 },
];

export async function schemaVersion(q: Queryable): Promise<number> {
  const exists = await q.query<{ t: string | null }>("SELECT to_regclass('schema_version')::text AS t");
  if (!exists[0]?.t) return 0;
  const v = await q.query<{ version: number | null }>('SELECT max(version) AS version FROM schema_version');
  return v[0]?.version ?? 0;
}

/**
 * Apply missing migrations in order, each in its own transaction, under an advisory lock so
 * that replicas starting together never race. Returns the versions applied.
 */
export async function migrate(db: Db, target = SCHEMA_VERSION): Promise<number[]> {
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    if (m.version > target) break;
    await db.tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock(79079)');
      if ((await schemaVersion(q)) >= m.version) return;
      for (const stmt of splitSql(m.sql)) await q.query(stmt);
      await q.query('INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT DO NOTHING', [m.version]);
      applied.push(m.version);
    });
  }
  return applied;
}

/** Split a migration into statements (no semicolons inside our DDL literals). */
export function splitSql(sql: string): string[] {
  return sql
    .split(/;\s*\n/)
    .map((s) => s.trim().replace(/;$/, ''))
    .filter(Boolean);
}
