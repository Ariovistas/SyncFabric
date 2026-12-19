import { useState } from 'react';
import type { Api } from '../../../src/sdk/index.ts';
import { ago, ms, shortId } from '../lib/format.ts';
import { usePoll } from '../lib/useClient.ts';

interface Quantiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}
export interface Overview {
  replica: string;
  startedAt: string;
  db: string;
  schema: number;
  broker: { kind: string; status: string };
  counts: { docs: number; events: number; snapshots: number; principals: number };
  outbox: { pending: number; oldestAgeSeconds: number };
  replicas: { name: string; startedAt: string; lastSeen: string; healthy: boolean; stats: Record<string, unknown> }[];
  hub: { rooms: number; connections: number; presence: number; admissionsInFlight: number; admissionsQueued: number; draining: boolean };
  rooms: { doc: string; gen: number; connections: number; users: string[]; minCursor: number; presence: number }[];
  ops: Record<string, number | Record<string, number>>;
  latency: { admission: Quantiles; lockWait: Quantiles; replay: Quantiles };
  eventLoopLagP95: number;
  failures: { code: string; doc: string; at: string }[];
}

const COUNTER_LABEL: Record<string, string> = {
  accepted: 'Operations accepted',
  duplicates: 'Duplicate retries answered from receipts',
  rejected: 'Operations rejected',
  busy: 'Busy replies (backpressure)',
  checkpoints: 'Checkpoints written',
  snapshotsSent: 'Snapshots sent to cold clients',
  gapRepair: 'Gap repairs',
  hintsPublished: 'Outbox hints published',
  hintsReceived: 'Outbox hints received',
  presenceDropped: 'Presence updates dropped',
  slowConsumers: 'Slow consumers disconnected',
};

const num = (v: unknown) => (typeof v === 'number' ? v : Object.values((v ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0));

/** Operator overview: replicas, admission latency, backpressure, outbox and verification. */
export function Ops({ api, operator }: { api: Api; operator: boolean }) {
  const ov = usePoll(() => (operator ? (api.overview() as unknown as Promise<Overview>) : Promise.resolve(null)), [operator], 2000);
  const docs = usePoll(() => api.listDocuments(), []);
  const [verify, setVerify] = useState<Record<string, string>>({});
  if (!operator) return <p className="alert">The operator page needs an operator account. Switch to Ada in the top bar.</p>;
  const o = ov.data;
  if (!o) return <p className="muted">{ov.error ?? 'Loading…'}</p>;
  const tiles: [string, string | number][] = [
    ['Replica', o.replica],
    ['Database', `${o.db} · schema v${o.schema}`],
    ['Broker', `${o.broker.kind} · ${o.broker.status}`],
    ['Documents', o.counts.docs],
    ['Accepted events', o.counts.events],
    ['Checkpoints', o.counts.snapshots],
    ['Live connections', o.hub.connections],
    ['Admissions in flight', `${o.hub.admissionsInFlight} (+${o.hub.admissionsQueued} queued)`],
    ['Outbox pending', `${o.outbox.pending}${o.outbox.pending ? `, oldest ${Math.round(o.outbox.oldestAgeSeconds)}s` : ''}`],
  ];
  return (
    <div className="ops">
      <header className="doc-head">
        <h1>Operations</h1>
        <span className={`badge status-${o.hub.draining ? 'offline' : 'live'}`}>{o.hub.draining ? 'draining' : 'serving'}</span>
      </header>
      <section className="tiles">
        {tiles.map(([k, v]) => (
          <div className="tile card" key={k}>
            <span className="muted small">{k}</span>
            <strong>{v}</strong>
          </div>
        ))}
      </section>
      <div className="split">
        <section className="card">
          <h3>Admission latency</h3>
          <table className="table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>p50</th>
                <th>p95</th>
                <th>p99</th>
              </tr>
            </thead>
            <tbody>
              {(['admission', 'lockWait', 'replay'] as const).map((k) => (
                <tr key={k}>
                  <td>{k === 'lockWait' ? 'row lock wait' : k}</td>
                  <td>{ms(o.latency[k].p50)}</td>
                  <td>{ms(o.latency[k].p95)}</td>
                  <td>{ms(o.latency[k].p99)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="small muted">Event loop lag p95: {ms(o.eventLoopLagP95)}</p>
          <h3>Counters since this replica started</h3>
          <dl className="kv">
            {Object.entries(o.ops).map(([k, v]) => (
              <div key={k}>
                <dt>{COUNTER_LABEL[k] ?? k}</dt>
                <dd>{typeof v === 'number' ? v : `${num(v)} ${Object.keys(v).length ? `(${Object.entries(v).map(([a, b]) => `${a} ${b}`).join(', ')})` : ''}`}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section className="card">
          <h3>Replicas</h3>
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Health</th>
                <th>Connections</th>
                <th>Last heartbeat</th>
              </tr>
            </thead>
            <tbody>
              {o.replicas.map((r) => (
                <tr key={r.name}>
                  <td>{r.name}</td>
                  <td>
                    <span className={`dot dot-${r.healthy ? 'live' : 'offline'}`} /> {r.healthy ? 'healthy' : 'stale'}
                  </td>
                  <td>{String(r.stats.connections ?? 0)}</td>
                  <td>{ago(r.lastSeen)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Open rooms on this replica</h3>
          {o.rooms.length === 0 && <p className="muted small">No open rooms.</p>}
          <ul className="rooms">
            {o.rooms.map((r) => (
              <li key={r.doc}>
                <code>{shortId(r.doc)}</code> gen {r.gen} · {r.connections} connection{r.connections === 1 ? '' : 's'} ({r.users.join(', ')}) · {r.presence} present
              </li>
            ))}
          </ul>
          <h3>Recent rejected operations</h3>
          {o.failures.length === 0 ? (
            <p className="muted small">None.</p>
          ) : (
            <ul className="small">
              {o.failures.slice(0, 8).map((f, i) => (
                <li key={i}>
                  {f.code} on {f.doc} · {ago(f.at)}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <section className="card">
        <h3>Integrity check</h3>
        <p className="small muted">Replays every accepted event, compares each checkpoint with the replayed state and checks the receipts.</p>
        <ul className="verify">
          {(docs.data?.items ?? []).map((d) => (
            <li key={d.id}>
              <span>{d.title}</span>
              <button
                onClick={() =>
                  api.verify(d.id).then(
                    (r) => setVerify((v) => ({ ...v, [d.id]: r.ok ? `ok · ${r.generations.reduce((a, g) => a + g.eventsChecked, 0)} events and ${r.generations.reduce((a, g) => a + g.snapshotsChecked, 0)} checkpoints checked across ${r.generations.length} generation${r.generations.length === 1 ? '' : 's'}` : `problems: ${r.problems.join('; ')}` })),
                    (e: Error) => setVerify((v) => ({ ...v, [d.id]: e.message })),
                  )
                }
              >
                Verify
              </button>
              <span className="small">{verify[d.id]}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
