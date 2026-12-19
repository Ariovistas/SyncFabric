// `npm run demo:cli` — a scripted, no-browser walkthrough of the first slice and the offline path.
// Everything runs locally: an embedded PostgreSQL (PGlite) in a temp folder, one server, Node SDK clients.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, type RunningServer } from './server/app.ts';
import { seedDemo } from './server/seed.ts';
import { openPglite, migrate } from './server/db.ts';
import { MemoryBus } from './server/broker.ts';
import { createBackup, restoreBackup } from './server/backup.ts';
import { Store } from './server/store.ts';
import { SyncClient, httpAuth, api, MemoryJournal, type Journal } from './sdk/index.ts';
import { FileJournal } from './sdk/node.ts';
import { SUBPROTOCOL } from './protocol/messages.ts';

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const ok = (s: string) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const step = (n: number, s: string) => console.log(`\n${bold(`${n}. ${s}`)}`);
const show = (label: string, c: SyncClient) => {
  const st = c.status();
  console.log(
    `  ${label.padEnd(6)} ${JSON.stringify(c.text.value())}  map=${JSON.stringify(c.map.entries())}  ${dim(`[${st.state}, head ${st.head}, queued ${st.queued}]`)}`,
  );
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function boot(dataDir: string) {
  const db = await openPglite(dataDir);
  await migrate(db);
  const seed = await seedDemo(new Store(db));
  const server = await startServer({ db, port: 0, pollMs: 250 });
  return { db, server, seed };
}

export async function runScenario() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'syncfabric-demo-'));
  console.log(bold('SyncFabric — scripted demo'));
  console.log(dim(`  embedded PostgreSQL (PGlite) data: ${tmp}`));

  let { db, server, seed } = await boot(path.join(tmp, 'db'));
  const tok = Object.fromEntries(seed.users.map((u) => [u.id, u.token]));
  const doc = seed.docId;
  const open = (s: RunningServer, user: string, journal: Journal = new FileJournal(path.join(tmp, `${user}.journal.json`))) =>
    SyncClient.open({ url: s.wsUrl, doc, auth: httpAuth(s.url, tok[user]!, doc), journal });

  step(1, 'Two clients open the same document on one server');
  const ada = await open(server, 'ada');
  const grace = await open(server, 'grace');
  await until(() => ada.status().state === 'ONLINE' && grace.status().state === 'ONLINE', 'both online');
  await ada.text.insertAt(0, 'Shopping list:\n');
  await grace.map.set('theme', 'light');
  await Promise.all([ada.flush(), grace.flush()]);
  await until(() => ada.status().head === 2 && grace.status().head === 2, 'both at head 2');
  show('Ada', ada);
  show('Grace', grace);
  ok('each edit got one durable SQL event + receipt (head 2)');

  step(2, 'Grace loses the network; both keep editing');
  grace.setOnline(false);
  await until(() => grace.status().state === 'OFFLINE_EDITABLE', 'grace offline');
  await ada.text.insertAt(ada.text.length(), '- milk\n');
  await ada.map.set('theme', 'dark');
  await grace.text.insertAt(grace.text.length(), '- eggs\n');
  await grace.text.insertAt(0, '* ');
  await grace.map.set('theme', 'blue');
  await ada.flush();
  show('Ada', ada);
  show('Grace', grace);
  ok(`Grace has ${grace.status().queued} edits saved in her local journal, not yet accepted`);

  step(3, 'Grace reconnects: exact envelopes are replayed, remote events merged');
  grace.setOnline(true);
  await grace.flush();
  await until(() => ada.status().head === grace.status().head, 'same head');
  show('Ada', ada);
  show('Grace', grace);
  if (ada.committedDigest() !== grace.committedDigest()) throw new Error('replicas diverged');
  ok(`converged: identical state digest ${ada.committedDigest().slice(0, 16)}…`);
  ok('no acknowledged edit was lost; the map conflict has one deterministic winner');

  step(4, 'A retried operation returns its original receipt (no second event)');
  const first = (await api(server.url, tok.ada!).history(doc, 0, 1)).events[0] as { seq: number; actor: string; n: number };
  const ticket = (await api(server.url, tok.ada!).ticket(doc)).ticket;
  const journalEnv = (await new FileJournal(path.join(tmp, 'ada.journal.json')).load())!.events[0]!.env;
  const ws = new WebSocket(server.wsUrl, SUBPROTOCOL);
  const replies: { type: string; seq?: number }[] = [];
  ws.onmessage = (m) => replies.push(JSON.parse(String(m.data)));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'HELLO', ticket, gen: 1, cursor: 0 }));
  await until(() => replies.some((r) => r.type === 'READY'), 'READY');
  ws.send(JSON.stringify({ type: 'SUBMIT', env: journalEnv }));
  await until(() => replies.some((r) => r.type === 'ACK'), 'ACK');
  ws.close();
  const ack = replies.find((r) => r.type === 'ACK')!;
  ok(`resent ${first.actor.slice(0, 8)}…#${first.n}: ACK seq ${ack.seq} (original seq ${first.seq}); head unchanged at ${(await api(server.url, tok.ada!).getDocument(doc)).head}`);

  step(5, 'Restart the server: accepted text comes back from durable SQL');
  const before = await api(server.url, tok.ada!).exportDoc(doc);
  await ada.close();
  await grace.close();
  await server.close();
  await db.close();
  ({ db, server, seed } = await boot(path.join(tmp, 'db')));
  for (const u of seed.users) tok[u.id] = u.token; // demo tokens are regenerated each start
  const fresh = await open(server, 'ada', new MemoryJournal()); // a brand-new device, empty journal
  await until(() => fresh.status().state === 'ONLINE', 'fresh client online');
  show('New', fresh);
  if (fresh.committedDigest() !== before.digest) throw new Error('state changed across restart');
  ok(`same digest after restart (${before.digest.slice(0, 16)}…), head ${fresh.status().head}`);

  step(6, 'Permissions: a viewer cannot write; a revoked editor keeps their draft');
  const lin = await open(server, 'lin', new MemoryJournal());
  await until(() => lin.status().state === 'ONLINE', 'lin online');
  await lin.text.insertAt(0, 'x').then(
    () => { throw new Error('viewer edit should fail'); },
    (e: { code?: string }) => ok(`Lin (viewer) edit refused: ${e.code}`),
  );
  const grace2 = await open(server, 'grace');
  await until(() => grace2.status().state === 'ONLINE', 'grace online');
  grace2.setOnline(false);
  await until(() => grace2.status().state === 'OFFLINE_EDITABLE', 'grace offline');
  await grace2.text.insertAt(grace2.text.length(), '- secret plan\n');
  await api(server.url, tok.ada!).setMember(doc, 'grace', 'none');
  grace2.setOnline(true);
  await until(() => grace2.status().state === 'RECOVERY_REQUIRED', 'grace recovery');
  const draft = grace2.exportPending();
  ok(`Grace: ${grace2.status().error?.code} -> RECOVERY_REQUIRED; ${draft.pending.length} unaccepted edit kept for export, nothing silently merged`);
  const after = await api(server.url, tok.ada!).exportDoc(doc);
  ok(`server text unchanged: ${JSON.stringify(after.text)}`);

  await Promise.all([fresh.close(), lin.close(), grace2.close()]);
  await api(server.url, tok.ada!).setMember(doc, 'grace', 'editor');

  step(7, 'Checkpoints: a cold device starts from a verified snapshot, not the whole log');
  const ada7 = await open(server, 'ada', new MemoryJournal());
  await until(() => ada7.status().state === 'ONLINE', 'ada online');
  for (let i = 0; i < 40; i++) await ada7.text.insertAt(ada7.text.length(), `line ${i}\n`);
  await ada7.flush();
  const cp = await api(server.url, tok.ada!).checkpoint(doc);
  ok(`checkpoint written at seq ${cp.seq} (${cp.bytes} bytes, decoded and digest-checked before it was stored)`);
  const cold = await open(server, 'grace', new MemoryJournal());
  await until(() => cold.status().state === 'ONLINE', 'cold client online');
  ok(`new device: base snapshot at seq ${cold.status().baseSeq}, ${cold.status().journalEvents} events replayed after it`);
  if (cold.committedDigest() !== ada7.committedDigest()) throw new Error('snapshot client diverged');
  ok(`digest matches the long-lived client (${cold.committedDigest().slice(0, 16)}…)`);

  step(8, 'Presence: carets travel as anchors, never as text');
  ada7.presence.set(5, 'active');
  await until(() => cold.presence.peers().some((p) => p.user === 'ada' && p.index === 5), 'presence');
  const peer = cold.presence.peers().find((p) => p.user === 'ada')!;
  ok(`Grace sees ${peer.name} at index ${peer.index} (anchor ${peer.anchor?.slice(0, 13)}…, expires in ${Math.round(peer.expiresIn / 1000)} s)`);
  await Promise.all([ada7.close(), cold.close()]);

  step(9, 'Two replicas share one database; a broker outage only slows fanout');
  const bus = new MemoryBus();
  const rA = await startServer({ db, port: 0, pollMs: 1500, replicaName: 'replica-a', broker: bus.broker() });
  const rB = await startServer({ db, port: 0, pollMs: 1500, replicaName: 'replica-b', broker: bus.broker() });
  const onA = await SyncClient.open({ url: rA.wsUrl, doc, auth: httpAuth(rA.url, tok.ada!, doc), journal: new MemoryJournal() });
  const onB = await SyncClient.open({ url: rB.wsUrl, doc, auth: httpAuth(rB.url, tok.grace!, doc), journal: new MemoryJournal() });
  await until(() => onA.status().state === 'ONLINE' && onB.status().state === 'ONLINE', 'both replicas online');
  let t0 = Date.now();
  await onA.text.insertAt(0, '[A] ');
  await until(() => onB.text.value().startsWith('[A] '), 'B sees A');
  ok(`edit on replica-a reached a client of replica-b in ${Date.now() - t0} ms (outbox hint)`);
  bus.setDown(true);
  t0 = Date.now();
  await onB.text.insertAt(0, '[B] ');
  await until(() => onA.text.value().startsWith('[B] '), 'A sees B without broker');
  ok(`broker down: still delivered in ${Date.now() - t0} ms by the durable head poll`);
  bus.setDown(false);
  await Promise.all([onA.close(), onB.close()]);
  await rA.close();
  await rB.close();

  step(10, 'Generation rollover: archive history, start fresh, clients follow');
  const g1 = await open(server, 'grace', new MemoryJournal());
  await until(() => g1.status().state === 'ONLINE', 'grace online');
  const textBefore = g1.text.value();
  const roll = await api(server.url, tok.ada!).rollover(doc);
  await until(() => g1.status().gen === 2 && g1.status().state === 'ONLINE', 'client on generation 2');
  ok(`generation ${roll.previous.gen} archived at head ${roll.previous.head}; generation ${roll.gen} seeded with ${roll.head} server ops`);
  ok(`client moved to gen ${g1.status().gen} on its own; text unchanged: ${g1.text.value() === textBefore}`);
  await g1.close();

  step(11, 'Backup and restore drill');
  const backupFile = await createBackup(db);
  const target = await openPglite(path.join(tmp, 'restored'));
  await migrate(target);
  const report = await restoreBackup(target, JSON.parse(JSON.stringify(backupFile)));
  ok(`backup: ${backupFile.manifest.tables.events!.rows} events, ${backupFile.manifest.tables.snapshots!.rows} checkpoints, per-table SHA-256`);
  ok(`restored into an empty database and replayed: ${report.verified}/${report.documents} documents verified, ${report.problems.length} problems`);
  await target.close();

  await server.close();
  await db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${bold('Demo complete.')} Run ${bold('npm run demo')} for the browser console.\n`);
}
