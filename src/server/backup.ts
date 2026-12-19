// Logical backup and restore (plan SF-C16/SF-C18 "backup and restore drill").
//
// A backup is one JSON file: a manifest (format, schema version, row counts and a SHA-256
// per table) plus the rows. Restore only targets an EMPTY database at the same schema
// version, re-checks every checksum first, inserts in foreign-key order inside one
// transaction, and then replays every document to prove the restored history is intact.
// Transient tables (tickets, outbox, replicas) are not backed up.

import { createHash } from 'node:crypto';
import { canonicalize } from '../core/index.ts';
import { SCHEMA_VERSION, schemaVersion, type Db } from './db.ts';
import { Store } from './store.ts';

export const BACKUP_FORMAT = 'syncfabric.backup.v1';

/** Tables in foreign-key order, with an ORDER BY that makes dumps deterministic. */
const TABLES: [name: string, order: string][] = [
  ['principals', 'id'],
  ['workspaces', 'id'],
  ['documents', 'id'],
  ['generations', 'doc_id, gen'],
  ['document_members', 'doc_id, user_id'],
  ['actors', 'doc_id, gen, id'],
  ['events', 'doc_id, gen, seq'],
  ['snapshots', 'doc_id, gen, seq'],
  ['invites', 'hash'],
  ['audit', 'id'],
];

type Row = Record<string, unknown>;

export interface BackupFile {
  manifest: {
    format: typeof BACKUP_FORMAT;
    schemaVersion: number;
    createdAt: string;
    tables: Record<string, { rows: number; sha256: string }>;
  };
  tables: Record<string, Row[]>;
}

const normalize = (row: Row): Row => {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? Number(v) : v;
  return out;
};

const tableHash = (rows: Row[]) => createHash('sha256').update(canonicalize(rows as never)).digest('hex');

export async function createBackup(db: Db): Promise<BackupFile> {
  const version = await schemaVersion(db);
  const tables: Record<string, Row[]> = {};
  const manifest: BackupFile['manifest'] = { format: BACKUP_FORMAT, schemaVersion: version, createdAt: new Date().toISOString(), tables: {} };
  await db.tx(async (q) => {
    // One transaction = one consistent point in time on PostgreSQL.
    for (const [name, order] of TABLES) {
      const rows = (await q.query<Row>(`SELECT * FROM ${name} ORDER BY ${order}`)).map(normalize);
      tables[name] = rows;
      manifest.tables[name] = { rows: rows.length, sha256: tableHash(rows) };
    }
  });
  return { manifest, tables };
}

export interface RestoreReport {
  rows: Record<string, number>;
  documents: number;
  verified: number;
  problems: string[];
}

export function checkBackup(file: unknown): asserts file is BackupFile {
  const f = file as BackupFile;
  if (!f || typeof f !== 'object' || f.manifest?.format !== BACKUP_FORMAT) throw new Error(`not a ${BACKUP_FORMAT} file`);
  if (f.manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`backup is schema v${f.manifest.schemaVersion}; this build restores v${SCHEMA_VERSION} only`);
  }
  for (const [name] of TABLES) {
    const rows = f.tables?.[name];
    const meta = f.manifest.tables?.[name];
    if (!Array.isArray(rows) || !meta) throw new Error(`backup is missing table ${name}`);
    if (rows.length !== meta.rows || tableHash(rows) !== meta.sha256) throw new Error(`checksum mismatch in table ${name}`);
  }
}

export async function restoreBackup(db: Db, file: unknown): Promise<RestoreReport> {
  checkBackup(file);
  const version = await schemaVersion(db);
  if (version !== SCHEMA_VERSION) throw new Error(`target database is schema v${version}; run "syncfabric migrate" first`);
  const existing = await db.query<{ c: number }>('SELECT count(*)::int AS c FROM documents');
  if ((existing[0]?.c ?? 0) > 0) throw new Error('target database is not empty (restore never merges into existing documents)');
  const rows: Record<string, number> = {};
  await db.tx(async (q) => {
    for (const [name] of TABLES) {
      let n = 0;
      for (const row of file.tables[name]!) {
        const cols = Object.keys(row);
        const ph = cols.map((_, i) => `$${i + 1}`).join(', ');
        const conflict = name === 'principals' ? ' ON CONFLICT (id) DO NOTHING' : '';
        await q.query(`INSERT INTO ${name} (${cols.join(', ')}) VALUES (${ph})${conflict}`, cols.map((c) => row[c]));
        n++;
      }
      rows[name] = n;
    }
    await q.query("SELECT setval(pg_get_serial_sequence('audit', 'id'), coalesce((SELECT max(id) FROM audit), 0) + 1, false)");
  });
  const store = new Store(db);
  const ids = await store.allDocumentIds();
  const problems: string[] = [];
  let verified = 0;
  for (const id of ids) {
    const r = await store.verifyDocument(id);
    if (r.ok) verified++;
    else problems.push(...r.problems.map((p) => `${id.slice(0, 8)}: ${p}`));
  }
  return { rows, documents: ids.length, verified, problems };
}
