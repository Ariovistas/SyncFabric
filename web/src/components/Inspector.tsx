import { useState } from 'react';
import type { Status, SyncClient } from '../../../src/sdk/index.ts';
import { ago, shortId } from '../lib/format.ts';

/** Sync inspector: the client's journal and connection, plus the recovery actions. */
export function Inspector({ client, status }: { client: SyncClient | null; status: Status | null }) {
  const [online, setOnline] = useState(true);
  const [draft, setDraft] = useState<string | null>(null);
  if (!status) return null;
  const rows: [string, string][] = [
    ['State', status.state],
    ['Actor', shortId(status.actor)],
    ['Session', shortId(status.session)],
    ['Generation', String(status.gen)],
    ['Accepted head', String(status.head)],
    ['Queued (saved locally)', String(status.queued)],
    ['Journal events', String(status.journalEvents)],
    ['Snapshot base', status.baseSeq ? `seq ${status.baseSeq}` : 'none'],
    ['Lease until', status.leaseUntil ? new Date(status.leaseUntil).toLocaleDateString() : '—'],
    ['Last sync', ago(status.lastSyncAt)],
  ];
  return (
    <section className="card" aria-labelledby="insp-h">
      <h3 id="insp-h">Sync inspector</h3>
      <dl className="grid2">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {status.error && (
        <p className="alert" role="alert">
          <strong>{status.error.code}</strong>: {status.error.message}
        </p>
      )}
      <div className="row wrap">
        <button
          onClick={() => {
            const next = !online;
            setOnline(next);
            client?.setOnline(next);
          }}
          aria-pressed={!online}
        >
          {online ? 'Simulate offline' : 'Go back online'}
        </button>
        {status.state === 'RECOVERY_REQUIRED' && (
          <>
            <button onClick={() => setDraft(JSON.stringify(client?.exportPending(), null, 2))}>Show my unsynced draft</button>
            <button className="danger" onClick={() => void client?.resetFromServer()}>
              Discard draft and reload
            </button>
          </>
        )}
      </div>
      {draft && (
        <details open>
          <summary>Unaccepted draft (copy it before discarding)</summary>
          <pre className="draft">{draft}</pre>
        </details>
      )}
    </section>
  );
}
