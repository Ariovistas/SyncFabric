import { useEffect, useState } from 'react';
import type { Api } from '../../../src/sdk/index.ts';
import { ago, colorFor, opSummary, shortId } from '../lib/format.ts';
import { usePoll } from '../lib/useClient.ts';

type Revision = Awaited<ReturnType<Api['revision']>>;

/** History: browse accepted revisions, verify a digest by full replay, export, roll over. */
export function History({ api, docId }: { api: Api; docId: string | null }) {
  const docs = usePoll(() => api.listDocuments(), []);
  const id = docId ?? docs.data?.items[0]?.id ?? null;
  const doc = usePoll(() => (id ? api.getDocument(id) : Promise.resolve(null)), [id]);
  const gens = usePoll(() => (id ? api.generations(id) : Promise.resolve(null)), [id]);
  const [gen, setGen] = useState<number | null>(null);
  const activeGen = gen ?? doc.data?.gen ?? 1;
  const genInfo = gens.data?.items.find((g) => g.gen === activeGen);
  const head = genInfo?.head ?? 0;
  const [seq, setSeq] = useState<number | null>(null);
  const at = seq === null ? head : Math.min(seq, head);
  const [rev, setRev] = useState<Revision | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const events = usePoll(() => (id ? api.history(id, Math.max(0, at - 25), 25, activeGen) : Promise.resolve(null)), [id, activeGen, at]);
  const audit = usePoll(() => (id && doc.data?.role === 'owner' ? api.audit(id) : Promise.resolve(null)), [id, doc.data?.role]);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    api.revision(id, at, { gen: activeGen }).then((r) => alive && setRev(r), (e: Error) => alive && setMsg(e.message));
    return () => {
      alive = false;
    };
  }, [id, at, activeGen, api]);

  const owner = doc.data?.role === 'owner';
  const download = async () => {
    if (!id) return;
    const out = await api.portableExport(id);
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `syncfabric-${shortId(out.digest, 8)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    setMsg(`Exported generation ${out.gen} at seq ${out.head} (digest ${shortId(out.digest, 12)}…).`);
  };

  return (
    <div className="history">
      <header className="doc-head">
        <h1>History · {doc.data?.title ?? '…'}</h1>
        <select aria-label="Document" value={id ?? ''} onChange={(e) => (location.hash = `#/history/${e.target.value}`)}>
          {(docs.data?.items ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.title}
            </option>
          ))}
        </select>
      </header>
      <section className="card">
        <div className="row wrap">
          <label>
            Generation{' '}
            <select value={activeGen} onChange={(e) => (setGen(Number(e.target.value)), setSeq(null))}>
              {(gens.data?.items ?? []).map((g) => (
                <option key={g.gen} value={g.gen}>
                  {g.gen} ({g.status}, {g.head} ops, {g.snapshots} checkpoint{g.snapshots === 1 ? '' : 's'})
                </option>
              ))}
            </select>
          </label>
          <label className="grow">
            Revision {at} of {head}
            <input type="range" min={0} max={head} value={at} onChange={(e) => setSeq(Number(e.target.value))} aria-label="Revision" />
          </label>
        </div>
        <div className="row wrap small">
          <span>
            digest <code>{shortId(rev?.digest, 16)}…</code>
          </span>
          <span>{rev?.checkpoint ? `rebuilt from checkpoint ${rev.checkpoint} + ${at - rev.checkpoint} events` : `rebuilt from ${at} events`}</span>
          <button
            onClick={() =>
              id &&
              api.revision(id, at, { gen: activeGen, verify: true }).then(
                (r) => setMsg(r.verified ? `Verified: a full replay of ${at} events gives the same digest.` : 'MISMATCH: checkpoint and replay disagree.'),
                (e: Error) => setMsg(e.message),
              )
            }
          >
            Verify by full replay
          </button>
          <button onClick={() => void download().catch((e: Error) => setMsg(e.message))}>Export portable JSON</button>
          {owner && (
            <>
              <button onClick={() => id && api.checkpoint(id).then((c) => (setMsg(c.seq ? `Checkpoint written at seq ${c.seq}.` : 'Already checkpointed at head.'), gens.reload()), (e: Error) => setMsg(e.message))}>
                Checkpoint now
              </button>
              <button
                className="danger"
                onClick={() =>
                  id &&
                  confirm('Archive this generation and start a new one? Open clients with unsynced edits will be asked to export them.') &&
                  api.rollover(id, doc.data?.policyRev).then(
                    (r) => (setMsg(`Generation ${r.previous.gen} archived at seq ${r.previous.head}. Generation ${r.gen} started.`), setGen(null), setSeq(null), gens.reload(), doc.reload()),
                    (e: Error) => setMsg(e.message),
                  )
                }
              >
                Roll over generation
              </button>
            </>
          )}
        </div>
        {msg && (
          <p className="small" role="status">
            {msg}
          </p>
        )}
      </section>
      <div className="split">
        <section className="card">
          <h3>Text at revision {at}</h3>
          <pre className="revision">{rev?.text ?? ''}</pre>
          <h3>Settings at revision {at}</h3>
          <pre className="revision small">{JSON.stringify(rev?.map ?? {}, null, 2)}</pre>
        </section>
        <section className="card">
          <h3>Accepted events up to {at}</h3>
          <ol className="events" reversed>
            {[...(events.data?.events ?? [])].filter((e) => e.seq <= at).reverse().map((e) => (
              <li key={e.seq}>
                <span className="seq">#{e.seq}</span>
                <span className="avatar small" style={{ background: colorFor(e.user) }} aria-hidden="true">
                  {e.user.slice(0, 1).toUpperCase()}
                </span>
                <span className="who">{e.user === 'syncfabric' ? 'server seed' : e.user}</span>
                <span className="what">{opSummary(e.op)}</span>
                <span className="muted small">
                  clock {e.clock} · {ago(e.acceptedAt)}
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>
      {audit.data && (
        <section className="card">
          <h3>Audit log</h3>
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>Event</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {audit.data.items.map((a) => (
                <tr key={a.id}>
                  <td>{ago(a.at)}</td>
                  <td>{a.user}</td>
                  <td>{a.type}</td>
                  <td>
                    <code className="small">{JSON.stringify(a.metadata)}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
