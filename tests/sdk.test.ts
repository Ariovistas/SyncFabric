// Client SDK tests: journals (memory, localStorage, IndexedDB), compaction, snapshots,
// presence resolution, read-only viewers, recovery and the public text/map API (plan SF-C10, SF-C11).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { startServer, type RunningServer } from '../src/server/app.ts';
import { api, httpAuth, IndexedDBJournal, LocalStorageJournal, MemoryJournal, SyncClient, type Journal, type JournalData } from '../src/sdk/index.ts';
import { createDoc, until, online, TOKENS, type User } from './helpers.ts';

const sample = (doc = '00000000-0000-4000-8000-0000000000aa'): JournalData => ({
  v: 2,
  doc,
  gen: 1,
  actor: '00000000-0000-4000-8000-0000000000bb',
  leaseUntil: null,
  cursor: 3,
  base: null,
  events: [],
  pending: [],
});

async function roundTrip(j: Journal) {
  assert.equal(await j.load(), null);
  await j.save(sample());
  assert.deepEqual(await j.load(), sample());
  await j.save({ ...sample(), cursor: 9 });
  assert.equal((await j.load())!.cursor, 9);
  await j.clear();
  assert.equal(await j.load(), null);
}

test('MemoryJournal round-trips and returns copies, not live objects', async () => {
  const j = new MemoryJournal();
  await roundTrip(j);
  const data = sample();
  await j.save(data);
  data.cursor = 100;
  assert.equal((await j.load())!.cursor, 3);
});

test('LocalStorageJournal round-trips through a Storage-shaped object', async () => {
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const g = globalThis as { localStorage?: unknown };
  const before = g.localStorage;
  g.localStorage = fake;
  try {
    await roundTrip(new LocalStorageJournal('sf:a'));
    await new LocalStorageJournal('sf:b').save(sample());
    assert.equal(await new LocalStorageJournal('sf:a').load(), null, 'keys are independent');
    assert.ok(store.has('sf:b'));
  } finally {
    g.localStorage = before;
  }
});

test('IndexedDBJournal round-trips, survives close and reopen, and keeps keys apart', async () => {
  const factory = new IDBFactory();
  const a = new IndexedDBJournal('doc-a', 'sf-test', factory);
  await roundTrip(a);
  await a.save({ ...sample(), cursor: 42 });
  a.close();
  const again = new IndexedDBJournal('doc-a', 'sf-test', factory);
  assert.equal((await again.load())!.cursor, 42);
  const b = new IndexedDBJournal('doc-b', 'sf-test', factory);
  assert.equal(await b.load(), null);
  again.close();
  b.close();
});

test('IndexedDBJournal reports a clear error when IndexedDB is missing', async () => {
  const j = new IndexedDBJournal('x', 'sf', undefined);
  await assert.rejects(j.load(), /IndexedDB is not available/);
  assert.equal(IndexedDBJournal.available(), typeof globalThis.indexedDB !== 'undefined');
});

async function boot(extra: { snapshotInterval?: number } = {}) {
  return startServer({
    port: 0,
    pollMs: 100,
    users: [
      { id: 'ada', name: 'Ada', token: TOKENS.ada },
      { id: 'grace', name: 'Grace', token: TOKENS.grace },
      { id: 'lin', name: 'Lin', token: TOKENS.lin },
    ],
    ...extra,
  });
}

function open(server: RunningServer, user: User, doc: string, opts: { journal?: Journal; compactAfter?: number; acceptSnapshots?: boolean; followGenerations?: boolean } = {}) {
  return SyncClient.open({
    url: server.wsUrl,
    doc,
    auth: httpAuth(server.url, TOKENS[user], doc),
    journal: opts.journal ?? new MemoryJournal(),
    compactAfter: opts.compactAfter,
    acceptSnapshots: opts.acceptSnapshots,
    followGenerations: opts.followGenerations,
  });
}

test('text API: insert, delete, long inserts split into many envelopes, out-of-range index', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    await online(a);
    await a.text.insertAt(0, 'hello world');
    await a.text.deleteRange(5, 6);
    await a.text.insertAt(5, ', there');
    assert.equal(a.text.value(), 'hello, there');
    assert.equal(a.text.length(), 12);
    await assert.rejects(a.text.insertAt(99, 'x'), RangeError);
    await assert.rejects(a.text.insertAt(-1, 'x'), RangeError);

    const long = 'é'.repeat(600) + '😀';
    await a.text.insertAt(0, long);
    await a.flush();
    const head = a.status().head;
    assert.ok(head >= 3 + 3, `600+ chars need 3 inserts (head ${head})`);
    assert.ok(a.text.value().startsWith(long));
    assert.equal([...a.text.value()].length, 601 + 12);

    await a.text.deleteRange(0, 601);
    await a.flush();
    assert.equal(a.text.value(), 'hello, there');
    await a.close();
  } finally {
    await server.close();
  }
});

test('map API: set, overwrite, remove, and entries agree across clients', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    const g = await open(server, 'grace', doc);
    await online(a, g);
    await a.map.set('status', 'draft');
    await a.map.set('count', 3);
    await a.map.set('flag', true);
    await a.map.set('nothing', null);
    await g.map.set('status', 'review');
    await Promise.all([a.flush(), g.flush()]);
    await a.map.remove('count');
    await a.flush();
    await until(() => g.status().head === a.status().head && a.status().head === 6, 'same head');
    assert.deepEqual(g.map.entries(), a.map.entries());
    assert.equal(a.map.get('count'), undefined);
    assert.equal(a.map.get('flag'), true);
    assert.equal(a.map.get('nothing'), null);
    await Promise.all([a.close(), g.close()]);
  } finally {
    await server.close();
  }
});

test('stable atom ids follow a character through remote edits', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    const g = await open(server, 'grace', doc);
    await online(a, g);
    await a.text.insertAt(0, 'abc');
    await a.flush();
    await until(() => g.text.value() === 'abc');
    const key = g.text.idAt(2)!; // 'c'
    assert.equal(g.text.idAt(99), null);
    await a.text.insertAt(0, 'XYZ');
    await a.flush();
    await until(() => g.text.value() === 'XYZabc');
    assert.equal(g.text.indexOf(key), 5);
    assert.equal(g.text.indexOf('nope:1:0'), -1);
    await Promise.all([a.close(), g.close()]);
  } finally {
    await server.close();
  }
});

test('subscribers hear local and remote changes; unsubscribe stops them', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    const g = await open(server, 'grace', doc);
    await online(a, g);
    const seen: string[] = [];
    const off = g.subscribe((view) => seen.push(view.text));
    assert.equal(seen[0], '', 'called once on subscribe');
    await a.text.insertAt(0, 'hi');
    await a.flush();
    await until(() => seen.includes('hi'), 'remote change heard');
    off();
    const n = seen.length;
    await a.text.insertAt(2, '!');
    await a.flush();
    await until(() => g.text.value() === 'hi!');
    assert.equal(seen.length, n);
    await Promise.all([a.close(), g.close()]);
  } finally {
    await server.close();
  }
});

test('presence: peers see each other with carets resolved to their own text index', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    const g = await open(server, 'grace', doc);
    await online(a, g);
    await a.text.insertAt(0, 'abcdef');
    await a.flush();
    await until(() => g.text.value() === 'abcdef');
    a.presence.set(3);
    await until(() => g.presence.peers().some((p) => p.user === 'ada' && p.index === 3), 'ada caret at 3');
    assert.equal(g.presence.peers().some((p) => p.session === g.status().session), false, 'own session excluded');

    // Grace types before Ada's caret: the caret moves with the text.
    await g.text.insertAt(0, '>>');
    await until(() => g.presence.peers().find((p) => p.user === 'ada')?.index === 5, 'caret shifted');

    const heard: number[] = [];
    const off = g.presence.subscribe((peers) => heard.push(peers.length));
    a.presence.clear();
    await a.close();
    await until(() => g.presence.peers().length === 0, 'ada gone');
    off();
    assert.ok(heard.length >= 1);
    await g.close();
  } finally {
    await server.close();
  }
});

test('viewers sync read-only and get FORBIDDEN on any local edit', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    const v = await open(server, 'lin', doc);
    await online(a, v);
    assert.equal(v.status().role, 'viewer');
    assert.equal(v.status().actor, null);
    await a.text.insertAt(0, 'read me');
    await a.flush();
    await until(() => v.text.value() === 'read me');
    await assert.rejects(v.text.insertAt(0, 'x'), (e: Error & { code?: string }) => e.code === 'FORBIDDEN');
    await assert.rejects(v.map.set('k', 1), (e: Error & { code?: string }) => e.code === 'FORBIDDEN');
    await Promise.all([a.close(), v.close()]);
  } finally {
    await server.close();
  }
});

test('local compaction folds accepted events into a verified base that reloads identically', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const journal = new MemoryJournal();
    const a = await open(server, 'ada', doc, { journal, compactAfter: 5 });
    await online(a);
    for (let i = 0; i < 13; i++) await a.text.insertAt(a.text.value().length, String(i % 10));
    await a.flush();
    await until(() => a.status().baseSeq > 0, 'compacted');
    const st = a.status();
    assert.ok(st.journalEvents < 5, `journal keeps only the tail (${st.journalEvents})`);
    assert.equal(st.baseSeq + st.journalEvents, st.head);
    const text = a.text.value();
    const digest = a.committedDigest();
    await a.close();

    const saved = (await journal.load())!;
    assert.equal(saved.v, 2);
    assert.ok(saved.base && saved.base.seq === st.baseSeq);

    const b = await open(server, 'ada', doc, { journal, compactAfter: 5 });
    assert.equal(b.text.value(), text, 'text restored before connecting');
    assert.equal(b.committedDigest(), digest);
    await online(b);
    await b.close();
  } finally {
    await server.close();
  }
});

test('a cold client starts from a server snapshot unless snapshots are turned off', async () => {
  const server = await boot({ snapshotInterval: 5 });
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    await online(a);
    for (let i = 0; i < 11; i++) await a.text.insertAt(0, 'x');
    await a.flush();
    await until(() => a.status().head === 11);

    const cold = await open(server, 'grace', doc);
    await online(cold);
    assert.equal(cold.status().baseSeq, 10);
    assert.equal(cold.status().journalEvents, 1);
    assert.equal(cold.text.value(), 'x'.repeat(11));
    assert.equal(cold.committedDigest(), a.committedDigest());

    const replay = await open(server, 'grace', doc, { acceptSnapshots: false });
    await online(replay);
    assert.equal(replay.status().baseSeq, 0);
    assert.equal(replay.status().journalEvents, 11);
    assert.equal(replay.committedDigest(), a.committedDigest());
    await Promise.all([a.close(), cold.close(), replay.close()]);
  } finally {
    await server.close();
  }
});

test('revocation while offline edits are queued ends in RECOVERY_REQUIRED with an exportable draft', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const g = await open(server, 'grace', doc);
    await online(g);
    await g.text.insertAt(0, 'kept');
    await g.flush();
    g.setOnline(false);
    await until(() => g.status().state === 'OFFLINE_EDITABLE');
    await g.text.insertAt(4, ' and unsent');
    await api(server.url, TOKENS.ada).setMember(doc, 'grace', 'none');
    g.setOnline(true);
    await until(() => g.status().state === 'RECOVERY_REQUIRED', 'recovery required');
    assert.ok(['FORBIDDEN', 'AUTH_REQUIRED'].includes(g.status().error!.code));
    const draft = g.exportPending();
    assert.equal(draft.draftText, 'kept and unsent');
    assert.ok(draft.pending.length >= 1);
    await assert.rejects(g.flush());
    await assert.rejects(g.text.insertAt(0, 'x'));
    await g.close();
  } finally {
    await server.close();
  }
});

test('flush resolves at once with nothing queued, times out while offline, and close rejects waiters', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await open(server, 'ada', doc);
    await online(a);
    await a.flush();
    a.setOnline(false);
    await until(() => a.status().state === 'OFFLINE_EDITABLE');
    await a.text.insertAt(0, 'q');
    assert.equal(a.status().queued, 1);
    await assert.rejects(a.flush({ timeout: 100 }), /timed out/);
    const waiting = a.flush({ timeout: 5000 });
    await a.close();
    await assert.rejects(waiting, /client closed/);
    assert.equal(a.status().state, 'CLOSED');
    await assert.rejects(a.text.insertAt(0, 'x'), /client closed/);
  } finally {
    await server.close();
  }
});

test('onGeneration fires when the owner rolls the document over', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const g = await open(server, 'grace', doc);
    await online(g);
    const gens: number[] = [];
    const off = g.onGeneration((gen) => gens.push(gen));
    await api(server.url, TOKENS.ada).rollover(doc);
    await until(() => gens.includes(2), 'generation 2 heard');
    off();
    await g.close();
  } finally {
    await server.close();
  }
});

test('with followGenerations off, a rollover stops editing until the user decides', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const g = await open(server, 'grace', doc, { followGenerations: false });
    await online(g);
    await g.text.insertAt(0, 'old gen');
    await g.flush();
    await api(server.url, TOKENS.ada).rollover(doc);
    await until(() => g.status().state === 'RECOVERY_REQUIRED', 'stopped');
    assert.equal(g.status().error?.code, 'GEN_CHANGED');
    await g.resetFromServer();
    await until(() => g.status().state === 'ONLINE' && g.status().gen === 2, 'reset to gen 2');
    await g.close();
  } finally {
    await server.close();
  }
});
