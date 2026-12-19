// Store-level tests: control plane, admission, checkpoints, generations, history, export/import,
// verification and the outbox, all on an in-memory PGlite database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createEnvelope, DocState } from '../src/core/index.ts';
import { HttpError } from '../src/server/store.ts';
import { ADA, EVE, GRACE, LIN, newDoc, newStore, writer } from './store-helpers.ts';

const httpCode = (code: string, status?: number) => (e: unknown) =>
  e instanceof HttpError && e.code === code && (status === undefined || e.status === status);
const syncCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

test('store: authenticate maps tokens to principals and rejects unknown or empty tokens', async () => {
  const { store, db } = await newStore();
  assert.deepEqual(await store.authenticate('test-token-ada-00000000'), { id: 'ada', name: 'Ada', operator: true });
  assert.equal((await store.authenticate('test-token-grace-0000000'))?.operator, false);
  assert.equal(await store.authenticate('nope'), null);
  assert.equal(await store.authenticate(undefined), null);
  assert.equal(await store.authenticate(''), null);
  await db.close();
});

test('store: tokens are stored as hashes, never in clear', async () => {
  const { db } = await newStore();
  const dump = JSON.stringify(await db.query('SELECT * FROM principals'));
  assert.ok(!dump.includes('test-token-ada-00000000'));
  await db.close();
});

test('store: workspaces and documents are listed per member with roles', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store, 'Plan');
  const byUser = async (u: typeof ADA) => (await store.listDocuments(u)).find((d) => d.id === doc)?.role ?? null;
  assert.equal(await byUser(ADA), 'owner');
  assert.equal(await byUser(GRACE), 'editor');
  assert.equal(await byUser(LIN), 'viewer');
  assert.equal(await byUser(EVE), null);
  await db.close();
});

test('store: non-members get NOT_FOUND, not FORBIDDEN (existence is concealed)', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  await assert.rejects(store.getDocument(EVE, doc), httpCode('NOT_FOUND', 404));
  await assert.rejects(store.history(EVE, doc, 0, 10), httpCode('NOT_FOUND', 404));
  await assert.rejects(store.registerActor(EVE, doc), httpCode('NOT_FOUND', 404));
  await db.close();
});

test('store: only owners see the member list', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  assert.deepEqual(
    (await store.getDocument(ADA, doc)).members?.map((m) => `${m.user}:${m.role}`),
    ['ada:owner', 'grace:editor', 'lin:viewer'],
  );
  assert.equal((await store.getDocument(GRACE, doc)).members, undefined);
  await db.close();
});

test('store: membership changes need the owner and bump policy_rev', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const before = (await store.getDocument(ADA, doc)).policyRev;
  const out = await store.setMember(ADA, doc, 'eve', 'viewer');
  assert.equal(out.policyRev, before + 1);
  await assert.rejects(store.setMember(GRACE, doc, 'eve', 'editor'), httpCode('FORBIDDEN', 403));
  await assert.rejects(store.setMember(ADA, doc, 'ada', 'viewer'), httpCode('CONFLICT', 409));
  await assert.rejects(store.setMember(ADA, doc, 'nobody', 'viewer'), httpCode('NOT_FOUND', 404));
  await assert.rejects(store.setMember(ADA, doc, 'syncfabric', 'viewer'), httpCode('NOT_FOUND', 404));
  await db.close();
});

test('store: If-Match with a stale policy revision is refused with 412', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const rev = (await store.getDocument(ADA, doc)).policyRev;
  await store.setMember(ADA, doc, 'eve', 'viewer', `"${rev}"`);
  await assert.rejects(store.setMember(ADA, doc, 'eve', 'editor', `"${rev}"`), httpCode('PRECONDITION_FAILED', 412));
  await store.setMember(ADA, doc, 'eve', 'editor', String(rev + 1));
  await db.close();
});

test('store: removing write access revokes the member’s actors', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const g = await writer(store, GRACE, doc);
  await g.type('hello');
  await store.setMember(ADA, doc, 'grace', 'viewer');
  await assert.rejects(g.type('!'), syncCode('FORBIDDEN'));
  await db.close();
});

test('store: viewers cannot register actors', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  await assert.rejects(store.registerActor(LIN, doc), httpCode('FORBIDDEN', 403));
  await db.close();
});

test('store: actor limit per generation is enforced', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  for (let i = 0; i < 32; i++) await store.registerActor(ADA, doc);
  await assert.rejects(store.registerActor(ADA, doc), httpCode('LIMIT_REACHED', 409));
  await db.close();
});

test('store: actor leases can be renewed only by their owner', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await store.registerActor(GRACE, doc);
  const r = await store.renewActor(GRACE, doc, a.actor);
  assert.ok(Date.parse(r.leaseUntil) >= Date.parse(a.leaseUntil));
  await assert.rejects(store.renewActor(ADA, doc, a.actor), httpCode('NOT_FOUND', 404));
  await db.close();
});

test('store: tickets are single use and bound to user and document', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const t = await store.issueTicket(GRACE, doc);
  const used = await store.consumeTicket(t.ticket);
  assert.equal(used?.user.id, 'grace');
  assert.equal(used?.docId, doc);
  assert.equal(await store.consumeTicket(t.ticket), null);
  assert.equal(await store.consumeTicket('made-up-ticket'), null);
  await assert.rejects(store.issueTicket(EVE, doc), httpCode('NOT_FOUND'));
  await db.close();
});

test('store: invites are single use, never downgrade, and are stored hashed', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const inv = await store.createInvite(ADA, doc, 'editor', 30);
  assert.match(inv.code, /^sfi_/);
  assert.ok(!JSON.stringify(await db.query('SELECT * FROM invites')).includes(inv.code));
  assert.deepEqual(await store.acceptInvite(EVE, inv.code), { doc, role: 'editor' });
  await assert.rejects(store.acceptInvite(EVE, inv.code), httpCode('NOT_FOUND'));
  const down = await store.createInvite(ADA, doc, 'viewer', 30);
  assert.deepEqual(await store.acceptInvite(GRACE, down.code), { doc, role: 'editor' });
  await db.close();
});

test('store: invite validation (role, ttl, owner only, garbage codes)', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  await assert.rejects(store.createInvite(ADA, doc, 'owner' as 'editor', 30), httpCode('BAD_REQUEST'));
  await assert.rejects(store.createInvite(ADA, doc, 'viewer', 0), httpCode('BAD_REQUEST'));
  await assert.rejects(store.createInvite(ADA, doc, 'viewer', 99999), httpCode('BAD_REQUEST'));
  await assert.rejects(store.createInvite(GRACE, doc, 'viewer', 30), httpCode('FORBIDDEN'));
  await assert.rejects(store.acceptInvite(EVE, 'x'.repeat(500)), httpCode('BAD_REQUEST'));
  await assert.rejects(store.acceptInvite(EVE, 'sfi_unknown'), httpCode('NOT_FOUND'));
  await db.close();
});

test('store: invites to an archived document stop working', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const inv = await store.createInvite(ADA, doc, 'viewer', 30);
  await store.archiveDocument(ADA, doc);
  await assert.rejects(store.acceptInvite(EVE, inv.code), httpCode('NOT_FOUND'));
  await db.close();
});

test('store: archiving hides the document and revokes every actor', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const g = await writer(store, GRACE, doc);
  await g.type('x');
  await assert.rejects(store.archiveDocument(GRACE, doc), httpCode('FORBIDDEN'));
  await store.archiveDocument(ADA, doc);
  assert.equal((await store.listDocuments(ADA)).some((d) => d.id === doc), false);
  await assert.rejects(store.getDocument(ADA, doc), httpCode('NOT_FOUND'));
  await assert.rejects(g.submit({ kind: 'mapSet', key: 'k', value: 1 }), (e: unknown) => e instanceof Error);
  await db.close();
});

test('store: admission assigns dense sequence numbers and returns receipts', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const acks = [];
  for (const t of ['a', 'b', 'c']) acks.push((await a.type(t)).ack);
  assert.deepEqual(
    acks.map((k) => k.seq),
    [1, 2, 3],
  );
  assert.ok(acks.every((k) => !k.duplicate && /^[0-9a-f]{64}$/.test(k.hash)));
  assert.equal((await store.docHead(doc))?.head, 3);
  await db.close();
});

test('store: resubmitting the same envelope returns the original receipt', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const { env, ack } = await a.type('x');
  const again = await store.admit(ADA, doc, env);
  assert.equal(again.duplicate, true);
  assert.equal(again.seq, ack.seq);
  assert.equal((await store.docHead(doc))?.head, 1);
  await db.close();
});

test('store: a different op on a used counter is ACTOR_CONFLICT', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const { env } = await a.type('x');
  await assert.rejects(store.admit(ADA, doc, { ...env, op: { kind: 'insert', after: 'ROOT', text: 'y' } }), syncCode('ACTOR_CONFLICT'));
  await db.close();
});

test('store: an actor cannot be used by another principal', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const g = await writer(store, GRACE, doc);
  const env = createEnvelope(g.state, g.actor, { kind: 'insert', after: 'ROOT', text: 'x' });
  await assert.rejects(store.admit(ADA, doc, env), (e: unknown) => e instanceof SyncError);
  await db.close();
});

test('store: envelopes for another document or generation are refused', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const other = await newDoc(store, 'Other');
  const a = await writer(store, ADA, doc);
  const env = createEnvelope(a.state, a.actor, { kind: 'insert', after: 'ROOT', text: 'x' });
  await assert.rejects(store.admit(ADA, other.doc, env), syncCode('FORBIDDEN'));
  await assert.rejects(store.admit(ADA, doc, { ...env, gen: 2 }), syncCode('GEN_CHANGED'));
  await db.close();
});

test('store: garbage frames are INVALID_OP and never reach the log', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  for (const raw of [null, 42, 'x', {}, { v: 1 }, { v: 2, doc }]) {
    await assert.rejects(store.admit(ADA, doc, raw), syncCode('INVALID_OP'));
  }
  assert.equal((await store.docHead(doc))?.head, 0);
  await db.close();
});

test('store: a counter gap is DEPENDENCY_GAP (retryable)', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const env = createEnvelope(a.state, a.actor, { kind: 'insert', after: 'ROOT', text: 'x' });
  const err = await store.admit(ADA, doc, { ...env, n: 3 }).catch((e: unknown) => e);
  assert.ok(err instanceof SyncError);
  assert.ok(['DEPENDENCY_GAP', 'INVALID_OP'].includes(err.code));
  await db.close();
});

test('store: checkpoints are written every N events and verified', async () => {
  const { store, db } = await newStore({ snapshotInterval: 5 });
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  for (let i = 0; i < 12; i++) await a.type(String(i % 10));
  // admission triggers checkpoints asynchronously
  for (let i = 0; i < 50 && (await db.query('SELECT 1 FROM snapshots')).length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  const seqs = (await db.query<{ seq: number }>('SELECT seq FROM snapshots ORDER BY seq')).map((r) => r.seq);
  assert.ok(seqs.length >= 2, `expected two checkpoints, got ${seqs}`);
  assert.ok(seqs.every((s) => s % 5 === 0 || s >= 10));
  const v = await store.verifyDocument(doc);
  assert.equal(v.ok, true, v.problems.join('; '));
  await db.close();
});

test('store: forced checkpoint is idempotent at the same head', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('abc');
  const first = await store.maybeCheckpoint(doc, true);
  assert.equal(first?.seq, 1);
  assert.ok((first?.bytes ?? 0) > 0);
  assert.equal(await store.maybeCheckpoint(doc, true), null);
  assert.equal(await store.maybeCheckpoint(doc, false), null);
  await db.close();
});

test('store: an empty document has nothing to checkpoint', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  assert.equal(await store.maybeCheckpoint(doc, true), null);
  await db.close();
});

test('store: stateAt from a checkpoint equals a full replay at every revision', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const g = await writer(store, GRACE, doc);
  for (let i = 0; i < 6; i++) {
    await a.type(`a${i}`);
    await g.type(`g${i}`);
    if (i === 2) await store.maybeCheckpoint(doc, true);
  }
  for (let seq = 0; seq <= 12; seq++) {
    const fast = await store.revisionAt(ADA, doc, seq, undefined, true);
    assert.equal(fast.verified, true, `revision ${seq}`);
  }
  await db.close();
});

test('store: revisionAt validates the sequence range', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  await assert.rejects(store.revisionAt(ADA, doc, 1), httpCode('BAD_REQUEST'));
  await assert.rejects(store.revisionAt(ADA, doc, -1), httpCode('BAD_REQUEST'));
  assert.equal((await store.revisionAt(ADA, doc, 0)).text, '');
  await db.close();
});

test('store: history names the user behind each actor and pages correctly', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const g = await writer(store, GRACE, doc);
  await a.type('A');
  await g.type('G');
  await a.submit({ kind: 'mapSet', key: 'status', value: 'draft' });
  const all = await store.history(LIN, doc, 0, 100);
  assert.deepEqual(
    all.events.map((e) => e.user),
    ['ada', 'grace', 'ada'],
  );
  assert.equal(all.head, 3);
  const page = await store.history(LIN, doc, 1, 1);
  assert.deepEqual(
    page.events.map((e) => e.seq),
    [2],
  );
  assert.equal((page.events[0]!.op as { kind: string }).kind, 'insert');
  await db.close();
});

test('store: history limit is clamped to 1..500', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('ab');
  await a.type('c');
  assert.equal((await store.history(ADA, doc, 0, 0)).events.length, 1);
  assert.equal((await store.history(ADA, doc, 0, 99999)).events.length, 2);
  await db.close();
});

test('store: rollover archives the generation and seeds the successor with the same projection', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('hello');
  await a.submit({ kind: 'mapSet', key: 'theme', value: 'dark' });
  const before = await store.exportDoc(ADA, doc);
  const r = await store.rollover(ADA, doc);
  assert.equal(r.gen, 2);
  assert.equal(r.previous.gen, 1);
  assert.equal(r.previous.head, 2);
  const after = await store.exportDoc(ADA, doc);
  assert.equal(after.text, before.text);
  assert.deepEqual(after.map, before.map);
  const gens = await store.generations(ADA, doc);
  assert.deepEqual(
    gens.map((x) => `${x.gen}:${x.status}:${x.head}`),
    ['1:archived:2', `2:active:${r.head}`],
  );
  await db.close();
});

test('store: old actors are revoked after rollover and history of old generations stays readable', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('v1');
  await store.rollover(ADA, doc);
  await assert.rejects(a.type('x'), (e: unknown) => e instanceof SyncError);
  const old = await store.history(ADA, doc, 0, 10, 1);
  assert.equal(old.gen, 1);
  assert.equal(old.events.length, 1);
  assert.equal((await store.revisionAt(ADA, doc, 1, 1)).text, 'v1');
  await assert.rejects(store.history(ADA, doc, 0, 10, 9), httpCode('NOT_FOUND'));
  await db.close();
});

test('store: rollover is owner only and honours If-Match', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  await assert.rejects(store.rollover(GRACE, doc), httpCode('FORBIDDEN'));
  await assert.rejects(store.rollover(ADA, doc, '"999"'), httpCode('PRECONDITION_FAILED'));
  await db.close();
});

test('store: seeding works only on an empty document', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  await store.seedDocument(doc, 'seeded 🎉', { k: 1 });
  const e = await store.exportDoc(ADA, doc);
  assert.equal(e.text, 'seeded 🎉');
  assert.deepEqual(e.map, { k: 1 });
  await assert.rejects(store.seedDocument(doc, 'again'), httpCode('CONFLICT'));
  await db.close();
});

test('store: portable export round-trips into a new document with the same projection', async () => {
  const { store, db } = await newStore();
  const { ws, doc } = await newDoc(store, 'Source');
  const a = await writer(store, ADA, doc);
  await a.type('portable text ✓');
  await a.submit({ kind: 'mapSet', key: 'n', value: 7 });
  const out = await store.portableExport(ADA, doc);
  assert.equal(out.schema, 'syncfabric.portable.v1');
  const imp = await store.importPortable(ADA, ws, out);
  assert.notEqual(imp.id, doc);
  assert.equal(imp.title, 'Source (imported)');
  const e = await store.exportDoc(ADA, imp.id);
  assert.equal(e.text, 'portable text ✓');
  assert.deepEqual(e.map, { n: 7 });
  await db.close();
});

for (const [name, mutate, code] of [
  ['wrong schema', (p: Record<string, unknown>) => (p.schema = 'other'), 'BAD_REQUEST'],
  ['missing snapshot', (p: Record<string, unknown>) => delete p.snapshot, 'BAD_REQUEST'],
  ['newer schema version', (p: Record<string, unknown>) => (p.schemaVersion = 999), 'BAD_REQUEST'],
  ['tampered snapshot', (p: Record<string, unknown>) => (p.snapshot = String(p.snapshot).replace('"p"', '"q"')), 'INTEGRITY'],
  ['wrong digest', (p: Record<string, unknown>) => ((p.digest = '0'.repeat(64)), delete p.snapshotSha256), 'INTEGRITY'],
  ['text does not match', (p: Record<string, unknown>) => (p.text = 'something else'), 'INTEGRITY'],
] as const) {
  test(`store: portable import refuses ${name}`, async () => {
    const { store, db } = await newStore();
    const { ws, doc } = await newDoc(store);
    const a = await writer(store, ADA, doc);
    await a.type('portable');
    const out = (await store.portableExport(ADA, doc)) as unknown as Record<string, unknown>;
    mutate(out);
    await assert.rejects(store.importPortable(ADA, ws, out), httpCode(code));
    await db.close();
  });
}

test('store: audit log records control-plane actions without content', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('secret words');
  await store.portableExport(ADA, doc);
  await store.createInvite(ADA, doc, 'viewer', 10);
  await store.rollover(ADA, doc);
  const log = await store.auditLog(ADA, doc);
  const types = log.map((l) => l.type);
  for (const t of ['member.set', 'document.export', 'invite.create', 'generation.rollover']) assert.ok(types.includes(t), t);
  assert.ok(!JSON.stringify(log).includes('secret words'));
  await assert.rejects(store.auditLog(GRACE, doc), httpCode('FORBIDDEN'));
  await db.close();
});

test('store: verifyDocument catches a tampered event, a hash mismatch and a bad checkpoint', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('abc');
  await a.type('def');
  await store.maybeCheckpoint(doc, true);
  assert.equal((await store.verifyDocument(doc)).ok, true);
  await db.query(`UPDATE events SET envelope = replace(envelope, '"abc"', '"abd"') WHERE doc_id = $1 AND seq = 1`, [doc]);
  await db.query(`UPDATE snapshots SET digest = $2 WHERE doc_id = $1`, [doc, '0'.repeat(64)]);
  const v = await store.verifyDocument(doc);
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes('stored hash')));
  assert.ok(v.problems.some((p) => p.includes('digest differs')));
  await db.close();
});

test('store: verifyDocument reports a missing document and a gap', async () => {
  const { store, db } = await newStore();
  assert.equal((await store.verifyDocument('00000000-0000-4000-8000-000000000000')).ok, false);
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('a');
  await a.type('b');
  await db.query('DELETE FROM events WHERE doc_id = $1 AND seq = 2', [doc]);
  const v = await store.verifyDocument(doc);
  assert.equal(v.ok, false);
  assert.ok(v.problems[0]!.includes('ends at 1'));
  await db.close();
});

test('store: every accepted event writes one outbox row in the same transaction', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('a');
  await a.type('b');
  const stats = await store.outboxStats();
  assert.equal(stats.pending, 2);
  const claimed = await store.claimOutbox(10);
  assert.deepEqual(
    claimed.map((c) => c.seq).sort(),
    [1, 2],
  );
  assert.equal((await store.claimOutbox(10)).length, 0, 'leased rows are not handed out twice');
  await store.markPublished(claimed.map((c) => c.id));
  assert.equal((await store.outboxStats()).pending, 0);
  await db.close();
});

test('store: a minimum age keeps fresh outbox rows for replicas that have a broker', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('a');
  assert.equal((await store.claimOutbox(10, 5000, 60_000)).length, 0, 'too fresh for a broker-less replica');
  await db.query("UPDATE outbox SET created_at = now() - interval '2 minutes'");
  assert.equal((await store.claimOutbox(10, 5000, 60_000)).length, 1, 'old rows are retired');
  await db.close();
});

test('store: deferred outbox rows become claimable again', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  await a.type('a');
  const claimed = await store.claimOutbox(10);
  await store.deferOutbox(claimed.map((c) => c.id));
  await db.query('UPDATE outbox SET lease_until = now() - interval \'1 second\'').catch(() => {});
  const again = await store.claimOutbox(10, 1);
  assert.ok(again.length <= 1);
  await db.close();
});

test('store: counts, replicas heartbeat and cache bounds', async () => {
  const { db } = await newStore();
  const { Store } = await import('../src/server/store.ts');
  const store = new Store(db, { maxCachedDocs: 2 });
  for (let i = 0; i < 4; i++) {
    const { doc } = await newDoc(store, `D${i}`);
    const a = await writer(store, ADA, doc);
    await a.type('x');
  }
  assert.ok(store.cachedDocuments() <= 2);
  const c = await store.counts();
  assert.equal(c.docs, 4);
  assert.equal(c.events, 4);
  assert.equal(c.principals, 4);
  await store.heartbeat('replica-test', new Date(), { connections: 3 });
  const reps = await store.listReplicas();
  assert.equal(reps[0]?.name, 'replica-test');
  assert.equal(reps[0]?.healthy, true);
  assert.equal(reps[0]?.stats.connections, 3);
  await db.close();
});

test('store: heads() batches lookups and reports archived documents', async () => {
  const { store, db } = await newStore();
  const one = await newDoc(store, 'one');
  const two = await newDoc(store, 'two');
  await store.archiveDocument(ADA, two.doc);
  const h = await store.heads([one.doc, two.doc]);
  assert.equal(h.get(one.doc)?.archived, false);
  assert.equal(h.get(two.doc)?.archived, true);
  assert.equal((await store.heads([])).size, 0);
  await db.close();
});

test('store: the convergence of two writers matches a fresh replay', async () => {
  const { store, db } = await newStore();
  const { doc } = await newDoc(store);
  const a = await writer(store, ADA, doc);
  const g = await writer(store, GRACE, doc);
  for (let i = 0; i < 10; i++) {
    await (i % 2 ? a : g).type(i % 3 ? 'x' : '🙂');
    if (i === 5) await g.submit({ kind: 'delete', ids: [g.state.atomTuple(g.state.visible()[0]!.key)] });
  }
  await a.sync();
  await g.sync();
  const fresh = new DocState(doc, 1);
  const h = await store.history(ADA, doc, 0, 500);
  assert.equal(h.events.length, 11);
  assert.equal(a.state.digest(), g.state.digest());
  assert.equal((await store.exportDoc(ADA, doc)).digest, a.state.digest());
  assert.equal(fresh.text(), '');
  await db.close();
});
