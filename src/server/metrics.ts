// Tiny metrics registry with Prometheus text exposition (plan SF-C17).
// Labels are bounded enums (error codes, routes); document text never reaches a metric.

import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

type Labels = Record<string, string>;
const keyOf = (l: Labels) =>
  Object.keys(l)
    .sort()
    .map((k) => `${k}="${String(l[k]).replace(/["\\\n]/g, '_')}"`)
    .join(',');

export class Counter {
  readonly values = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1) {
    const k = keyOf(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels: Labels = {}): number {
    return this.values.get(keyOf(labels)) ?? 0;
  }
  total(): number {
    let t = 0;
    for (const v of this.values.values()) t += v;
    return t;
  }
  /** label value -> count for a single-label counter */
  byLabel(label: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of this.values) {
      const m = new RegExp(`${label}="([^"]*)"`).exec(k);
      if (m) out[m[1]!] = (out[m[1]!] ?? 0) + v;
    }
    return out;
  }
}

export class Gauge {
  private fn: (() => number) | null = null;
  private value = 0;
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  set(v: number) {
    this.value = v;
  }
  collect(fn: () => number) {
    this.fn = fn;
  }
  get(): number {
    return this.fn ? this.fn() : this.value;
  }
}

/** Fixed-bucket histogram (seconds) plus a bounded reservoir for honest quantiles. */
export class Histogram {
  readonly counts: number[];
  sum = 0;
  count = 0;
  private reservoir: number[] = [];
  private next = 0;
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    private reservoirSize = 2048,
  ) {
    this.counts = buckets.map(() => 0);
  }
  observe(seconds: number) {
    this.sum += seconds;
    this.count++;
    for (let i = 0; i < this.buckets.length; i++) if (seconds <= this.buckets[i]!) this.counts[i]!++;
    if (this.reservoir.length < this.reservoirSize) this.reservoir.push(seconds);
    else {
      this.reservoir[this.next] = seconds;
      this.next = (this.next + 1) % this.reservoirSize;
    }
  }
  startTimer(): () => number {
    const t0 = process.hrtime.bigint();
    return () => {
      const s = Number(process.hrtime.bigint() - t0) / 1e9;
      this.observe(s);
      return s;
    };
  }
  /** Quantile over the most recent observations (null when empty). */
  quantile(q: number): number | null {
    if (!this.reservoir.length) return null;
    const sorted = [...this.reservoir].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  }
}

export class Metrics {
  readonly accepted = new Counter('syncfabric_ops_accepted_total', 'Operations accepted with a new sequence number');
  readonly duplicates = new Counter('syncfabric_ops_duplicate_total', 'Retried operations answered with their original receipt');
  readonly rejected = new Counter('syncfabric_ops_rejected_total', 'Operations rejected, by error code');
  readonly connections = new Counter('syncfabric_connections_total', 'WebSocket connections that completed HELLO');
  readonly refused = new Counter('syncfabric_connections_refused_total', 'Connections refused, by reason');
  readonly gapRepair = new Counter('syncfabric_gap_repair_batches_total', 'Event batches delivered by the poller rather than a local commit');
  readonly hintsReceived = new Counter('syncfabric_hints_received_total', 'Broker hints received from other replicas');
  readonly hintsPublished = new Counter('syncfabric_hints_published_total', 'Outbox rows published as broker hints');
  readonly presenceDropped = new Counter('syncfabric_presence_dropped_total', 'Presence updates dropped by rate limiting');
  readonly snapshotsSent = new Counter('syncfabric_snapshots_sent_total', 'Snapshot transfers sent to clients');
  readonly checkpoints = new Counter('syncfabric_checkpoints_total', 'Verified checkpoints written');
  readonly slowConsumers = new Counter('syncfabric_slow_consumer_closed_total', 'Sockets closed because their send buffer was full');
  readonly busy = new Counter('syncfabric_busy_total', 'Submissions answered BUSY, by reason');
  readonly http = new Counter('syncfabric_http_requests_total', 'HTTP requests by route and status class');
  readonly admission = new Histogram('syncfabric_admission_seconds', 'Admission transaction duration (lock to commit)');
  readonly lockWait = new Histogram('syncfabric_lock_wait_seconds', 'Time waiting for the document row lock');
  readonly replay = new Histogram('syncfabric_replay_seconds', 'Time to rebuild a cold document state');
  readonly sockets = new Gauge('syncfabric_sockets_active', 'Open WebSocket connections');
  readonly rooms = new Gauge('syncfabric_rooms_active', 'Documents with at least one open connection');
  readonly cacheDocs = new Gauge('syncfabric_room_cache_documents', 'Documents held in the replaceable state cache');
  readonly outboxAge = new Gauge('syncfabric_outbox_oldest_age_seconds', 'Age of the oldest unpublished outbox row');
  readonly outboxPending = new Gauge('syncfabric_outbox_pending', 'Unpublished outbox rows');
  readonly brokerUp = new Gauge('syncfabric_broker_up', '1 if the hint broker is healthy, 0 if degraded or disabled');
  readonly loopLag = new Gauge('syncfabric_event_loop_lag_p95_seconds', 'Event loop delay p95');
  readonly failures: { code: string; doc: string; at: string }[] = [];
  private loop: IntervalHistogram;
  readonly startedAt = Date.now();

  constructor() {
    this.loop = monitorEventLoopDelay({ resolution: 20 });
    this.loop.enable();
    this.loopLag.collect(() => this.loop.percentile(95) / 1e9);
  }

  /** Remember the last 50 rejections (code + short document id only; never content). */
  recordFailure(code: string, doc: string) {
    this.rejected.inc({ code });
    this.failures.unshift({ code, doc: doc.slice(0, 8), at: new Date().toISOString() });
    this.failures.length = Math.min(this.failures.length, 50);
  }

  close() {
    this.loop.disable();
  }

  prometheus(): string {
    const lines: string[] = [];
    const counters = [
      this.accepted,
      this.duplicates,
      this.rejected,
      this.connections,
      this.refused,
      this.gapRepair,
      this.hintsReceived,
      this.hintsPublished,
      this.presenceDropped,
      this.snapshotsSent,
      this.checkpoints,
      this.slowConsumers,
      this.busy,
      this.http,
    ];
    for (const c of counters) {
      lines.push(`# HELP ${c.name} ${c.help}`, `# TYPE ${c.name} counter`);
      if (!c.values.size) lines.push(`${c.name} 0`);
      for (const [k, v] of c.values) lines.push(`${c.name}${k ? `{${k}}` : ''} ${v}`);
    }
    for (const h of [this.admission, this.lockWait, this.replay]) {
      lines.push(`# HELP ${h.name} ${h.help}`, `# TYPE ${h.name} histogram`);
      h.buckets.forEach((b, i) => lines.push(`${h.name}_bucket{le="${b}"} ${h.counts[i]}`));
      lines.push(`${h.name}_bucket{le="+Inf"} ${h.count}`, `${h.name}_sum ${h.sum}`, `${h.name}_count ${h.count}`);
    }
    for (const g of [this.sockets, this.rooms, this.cacheDocs, this.outboxAge, this.outboxPending, this.brokerUp, this.loopLag]) {
      lines.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`, `${g.name} ${g.get()}`);
    }
    lines.push('# HELP syncfabric_uptime_seconds Seconds since this replica started', '# TYPE syncfabric_uptime_seconds gauge');
    lines.push(`syncfabric_uptime_seconds ${Math.round((Date.now() - this.startedAt) / 1000)}`);
    return lines.join('\n') + '\n';
  }
}
