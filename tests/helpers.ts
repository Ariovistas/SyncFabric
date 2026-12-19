import { startServer, type RunningServer } from '../src/server/app.ts';
import { api, httpAuth, MemoryJournal, SyncClient, type Journal } from '../src/sdk/index.ts';
import type { Db } from '../src/server/db.ts';

export const TOKENS = { ada: 'ada-token-0123456789', grace: 'grace-token-0123456789', lin: 'lin-token-0123456789' };
export type User = keyof typeof TOKENS;

export async function setup(opts: { db?: Db; dataDir?: string; databaseUrl?: string } = {}) {
  const server = await startServer({
    port: 0,
    pollMs: 100,
    db: opts.db,
    dataDir: opts.dataDir,
    databaseUrl: opts.databaseUrl,
    users: [
      { id: 'ada', name: 'Ada', token: TOKENS.ada },
      { id: 'grace', name: 'Grace', token: TOKENS.grace },
      { id: 'lin', name: 'Lin', token: TOKENS.lin },
    ],
  });
  return server;
}

export async function createDoc(server: RunningServer) {
  const ada = api(server.url, TOKENS.ada);
  const ws = await ada.createWorkspace('Tests');
  const doc = await ada.createDocument(ws.id, 'Doc');
  await ada.setMember(doc.id, 'grace', 'editor');
  await ada.setMember(doc.id, 'lin', 'viewer');
  return doc.id;
}

export function client(server: RunningServer, user: User, doc: string, journal: Journal = new MemoryJournal()) {
  return SyncClient.open({ url: server.wsUrl, doc, auth: httpAuth(server.url, TOKENS[user], doc), journal });
}

export async function until(cond: () => boolean, what = 'condition', ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const online = (...cs: SyncClient[]) => until(() => cs.every((c) => c.status().state === 'ONLINE'), 'clients online');
