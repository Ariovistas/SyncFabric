// Two replicas sharing one PostgreSQL. Needs a real server, so it is skipped unless
// SYNCFABRIC_TEST_DATABASE_URL is set (e.g. postgres://postgres@localhost:5432/syncfabric_test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, createDoc, client, until, online } from './helpers.ts';

const url = process.env.SYNCFABRIC_TEST_DATABASE_URL;

test('two replicas: edits on either side reach both, and a client can fail over', { skip: !url && 'set SYNCFABRIC_TEST_DATABASE_URL to run' }, async () => {
  const r1 = await setup({ databaseUrl: url });
  const r2 = await setup({ databaseUrl: url });
  const doc = await createDoc(r1);
  const a = await client(r1, 'ada', doc);
  const g = await client(r2, 'grace', doc);
  await online(a, g);
  await a.text.insertAt(0, 'one ');
  await g.text.insertAt(0, 'two ');
  await Promise.all([a.flush(), g.flush()]);
  await until(() => a.status().head === 2 && g.status().head === 2, 'cross-replica delivery via SQL poll');
  assert.equal(a.text.value(), g.text.value());
  assert.equal(a.committedDigest(), g.committedDigest());

  // Replica 1 dies; Ada's next session goes through replica 2 with the same journal.
  await a.close();
  await r1.close();
  const a2 = await client(r2, 'ada', doc);
  await online(a2);
  await a2.text.insertAt(0, 'three ');
  await a2.flush();
  await until(() => g.status().head === 3);
  assert.equal(g.text.value(), a2.text.value());
  await Promise.all([a2.close(), g.close()]);
  await r2.close();
});
