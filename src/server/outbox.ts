// Outbox publisher (plan SF-C13). Every accepted event writes an outbox row in the same
// transaction. This loop claims rows under a short lease, publishes one coalesced "head"
// hint per document, and marks them published. If the broker is down, rows are released
// with backoff and the head poll keeps clients converging meanwhile.

import type { Broker } from './broker.ts';
import type { Metrics } from './metrics.ts';
import type { Store } from './store.ts';

export interface OutboxOptions {
  replica: string;
  broker: Broker;
  intervalMs?: number;
  batch?: number;
  /** A replica with no broker retires unpublished rows only after this age (default 10 s). */
  retireAfterMs?: number;
  metrics?: Metrics;
  log?: (msg: string, fields?: object) => void;
}

export class OutboxPublisher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastPrune = 0;
  published = 0;

  constructor(
    private store: Store,
    private opts: OutboxOptions,
  ) {}

  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs ?? 200);
    this.timer.unref();
    return this;
  }

  /** One publish pass. Returns the number of rows published. Safe to call concurrently. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      // Without a broker there is nobody to hint, so only retire rows old enough that a
      // replica with a broker would have published them already.
      const disabled = this.opts.broker.status() === 'disabled';
      const rows = await this.store.claimOutbox(this.opts.batch ?? 200, 5000, disabled ? (this.opts.retireAfterMs ?? 10_000) : 0);
      if (rows.length) {
        const ids = rows.map((r) => r.id);
        // Coalesce: one hint per (doc, gen) with the highest sequence.
        const heads = new Map<string, { doc: string; gen: number; head: number }>();
        for (const r of rows) {
          const k = `${r.doc_id}/${r.gen}`;
          const cur = heads.get(k);
          if (!cur || r.seq > cur.head) heads.set(k, { doc: r.doc_id, gen: r.gen, head: r.seq });
        }
        try {
          if (this.opts.broker.status() !== 'disabled') {
            for (const h of heads.values()) await this.opts.broker.publish({ kind: 'head', ...h, from: this.opts.replica });
            this.opts.metrics?.hintsPublished.inc({}, heads.size);
          }
          await this.store.markPublished(ids);
          this.published += ids.length;
        } catch (e) {
          await this.store.deferOutbox(ids);
          this.opts.log?.('outbox publish deferred', { rows: ids.length, error: String(e) });
          return 0;
        }
      }
      if (Date.now() - this.lastPrune > 60_000) {
        this.lastPrune = Date.now();
        await this.store.pruneOutbox();
      }
      const s = await this.store.outboxStats();
      this.opts.metrics?.outboxPending.set(s.pending);
      this.opts.metrics?.outboxAge.set(s.oldestAgeSeconds);
      return rows.length;
    } catch (e) {
      this.opts.log?.('outbox error', { error: String(e) });
      return 0;
    } finally {
      this.running = false;
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.running) await new Promise((r) => setTimeout(r, 10));
  }
}
