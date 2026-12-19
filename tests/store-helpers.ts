// Direct Store fixtures on an in-memory PGlite database (no HTTP, no sockets).
import { createEnvelope, DocState, type Envelope } from '../src/core/index.ts';
import { migrate, openPglite, type Db } from '../src/server/db.ts';
import { Store, type Principal } from '../src/server/store.ts';

export const ADA: Principal = { id: 'ada', name: 'Ada' };
export const GRACE: Principal = { id: 'grace', name: 'Grace' };
export const LIN: Principal = { id: 'lin', name: 'Lin' };
export const EVE: Principal = { id: 'eve', name: 'Eve' };

export async function newStore(opts: { snapshotInterval?: number; db?: Db } = {}) {
  const db = opts.db ?? (await openPglite());
  await migrate(db);
  const store = new Store(db, { snapshotInterval: opts.snapshotInterval ?? 1000 });
  await store.upsertPrincipal('ada', 'Ada', 'test-token-ada-00000000', true);
  await store.upsertPrincipal('grace', 'Grace', 'test-token-grace-0000000');
  await store.upsertPrincipal('lin', 'Lin', 'test-token-lin-000000000');
  await store.upsertPrincipal('eve', 'Eve', 'test-token-eve-000000000');
  return { db, store };
}

/** A workspace and document owned by Ada, with Grace as editor and Lin as viewer. */
export async function newDoc(store: Store, title = 'Doc') {
  const ws = await store.createWorkspace(ADA, 'Tests');
  const doc = await store.createDocument(ADA, ws.id, title);
  await store.setMember(ADA, doc.id, 'grace', 'editor');
  await store.setMember(ADA, doc.id, 'lin', 'viewer');
  return { ws: ws.id, doc: doc.id };
}

/** A writer: registers an actor, keeps a local replica in step with the server, and submits ops. */
export async function writer(store: Store, user: Principal, docId: string) {
  const reg = await store.registerActor(user, docId);
  const state = new DocState(docId, reg.gen);
  const sync = async () => {
    const h = await store.history(user, docId, state.opCount(), 500, reg.gen);
    for (const e of h.events) {
      const ev = await store.db.query<{ envelope: string }>('SELECT envelope FROM events WHERE doc_id = $1 AND gen = $2 AND seq = $3', [
        docId,
        reg.gen,
        e.seq,
      ]);
      const env = JSON.parse(ev[0]!.envelope) as Envelope;
      if (!state.has(env)) state.apply(env);
    }
  };
  const submit = async (op: Envelope['op']) => {
    await sync();
    const env = createEnvelope(state, reg.actor, op);
    state.validate(env);
    const ack = await store.admit(user, docId, env);
    state.apply(env);
    return { env, ack };
  };
  const type = async (text: string) => {
    await sync();
    const vis = state.visible();
    const last = vis.length ? state.atomTuple(vis[vis.length - 1]!.key) : 'ROOT';
    return submit({ kind: 'insert', after: last, text });
  };
  return { actor: reg.actor, gen: reg.gen, state, sync, submit, type };
}
