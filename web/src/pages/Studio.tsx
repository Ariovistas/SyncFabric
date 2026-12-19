import { useState } from 'react';
import type { Api, DocSummary } from '../../../src/sdk/index.ts';
import { Editor } from '../components/Editor.tsx';
import { Inspector } from '../components/Inspector.tsx';
import { MapPanel } from '../components/MapPanel.tsx';
import { MembersPanel } from '../components/MembersPanel.tsx';
import { PresenceList } from '../components/Presence.tsx';
import { StatusBar } from '../components/StatusBar.tsx';
import type { DemoUser } from '../lib/config.ts';
import { useClient, usePoll } from '../lib/useClient.ts';

export function Studio({ user, api, docId, go }: { user: DemoUser; api: Api; docId: string | null; go(path: string): void }) {
  const docs = usePoll(() => api.listDocuments(), [user.id], 5000);
  const current = docId ?? docs.data?.items[0]?.id ?? null;
  const { client, view, status, peers, error } = useClient(user, current, 'studio');
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<'settings' | 'sharing' | 'inspector'>('inspector');
  const doc = docs.data?.items.find((d) => d.id === current);
  const readOnly = status?.role === 'viewer' || doc?.role === 'viewer';
  return (
    <div className="studio">
      <aside className="sidebar" aria-label="Documents">
        <h2>Documents</h2>
        <ul className="doclist">
          {(docs.data?.items ?? []).map((d: DocSummary) => (
            <li key={d.id}>
              <a href={`#/studio/${d.id}`} aria-current={d.id === current ? 'page' : undefined} onClick={() => go(`/studio/${d.id}`)}>
                <span className="title">{d.title}</span>
                <span className="meta">
                  {d.role} · gen {d.gen} · {d.head} ops
                </span>
              </a>
            </li>
          ))}
        </ul>
        {docs.error && <p className="alert">{docs.error}</p>}
      </aside>
      <main className="main">
        <header className="doc-head">
          <h1>{doc?.title ?? 'Document'}</h1>
          <a className="button ghost" href={`#/history/${current ?? ''}`}>
            History
          </a>
        </header>
        <StatusBar status={status} />
        {(error || notice) && (
          <p className="alert" role="alert">
            {error ?? notice}{' '}
            <button className="link" onClick={() => setNotice(null)}>
              dismiss
            </button>
          </p>
        )}
        <Editor key={`${current}-${status?.gen ?? 0}`} client={client} text={view.text} peers={peers} readOnly={readOnly} label={`${doc?.title ?? 'Document'} text`} onError={setNotice} />
      </main>
      <aside className="rail" aria-label="Document panels">
        <PresenceList peers={peers} text={view.text} />
        <div className="tabs" role="tablist">
          {(['inspector', 'settings', 'sharing'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t === 'inspector' ? 'Sync' : t === 'settings' ? 'Settings' : 'Sharing'}
            </button>
          ))}
        </div>
        {tab === 'inspector' && <Inspector client={client} status={status} />}
        {tab === 'settings' && <MapPanel client={client} map={view.map} readOnly={readOnly} onError={setNotice} />}
        {tab === 'sharing' && current && <MembersPanel api={api} docId={current} />}
      </aside>
    </div>
  );
}
