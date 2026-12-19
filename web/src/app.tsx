import { useEffect, useMemo, useState } from 'react';
import { apiFor, loadConfig, savedUser, saveUser, type DemoConfig } from './lib/config.ts';
import { History } from './pages/History.tsx';
import { Lab } from './pages/Lab.tsx';
import { Ops } from './pages/Ops.tsx';
import { Studio } from './pages/Studio.tsx';

export type Route = { page: 'studio' | 'lab' | 'history' | 'ops'; doc: string | null };

/** Parse "#/history/<doc>" style hashes. Unknown pages fall back to the studio. */
export function parseRoute(hash: string): Route {
  const [page, doc] = hash.replace(/^#\/?/, '').split('/');
  const p = page === 'lab' || page === 'history' || page === 'ops' || page === 'studio' ? page : 'studio';
  return { page: p, doc: doc && /^[0-9a-f-]{8,64}$/i.test(doc) ? doc : null };
}

function useHash(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return route;
}

const NAV: [Route['page'], string][] = [
  ['studio', 'Studio'],
  ['lab', 'Two-user lab'],
  ['history', 'History'],
  ['ops', 'Operations'],
];

export function App() {
  const [config, setConfig] = useState<DemoConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(savedUser());
  const route = useHash();
  useEffect(() => {
    loadConfig().then(setConfig, (e: Error) => setError(e.message));
  }, []);
  const user = config?.users.find((u) => u.id === userId) ?? config?.users[0] ?? null;
  const api = useMemo(() => (user ? apiFor(user) : null), [user]);
  if (error) return <p className="alert boot">{error}</p>;
  if (!config || !user || !api) return <p className="muted boot">Connecting…</p>;
  const go = (path: string) => (location.hash = `#${path}`);
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#/studio">
          <img src="favicon.svg" alt="" width={22} height={22} /> SyncFabric
        </a>
        <nav aria-label="Pages">
          {NAV.map(([p, label]) => (
            <a key={p} href={`#/${p}`} aria-current={route.page === p ? 'page' : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <label className="whoami">
          Signed in as{' '}
          <select
            value={user.id}
            onChange={(e) => {
              saveUser(e.target.value);
              setUserId(e.target.value);
            }}
          >
            {config.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
                {u.operator ? ' (operator)' : ''}
              </option>
            ))}
          </select>
        </label>
      </header>
      <p className="notice small">{config.notice}</p>
      {route.page === 'studio' && <Studio key={user.id} user={user} api={api} docId={route.doc} go={go} />}
      {route.page === 'lab' && <Lab config={config} />}
      {route.page === 'history' && <History key={user.id} api={api} docId={route.doc} />}
      {route.page === 'ops' && <Ops key={user.id} api={api} operator={Boolean(user.operator)} />}
    </div>
  );
}
