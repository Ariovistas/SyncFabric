// A scripted collaborator for demos and screenshots: joins a document as one of the
// demo's test users, shows a caret, types a line, then stays connected until killed.
//
//   npx tsx scripts/demo-peer.ts http://127.0.0.1:8080 grace "Launch checklist"
import { api, httpAuth, MemoryJournal, SyncClient } from '../src/sdk/index.ts';

const [base = 'http://127.0.0.1:8080', userId = 'grace', title = 'Launch checklist', line = ''] = process.argv.slice(2);
const config = (await (await fetch(`${base}/demo/config`)).json()) as { users: { id: string; token: string }[] };
const user = config.users.find((u) => u.id === userId);
if (!user) throw new Error(`no demo user ${userId}`);
const docs = await api(base, user.token).listDocuments();
const doc = docs.items.find((d) => d.title === title);
if (!doc) throw new Error(`no document titled ${title}`);
const client = await SyncClient.open({
  url: base.replace(/^http/, 'ws') + '/v1/sync',
  doc: doc.id,
  auth: httpAuth(base, user.token, doc.id),
  journal: new MemoryJournal(),
});
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
};
await until(() => client.status().state === 'ONLINE');
if (line) {
  const text = client.text.value();
  const at = text.indexOf('\n', text.indexOf('[ ]')) + 1 || text.length;
  await client.text.insertAt(at, line + '\n');
  await client.flush();
}
const caret = client.text.value().indexOf('restore drill') + 'restore drill'.length;
const beat = () => client.presence.set(caret > 0 ? caret : 0, 'active');
beat();
setInterval(beat, 10_000);
console.log(`${userId} is in "${title}" (${doc.id})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void client.close().then(() => process.exit(0)));
