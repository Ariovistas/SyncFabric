// Durable authority (plan ADR-02): PostgreSQL owns membership, receipts, sequence and clocks.
// Admission takes a per-document row lock, validates against the accepted state and
// commits one event + receipt + outbox row per accepted operation.
//
// Everything in memory here (the state cache) is replaceable: it is rebuilt from the latest
// verified checkpoint plus the event tail whenever it is missing or behind the locked head.

import { randomBytes, randomUUID, createHash } from 'node:crypto';
import {
  canonicalize,
  decodeSnapshot,
  DocState,
  encodeSnapshot,
  envelopeHash,
  LIMITS,
  parseEnvelope,
  parseStrict,
  seedEnvelopes,
  sha256Hex,
  SNAPSHOT_FORMAT,
  SyncError,
  type Envelope,
  type Scalar,
} from '../core/index.ts';
import { SCHEMA_VERSION, type Db, type Queryable } from './db.ts';
import type { Metrics } from './metrics.ts';

export type Role = 'owner' | 'editor' | 'viewer';
export interface Principal {
  id: string;
  name: string;
  operator?: boolean;
}
export interface Ack {
  actor: string;
  n: number;
  hash: string;
  seq: number;
  head: number;
  duplicate: boolean;
}
export interface StoredEvent {
  seq: number;
  envelope: string; // canonical JSON text
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const SYSTEM_PRINCIPAL = 'syncfabric';
export const PORTABLE_SCHEMA = 'syncfabric.portable.v1';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const canWrite = (r: Role | null) => r === 'owner' || r === 'editor';
const notFound = () => new HttpError(404, 'NOT_FOUND', 'document not found');
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

interface DocRow {
  id: string;
  workspace_id: string;
  title: string;
  active_gen: number;
  head: number;
  archived: boolean;
  policy_rev: number;
}
const DOC_COLS = 'id, workspace_id, title, active_gen, head, archived, policy_rev';

export interface StoreOptions {
  /** Write a verified checkpoint every N accepted events (plan: 1,000). */
  snapshotInterval?: number;
  /** Bound on documents held in the state cache (plan SF-C14 "active room cache"). */
  maxCachedDocs?: number;
  metrics?: Metrics;
}

interface CacheEntry {
  gen: number;
  head: number;
  state: DocState;
}

export class Store {
  /** Replaceable LRU cache of accepted state per document (never authoritative). */
  private cache = new Map<string, CacheEntry>();
  readonly snapshotInterval: number;
  private maxCachedDocs: number;
  private checkpointing = new Set<string>();

  constructor(
    readonly db: Db,
    readonly opts: StoreOptions = {},
  ) {
    this.snapshotInterval = opts.snapshotInterval ?? 1000;
    this.maxCachedDocs = opts.maxCachedDocs ?? 256;
  }

  cachedDocuments(): number {
    return this.cache.size;
  }

  private cacheGet(docId: string): CacheEntry | undefined {
    const c = this.cache.get(docId);
    if (c) {
      this.cache.delete(docId);
      this.cache.set(docId, c);
    }
    return c;
  }

  private cacheSet(docId: string, c: CacheEntry) {
    this.cache.delete(docId);
    this.cache.set(docId, c);
    while (this.cache.size > this.maxCachedDocs) this.cache.delete(this.cache.keys().next().value!);
  }

  // --- identity ------------------------------------------------------------------------

  async upsertPrincipal(id: string, name: string, token: string, operator = false): Promise<void> {
    if (id === SYSTEM_PRINCIPAL) throw new Error('reserved principal id');
    await this.db.query(
      `INSERT INTO principals (id, display_name, token_hash, operator) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, token_hash = EXCLUDED.token_hash,
         operator = EXCLUDED.operator`,
      [id, name, sha(token), operator],
    );
  }

  async authenticate(token: string | undefined): Promise<Principal | null> {
    if (!token) return null;
    const rows = await this.db.query<{ id: string; display_name: string; operator: boolean }>(
      'SELECT id, display_name, operator FROM principals WHERE token_hash = $1',
      [sha(token)],
    );
    return rows[0] ? { id: rows[0].id, name: rows[0].display_name, operator: rows[0].operator } : null;
  }

  async listPrincipals() {
    return this.db.query<{ id: string; display_name: string }>(
      'SELECT id, display_name FROM principals WHERE id <> $1 ORDER BY id',
      [SYSTEM_PRINCIPAL],
    );
  }

  private audit(q: Queryable, user: string, doc: string | null, type: string, meta: object = {}) {
    return q.query('INSERT INTO audit (user_id, doc_id, event_type, metadata) VALUES ($1, $2, $3, $4)', [
      user,
      doc,
      type,
      JSON.stringify(meta),
    ]);
  }

  // --- workspaces and documents --------------------------------------------------------

  async createWorkspace(user: Principal, name: string) {
    const id = randomUUID();
    await this.db.tx(async (q) => {
      await q.query('INSERT INTO workspaces (id, name, owner_id) VALUES ($1, $2, $3)', [id, name, user.id]);
      await this.audit(q, user.id, null, 'workspace.create', { workspace: id });
    });
    return { id, name, owner: user.id };
  }

  async listWorkspaces(user: Principal) {
    return this.db.query<{ id: string; name: string; owner_id: string }>(
      `SELECT DISTINCT w.id, w.name, w.owner_id FROM workspaces w
       LEFT JOIN documents d ON d.workspace_id = w.id
       LEFT JOIN document_members m ON m.doc_id = d.id
       WHERE w.owner_id = $1 OR m.user_id = $1 ORDER BY w.name, w.id`,
      [user.id],
    );
  }

  private async insertDocument(q: Queryable, user: Principal, workspaceId: string, title: string) {
    const ws = await q.query<{ owner_id: string }>('SELECT owner_id FROM workspaces WHERE id = $1', [workspaceId]);
    if (!ws[0] || ws[0].owner_id !== user.id) throw new HttpError(404, 'NOT_FOUND', 'workspace not found');
    const id = randomUUID();
    await q.query('INSERT INTO documents (id, workspace_id, title) VALUES ($1, $2, $3)', [id, workspaceId, title]);
    await q.query("INSERT INTO generations (doc_id, gen, status) VALUES ($1, 1, 'active')", [id]);
    await q.query("INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, 'owner')", [id, user.id]);
    await this.audit(q, user.id, id, 'document.create', { title });
    return id;
  }

  async createDocument(user: Principal, workspaceId: string, title: string) {
    const id = await this.db.tx((q) => this.insertDocument(q, user, workspaceId, title));
    return { id, title, gen: 1, head: 0, role: 'owner' as Role };
  }

  /** Every document the principal is a member of, with their role. */
  async listDocuments(user: Principal) {
    const rows = await this.db.query<{
      id: string;
      title: string;
      workspace_id: string;
      workspace: string;
      active_gen: number;
      head: number;
      role: Role;
    }>(
      `SELECT d.id, d.title, d.workspace_id, w.name AS workspace, d.active_gen, d.head, m.role
       FROM documents d JOIN document_members m ON m.doc_id = d.id JOIN workspaces w ON w.id = d.workspace_id
       WHERE m.user_id = $1 AND NOT d.archived ORDER BY w.name, d.title, d.id`,
      [user.id],
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      workspace: r.workspace_id,
      workspaceName: r.workspace,
      gen: r.active_gen,
      head: r.head,
      role: r.role,
    }));
  }

  async roleOf(q: Queryable, userId: string, docId: string): Promise<Role | null> {
    const rows = await q.query<{ role: Role }>(
      `SELECT m.role FROM document_members m JOIN documents d ON d.id = m.doc_id
       WHERE m.doc_id = $1 AND m.user_id = $2 AND NOT d.archived`,
      [docId, userId],
    );
    return rows[0]?.role ?? null;
  }

  private async docFor(q: Queryable, user: Principal, docId: string, lock = false) {
    const rows = await q.query<DocRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [docId]);
    const doc = rows[0];
    const role = doc ? await this.roleOf(q, user.id, docId) : null;
    if (!doc || doc.archived || !role) throw notFound(); // conceal existence from non-members
    return { doc, role };
  }

  private async ownerDoc(q: Queryable, user: Principal, docId: string, ifMatch?: string, lock = true) {
    const r = await this.docFor(q, user, docId, lock);
    if (r.role !== 'owner') throw new HttpError(403, 'FORBIDDEN', 'only the owner can do this');
    if (ifMatch !== undefined && ifMatch !== `"${r.doc.policy_rev}"` && ifMatch !== String(r.doc.policy_rev)) {
      throw new HttpError(412, 'PRECONDITION_FAILED', `policy revision is ${r.doc.policy_rev}; reload and retry`);
    }
    return r;
  }

  async getDocument(user: Principal, docId: string) {
    const { doc, role } = await this.docFor(this.db, user, docId);
    const members =
      role === 'owner'
        ? await this.db.query<{ user_id: string; role: Role; display_name: string }>(
            `SELECT m.user_id, m.role, p.display_name FROM document_members m JOIN principals p ON p.id = m.user_id
             WHERE m.doc_id = $1 ORDER BY m.user_id`,
            [docId],
          )
        : undefined;
    return {
      id: doc.id,
      workspace: doc.workspace_id,
      title: doc.title,
      gen: doc.active_gen,
      head: doc.head,
      role,
      policyRev: doc.policy_rev,
      members: members?.map((m) => ({ user: m.user_id, name: m.display_name, role: m.role })),
    };
  }

  /** Owner grants, changes or removes (role = null) a member. Removing write access revokes actors. */
  async setMember(user: Principal, docId: string, memberId: string, role: Role | null, ifMatch?: string) {
    return this.db.tx(async (q) => {
      const { doc } = await this.ownerDoc(q, user, docId, ifMatch);
      if (memberId === user.id) throw new HttpError(409, 'CONFLICT', 'owner cannot change their own role');
      const exists = await q.query('SELECT 1 FROM principals WHERE id = $1 AND id <> $2', [memberId, SYSTEM_PRINCIPAL]);
      if (!exists[0]) throw new HttpError(404, 'NOT_FOUND', 'user not found');
      if (role === null) {
        await q.query('DELETE FROM document_members WHERE doc_id = $1 AND user_id = $2', [docId, memberId]);
      } else {
        await q.query(
          `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, $3)
           ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
          [docId, memberId, role],
        );
      }
      if (!canWrite(role)) {
        await q.query('UPDATE actors SET revoked = true WHERE doc_id = $1 AND user_id = $2', [docId, memberId]);
      }
      await q.query('UPDATE documents SET policy_rev = policy_rev + 1 WHERE id = $1', [docId]);
      await this.audit(q, user.id, docId, 'member.set', { member: memberId, role, policyRev: doc.policy_rev + 1 });
      return { user: memberId, role, policyRev: doc.policy_rev + 1 };
    });
  }

  /** Owner archives a document: it disappears for everyone; accepted history stays in SQL. */
  async archiveDocument(user: Principal, docId: string, ifMatch?: string) {
    await this.db.tx(async (q) => {
      await this.ownerDoc(q, user, docId, ifMatch);
      await q.query('UPDATE documents SET archived = true, policy_rev = policy_rev + 1 WHERE id = $1', [docId]);
      await q.query('UPDATE actors SET revoked = true WHERE doc_id = $1', [docId]);
      await this.audit(q, user.id, docId, 'document.archive');
    });
    this.cache.delete(docId);
    return { id: docId, archived: true };
  }

  // --- invitations (SF-C01: single use, scoped, expiring) -----------------------------

  async createInvite(user: Principal, docId: string, role: 'editor' | 'viewer', ttlMinutes: number) {
    if (!['editor', 'viewer'].includes(role)) throw new HttpError(400, 'BAD_REQUEST', 'role must be editor or viewer');
    if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 7 * 24 * 60) {
      throw new HttpError(400, 'BAD_REQUEST', 'ttlMinutes must be 1-10080');
    }
    const code = `sfi_${randomBytes(24).toString('base64url')}`;
    const rows = await this.db.tx(async (q) => {
      await this.ownerDoc(q, user, docId);
      const r = await q.query<{ expires_at: Date }>(
        `INSERT INTO invites (hash, doc_id, role, created_by, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5)) RETURNING expires_at`,
        [sha(code), docId, role, user.id, ttlMinutes],
      );
      await this.audit(q, user.id, docId, 'invite.create', { role, ttlMinutes });
      return r;
    });
    return { code, role, expiresAt: iso(rows[0]!.expires_at) };
  }

  async acceptInvite(user: Principal, code: string) {
    if (typeof code !== 'string' || code.length > 200) throw new HttpError(400, 'BAD_REQUEST', 'invalid invite');
    return this.db.tx(async (q) => {
      const rows = await q.query<{ doc_id: string; role: Role }>(
        `UPDATE invites SET used_at = now(), used_by = $2
         WHERE hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING doc_id, role`,
        [sha(code), user.id],
      );
      const inv = rows[0];
      if (!inv) throw new HttpError(404, 'NOT_FOUND', 'invite is invalid, used or expired');
      const docs = await q.query<DocRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 FOR UPDATE`, [inv.doc_id]);
      if (!docs[0] || docs[0].archived) throw new HttpError(404, 'NOT_FOUND', 'invite is invalid, used or expired');
      const current = await this.roleOf(q, user.id, inv.doc_id);
      // Never downgrade an existing member through an invite.
      const rank = { viewer: 1, editor: 2, owner: 3 } as const;
      const upgrade = !current || rank[inv.role] > rank[current];
      if (upgrade) {
        await q.query(
          `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, $3)
           ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
          [inv.doc_id, user.id, inv.role],
        );
        await q.query('UPDATE documents SET policy_rev = policy_rev + 1 WHERE id = $1', [inv.doc_id]);
      }
      await this.audit(q, user.id, inv.doc_id, 'invite.accept', { role: inv.role });
      return { doc: inv.doc_id, role: upgrade ? inv.role : current! };
    });
  }

  // --- actors and tickets --------------------------------------------------------------

  async registerActor(user: Principal, docId: string) {
    return this.db.tx(async (q) => {
      const { doc, role } = await this.docFor(q, user, docId, true);
      if (!canWrite(role)) throw new HttpError(403, 'FORBIDDEN', 'viewers cannot edit');
      const count = await q.query<{ c: number }>('SELECT count(*)::int AS c FROM actors WHERE doc_id = $1 AND gen = $2', [
        docId,
        doc.active_gen,
      ]);
      if ((count[0]?.c ?? 0) >= LIMITS.actorsPerGeneration) {
        throw new HttpError(409, 'LIMIT_REACHED', 'actor limit reached for this generation');
      }
      const id = randomUUID();
      const rows = await q.query<{ lease_until: Date }>(
        `INSERT INTO actors (doc_id, gen, id, user_id, lease_until)
         VALUES ($1, $2, $3, $4, now() + make_interval(days => $5)) RETURNING lease_until`,
        [docId, doc.active_gen, id, user.id, LIMITS.leaseDays],
      );
      return { actor: id, gen: doc.active_gen, leaseUntil: iso(rows[0]!.lease_until)! };
    });
  }

  async renewActor(user: Principal, docId: string, actor: string) {
    return this.db.tx(async (q) => {
      const { doc, role } = await this.docFor(q, user, docId, true);
      if (!canWrite(role)) throw new HttpError(403, 'FORBIDDEN', 'viewers cannot edit');
      const rows = await q.query<{ lease_until: Date }>(
        `UPDATE actors SET lease_until = now() + make_interval(days => $5)
         WHERE doc_id = $1 AND gen = $2 AND id = $3 AND user_id = $4 AND NOT revoked RETURNING lease_until`,
        [docId, doc.active_gen, actor, user.id, LIMITS.leaseDays],
      );
      if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'actor not found');
      return { actor, gen: doc.active_gen, leaseUntil: iso(rows[0].lease_until)! };
    });
  }

  /** Short-lived, single-use ticket for the WebSocket HELLO. Only its hash is stored. */
  async issueTicket(user: Principal, docId: string) {
    await this.docFor(this.db, user, docId);
    const ticket = randomBytes(32).toString('base64url');
    const rows = await this.db.query<{ expires_at: Date }>(
      `INSERT INTO tickets (hash, user_id, doc_id, expires_at) VALUES ($1, $2, $3, now() + interval '60 seconds')
       RETURNING expires_at`,
      [sha(ticket), user.id, docId],
    );
    await this.db.query("DELETE FROM tickets WHERE expires_at < now() - interval '1 hour'");
    return { ticket, expiresAt: iso(rows[0]!.expires_at)! };
  }

  async consumeTicket(ticket: string): Promise<{ user: Principal; docId: string } | null> {
    const rows = await this.db.query<{ user_id: string; doc_id: string; display_name: string }>(
      `UPDATE tickets t SET used_at = now() FROM principals p
       WHERE t.hash = $1 AND t.used_at IS NULL AND t.expires_at > now() AND p.id = t.user_id
       RETURNING t.user_id, t.doc_id, p.display_name`,
      [sha(ticket)],
    );
    const r = rows[0];
    return r ? { user: { id: r.user_id, name: r.display_name }, docId: r.doc_id } : null;
  }

  // --- state loading and checkpoints ---------------------------------------------------

  /** Latest verified snapshot of (doc, gen) at or below `maxSeq`. */
  async latestSnapshot(q: Queryable, docId: string, gen: number, maxSeq = 2 ** 31 - 1) {
    const rows = await q.query<{ seq: number; state: string; digest: string; sha256: string; bytes: number }>(
      `SELECT seq, state, digest, sha256, bytes FROM snapshots WHERE doc_id = $1 AND gen = $2 AND seq <= $3
       ORDER BY seq DESC LIMIT 1`,
      [docId, gen, maxSeq],
    );
    return rows[0] ?? null;
  }

  /** Rebuild state of (doc, gen) at `seq` from the nearest checkpoint plus the event tail. */
  async stateAt(q: Queryable, docId: string, gen: number, seq: number, useSnapshot = true): Promise<{ state: DocState; base: number }> {
    const done = this.opts.metrics?.replay.startTimer();
    const snap = useSnapshot ? await this.latestSnapshot(q, docId, gen, seq) : null;
    const state = snap ? decodeSnapshot(snap.state, snap.digest) : new DocState(docId, gen);
    let at = snap?.seq ?? 0;
    while (at < seq) {
      const rows = await this.eventsAfter(q, docId, gen, at, Math.min(1000, seq - at));
      if (!rows.length) throw new SyncError('RESYNC_REQUIRED', 'event log is shorter than head');
      for (const r of rows) {
        state.apply(parseEnvelope(parseStrict(r.envelope)));
        at = r.seq;
      }
    }
    done?.();
    return { state, base: snap?.seq ?? 0 };
  }

  private async loadState(q: Queryable, doc: DocRow): Promise<DocState> {
    let c = this.cacheGet(doc.id);
    if (!c || c.gen !== doc.active_gen || c.head > doc.head) {
      const { state } = await this.stateAt(q, doc.id, doc.active_gen, doc.head);
      c = { gen: doc.active_gen, head: doc.head, state };
      this.cacheSet(doc.id, c);
      return state;
    }
    while (c.head < doc.head) {
      const rows = await this.eventsAfter(q, doc.id, doc.active_gen, c.head, 1000);
      if (!rows.length) throw new SyncError('RESYNC_REQUIRED', 'event log is shorter than head');
      for (const r of rows) {
        c.state.apply(parseEnvelope(parseStrict(r.envelope)));
        c.head = r.seq;
      }
    }
    return c.state;
  }

  /**
   * Write a checkpoint if `interval` events accumulated since the last one. The candidate is
   * encoded, decoded again and its digest compared before it is stored, so a checkpoint is
   * never trusted without verification. Old events are never deleted.
   */
  async maybeCheckpoint(docId: string, force = false): Promise<{ seq: number; bytes: number } | null> {
    if (this.checkpointing.has(docId)) return null;
    this.checkpointing.add(docId);
    try {
      const rows = await this.db.query<DocRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1`, [docId]);
      const doc = rows[0];
      if (!doc || doc.head === 0) return null;
      const last = await this.db.query<{ seq: number | null }>('SELECT max(seq) AS seq FROM snapshots WHERE doc_id = $1 AND gen = $2', [
        docId,
        doc.active_gen,
      ]);
      const lastSeq = last[0]?.seq ?? 0;
      if (lastSeq >= doc.head || (!force && doc.head - lastSeq < this.snapshotInterval)) return null;
      const { state } = await this.stateAt(this.db, docId, doc.active_gen, doc.head);
      const text = encodeSnapshot(state);
      const digest = state.digest();
      decodeSnapshot(text, digest); // verify the candidate round-trips before publishing it
      const bytes = Buffer.byteLength(text);
      await this.db.query(
        `INSERT INTO snapshots (doc_id, gen, seq, format, state, sha256, digest, bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
        [docId, doc.active_gen, doc.head, SNAPSHOT_FORMAT, text, sha256Hex(text), digest, bytes],
      );
      this.opts.metrics?.checkpoints.inc();
      return { seq: doc.head, bytes };
    } finally {
      this.checkpointing.delete(docId);
    }
  }

  // --- admission (plan S04 "Admission, ACK and crash consistency") ---------------------

  async admit(user: Principal, docId: string, raw: unknown): Promise<Ack> {
    const m = this.opts.metrics;
    let env: Envelope;
    try {
      env = parseEnvelope(raw);
      if (env.doc !== docId) throw new SyncError('FORBIDDEN', 'operation is not for this connection’s document');
    } catch (e) {
      if (e instanceof SyncError) m?.recordFailure(e.code, docId);
      throw e;
    }
    const hash = envelopeHash(env);
    const text = canonicalize(env);
    let result: Ack;
    const total = m?.admission.startTimer();
    try {
      result = await this.db.tx(async (q) => {
        const lock = m?.lockWait.startTimer();
        const docs = await q.query<DocRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 FOR UPDATE`, [docId]);
        lock?.();
        const doc = docs[0];
        const role = doc ? await this.roleOf(q, user.id, docId) : null;
        if (!doc || doc.archived || !canWrite(role)) throw new SyncError('FORBIDDEN', 'no write access');
        if (env.gen !== doc.active_gen) throw new SyncError('GEN_CHANGED', `document is at generation ${doc.active_gen}`);
        const actors = await q.query<{ user_id: string; revoked: boolean; live: boolean }>(
          'SELECT user_id, revoked, lease_until > now() AS live FROM actors WHERE doc_id = $1 AND gen = $2 AND id = $3',
          [docId, env.gen, env.actor],
        );
        const actor = actors[0];
        if (!actor || actor.user_id !== user.id || actor.revoked) throw new SyncError('FORBIDDEN', 'actor is not yours or was revoked');
        if (!actor.live) throw new SyncError('LEASE_EXPIRED', 'actor lease expired');
        const receipt = await q.query<{ seq: number; sha256: string }>(
          'SELECT seq, sha256 FROM events WHERE doc_id = $1 AND gen = $2 AND actor = $3 AND n = $4',
          [docId, env.gen, env.actor, env.n],
        );
        if (receipt[0]) {
          if (receipt[0].sha256 !== hash) throw new SyncError('ACTOR_CONFLICT', 'counter already used by a different operation');
          return { actor: env.actor, n: env.n, hash, seq: receipt[0].seq, head: doc.head, duplicate: true };
        }
        if (doc.head >= LIMITS.opsPerGeneration) throw new SyncError('LIMIT_REACHED', 'operation limit for this generation');
        const state = await this.loadState(q, doc);
        state.validate(env);
        const seq = doc.head + 1;
        await q.query(
          `INSERT INTO events (doc_id, gen, seq, actor, n, clock, envelope, sha256) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [docId, env.gen, seq, env.actor, env.n, env.clock, text, hash],
        );
        await q.query('INSERT INTO outbox (doc_id, gen, seq) VALUES ($1, $2, $3)', [docId, env.gen, seq]);
        await q.query('UPDATE documents SET head = $2 WHERE id = $1', [docId, seq]);
        await q.query('UPDATE actors SET last_n = $4 WHERE doc_id = $1 AND gen = $2 AND id = $3', [docId, env.gen, env.actor, env.n]);
        return { actor: env.actor, n: env.n, hash, seq, head: seq, duplicate: false };
      });
    } catch (e) {
      this.cache.delete(docId);
      const err = e instanceof SyncError ? e : new SyncError('COMMIT_UNKNOWN', 'commit status unknown; resend the same operation');
      m?.recordFailure(err.code, docId);
      throw err;
    } finally {
      total?.();
    }
    if (result.duplicate) m?.duplicates.inc();
    else m?.accepted.inc();
    // Replace the cache only after a successful commit.
    const c = this.cache.get(docId);
    if (!result.duplicate && c && c.head === result.seq - 1) {
      c.state.apply(env);
      c.head = result.seq;
    }
    if (!result.duplicate && result.seq % this.snapshotInterval === 0) void this.maybeCheckpoint(docId).catch(() => {});
    return result;
  }

  // --- server-authored content (seeding, rollover, import) -----------------------------

  private async insertSeed(q: Queryable, docId: string, gen: number, text: string, map: Record<string, Scalar>) {
    const actor = randomUUID();
    await q.query(`INSERT INTO actors (doc_id, gen, id, user_id, lease_until) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`, [
      docId,
      gen,
      actor,
      SYSTEM_PRINCIPAL,
    ]);
    const envs = seedEnvelopes(docId, gen, actor, text, map);
    let seq = 0;
    for (const env of envs) {
      seq++;
      await q.query(
        `INSERT INTO events (doc_id, gen, seq, actor, n, clock, envelope, sha256) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [docId, gen, seq, env.actor, env.n, env.clock, canonicalize(env), envelopeHash(env)],
      );
    }
    if (seq) await q.query('INSERT INTO outbox (doc_id, gen, seq) VALUES ($1, $2, $3)', [docId, gen, seq]);
    // The seeding actor never writes again: revoke it as soon as it is done.
    await q.query('UPDATE actors SET last_n = $4, revoked = true WHERE doc_id = $1 AND gen = $2 AND id = $3', [docId, gen, actor, envs.length]);
    await q.query('UPDATE documents SET head = $2 WHERE id = $1', [docId, seq]);
    return seq;
  }

  /** Fill an empty document with server-authored operations (demo seed, imports). */
  async seedDocument(docId: string, text: string, map: Record<string, Scalar> = {}) {
    return this.db.tx(async (q) => {
      const docs = await q.query<DocRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 FOR UPDATE`, [docId]);
      if (!docs[0] || docs[0].head !== 0) throw new HttpError(409, 'CONFLICT', 'only an empty document can be seeded');
      return this.insertSeed(q, docId, docs[0].active_gen, text, map);
    });
  }

  /**
   * Generation rollover (plan S04 "Checkpoint, history and generation rollover"): archive the
   * current generation, start a successor seeded with the visible text and map, revoke every
   * old actor. Unaccepted client drafts are never carried over automatically.
   */
  async rollover(user: Principal, docId: string, ifMatch?: string) {
    const out = await this.db.tx(async (q) => {
      const { doc } = await this.ownerDoc(q, user, docId, ifMatch);
      const state = await this.loadState(q, doc);
      const { text, map } = state.projection();
      const previous = { gen: doc.active_gen, head: doc.head, digest: state.digest() };
      const gen = doc.active_gen + 1;
      await q.query("UPDATE generations SET status = 'archived', final_head = $3, archived_at = now() WHERE doc_id = $1 AND gen = $2", [
        docId,
        doc.active_gen,
        doc.head,
      ]);
      await q.query("INSERT INTO generations (doc_id, gen, status) VALUES ($1, $2, 'active')", [docId, gen]);
      await q.query('UPDATE actors SET revoked = true WHERE doc_id = $1 AND gen = $2', [docId, doc.active_gen]);
      await q.query('UPDATE documents SET active_gen = $2, head = 0, policy_rev = policy_rev + 1 WHERE id = $1', [docId, gen]);
      const head = await this.insertSeed(q, docId, gen, text, map);
      await this.audit(q, user.id, docId, 'generation.rollover', { from: previous.gen, to: gen, head });
      return { gen, head, previous };
    });
    this.cache.delete(docId);
    return out;
  }

  async generations(user: Principal, docId: string) {
    const { doc } = await this.docFor(this.db, user, docId);
    const rows = await this.db.query<{ gen: number; status: string; final_head: number | null; created_at: Date; archived_at: Date | null }>(
      'SELECT gen, status, final_head, created_at, archived_at FROM generations WHERE doc_id = $1 ORDER BY gen',
      [docId],
    );
    const snaps = await this.db.query<{ gen: number; c: number; last: number | null }>(
      'SELECT gen, count(*)::int AS c, max(seq) AS last FROM snapshots WHERE doc_id = $1 GROUP BY gen',
      [docId],
    );
    return rows.map((r) => {
      const s = snaps.find((x) => x.gen === r.gen);
      return {
        gen: r.gen,
        status: r.status,
        head: r.gen === doc.active_gen ? doc.head : (r.final_head ?? 0),
        createdAt: iso(r.created_at),
        archivedAt: iso(r.archived_at),
        snapshots: s?.c ?? 0,
        lastSnapshot: s?.last ?? null,
      };
    });
  }

  private async genHead(q: Queryable, doc: DocRow, gen: number): Promise<number> {
    if (gen === doc.active_gen) return doc.head;
    const rows = await q.query<{ final_head: number | null }>('SELECT final_head FROM generations WHERE doc_id = $1 AND gen = $2', [doc.id, gen]);
    if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'generation not found');
    return rows[0].final_head ?? 0;
  }

  // --- reads ---------------------------------------------------------------------------

  eventsAfter(q: Queryable, docId: string, gen: number, after: number, limit: number): Promise<StoredEvent[]> {
    return q.query<StoredEvent>('SELECT seq, envelope FROM events WHERE doc_id = $1 AND gen = $2 AND seq > $3 ORDER BY seq LIMIT $4', [
      docId,
      gen,
      after,
      limit,
    ]);
  }

  async docHead(docId: string): Promise<{ gen: number; head: number } | null> {
    const rows = await this.db.query<{ active_gen: number; head: number }>('SELECT active_gen, head FROM documents WHERE id = $1 AND NOT archived', [
      docId,
    ]);
    return rows[0] ? { gen: rows[0].active_gen, head: rows[0].head } : null;
  }

  /** One batched head query for every active room (plan: gap repair poll). */
  async heads(docIds: string[]): Promise<Map<string, { gen: number; head: number; archived: boolean }>> {
    if (!docIds.length) return new Map();
    const rows = await this.db.query<{ id: string; active_gen: number; head: number; archived: boolean }>(
      'SELECT id, active_gen, head, archived FROM documents WHERE id = ANY($1::uuid[])',
      [docIds],
    );
    return new Map(rows.map((r) => [r.id, { gen: r.active_gen, head: r.head, archived: r.archived }]));
  }

  async history(user: Principal, docId: string, after: number, limit: number, gen?: number) {
    const { doc } = await this.docFor(this.db, user, docId);
    const g = gen ?? doc.active_gen;
    const head = await this.genHead(this.db, doc, g);
    const rows = await this.db.query<{
      seq: number;
      actor: string;
      n: number;
      clock: number;
      sha256: string;
      accepted_at: Date;
      envelope: string;
      user_id: string;
    }>(
      `SELECT e.seq, e.actor, e.n, e.clock, e.sha256, e.accepted_at, e.envelope, a.user_id FROM events e
       JOIN actors a ON a.doc_id = e.doc_id AND a.gen = e.gen AND a.id = e.actor
       WHERE e.doc_id = $1 AND e.gen = $2 AND e.seq > $3 ORDER BY e.seq LIMIT $4`,
      [docId, g, after, Math.min(Math.max(limit, 1), 500)],
    );
    return {
      gen: g,
      head,
      events: rows.map((r) => ({
        seq: r.seq,
        actor: r.actor,
        user: r.user_id,
        n: r.n,
        clock: r.clock,
        sha256: r.sha256,
        acceptedAt: iso(r.accepted_at),
        op: (parseStrict(r.envelope) as { op: unknown }).op,
      })),
    };
  }

  /** Projection and digest at one revision, optionally verified against a full replay. */
  async revisionAt(user: Principal, docId: string, seq: number, gen?: number, verify = false) {
    const { doc } = await this.docFor(this.db, user, docId);
    const g = gen ?? doc.active_gen;
    const head = await this.genHead(this.db, doc, g);
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > head) throw new HttpError(400, 'BAD_REQUEST', `seq must be 0-${head}`);
    const { state, base } = await this.stateAt(this.db, docId, g, seq);
    const digest = state.digest();
    let verified: boolean | undefined;
    if (verify) {
      const full = await this.stateAt(this.db, docId, g, seq, false);
      verified = full.state.digest() === digest;
    }
    return { gen: g, seq, head, digest, checkpoint: base || null, verified, atoms: state.atomCount(), ...state.projection() };
  }

  /** Human-readable export: projection only. Not a resumable checkpoint. */
  async exportDoc(user: Principal, docId: string) {
    return this.db.tx(async (q) => {
      const { doc } = await this.docFor(q, user, docId);
      const state = await this.loadState(q, doc);
      return {
        schema: 'syncfabric.export.v1',
        doc: doc.id,
        title: doc.title,
        gen: doc.active_gen,
        head: doc.head,
        digest: state.digest(),
        ...state.projection(),
      };
    });
  }

  /** Portable semantic export (SF-C16): full snapshot + digest + schema version. Audited. */
  async portableExport(user: Principal, docId: string) {
    return this.db.tx(async (q) => {
      const { doc } = await this.docFor(q, user, docId);
      const state = await this.loadState(q, doc);
      const snapshot = encodeSnapshot(state);
      await this.audit(q, user.id, docId, 'document.export', { gen: doc.active_gen, head: doc.head });
      return {
        schema: PORTABLE_SCHEMA,
        schemaVersion: SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        doc: doc.id,
        title: doc.title,
        gen: doc.active_gen,
        head: doc.head,
        digest: state.digest(),
        snapshotSha256: sha256Hex(snapshot),
        snapshot,
        ...state.projection(),
      };
    });
  }

  /**
   * Import a portable export as a NEW document (never over an existing one). The snapshot is
   * decoded and must hash to the declared digest; the visible projection is then re-seeded so
   * all IDs are regenerated.
   */
  async importPortable(user: Principal, workspaceId: string, body: unknown, title?: string) {
    const p = body as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || p.schema !== PORTABLE_SCHEMA) throw new HttpError(400, 'BAD_REQUEST', `expected schema ${PORTABLE_SCHEMA}`);
    if (typeof p.snapshot !== 'string' || typeof p.digest !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'snapshot and digest are required');
    if (typeof p.schemaVersion !== 'number' || p.schemaVersion > SCHEMA_VERSION) throw new HttpError(400, 'BAD_REQUEST', 'export is from a newer schema');
    if (typeof p.snapshotSha256 === 'string' && sha256Hex(p.snapshot) !== p.snapshotSha256) {
      throw new HttpError(422, 'INTEGRITY', 'snapshot checksum mismatch');
    }
    let state: DocState;
    try {
      state = decodeSnapshot(p.snapshot, p.digest);
    } catch (e) {
      throw new HttpError(422, 'INTEGRITY', (e as Error).message);
    }
    const proj = state.projection();
    if (typeof p.text === 'string' && p.text !== proj.text) throw new HttpError(422, 'INTEGRITY', 'text does not match snapshot');
    const name = (title ?? `${typeof p.title === 'string' ? p.title : 'Document'} (imported)`).slice(0, 200);
    const id = await this.db.tx(async (q) => {
      const id = await this.insertDocument(q, user, workspaceId, name);
      await this.insertSeed(q, id, 1, proj.text, proj.map);
      await this.audit(q, user.id, id, 'document.import', { sourceDigest: p.digest });
      return id;
    });
    const fresh = await this.docHead(id);
    return { id, title: name, gen: 1, head: fresh?.head ?? 0, sourceDigest: p.digest as string };
  }

  /** Audit trail for one document (owners only). Metadata never contains content. */
  async auditLog(user: Principal, docId: string, limit = 50) {
    await this.ownerDoc(this.db, user, docId, undefined, false);
    const rows = await this.db.query<{ id: number; user_id: string; event_type: string; at: Date; metadata: string }>(
      'SELECT id, user_id, event_type, at, metadata FROM audit WHERE doc_id = $1 ORDER BY id DESC LIMIT $2',
      [docId, Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map((r) => ({ id: r.id, user: r.user_id, type: r.event_type, at: iso(r.at), metadata: JSON.parse(r.metadata) as unknown }));
  }

  async findDocumentByTitle(ownerId: string, title: string): Promise<string | null> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT d.id FROM documents d JOIN document_members m ON m.doc_id = d.id
       WHERE m.user_id = $1 AND m.role = 'owner' AND d.title = $2 AND NOT d.archived ORDER BY d.created_at LIMIT 1`,
      [ownerId, title],
    );
    return rows[0]?.id ?? null;
  }

  // --- integrity verification (doctor / restore drills) --------------------------------

  /**
   * Replay every generation of a document from its event log, checking each event's stored
   * SHA-256 and canonical form, admission validity, and every checkpoint digest on the way.
   */
  async verifyDocument(docId: string) {
    const problems: string[] = [];
    const doc = (await this.db.query<DocRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1`, [docId]))[0];
    if (!doc) return { doc: docId, title: '', ok: false, problems: ['document not found'], generations: [] };
    const gens = await this.db.query<{ gen: number; status: string; final_head: number | null }>(
      'SELECT gen, status, final_head FROM generations WHERE doc_id = $1 ORDER BY gen',
      [docId],
    );
    const report = [];
    for (const g of gens) {
      const head = g.gen === doc.active_gen ? doc.head : (g.final_head ?? 0);
      const snaps = await this.db.query<{ seq: number; state: string; digest: string; sha256: string }>(
        'SELECT seq, state, digest, sha256 FROM snapshots WHERE doc_id = $1 AND gen = $2 ORDER BY seq',
        [docId, g.gen],
      );
      const state = new DocState(docId, g.gen);
      let at = 0;
      let snapIdx = 0;
      let eventsChecked = 0;
      while (at < head) {
        const rows = await this.db.query<{ seq: number; envelope: string; sha256: string }>(
          'SELECT seq, envelope, sha256 FROM events WHERE doc_id = $1 AND gen = $2 AND seq > $3 ORDER BY seq LIMIT 1000',
          [docId, g.gen, at],
        );
        if (!rows.length) {
          problems.push(`gen ${g.gen}: event log ends at ${at}, head is ${head}`);
          break;
        }
        for (const r of rows) {
          if (r.seq !== at + 1) problems.push(`gen ${g.gen}: sequence gap before ${r.seq}`);
          if (sha256Hex(r.envelope) !== r.sha256) problems.push(`gen ${g.gen} seq ${r.seq}: stored hash does not match envelope`);
          try {
            const env = parseEnvelope(parseStrict(r.envelope));
            if (canonicalize(env) !== r.envelope) problems.push(`gen ${g.gen} seq ${r.seq}: envelope is not canonical`);
            state.validate(env);
            state.apply(env);
          } catch (e) {
            problems.push(`gen ${g.gen} seq ${r.seq}: ${(e as Error).message}`);
          }
          at = r.seq;
          eventsChecked++;
          while (snapIdx < snaps.length && snaps[snapIdx]!.seq === at) {
            const s = snaps[snapIdx++]!;
            if (sha256Hex(s.state) !== s.sha256) problems.push(`gen ${g.gen} snapshot ${s.seq}: checksum mismatch`);
            if (s.digest !== state.digest()) problems.push(`gen ${g.gen} snapshot ${s.seq}: digest differs from replay`);
          }
        }
      }
      if (snapIdx < snaps.length) problems.push(`gen ${g.gen}: snapshot beyond head`);
      report.push({ gen: g.gen, status: g.status, head, eventsChecked, snapshotsChecked: snapIdx, digest: state.digest() });
    }
    return { doc: docId, title: doc.title, ok: problems.length === 0, problems, generations: report };
  }

  async allDocumentIds(): Promise<string[]> {
    return (await this.db.query<{ id: string }>('SELECT id FROM documents ORDER BY created_at, id')).map((r) => r.id);
  }

  // --- outbox (SF-C13) -----------------------------------------------------------------

  /** Claim unpublished outbox rows under a short lease (crash after publish = harmless repeat). */
  /**
   * Claim unpublished outbox rows under a short lease. `minAgeMs` leaves fresh rows alone: a
   * replica without a broker only retires rows that no replica with a broker picked up, so it
   * never swallows a hint another replica could have delivered.
   */
  async claimOutbox(limit = 100, leaseMs = 5000, minAgeMs = 0) {
    return this.db.query<{ id: string; doc_id: string; gen: number; seq: number }>(
      `UPDATE outbox SET lease_until = now() + make_interval(secs => $2::double precision / 1000), attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM outbox WHERE published_at IS NULL AND next_attempt <= now()
           AND (lease_until IS NULL OR lease_until < now())
           AND created_at <= now() - make_interval(secs => $3::double precision / 1000)
         ORDER BY next_attempt, id LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id::text AS id, doc_id, gen, seq`,
      [limit, leaseMs, minAgeMs],
    );
  }

  async markPublished(ids: string[]) {
    if (ids.length) await this.db.query('UPDATE outbox SET published_at = now(), lease_until = NULL WHERE id = ANY($1::bigint[])', [ids]);
  }

  /** Broker down: release the claim and back off (polling still delivers meanwhile). */
  async deferOutbox(ids: string[]) {
    if (!ids.length) return;
    await this.db.query(
      `UPDATE outbox SET lease_until = NULL,
         next_attempt = now() + make_interval(secs => least(30, power(2, least(attempts, 5)))::double precision / 2)
       WHERE id = ANY($1::bigint[])`,
      [ids],
    );
  }

  async outboxStats() {
    const rows = await this.db.query<{ pending: number; oldest: number | null }>(
      `SELECT count(*)::int AS pending, extract(epoch FROM now() - min(created_at))::float AS oldest
       FROM outbox WHERE published_at IS NULL`,
    );
    return { pending: rows[0]?.pending ?? 0, oldestAgeSeconds: rows[0]?.oldest ?? 0 };
  }

  async pruneOutbox(olderThanMinutes = 10) {
    await this.db.query('DELETE FROM outbox WHERE published_at < now() - make_interval(mins => $1)', [olderThanMinutes]);
  }

  // --- replica registry (operator view) ------------------------------------------------

  async heartbeat(name: string, startedAt: Date, stats: object) {
    await this.db.query(
      `INSERT INTO replicas (name, started_at, last_seen, stats) VALUES ($1, $2, now(), $3)
       ON CONFLICT (name) DO UPDATE SET started_at = EXCLUDED.started_at, last_seen = now(), stats = EXCLUDED.stats`,
      [name, startedAt, JSON.stringify(stats)],
    );
  }

  async listReplicas() {
    const rows = await this.db.query<{ name: string; started_at: Date; last_seen: Date; stats: string; age: number }>(
      `SELECT name, started_at, last_seen, stats, extract(epoch FROM now() - last_seen)::float AS age
       FROM replicas WHERE last_seen > now() - interval '1 hour' ORDER BY name`,
    );
    return rows.map((r) => ({
      name: r.name,
      startedAt: iso(r.started_at),
      lastSeen: iso(r.last_seen),
      healthy: r.age < 15,
      stats: JSON.parse(r.stats) as Record<string, unknown>,
    }));
  }

  async counts() {
    const rows = await this.db.query<{ docs: number; events: number; snapshots: number; principals: number }>(
      `SELECT (SELECT count(*)::int FROM documents WHERE NOT archived) AS docs,
              (SELECT count(*)::int FROM events) AS events,
              (SELECT count(*)::int FROM snapshots) AS snapshots,
              (SELECT count(*)::int FROM principals WHERE id <> 'syncfabric') AS principals`,
    );
    return rows[0]!;
  }
}
