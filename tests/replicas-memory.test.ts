// Two replicas in one process, sharing one embedded database and an in-memory broker.
// This runs everywhere (no PostgreSQL needed) and covers the fanout rules of plan SF-C13:
// hints make delivery fast, the SQL poll makes it correct when hints are lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../src/server/app.ts';
import { MemoryBus } from '../src/server/broker.ts';
import { migrate, openPglite } from '../src/server/db.ts';
import { api } from '../src/sdk/index.ts';
import { createDoc, client, online, until, TOKENS } from './helpers.ts';

const users = [
  { id: 'ada', name: 'Ada', token: TOKENS.ada },
  { id: 'grace', name: 'Grace', token: TOKENS.grace },
  { id: 'lin', name: 'Lin', token: TOKENS.lin },
];

async function pair(pollMs: number) {
  const db = await openPglite();
  await migrate(db);
  const bus = new MemoryBus();
  const r1 = await startServer({ port: 0, db, users, replicaName: 'r1', broker: bus.broker(), pollMs, outboxIntervalMs: 20 });
  const r2 = await startServer({ port: 0, db, users, replicaName: 'r2', broker: bus.broker(), pollMs, outboxIntervalMs: 20 });
  return {
    db,
    bus,
    r1,
    r2,
    async close() {
      await r1.close();
      await r2.close();
      await r1.broker.close();
      await r2.broker.close();
      await db.close();
    },
  };
}

test('an edit on one replica reaches a client on the other through the broker hint', async () => {
  // Poll is slow on purpose: delivery well under it proves the hint path.
  const p = await pair(5000);
  try {
    const doc = await createDoc(p.r1);
    const a = await client(p.r1, 'ada', doc);
    const g = await client(p.r2, 'grace', doc);
    await online(a, g);
    assert.notEqual(a.status().session, g.status().session);
    const t0 = Date.now();
    await a.text.insertAt(0, 'cross replica');
    await a.flush();
    await until(() => g.text.value() === 'cross replica', 'delivered on r2', 3000);
    assert.ok(Date.now() - t0 < 3000, 'faster than the 5 s poll');
    assert.ok(p.r2.metrics.hintsReceived.total() >= 1);
    await g.text.insertAt(0, '>> ');
    await g.flush();
    await until(() => a.text.value() === '>> cross replica', 'back on r1', 3000);
    assert.equal(a.committedDigest(), g.committedDigest());
    await Promise.all([a.close(), g.close()]);
  } finally {
    await p.close();
  }
});

test('with the broker down, the SQL poll still delivers every accepted edit', async () => {
  const p = await pair(200);
  try {
    const doc = await createDoc(p.r1);
    const a = await client(p.r1, 'ada', doc);
    const g = await client(p.r2, 'grace', doc);
    await online(a, g);
    p.bus.setDown(true);
    assert.equal(p.r1.broker.status(), 'degraded');
    for (const w of ['one ', 'two ', 'three']) await a.text.insertAt(a.text.value().length, w);
    await a.flush();
    await until(() => g.text.value() === 'one two three', 'delivered by poll', 5000);
    const ready = await fetch(`${p.r2.url}/readyz`);
    assert.equal(ready.status, 200, 'a degraded broker does not make the replica unready');
    p.bus.setDown(false);
    await g.text.insertAt(0, '0 ');
    await g.flush();
    await until(() => a.text.value() === '0 one two three', 'healthy again', 5000);
    await Promise.all([a.close(), g.close()]);
  } finally {
    await p.close();
  }
});

test('presence crosses replicas and disappears when the session closes', async () => {
  const p = await pair(1000);
  try {
    const doc = await createDoc(p.r1);
    const a = await client(p.r1, 'ada', doc);
    const g = await client(p.r2, 'grace', doc);
    await online(a, g);
    await a.text.insertAt(0, 'abc');
    await a.flush();
    await until(() => g.text.value() === 'abc');
    a.presence.set(2);
    await until(() => g.presence.peers().some((x) => x.user === 'ada' && x.index === 2), 'ada caret seen on r2', 4000);
    a.presence.clear();
    await a.close();
    await until(() => g.presence.peers().length === 0, 'ada gone on r2', 5000);
    await g.close();
  } finally {
    await p.close();
  }
});

test('revoking access on one replica closes the member socket on the other', async () => {
  const p = await pair(1000);
  try {
    const doc = await createDoc(p.r1);
    const g = await client(p.r2, 'grace', doc);
    await online(g);
    await api(p.r1.url, TOKENS.ada).setMember(doc, 'grace', 'none');
    await until(() => g.status().state === 'RECOVERY_REQUIRED', 'grace stopped on r2', 5000);
    assert.equal(g.status().error?.code, 'FORBIDDEN');
    await g.close();
  } finally {
    await p.close();
  }
});

test('one replica drains; the client carries on through the other with the same journal', async () => {
  const p = await pair(200);
  try {
    const doc = await createDoc(p.r1);
    const { MemoryJournal } = await import('../src/sdk/index.ts');
    const journal = new MemoryJournal();
    const a = await client(p.r1, 'ada', doc, journal);
    await online(a);
    await a.text.insertAt(0, 'before drain');
    await a.flush();
    await p.r1.drain(500);
    assert.equal((await fetch(`${p.r1.url}/readyz`)).status, 503);
    await a.close();
    const b = await client(p.r2, 'ada', doc, journal);
    await online(b);
    assert.equal(b.text.value(), 'before drain');
    await b.text.insertAt(b.text.value().length, ', after');
    await b.flush();
    const h = await api(p.r2.url, TOKENS.ada).getDocument(doc);
    assert.equal(h.head, 2);
    await b.close();
  } finally {
    await p.close();
  }
});

test('a replica without a broker on the same database does not swallow hints meant for the others', async () => {
  const p = await pair(5000);
  const quiet = await startServer({ port: 0, db: p.db, users, replicaName: 'no-broker', pollMs: 5000, outboxIntervalMs: 5 });
  try {
    const doc = await createDoc(p.r1);
    const a = await client(p.r1, 'ada', doc);
    const g = await client(p.r2, 'grace', doc);
    await online(a, g);
    for (let i = 0; i < 5; i++) {
      await a.text.insertAt(0, String(i));
      await a.flush();
      await until(() => g.text.value().startsWith(String(i)), `edit ${i} via hint`, 3000);
    }
    assert.equal(quiet.outbox.published, 0, 'the broker-less replica left fresh rows alone');
    await Promise.all([a.close(), g.close()]);
  } finally {
    await quiet.close();
    await p.close();
  }
});
