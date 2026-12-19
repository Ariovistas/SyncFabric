// SyncFabric client SDK (plan SF-C10/C11/C15): local journal, offline queue,
// speculative view and exact-envelope replay on reconnect. Works in browsers and Node 22+
// (it uses the standard global WebSocket).

import {
  createEnvelope,
  decodeSnapshot,
  DocState,
  encodeSnapshot,
  sha256Hex,
  LIMITS,
  parseEnvelope,
  SyncError,
  type AtomRef,
  type AtomTuple,
  type Envelope,
  type ErrorCode,
  type Projection,
  type Scalar,
} from '../core/index.ts';
import { SUBPROTOCOL, type PresenceStatus, type PresenceView, type ServerMessage, type WireEvent } from '../protocol/messages.ts';
import type { AuthProvider } from './http.ts';
import type { Journal, JournalData } from './journal.ts';

export type SyncState = 'CONNECTING' | 'SYNCING' | 'ONLINE' | 'OFFLINE_EDITABLE' | 'RECOVERY_REQUIRED' | 'CLOSED';

export interface Status {
  state: SyncState;
  actor: string | null;
  gen: number;
  /** Highest accepted sequence this client has incorporated. */
  head: number;
  /** Local intent saved in the journal but not yet accepted and incorporated. */
  queued: number;
  leaseUntil: string | null;
  lastSyncAt: string | null;
  error: { code: ErrorCode; message: string } | null;
  /** Server session id of the current connection (for presence). */
  session: string | null;
  /** Role reported by the server on READY. */
  role: string | null;
  /** Accepted events held in the journal after the compacted base. */
  journalEvents: number;
  /** Sequence of the compacted base (server snapshot or local compaction), 0 if none. */
  baseSeq: number;
}

/** Another session's presence, with the anchor resolved against this client's view. */
export interface Peer extends PresenceView {
  /** Caret index in the current speculative text, or null if the anchor is unknown here. */
  index: number | null;
}

export interface ClientOptions {
  url: string; // ws://host:port/v1/sync
  doc: string;
  auth: AuthProvider;
  journal: Journal;
  /** Reconnect automatically with jittered backoff (0.5-30 s). Default true. */
  autoReconnect?: boolean;
  WebSocket?: typeof WebSocket;
  /** Fold accepted events into a verified local snapshot once this many accumulate. Default 1000. */
  compactAfter?: number;
  /** Ask the server for a snapshot when cold or far behind. Default true. */
  acceptSnapshots?: boolean;
  /** Start a fresh generation automatically when the owner rolls the document over and nothing is pending. Default true. */
  followGenerations?: boolean;
}

type Listener = (view: Projection, status: Status) => void;
type PresenceListener = (peers: Peer[]) => void;

const TERMINAL: ReadonlySet<ErrorCode> = new Set([
  'FORBIDDEN',
  'LEASE_EXPIRED',
  'GEN_CHANGED',
  'ACTOR_CONFLICT',
  'INVALID_OP',
  'LIMIT_REACHED',
  'RESYNC_REQUIRED',
  'AUTH_REQUIRED',
]);

export class SyncClient {
  private data!: JournalData;
  private committed!: DocState;
  private speculative!: DocState;
  private ws: WebSocket | null = null;
  private state: SyncState = 'CONNECTING';
  private online = true;
  private closed = false;
  private backoff = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private ackedN = 0; // highest own counter acknowledged on this connection
  private inflight: number | null = null;
  private listeners = new Set<Listener>();
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private saveChain: Promise<void> = Promise.resolve();
  private lastSyncAt: string | null = null;
  private error: Status['error'] = null;
  private connecting = false;
  private savedN = 0; // highest own counter known to be saved in the journal
  private readOnly = false;
  private session: string | null = null;
  private role: string | null = null;
  private snapshotRx: { gen: number; seq: number; digest: string; sha256: string; chunks: string[]; expected: number } | null = null;
  private peers: PresenceView[] = [];
  private presenceListeners = new Set<PresenceListener>();
  private myPresence: { index: number | null; status: PresenceStatus } | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private generationListeners = new Set<(gen: number) => void>();

  private constructor(private opts: ClientOptions) {}

  /** Load the journal and start connecting. Resolves once local state is ready (not when online). */
  static async open(opts: ClientOptions): Promise<SyncClient> {
    const c = new SyncClient(opts);
    await c.init();
    return c;
  }

  private async init() {
    const saved = await this.opts.journal.load();
    this.data = saved && saved.doc === this.opts.doc ? saved : this.fresh(1);
    this.committed = this.data.base ? decodeSnapshot(this.data.base.state, this.data.base.digest) : new DocState(this.data.doc, this.data.gen);
    for (const ev of this.data.events) this.committed.apply(parseEnvelope(ev.env));
    this.rebuildSpeculative();
    this.savedN = this.data.pending.reduce((m, p) => Math.max(m, p.n), 0);
    this.state = this.data.actor ? 'OFFLINE_EDITABLE' : 'CONNECTING';
    void this.connect();
  }

  private fresh(gen: number): JournalData {
    return { v: 2, doc: this.opts.doc, gen, actor: null, leaseUntil: null, cursor: 0, base: null, events: [], pending: [] };
  }

  // --- public API ----------------------------------------------------------------------

  readonly text = {
    value: (): string => this.speculative.text(),
    length: (): number => this.speculative.visible().length,
    /** Insert at a code-point index of the visible text. */
    insertAt: async (index: number, text: string): Promise<void> => {
      const vis = this.speculative.visible();
      if (index < 0 || index > vis.length) throw new RangeError('index out of range');
      let anchor: AtomRef = index === 0 ? 'ROOT' : this.speculative.atomTuple(vis[index - 1]!.key);
      const chars = [...text];
      for (let i = 0; i < chars.length; i += LIMITS.scalarsPerInsert) {
        const chunk = chars.slice(i, i + LIMITS.scalarsPerInsert);
        const env = await this.local({ kind: 'insert', after: anchor, text: chunk.join('') });
        anchor = [env.actor, env.n, chunk.length - 1];
      }
    },
    insertAfter: async (anchor: AtomRef, text: string) => {
      await this.local({ kind: 'insert', after: anchor, text });
    },
    /** Delete `count` code points starting at `index`. */
    deleteRange: async (index: number, count: number): Promise<void> => {
      const vis = this.speculative.visible().slice(index, index + count);
      const ids = vis.map((v) => this.speculative.atomTuple(v.key));
      for (let i = 0; i < ids.length; i += LIMITS.idsPerDelete) {
        await this.local({ kind: 'delete', ids: ids.slice(i, i + LIMITS.idsPerDelete) });
      }
    },
    delete: async (ids: AtomTuple[]) => {
      await this.local({ kind: 'delete', ids });
    },
    /** Stable atom id of the visible character at index (for cursors that survive remote edits). */
    idAt: (index: number): string | null => this.speculative.visible()[index]?.key ?? null,
    indexOf: (key: string): number => this.speculative.visible().findIndex((v) => v.key === key),
  };

  readonly map = {
    get: (key: string): Scalar | undefined => this.speculative.mapEntries()[key],
    entries: (): Record<string, Scalar> => this.speculative.mapEntries(),
    set: async (key: string, value: Scalar) => {
      await this.local({ kind: 'mapSet', key, value });
    },
    remove: async (key: string) => {
      await this.local({ kind: 'mapDelete', key });
    },
  };

  view(): Projection {
    return this.speculative.projection();
  }

  /** Digest of the accepted (server-confirmed) state. Equal across clients once in sync. */
  committedDigest(): string {
    return this.committed.digest();
  }

  status(): Status {
    return {
      state: this.state,
      actor: this.data.actor,
      gen: this.data.gen,
      head: this.data.cursor,
      queued: this.data.pending.length,
      leaseUntil: this.data.leaseUntil,
      lastSyncAt: this.lastSyncAt,
      error: this.error,
      session: this.session,
      role: this.role,
      journalEvents: this.data.events.length,
      baseSeq: this.data.base?.seq ?? 0,
    };
  }

  /** Lossy presence (SF-C12): caret position and status, never document text. */
  readonly presence = {
    /** Publish our caret (code-point index in the visible text, or null) and status. */
    set: (index: number | null, status: PresenceStatus = 'active') => {
      this.myPresence = { index, status };
      this.sendPresence();
      if (!this.presenceTimer) {
        // Refresh well inside the server's 30 s expiry.
        this.presenceTimer = setInterval(() => this.sendPresence(), 10_000);
        (this.presenceTimer as { unref?: () => void }).unref?.();
      }
    },
    clear: () => {
      this.myPresence = null;
      if (this.presenceTimer) clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    },
    /** Other sessions in this document (own session excluded). */
    peers: (): Peer[] =>
      this.peers
        .filter((p) => p.session !== this.session)
        .map((p) => ({ ...p, index: p.anchor === null ? null : this.speculative.indexAfter(p.anchor) })),
    subscribe: (fn: PresenceListener): (() => void) => {
      this.presenceListeners.add(fn);
      fn(this.presence.peers());
      return () => this.presenceListeners.delete(fn);
    },
  };

  /** Called when the client moved to a new generation after an owner rollover. */
  onGeneration(fn: (gen: number) => void): () => void {
    this.generationListeners.add(fn);
    return () => this.generationListeners.delete(fn);
  }

  /**
   * Discard local drafts and the journal and start again from the server's state. Only for a
   * client in RECOVERY_REQUIRED (after the user exported or dismissed their draft).
   */
  async resetFromServer(): Promise<void> {
    const gen = this.data.gen;
    await this.saveChain;
    this.ws?.close(1000, 'reset');
    this.ws = null;
    this.data = this.fresh(gen);
    this.committed = new DocState(this.data.doc, gen);
    this.error = null;
    this.readOnly = false;
    this.savedN = 0;
    await this.opts.journal.save(this.data);
    this.rebuildSpeculative();
    this.state = 'CONNECTING';
    this.emit();
    void this.connect();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.view(), this.status());
    return () => this.listeners.delete(listener);
  }

  /** Resolve when every queued op has been accepted and incorporated (or reject on timeout). */
  flush({ timeout = 10_000 } = {}): Promise<void> {
    if (this.data.pending.length === 0) return Promise.resolve();
    if (this.state === 'RECOVERY_REQUIRED') return Promise.reject(new SyncError(this.error!.code, this.error!.message));
    return new Promise((resolve, reject) => {
      const w = { resolve: () => (clearTimeout(t), resolve()), reject: (e: Error) => (clearTimeout(t), reject(e)) };
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('flush timed out'));
      }, timeout);
      this.waiters.push(w);
    });
  }

  /** Unaccepted local intent, for the user to keep after a terminal rejection. */
  exportPending() {
    return {
      doc: this.data.doc,
      gen: this.data.gen,
      actor: this.data.actor,
      reason: this.error,
      draftText: this.speculative.text(),
      draftMap: this.speculative.mapEntries(),
      pending: structuredClone(this.data.pending),
    };
  }

  /** Simulate losing (false) or regaining (true) the network. */
  setOnline(online: boolean) {
    this.online = online;
    if (!online) {
      this.clearReconnect();
      this.ws?.close(1000, 'offline');
    } else {
      this.backoff = 500;
      void this.connect();
    }
  }

  async close() {
    this.closed = true;
    this.presence.clear();
    this.clearReconnect();
    this.ws?.close(1000, 'closed');
    await this.saveChain;
    this.setState('CLOSED');
    for (const w of this.waiters.splice(0)) w.reject(new Error('client closed'));
  }

  // --- local edits ---------------------------------------------------------------------

  private async local(op: Envelope['op']): Promise<Envelope> {
    if (this.closed) throw new Error('client closed');
    if (this.state === 'RECOVERY_REQUIRED') throw new SyncError(this.error!.code, 'editing stopped: ' + this.error!.message);
    if (this.readOnly) throw new SyncError('FORBIDDEN', 'read-only: viewers cannot edit');
    if (!this.data.actor) throw new SyncError('AUTH_REQUIRED', 'not connected yet: no actor registered');
    if (this.data.leaseUntil && Date.parse(this.data.leaseUntil) < Date.now()) {
      throw new SyncError('LEASE_EXPIRED', 'offline editing lease expired; reconnect to renew');
    }
    if (this.data.pending.length >= LIMITS.pendingOps) throw new SyncError('LIMIT_REACHED', 'too many queued edits');
    const env = createEnvelope(this.speculative, this.data.actor, op);
    parseEnvelope(env); // same structural checks the server will run
    this.speculative.validate(env);
    // Apply synchronously so the next edit builds on this one, then persist.
    // The op only counts as queued (and is only sent) once the journal save completes.
    this.data.pending.push(env);
    this.speculative.apply(env);
    this.emit();
    try {
      await this.persist();
    } catch (e) {
      this.data.pending = this.data.pending.filter((p) => p !== env);
      this.rebuildSpeculative();
      this.emit();
      throw e;
    }
    this.sendNext();
    return env;
  }

  // --- connection ----------------------------------------------------------------------

  private async connect() {
    if (this.closed || !this.online || this.connecting || this.ws) return;
    if (this.state === 'RECOVERY_REQUIRED') return;
    this.connecting = true;
    try {
      if (!this.data.actor && !this.readOnly) {
        try {
          const reg = await this.opts.auth.registerActor();
          if (reg.gen !== this.data.gen) {
            // The document moved on while we had no actor. Nothing of ours is pending
            // (pending needs an actor), so start clean on the new generation.
            this.data = this.fresh(reg.gen);
            this.committed = new DocState(this.data.doc, reg.gen);
            this.rebuildSpeculative();
          }
          this.data.actor = reg.actor;
          this.data.gen = reg.gen;
          this.data.leaseUntil = reg.leaseUntil;
          await this.persist();
        } catch (e) {
          if ((e as { status?: number }).status !== 403) throw e;
          this.readOnly = true; // viewers sync read-only
        }
      } else if (this.data.actor && this.opts.auth.renewActor) {
        const lease = await this.opts.auth.renewActor(this.data.actor);
        this.data.leaseUntil = lease.leaseUntil;
        await this.persist();
      }
      const ticket = await this.opts.auth.ticket();
      if (this.closed || !this.online) return;
      const WS = this.opts.WebSocket ?? globalThis.WebSocket;
      const ws = new WS(this.opts.url, SUBPROTOCOL);
      this.ws = ws;
      this.ackedN = this.data.actor ? this.committed.counterOf(this.data.actor) : 0;
      this.inflight = null;
      ws.onopen = () => {
        ws.send(
          JSON.stringify({ type: 'HELLO', ticket, gen: this.data.gen, cursor: this.data.cursor, snapshot: this.opts.acceptSnapshots !== false }),
        );
        this.setState('SYNCING');
      };
      ws.onmessage = (ev) => this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
      ws.onclose = () => this.onClose(ws);
      ws.onerror = () => {};
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'FORBIDDEN' || code === 'NOT_FOUND') {
        this.terminal('FORBIDDEN', (e as Error).message);
      } else {
        this.setState(this.data.actor ? 'OFFLINE_EDITABLE' : 'CONNECTING');
        this.scheduleReconnect();
      }
    } finally {
      this.connecting = false;
    }
  }

  private onClose(ws: WebSocket) {
    if (this.ws !== ws) return;
    this.ws = null;
    this.inflight = null;
    this.session = null;
    this.snapshotRx = null;
    this.peers = [];
    this.emitPresence();
    if (this.closed || this.state === 'RECOVERY_REQUIRED') return;
    this.setState(this.data.actor ? 'OFFLINE_EDITABLE' : 'CONNECTING');
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.closed || !this.online || this.opts.autoReconnect === false || this.reconnectTimer) return;
    const delay = Math.min(30_000, this.backoff) * (0.5 + Math.random() * 0.5);
    this.backoff = Math.min(30_000, this.backoff * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private clearReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private onMessage(msg: ServerMessage) {
    switch (msg.type) {
      case 'SNAPSHOT_BEGIN':
        this.snapshotRx = { gen: msg.gen, seq: msg.seq, digest: msg.digest, sha256: msg.sha256, chunks: [], expected: msg.chunks };
        break;
      case 'SNAPSHOT_CHUNK':
        if (this.snapshotRx && msg.i === this.snapshotRx.chunks.length) this.snapshotRx.chunks.push(msg.data);
        else this.ws?.close(4000, 'snapshot out of order');
        break;
      case 'SNAPSHOT_END':
        this.adoptSnapshot(msg.seq);
        break;
      case 'EVENTS':
        void this.incorporate(msg.events);
        break;
      case 'PRESENCE_STATE':
        this.peers = msg.sessions;
        this.emitPresence();
        break;
      case 'GEN_CHANGED':
        this.generationChanged(msg.gen);
        break;
      case 'READY':
        this.session = msg.session ?? null;
        this.role = msg.role;
        this.backoff = 500;
        this.lastSyncAt = new Date().toISOString();
        void this.saveChain.then(() => {
          this.setState('ONLINE');
          this.sendNext();
          this.sendPresence();
        });
        break;
      case 'ACK':
        if (msg.actor === this.data.actor) {
          this.ackedN = Math.max(this.ackedN, msg.n);
          if (this.inflight === msg.n) this.inflight = null;
          this.lastSyncAt = new Date().toISOString();
          this.sendNext();
        }
        break;
      case 'NACK':
        this.inflight = null;
        if (msg.code === 'DEPENDENCY_GAP') {
          this.ackedN = this.committed.counterOf(this.data.actor!);
          setTimeout(() => this.sendNext(), 200);
        } else if (msg.retryable) {
          setTimeout(() => this.sendNext(), 500);
        } else {
          this.terminal(msg.code, msg.message);
        }
        break;
      case 'ERROR':
        if (msg.code === 'GEN_CHANGED') this.generationChanged(this.data.gen + 1);
        else if (TERMINAL.has(msg.code)) this.terminal(msg.code, msg.message);
        break;
      case 'PONG':
        break;
    }
  }

  /**
   * A verified server checkpoint replaces everything we hold up to its sequence. The bytes
   * must match the announced SHA-256 and the rebuilt state must match the announced digest.
   */
  private adoptSnapshot(seq: number) {
    const rx = this.snapshotRx;
    this.snapshotRx = null;
    if (!rx || rx.seq !== seq || rx.chunks.length !== rx.expected) {
      this.ws?.close(4000, 'incomplete snapshot');
      return;
    }
    this.saveChain = this.saveChain.then(async () => {
      const text = rx.chunks.join('');
      let state: DocState;
      try {
        if (sha256Hex(text) !== rx.sha256) throw new Error('checksum mismatch');
        state = decodeSnapshot(text, rx.digest);
        if (state.doc !== this.data.doc || state.gen !== rx.gen) throw new Error('snapshot is for another document');
      } catch (e) {
        this.terminal('RESYNC_REQUIRED', `rejected server snapshot: ${(e as Error).message}`);
        return;
      }
      if (seq <= this.data.cursor) return;
      this.committed = state;
      this.data.gen = rx.gen;
      this.data.base = { seq, digest: rx.digest, state: text };
      this.data.events = [];
      this.data.cursor = seq;
      const mine = this.data.actor ? this.committed.counterOf(this.data.actor) : 0;
      this.data.pending = this.data.pending.filter((p) => p.n > mine);
      await this.opts.journal.save(this.data);
      this.rebuildSpeculative();
      this.emit();
    });
  }

  /** Fold accepted events into a verified local snapshot so the journal stays small. */
  private compactIfNeeded() {
    if (this.data.events.length < (this.opts.compactAfter ?? 1000)) return;
    const text = encodeSnapshot(this.committed);
    const digest = this.committed.digest();
    decodeSnapshot(text, digest); // never store a base that does not round-trip
    this.data.base = { seq: this.data.cursor, digest, state: text };
    this.data.events = [];
    this.data.v = 2;
  }

  private generationChanged(gen: number) {
    if (this.data.pending.length > 0 || this.opts.followGenerations === false) {
      // Unaccepted drafts never cross a generation automatically (plan SF-C08).
      this.terminal('GEN_CHANGED', `the owner started generation ${gen}; export your draft before continuing`);
      return;
    }
    // Reset synchronously so a reconnect racing with the save already sees the new generation.
    this.data = this.fresh(gen);
    this.committed = new DocState(this.data.doc, gen);
    this.rebuildSpeculative();
    this.ws?.close(1000, 'generation changed');
    this.saveChain = this.saveChain.then(async () => {
      await this.opts.journal.save(this.data);
      this.emit();
      for (const fn of this.generationListeners) fn(gen);
    });
  }

  private sendPresence() {
    if (!this.myPresence || this.state !== 'ONLINE' || !this.ws) return;
    const { index, status } = this.myPresence;
    let anchor: string | null = null;
    if (index !== null) {
      // Anchor to the nearest character the server has accepted, so every peer can resolve it.
      const vis = this.speculative.visible();
      let i = Math.min(index, vis.length);
      anchor = 'ROOT';
      while (i > 0) {
        const key = vis[i - 1]!.key;
        if (this.committed.atoms.has(key)) {
          anchor = key;
          break;
        }
        i--;
      }
    }
    this.ws.send(JSON.stringify({ type: 'PRESENCE', anchor, status }));
  }

  private emitPresence() {
    if (!this.presenceListeners.size) return;
    const peers = this.presence.peers();
    for (const fn of this.presenceListeners) {
      try {
        fn(peers);
      } catch (e) {
        console.error('SyncFabric presence listener error', e);
      }
    }
  }

  /** Apply accepted events in sequence order; drop matching pending only after the event is applied and saved. */
  private incorporate(events: WireEvent[]) {
    this.saveChain = this.saveChain.then(async () => {
      let changed = false;
      for (const ev of events) {
        if (ev.seq <= this.data.cursor) continue;
        if (ev.seq !== this.data.cursor + 1) {
          this.ws?.close(4000, 'gap'); // reconnect and resume from our cursor
          return;
        }
        const env = parseEnvelope(ev.env);
        this.committed.apply(env);
        this.data.events.push({ seq: ev.seq, env });
        this.data.cursor = ev.seq;
        changed = true;
      }
      if (!changed) return;
      const mine = this.data.actor ? this.committed.counterOf(this.data.actor) : 0;
      this.data.pending = this.data.pending.filter((p) => p.n > mine);
      this.compactIfNeeded();
      await this.opts.journal.save(this.data);
      this.rebuildSpeculative();
      this.lastSyncAt = new Date().toISOString();
      this.emit();
      this.emitPresence(); // anchors may resolve differently now
      if (this.data.pending.length === 0) for (const w of this.waiters.splice(0)) w.resolve();
    });
  }

  private sendNext() {
    if (this.state !== 'ONLINE' || !this.ws || this.inflight !== null) return;
    const next = this.data.pending.find((p) => p.n > this.ackedN);
    if (!next || next.n > this.savedN) return;
    this.inflight = next.n;
    this.ws.send(JSON.stringify({ type: 'SUBMIT', env: next }));
  }

  private terminal(code: ErrorCode, message: string) {
    this.error = { code, message };
    this.clearReconnect();
    this.setState('RECOVERY_REQUIRED');
    this.ws?.close(1000, 'recovery required');
    for (const w of this.waiters.splice(0)) w.reject(new SyncError(code, message));
  }

  // --- helpers -------------------------------------------------------------------------

  private rebuildSpeculative() {
    const s = this.committed.clone();
    for (const p of this.data.pending) if (!s.has(p)) s.apply(p);
    this.speculative = s;
  }

  private persist(): Promise<void> {
    const upTo = this.data.pending.reduce((m, p) => Math.max(m, p.n), 0);
    this.saveChain = this.saveChain.then(async () => {
      await this.opts.journal.save(this.data);
      this.savedN = Math.max(this.savedN, upTo);
    });
    return this.saveChain;
  }

  private setState(s: SyncState) {
    if (this.state === s) return;
    this.state = s;
    this.emit();
  }

  private emit() {
    const view = this.view();
    const status = this.status();
    for (const l of this.listeners) {
      try {
        l(view, status);
      } catch (e) {
        // A broken UI listener must never stall synchronization.
        console.error('SyncFabric listener error', e);
      }
    }
  }
}
