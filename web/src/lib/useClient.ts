// React binding for one SyncClient: opens it, mirrors view/status/peers into state, closes it.
import { useEffect, useState } from 'react';
import {
  httpAuth,
  IndexedDBJournal,
  LocalStorageJournal,
  SyncClient,
  type Journal,
  type Peer,
  type Status,
} from '../../../src/sdk/index.ts';
import type { Projection } from '../../../src/core/index.ts';
import { wsUrl, type DemoUser } from './config.ts';

export interface ClientState {
  client: SyncClient | null;
  view: Projection;
  status: Status | null;
  peers: Peer[];
  error: string | null;
}

export function journalFor(key: string): Journal {
  return IndexedDBJournal.available() ? new IndexedDBJournal(key) : new LocalStorageJournal(key);
}

const EMPTY: ClientState = { client: null, view: { text: '', map: {} }, status: null, peers: [], error: null };

export function useClient(user: DemoUser | null, docId: string | null, surface: string): ClientState {
  const key = user && docId ? `syncfabric:${surface}:${docId}:${user.id}` : null;
  const token = user?.token;
  // State is tagged with the key it belongs to, so switching documents shows a clean slate at once.
  const [st, setSt] = useState<ClientState & { key: string | null }>({ ...EMPTY, key: null });
  useEffect(() => {
    if (!key || !docId || !token) return;
    let client: SyncClient | null = null;
    let cancelled = false;
    const unsub: (() => void)[] = [];
    const update = (patch: Partial<ClientState>) => setSt((s) => (s.key === key ? { ...s, ...patch } : { ...EMPTY, ...patch, key }));
    SyncClient.open({
      url: wsUrl(),
      doc: docId,
      auth: httpAuth(location.origin, token, docId),
      journal: journalFor(key),
    })
      .then((c) => {
        if (cancelled) return void c.close();
        client = c;
        unsub.push(c.subscribe((view, status) => update({ client: c, view, status })));
        unsub.push(c.presence.subscribe((peers) => update({ peers })));
      })
      .catch((e: Error) => update({ error: e.message }));
    return () => {
      cancelled = true;
      for (const u of unsub) u();
      void client?.close();
    };
  }, [key, token, docId]);
  return st.key === key ? st : EMPTY;
}

/** Poll an async loader while mounted (for history and operator pages). */
export function usePoll<T>(load: () => Promise<T>, deps: unknown[], everyMs = 0): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const run = () =>
      load().then(
        (d) => alive && (setData(d), setError(null)),
        (e: Error) => alive && setError(e.message),
      );
    void run();
    const t = everyMs ? setInterval(run, everyMs) : null;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, reload: () => setTick((t) => t + 1) };
}
