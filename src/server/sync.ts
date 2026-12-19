// The WebSocket side of a replica: authenticated rooms, admission, durable catch-up,
// snapshot transfer, presence and backpressure (plan SF-C09, SF-C12, SF-C13, SF-C14).
//
// Delivery always re-reads PostgreSQL by cursor. Broker hints and local commits only make
// that read happen sooner; the head poll repairs anything a lost hint (or a crashed peer
// replica) missed, so an accepted change is never lost by the fanout path.

import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { chunkText, LIMITS, parseStrict, SyncError, RETRYABLE, type ErrorCode } from '../core/index.ts';
import { ANCHOR_RE, CLOSE, SUBPROTOCOL, type PresenceStatus, type PresenceView, type ServerMessage } from '../protocol/messages.ts';
import type { Broker, Hint, PresenceSession } from './broker.ts';
import type { Metrics } from './metrics.ts';
import type { Principal, Store } from './store.ts';

interface Conn {
  ws: WebSocket;
  session: string;
  user: Principal;
  role: string;
  docId: string;
  gen: number;
  cursor: number;
  ready: boolean;
  busy: Promise<void>;
  again: boolean;
  tokens: number;
  presenceTokens: number;
  presence: { anchor: string | null; status: PresenceStatus; expiresAt: number } | null;
}

interface Room {
  conns: Set<Conn>;
  gen: number;
  /** Presence from other replicas, by session. */
  remote: Map<string, PresenceSession>;
  presenceDirty: boolean;
}

export interface SyncOptions {
  allowedOrigins: string[];
  replica?: string;
  pollMs?: number;
  helloTimeoutMs?: number;
  /** Send a snapshot instead of events when a client is this many events behind (default 500). */
  snapshotThreshold?: number;
  /** Concurrent admission transactions per replica (plan SF-C14). Default 16. */
  maxConcurrentAdmissions?: number;
  /** Admissions allowed to wait for a slot before answering BUSY. Default 256. */
  maxQueuedAdmissions?: number;
  /** Open sockets per principal per replica. Default 32. */
  maxConnectionsPerPrincipal?: number;
  /** Open sockets per replica. Default 5000. */
  maxConnections?: number;
  /** Send buffer above which a socket is a slow consumer and is closed. Default 1 MiB. */
  maxBufferedBytes?: number;
  submitsPerSecond?: number;
  presenceTtlMs?: number;
  broker?: Broker;
  metrics?: Metrics;
  log?: (msg: string, fields?: object) => void;
}

/** Counting semaphore with a bounded queue: the admission back-pressure valve. */
export class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(
    readonly limit: number,
    readonly maxQueue: number,
  ) {}
  get inUse() {
    return this.active;
  }
  get waiting() {
    return this.queue.length;
  }
  /** Resolves to a release function, or null when the queue is full. */
  async acquire(): Promise<(() => void) | null> {
    if (this.active < this.limit) {
      this.active++;
      return this.release();
    }
    if (this.queue.length >= this.maxQueue) return null;
    await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    return this.release();
  }
  private release() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      this.queue.shift()?.();
    };
  }
}

export class SyncHub {
  readonly wss: WebSocketServer;
  readonly replica: string;
  private rooms = new Map<string, Room>();
  private poller: NodeJS.Timeout;
  private heartbeat: NodeJS.Timeout;
  private presenceTimer: NodeJS.Timeout;
  private alive = new WeakMap<WebSocket, boolean>();
  private perPrincipal = new Map<string, number>();
  private admissions: Semaphore;
  private draining = false;
  private polling = false;

  constructor(
    private store: Store,
    private opts: SyncOptions,
  ) {
    this.replica = opts.replica ?? `replica-${process.pid}`;
    this.admissions = new Semaphore(opts.maxConcurrentAdmissions ?? 16, opts.maxQueuedAdmissions ?? 256);
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: LIMITS.frameBytes,
      perMessageDeflate: false,
      handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
    });
    this.poller = setInterval(() => void this.poll(), opts.pollMs ?? 1000);
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (this.alive.get(ws) === false) ws.terminate();
        else {
          this.alive.set(ws, false);
          ws.ping();
        }
      }
    }, 15_000);
    // Presence is coalesced: at most one PRESENCE_STATE per room per tick.
    this.presenceTimer = setInterval(() => this.flushPresence(), 100);
    this.poller.unref();
    this.heartbeat.unref();
    this.presenceTimer.unref();
    opts.broker?.subscribe((h) => this.onHint(h));
  }

  private get m() {
    return this.opts.metrics;
  }

  private log(msg: string, fields?: object) {
    this.opts.log?.(msg, { replica: this.replica, ...fields });
  }

  attach(server: Server) {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const path = (req.url ?? '').split('?')[0];
      if (path !== '/v1/sync') return socket.destroy();
      if (this.draining) {
        this.m?.refused.inc({ reason: 'draining' });
        socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\n\r\n');
        return socket.destroy();
      }
      const origin = req.headers.origin;
      if (origin && !this.opts.allowedOrigins.includes(origin)) {
        this.m?.refused.inc({ reason: 'origin' });
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return socket.destroy();
      }
      if (this.wss.clients.size >= (this.opts.maxConnections ?? 5000)) {
        this.m?.refused.inc({ reason: 'capacity' });
        socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n');
        return socket.destroy();
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
  }

  private send(ws: WebSocket, msg: ServerMessage): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > (this.opts.maxBufferedBytes ?? 1024 * 1024)) {
      this.m?.slowConsumers.inc();
      ws.close(CLOSE.overload, 'slow consumer');
      return false;
    }
    ws.send(JSON.stringify(msg));
    return true;
  }

  private fail(ws: WebSocket, code: ErrorCode, message: string, close: number = CLOSE.policy) {
    this.send(ws, { type: 'ERROR', code, message });
    ws.close(close, code);
  }

  private onConnection(ws: WebSocket) {
    if (ws.protocol !== SUBPROTOCOL) return ws.close(CLOSE.policy, 'subprotocol required');
    this.alive.set(ws, true);
    ws.on('pong', () => this.alive.set(ws, true));
    // ws reports protocol errors (oversized frame, bad opcode) as an 'error' event and then
    // closes the socket itself (1009, 1002). Without a listener that event would crash the
    // whole replica, so record it and let the close path clean up.
    ws.on('error', (e) => {
      this.m?.refused.inc({ reason: 'frame' });
      this.log('socket protocol error', { error: String(e) });
    });
    let conn: Conn | null = null;
    let helloSeen = false;
    const timer = setTimeout(() => !conn && this.fail(ws, 'AUTH_REQUIRED', 'HELLO timeout'), this.opts.helloTimeoutMs ?? 5000);
    let pending = Promise.resolve();

    ws.on('message', (data, isBinary) => {
      // Process frames strictly in order per connection.
      pending = pending
        .then(async (): Promise<void> => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (isBinary) return this.fail(ws, 'INVALID_OP', 'binary frames are not supported');
          let msg: Record<string, unknown>;
          try {
            const parsed = parseStrict(data.toString());
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
            msg = parsed as Record<string, unknown>;
          } catch {
            return this.fail(ws, 'INVALID_OP', 'malformed frame');
          }
          if (!conn) {
            if (helloSeen || msg.type !== 'HELLO' || typeof msg.ticket !== 'string') return this.fail(ws, 'AUTH_REQUIRED', 'send HELLO first');
            helloSeen = true;
            clearTimeout(timer);
            conn = await this.hello(ws, msg);
            return;
          }
          if (msg.type === 'PING') return void this.send(ws, { type: 'PONG', t: typeof msg.t === 'number' ? msg.t : undefined });
          if (msg.type === 'SUBMIT') return this.submit(conn, msg.env);
          if (msg.type === 'PRESENCE') return this.presence(conn, msg);
          if (msg.type === 'HELLO') return this.fail(ws, 'INVALID_OP', 'HELLO was already sent');
          return this.fail(ws, 'INVALID_OP', 'unknown message type');
        })
        .catch((e) => {
          this.log('socket error', { error: String(e) });
          ws.close(CLOSE.internal, 'internal error');
        });
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (conn) this.leave(conn);
    });
  }

  private async hello(ws: WebSocket, msg: Record<string, unknown>): Promise<Conn | null> {
    const bound = await this.store.consumeTicket(msg.ticket as string);
    if (!bound) {
      this.m?.refused.inc({ reason: 'ticket' });
      this.fail(ws, 'AUTH_REQUIRED', 'ticket is invalid, used or expired');
      return null;
    }
    const role = await this.store.roleOf(this.store.db, bound.user.id, bound.docId);
    const head = await this.store.docHead(bound.docId);
    if (!role || !head) {
      this.m?.refused.inc({ reason: 'forbidden' });
      this.fail(ws, 'FORBIDDEN', 'no access to this document');
      return null;
    }
    const open = this.perPrincipal.get(bound.user.id) ?? 0;
    if (open >= (this.opts.maxConnectionsPerPrincipal ?? 32)) {
      this.m?.refused.inc({ reason: 'principal-cap' });
      this.fail(ws, 'BUSY', 'too many open connections for this user', CLOSE.overload);
      return null;
    }
    let cursor = Number.isSafeInteger(msg.cursor) ? (msg.cursor as number) : 0;
    if (msg.gen !== head.gen && cursor > 0) {
      this.send(ws, { type: 'GEN_CHANGED', gen: head.gen, head: head.head });
      ws.close(CLOSE.genChanged, 'GEN_CHANGED');
      return null;
    }
    if (cursor < 0 || cursor > head.head) {
      this.fail(ws, 'RESYNC_REQUIRED', 'cursor is ahead of the server');
      return null;
    }
    // Snapshot transfer (SF-C09): cold clients and clients far behind get the latest verified
    // checkpoint in ≤ 40 KiB chunks, then only the event tail.
    const acceptsSnapshot = msg.snapshot !== false;
    const threshold = this.opts.snapshotThreshold ?? 500;
    if (acceptsSnapshot && (cursor === 0 || head.head - cursor > threshold)) {
      const snap = await this.store.latestSnapshot(this.store.db, bound.docId, head.gen, head.head);
      if (snap && snap.seq > cursor) {
        const chunks = chunkText(snap.state);
        this.send(ws, {
          type: 'SNAPSHOT_BEGIN',
          gen: head.gen,
          seq: snap.seq,
          digest: snap.digest,
          sha256: snap.sha256,
          bytes: snap.bytes,
          chunks: chunks.length,
        });
        for (let i = 0; i < chunks.length; i++) this.send(ws, { type: 'SNAPSHOT_CHUNK', i, data: chunks[i]! });
        this.send(ws, { type: 'SNAPSHOT_END', seq: snap.seq });
        cursor = snap.seq;
        this.m?.snapshotsSent.inc();
      }
    }
    const conn: Conn = {
      ws,
      session: randomUUID(),
      user: bound.user,
      role,
      docId: bound.docId,
      gen: head.gen,
      cursor,
      ready: false,
      busy: Promise.resolve(),
      again: false,
      tokens: this.opts.submitsPerSecond ?? 100,
      presenceTokens: 10,
      presence: null,
    };
    let room = this.rooms.get(conn.docId);
    if (!room) this.rooms.set(conn.docId, (room = { conns: new Set(), gen: head.gen, remote: new Map(), presenceDirty: false }));
    room.conns.add(conn);
    this.perPrincipal.set(conn.user.id, open + 1);
    this.m?.connections.inc();
    this.log('connected', { user: conn.user.id, doc: conn.docId, session: conn.session, cursor });
    await this.catchUp(conn);
    if (ws.readyState === WebSocket.OPEN) {
      conn.ready = true;
      this.send(ws, { type: 'READY', gen: conn.gen, head: conn.cursor, role, session: conn.session, replica: this.replica });
      this.sendPresence(conn, room);
    }
    return conn;
  }

  private leave(conn: Conn) {
    const room = this.rooms.get(conn.docId);
    if (room?.conns.delete(conn)) {
      const n = (this.perPrincipal.get(conn.user.id) ?? 1) - 1;
      if (n <= 0) this.perPrincipal.delete(conn.user.id);
      else this.perPrincipal.set(conn.user.id, n);
      if (conn.presence) {
        room.presenceDirty = true;
        void this.publishPresence(conn.docId, room);
      }
    }
    if (room && room.conns.size === 0) this.rooms.delete(conn.docId);
  }

  private async submit(conn: Conn, raw: unknown) {
    const ident = raw && typeof raw === 'object' ? (raw as { actor?: unknown; n?: unknown }) : {};
    const nack = (code: ErrorCode, message: string): void =>
      void this.send(conn.ws, {
        type: 'NACK',
        actor: typeof ident.actor === 'string' ? ident.actor : undefined,
        n: typeof ident.n === 'number' ? ident.n : undefined,
        code,
        retryable: RETRYABLE.has(code),
        message,
      });
    if (conn.tokens <= 0) {
      this.m?.busy.inc({ reason: 'rate' });
      return nack('BUSY', 'rate limited');
    }
    conn.tokens--;
    setTimeout(() => conn.tokens++, 1000).unref();
    const release = await this.admissions.acquire();
    if (!release) {
      this.m?.busy.inc({ reason: 'admission-queue' });
      return nack('BUSY', 'replica is busy; retry with backoff');
    }
    try {
      const ack = await this.store.admit(conn.user, conn.docId, raw);
      this.send(conn.ws, { type: 'ACK', actor: ack.actor, n: ack.n, hash: ack.hash, seq: ack.seq, head: ack.head });
      if (!ack.duplicate) void this.pump(conn.docId);
    } catch (e) {
      const err = e instanceof SyncError ? e : new SyncError('COMMIT_UNKNOWN', 'internal error');
      if (!(e instanceof SyncError)) this.log('admission error', { error: String(e) });
      nack(err.code, err.message);
      if (err.code === 'FORBIDDEN') conn.ws.close(CLOSE.policy, 'FORBIDDEN');
      if (err.code === 'GEN_CHANGED') void this.poll();
    } finally {
      release();
    }
  }

  // --- presence (SF-C12: lossy, never stored, no document text) ------------------------

  private presence(conn: Conn, msg: Record<string, unknown>) {
    if (conn.presenceTokens <= 0) {
      this.m?.presenceDropped.inc();
      return;
    }
    conn.presenceTokens--;
    setTimeout(() => conn.presenceTokens++, 1000).unref();
    const anchor = msg.anchor;
    const status = msg.status;
    if (!(anchor === null || (typeof anchor === 'string' && ANCHOR_RE.test(anchor))) || !['active', 'idle', 'away'].includes(status as string)) {
      return this.fail(conn.ws, 'INVALID_OP', 'malformed presence');
    }
    conn.presence = { anchor: anchor as string | null, status: status as PresenceStatus, expiresAt: Date.now() + this.ttl() };
    const room = this.rooms.get(conn.docId);
    if (room) {
      room.presenceDirty = true;
      void this.publishPresence(conn.docId, room);
    }
  }

  private ttl() {
    return this.opts.presenceTtlMs ?? 30_000;
  }

  private localSessions(room: Room): PresenceSession[] {
    const now = Date.now();
    const out: PresenceSession[] = [];
    for (const c of room.conns) {
      if (!c.presence || c.presence.expiresAt <= now) continue;
      out.push({
        session: c.session,
        user: c.user.id,
        name: c.user.name,
        role: c.role,
        anchor: c.presence.anchor,
        status: c.presence.status,
        expiresAt: c.presence.expiresAt,
        replica: this.replica,
      });
    }
    return out;
  }

  private views(room: Room): PresenceView[] {
    const now = Date.now();
    const all = [...this.localSessions(room)];
    for (const [k, s] of room.remote) {
      if (s.expiresAt <= now) room.remote.delete(k);
      else all.push(s);
    }
    return all
      .sort((a, b) => (a.user < b.user ? -1 : a.user > b.user ? 1 : a.session < b.session ? -1 : 1))
      .map((s) => ({ session: s.session, user: s.user, name: s.name, role: s.role, anchor: s.anchor, status: s.status, expiresIn: Math.max(0, s.expiresAt - now) }));
  }

  private sendPresence(conn: Conn, room: Room) {
    this.send(conn.ws, { type: 'PRESENCE_STATE', sessions: this.views(room) });
  }

  private flushPresence() {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      // Expiry is presence too: an entry that timed out must disappear for everyone.
      for (const c of room.conns) {
        if (c.presence && c.presence.expiresAt <= now) {
          c.presence = null;
          room.presenceDirty = true;
        }
      }
      for (const [k, s] of room.remote) {
        if (s.expiresAt <= now) {
          room.remote.delete(k);
          room.presenceDirty = true;
        }
      }
      if (!room.presenceDirty) continue;
      room.presenceDirty = false;
      const sessions = this.views(room);
      for (const c of room.conns) if (c.ready) this.send(c.ws, { type: 'PRESENCE_STATE', sessions });
    }
  }

  private async publishPresence(docId: string, room: Room) {
    if (!this.opts.broker || this.opts.broker.status() !== 'ok') return;
    try {
      await this.opts.broker.publish({ kind: 'presence', doc: docId, from: this.replica, sessions: this.localSessions(room) });
    } catch {
      /* lossy by design */
    }
  }

  // --- broker hints --------------------------------------------------------------------

  private onHint(h: Hint) {
    if (!h || typeof h !== 'object' || typeof h.doc !== 'string') return;
    const room = this.rooms.get(h.doc);
    if (!room) return;
    // Any replica's outbox publisher may claim a row, including ours: head hints from
    // ourselves still matter (another replica committed, we published). Pumping is idempotent.
    if (h.from === this.replica && h.kind !== 'head') return;
    this.m?.hintsReceived.inc({ kind: h.kind });
    if (h.kind === 'head' || h.kind === 'access') void this.pump(h.doc, h.kind === 'access');
    else if (h.kind === 'presence' && Array.isArray(h.sessions)) {
      for (const [k, s] of room.remote) if (s.replica === h.from) room.remote.delete(k);
      for (const s of h.sessions.slice(0, 256)) {
        if (typeof s?.session !== 'string' || (s.anchor !== null && !ANCHOR_RE.test(String(s.anchor)))) continue;
        room.remote.set(s.session, { ...s, replica: h.from, expiresAt: Math.min(s.expiresAt, Date.now() + this.ttl()) });
      }
      room.presenceDirty = true;
    }
  }

  /** Tell other replicas that membership changed so their sockets re-check access now. */
  async announceAccess(docId: string) {
    void this.pump(docId, true);
    try {
      await this.opts.broker?.publish({ kind: 'access', doc: docId, from: this.replica });
    } catch {
      /* polling covers it */
    }
  }

  // --- catch-up ------------------------------------------------------------------------

  /** Bring one connection up to the durable head, re-checking read access first. Serialized. */
  private catchUp(conn: Conn, fromPoll = false): Promise<void> {
    conn.again = true;
    conn.busy = conn.busy.then(async () => {
      while (conn.again && conn.ws.readyState === WebSocket.OPEN) {
        conn.again = false;
        const role = await this.store.roleOf(this.store.db, conn.user.id, conn.docId);
        if (!role) return this.fail(conn.ws, 'FORBIDDEN', 'access was revoked');
        if (role !== conn.role) {
          conn.role = role; // a downgrade to viewer takes effect on the next SUBMIT (admission re-checks)
          const room = this.rooms.get(conn.docId);
          if (room && conn.presence) room.presenceDirty = true;
        }
        for (;;) {
          const rows = await this.store.eventsAfter(this.store.db, conn.docId, conn.gen, conn.cursor, 200);
          if (!rows.length) break;
          const events = rows.map((r) => ({ seq: r.seq, env: JSON.parse(r.envelope) }));
          if (!this.send(conn.ws, { type: 'EVENTS', from: rows[0]!.seq, to: rows[rows.length - 1]!.seq, events })) return;
          if (fromPoll && conn.ready) this.m?.gapRepair.inc();
          conn.cursor = rows[rows.length - 1]!.seq;
        }
      }
    });
    return conn.busy;
  }

  async pump(docId: string, recheck = false) {
    const room = this.rooms.get(docId);
    if (room) await Promise.all([...room.conns].map((c) => this.catchUp(c, recheck)));
  }

  /** Gap repair, generation and revocation check for every active room. */
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const ids = [...this.rooms.keys()];
      if (!ids.length) return;
      const heads = await this.store.heads(ids);
      await Promise.all(
        ids.map(async (id) => {
          const room = this.rooms.get(id);
          if (!room) return;
          const h = heads.get(id);
          if (!h || h.archived) {
            for (const c of room.conns) this.fail(c.ws, 'FORBIDDEN', 'document was archived');
            return;
          }
          if (h.gen !== room.gen) {
            // Generation rollover: every socket on the old generation must resynchronize.
            for (const c of room.conns) {
              this.send(c.ws, { type: 'GEN_CHANGED', gen: h.gen, head: h.head });
              c.ws.close(CLOSE.genChanged, 'GEN_CHANGED');
            }
            return;
          }
          const behind = [...room.conns].some((c) => c.cursor < h.head);
          await Promise.all([...room.conns].map((c) => (behind ? this.catchUp(c, true) : this.catchUp(c, false))));
        }),
      );
    } catch (e) {
      this.log('poll error', { error: String(e) });
    } finally {
      this.polling = false;
    }
  }

  stats() {
    let connections = 0;
    let presence = 0;
    for (const r of this.rooms.values()) {
      connections += r.conns.size;
      presence += r.remote.size + [...r.conns].filter((c) => c.presence).length;
    }
    return {
      rooms: this.rooms.size,
      connections,
      presence,
      admissionsInFlight: this.admissions.inUse,
      admissionsQueued: this.admissions.waiting,
      draining: this.draining,
    };
  }

  /** Per-room view for the operator dashboard (ids and counts only, no content). */
  roomSummary() {
    return [...this.rooms.entries()].map(([doc, r]) => ({
      doc,
      gen: r.gen,
      connections: r.conns.size,
      users: [...new Set([...r.conns].map((c) => c.user.id))].sort(),
      minCursor: Math.min(...[...r.conns].map((c) => c.cursor)),
      presence: this.views(r).length,
    }));
  }

  get isDraining() {
    return this.draining;
  }

  /**
   * Graceful drain (SF-C18): refuse new sockets, ask clients to reconnect elsewhere
   * (close 1012), and let in-flight admissions finish.
   */
  async drain(timeoutMs = 5000) {
    this.draining = true;
    for (const ws of this.wss.clients) ws.close(CLOSE.restart, 'server restart');
    const until = Date.now() + timeoutMs;
    while (this.admissions.inUse > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  }

  async close() {
    clearInterval(this.poller);
    clearInterval(this.heartbeat);
    clearInterval(this.presenceTimer);
    for (const ws of this.wss.clients) ws.close(CLOSE.goingAway, 'server shutting down');
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}
