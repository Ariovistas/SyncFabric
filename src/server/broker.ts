// Hint broker (plan SF-C13 "Horizontal fanout and outbox").
//
// The broker owns no durable data. It only carries small, lossy hints between replicas:
// "document D reached head H" and presence snapshots. Every replica still re-reads accepted
// events from PostgreSQL by cursor, and still polls heads every second, so a broker outage
// slows propagation down to polling speed but never loses an accepted change.
//
// Implementations:
//  - MemoryBus / MemoryBroker: replicas in one process (tests, the in-process cluster demo)
//  - PgNotifyBroker: PostgreSQL LISTEN/NOTIFY on the shared database (real multi-process
//    deployments; see docs/adr/0003-pg-notify-instead-of-valkey.md)
//  - NullBroker: hints disabled, polling only

import pg from 'pg';

export type Hint =
  | { kind: 'head'; doc: string; gen: number; head: number; from: string }
  | { kind: 'presence'; doc: string; from: string; sessions: PresenceSession[] }
  | { kind: 'access'; doc: string; from: string };

export interface PresenceSession {
  session: string;
  user: string;
  name: string;
  role: string;
  anchor: string | null;
  status: 'active' | 'idle' | 'away';
  expiresAt: number;
  replica: string;
}

export type BrokerStatus = 'ok' | 'degraded' | 'disabled';

export interface Broker {
  readonly kind: string;
  publish(hint: Hint): Promise<void>;
  subscribe(fn: (hint: Hint) => void): void;
  status(): BrokerStatus;
  close(): Promise<void>;
}

export class NullBroker implements Broker {
  readonly kind = 'none';
  async publish() {}
  subscribe() {}
  status(): BrokerStatus {
    return 'disabled';
  }
  async close() {}
}

/** A shared in-process bus. Call `broker()` once per replica. `setDown(true)` simulates an outage. */
export class MemoryBus {
  private subs = new Set<(h: Hint) => void>();
  down = false;
  setDown(down: boolean) {
    this.down = down;
  }
  broker(): Broker {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the returned object closes over this bus
    const bus = this;
    const mine = new Set<(h: Hint) => void>();
    let open = true;
    return {
      kind: 'memory',
      async publish(h) {
        if (bus.down) throw new Error('broker unavailable');
        // Deliver asynchronously, like a network hop.
        for (const s of bus.subs) queueMicrotask(() => s(structuredClone(h)));
      },
      subscribe(fn) {
        const wrapped = (h: Hint) => {
          if (open && !bus.down) fn(h);
        };
        mine.add(wrapped);
        bus.subs.add(wrapped);
      },
      status: () => (bus.down ? 'degraded' : 'ok'),
      async close() {
        open = false;
        for (const w of mine) bus.subs.delete(w);
        mine.clear();
      },
    };
  }
}

const CHANNEL = 'syncfabric_hints';

/** LISTEN/NOTIFY on the shared PostgreSQL. Reconnects with backoff; degraded while down. */
export class PgNotifyBroker implements Broker {
  readonly kind = 'pg-notify';
  private client: pg.Client | null = null;
  private pool: pg.Pool;
  private handlers = new Set<(h: Hint) => void>();
  private healthy = false;
  private closed = false;
  private retry = 500;

  constructor(
    private url: string,
    private log: (msg: string, fields?: object) => void = () => {},
  ) {
    this.pool = new pg.Pool({ connectionString: url, max: 2 });
  }

  async start() {
    await this.connect();
    return this;
  }

  private async connect() {
    if (this.closed) return;
    const client = new pg.Client({ connectionString: this.url });
    client.on('notification', (msg) => {
      if (msg.channel !== CHANNEL || !msg.payload) return;
      try {
        const h = JSON.parse(msg.payload) as Hint;
        for (const fn of this.handlers) fn(h);
      } catch {
        /* malformed hints are ignored: hints are untrusted and lossy */
      }
    });
    client.on('error', () => this.lost(client));
    client.on('end', () => this.lost(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      this.client = client;
      this.healthy = true;
      this.retry = 500;
    } catch (e) {
      this.log('broker connect failed', { error: String(e) });
      this.lost(client);
    }
  }

  private lost(client: pg.Client) {
    if (this.client && this.client !== client) return;
    this.client = null;
    this.healthy = false;
    client.removeAllListeners();
    client.end().catch(() => {});
    if (this.closed) return;
    const delay = this.retry;
    this.retry = Math.min(30_000, this.retry * 2);
    setTimeout(() => void this.connect(), delay).unref();
  }

  async publish(hint: Hint) {
    const payload = JSON.stringify(hint);
    if (payload.length > 7900) return; // NOTIFY payload limit is 8000 bytes; hints are optional
    await this.pool.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]);
  }

  subscribe(fn: (h: Hint) => void) {
    this.handlers.add(fn);
  }

  status(): BrokerStatus {
    return this.healthy ? 'ok' : 'degraded';
  }

  async close() {
    this.closed = true;
    this.healthy = false;
    await this.client?.end().catch(() => {});
    await this.pool.end().catch(() => {});
  }
}
