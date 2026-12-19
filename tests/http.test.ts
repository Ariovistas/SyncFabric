// HTTP control plane: auth, problem bodies, ETag/If-Match, invites, history, exports, operator routes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, type RunningServer } from '../src/server/app.ts';
import { api, ApiError } from '../src/sdk/index.ts';

const T = {
  ada: 'test-token-ada-http-0000',
  grace: 'test-token-grace-http-00',
  lin: 'test-token-lin-http-0000',
  eve: 'test-token-eve-http-0000',
};
let s: RunningServer;
const as = (u: keyof typeof T) => api(s.url, T[u]);
const raw = (path: string, init: RequestInit & { token?: string } = {}) =>
  fetch(s.url + path, { ...init, headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), 'content-type': 'application/json', ...(init.headers ?? {}) } });

before(async () => {
  s = await startServer({
    port: 0,
    pollMs: 100,
    heartbeatMs: 200,
    users: [
      { id: 'ada', name: 'Ada', token: T.ada, operator: true },
      { id: 'grace', name: 'Grace', token: T.grace },
      { id: 'lin', name: 'Lin', token: T.lin },
      { id: 'eve', name: 'Eve', token: T.eve },
    ],
  });
});
after(() => s.close());

async function doc(title = 'Doc') {
  const ws = await as('ada').createWorkspace('W');
  const d = await as('ada').createDocument(ws.id, title);
  await as('ada').setMember(d.id, 'grace', 'editor');
  await as('ada').setMember(d.id, 'lin', 'viewer');
  return { ws: ws.id, id: d.id };
}
const code = (c: string, status?: number) => (e: unknown) => e instanceof ApiError && e.code === c && (status === undefined || e.status === status);

test('http: healthz and readyz report the replica and schema', async () => {
  const h = await (await raw('/healthz')).json();
  assert.equal(h.status, 'ok');
  const r = await raw('/readyz');
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.status, 'ready');
  assert.equal(body.schema, 2);
  assert.equal(body.db, 'pglite');
});

test('http: every response carries a request id, a traceparent and safe headers', async () => {
  const r = await raw('/healthz');
  assert.match(r.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
  assert.match(r.headers.get('traceparent') ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal(r.headers.get('x-syncfabric-replica'), s.replica);
});

test('http: an incoming W3C traceparent keeps its trace id', async () => {
  const trace = '4bf92f3577b34da6a3ce929d0e0e4736';
  const r = await raw('/healthz', { headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01` } });
  assert.ok(r.headers.get('traceparent')?.startsWith(`00-${trace}-`));
});

test('http: missing or wrong tokens get 401 with a problem body', async () => {
  for (const token of [undefined, 'wrong-token-000000000000']) {
    const r = await raw('/v1/me', { token });
    assert.equal(r.status, 401);
    const b = await r.json();
    assert.equal(b.code, 'AUTH_REQUIRED');
    assert.equal(b.retryable, false);
    assert.ok(b.requestId && b.traceId);
  }
});

test('http: /v1/me and /v1/users', async () => {
  assert.deepEqual(await as('ada').me(), { id: 'ada', name: 'Ada', operator: true });
  const users = (await as('grace').users()).items.map((u) => u.id);
  assert.deepEqual(users, ['ada', 'eve', 'grace', 'lin']);
  assert.ok(!users.includes('syncfabric'));
});

test('http: unknown routes are 404 problems, malformed JSON is 400', async () => {
  const r = await raw('/v1/nope', { token: T.ada });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).code, 'NOT_FOUND');
  const bad = await raw('/v1/workspaces', { method: 'POST', token: T.ada, body: '{"name":' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'BAD_REQUEST');
});

test('http: oversized JSON bodies are 413', async () => {
  const r = await raw('/v1/workspaces', { method: 'POST', token: T.ada, body: JSON.stringify({ name: 'x'.repeat(300_000) }) });
  assert.equal(r.status, 413);
  assert.equal((await r.json()).code, 'TOO_LARGE');
});

test('http: invalid ids in the path are 400 or 404, never 500', async () => {
  for (const p of ['/v1/docs/not-a-uuid', '/v1/docs/00000000-0000-4000-8000-000000000000']) {
    const r = await raw(p, { token: T.ada });
    assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
  }
});

test('http: document GET carries an ETag that member changes must match', async () => {
  const d = await doc();
  const r = await raw(`/v1/docs/${d.id}`, { token: T.ada });
  const etag = r.headers.get('etag');
  assert.match(etag ?? '', /^"\d+"$/);
  const ok = await raw(`/v1/docs/${d.id}/members/eve`, { method: 'PUT', token: T.ada, headers: { 'if-match': etag! }, body: JSON.stringify({ role: 'viewer' }) });
  assert.equal(ok.status, 200);
  const stale = await raw(`/v1/docs/${d.id}/members/eve`, { method: 'PUT', token: T.ada, headers: { 'if-match': etag! }, body: JSON.stringify({ role: 'editor' }) });
  assert.equal(stale.status, 412);
  assert.equal((await stale.json()).code, 'PRECONDITION_FAILED');
});

test('http: member roles are validated; "none" removes a member', async () => {
  const d = await doc();
  await assert.rejects(as('ada').setMember(d.id, 'eve', 'boss' as 'viewer'), code('BAD_REQUEST', 400));
  await as('ada').setMember(d.id, 'lin', 'none');
  await assert.rejects(as('lin').getDocument(d.id), code('NOT_FOUND', 404));
});

test('http: viewers can read but not register actors or checkpoint', async () => {
  const d = await doc();
  assert.equal((await as('lin').getDocument(d.id)).role, 'viewer');
  await assert.rejects(as('lin').registerActor(d.id), code('FORBIDDEN', 403));
  await assert.rejects(as('grace').checkpoint(d.id), code('FORBIDDEN', 403));
});

test('http: invites can be created by owners and accepted once', async () => {
  const d = await doc();
  const inv = await as('ada').createInvite(d.id, 'viewer', 5);
  assert.match(inv.code, /^sfi_/);
  assert.deepEqual(await as('eve').acceptInvite(inv.code), { doc: d.id, role: 'viewer' });
  await assert.rejects(as('eve').acceptInvite(inv.code), code('NOT_FOUND'));
  await assert.rejects(as('grace').createInvite(d.id, 'editor'), code('FORBIDDEN'));
});

test('http: history and revisions validate query numbers', async () => {
  const d = await doc();
  for (const q of ['after=-1', 'limit=abc', 'gen=x', 'after=1.5']) {
    const r = await raw(`/v1/docs/${d.id}/history?${q}`, { token: T.ada });
    assert.equal(r.status, 400, q);
  }
  assert.equal((await as('ada').history(d.id)).events.length, 0);
  assert.equal((await as('ada').revision(d.id, 0)).text, '');
  await assert.rejects(as('ada').revision(d.id, 5), code('BAD_REQUEST'));
});

test('http: generations, rollover and If-Match on rollover', async () => {
  const d = await doc();
  assert.deepEqual(
    (await as('ada').generations(d.id)).items.map((g) => g.status),
    ['active'],
  );
  await assert.rejects(as('ada').rollover(d.id, 999), code('PRECONDITION_FAILED', 412));
  const rev = (await as('ada').getDocument(d.id)).policyRev;
  const r = await as('ada').rollover(d.id, rev);
  assert.equal(r.gen, 2);
  assert.deepEqual(
    (await as('ada').generations(d.id)).items.map((g) => `${g.gen}:${g.status}`),
    ['1:archived', '2:active'],
  );
});

test('http: portable export downloads as an attachment and imports into a new document', async () => {
  const d = await doc('Exported');
  const r = await raw(`/v1/docs/${d.id}/exports`, { method: 'POST', token: T.grace });
  assert.equal(r.status, 201);
  assert.match(r.headers.get('content-disposition') ?? '', /attachment; filename="syncfabric-/);
  const body = await r.json();
  const imp = await as('ada').importPortable(d.ws, body);
  assert.equal(imp.title, 'Exported (imported)');
  assert.notEqual(imp.id, d.id);
});

test('http: imports refuse tampered payloads with 422', async () => {
  const d = await doc();
  const body = await as('ada').portableExport(d.id);
  await assert.rejects(as('ada').importPortable(d.ws, { ...body, snapshotSha256: '0'.repeat(64) }), code('INTEGRITY', 422));
  await assert.rejects(as('ada').importPortable(d.ws, { schema: 'nope' }), code('BAD_REQUEST', 400));
});

test('http: archiving removes the document from lists', async () => {
  const d = await doc('To archive');
  await as('ada').archiveDocument(d.id);
  assert.equal((await as('ada').listDocuments()).items.some((x) => x.id === d.id), false);
  assert.equal((await as('grace').listDocuments()).items.some((x) => x.id === d.id), false);
});

test('http: audit is owner only', async () => {
  const d = await doc();
  const items = (await as('ada').audit(d.id)).items;
  assert.ok(items.some((i) => i.type === 'member.set'));
  await assert.rejects(as('grace').audit(d.id), code('FORBIDDEN'));
});

test('http: metrics need an operator token and expose Prometheus text', async () => {
  assert.equal((await raw('/metrics')).status, 401);
  assert.equal((await raw('/metrics', { token: T.grace })).status, 403);
  const r = await raw('/metrics', { token: T.ada });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.match(r.headers.get('content-type') ?? '', /text\/plain/);
  for (const m of ['syncfabric_ops_accepted_total', 'syncfabric_admission_seconds', 'syncfabric_sockets_active']) assert.ok(text.includes(m), m);
});

test('http: operator overview and verify are operator only', async () => {
  const d = await doc();
  await assert.rejects(as('grace').overview(), code('FORBIDDEN'));
  const o = (await as('ada').overview()) as { replica: string; counts: { docs: number }; latency: object; hub: object };
  assert.equal(o.replica, s.replica);
  assert.ok(o.counts.docs >= 1);
  const v = await as('ada').verify(d.id);
  assert.equal(v.ok, true);
  await assert.rejects(as('grace').verify(d.id), code('FORBIDDEN'));
});

test('http: the replica heartbeats into the replicas table', async () => {
  await new Promise((r) => setTimeout(r, 300));
  const reps = (await as('ada').overview()) as { replicas: { name: string; healthy: boolean }[] };
  assert.ok(reps.replicas.some((r) => r.name === s.replica && r.healthy));
});

test('http: the demo config route does not exist outside the demo profile', async () => {
  assert.equal((await raw('/demo/config')).status, 404);
});

test('http: tickets are refused while draining (separate server)', async () => {
  const t = await startServer({ port: 0, users: [{ id: 'ada', name: 'Ada', token: T.ada, operator: true }] });
  try {
    const a = api(t.url, T.ada);
    const ws = await a.createWorkspace('W');
    const d = await a.createDocument(ws.id, 'D');
    assert.ok((await a.ticket(d.id)).ticket);
    await t.drain(200);
    await assert.rejects(a.ticket(d.id), code('DRAINING', 503));
    assert.equal((await fetch(`${t.url}/readyz`)).status, 503);
  } finally {
    await t.close();
  }
});
