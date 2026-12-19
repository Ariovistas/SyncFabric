import { useEffect, useState } from 'react';
import { Editor } from '../components/Editor.tsx';
import { StatusBar } from '../components/StatusBar.tsx';
import type { DemoConfig, DemoUser } from '../lib/config.ts';
import { shortId } from '../lib/format.ts';
import { useClient } from '../lib/useClient.ts';

function Pane({ user, docId, onDigest }: { user: DemoUser; docId: string; onDigest(id: string, d: string, head: number, queued: number): void }) {
  const { client, view, status, peers } = useClient(user, docId, 'lab');
  const [online, setOnline] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (client && status) onDigest(user.id, client.committedDigest(), status.head, status.queued);
  });
  return (
    <section className="pane card" aria-label={user.name}>
      <header className="pane-head">
        <h2>{user.name}</h2>
        <button
          className={online ? '' : 'warn'}
          aria-pressed={!online}
          onClick={() => {
            client?.setOnline(!online);
            setOnline(!online);
          }}
        >
          {online ? 'Go offline' : 'Reconnect'}
        </button>
      </header>
      <StatusBar status={status} />
      {err && <p className="alert">{err}</p>}
      <Editor client={client} text={view.text} peers={peers} readOnly={status?.role === 'viewer'} label={`${user.name} editor`} onError={setErr} rows={12} />
      <p className="small muted">
        theme: <code>{JSON.stringify(view.map.theme ?? null)}</code>{' '}
        <button className="link" onClick={() => void client?.map.set('theme', user.id === 'ada' ? 'dark' : 'light').catch((e: Error) => setErr(e.message))}>
          set theme = {user.id === 'ada' ? 'dark' : 'light'}
        </button>
      </p>
    </section>
  );
}

/** Two clients side by side: the offline / reconnect / converge demonstration. */
export function Lab({ config }: { config: DemoConfig }) {
  const docId = config.docId;
  const [digests, setDigests] = useState<Record<string, { d: string; head: number; queued: number }>>({});
  const onDigest = (id: string, d: string, head: number, queued: number) => {
    const cur = digests[id];
    if (!cur || cur.d !== d || cur.head !== head || cur.queued !== queued) setDigests((x) => ({ ...x, [id]: { d, head, queued } }));
  };
  const users = config.users.filter((u) => u.id !== 'lin');
  const vals = users.map((u) => digests[u.id]);
  const converged = vals.every((v) => v && v.queued === 0) && new Set(vals.map((v) => v?.d)).size === 1;
  return (
    <div className="lab">
      <header className="lab-head">
        <div>
          <h1>Offline lab</h1>
          <p className="muted">
            Two devices on the same document. Take one offline, keep typing on both, reconnect, and watch them converge. Each pane keeps its own browser journal (IndexedDB).
          </p>
        </div>
        <div className={`converged ${converged ? 'yes' : 'no'}`} role="status" aria-live="polite">
          {converged ? `Converged · digest ${shortId(vals[0]?.d, 12)}` : 'Not converged yet'}
        </div>
      </header>
      <div className="panes">
        {users.map((u) => (
          <Pane key={u.id} user={u} docId={docId} onDigest={onDigest} />
        ))}
      </div>
    </div>
  );
}
