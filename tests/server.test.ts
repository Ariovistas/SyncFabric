import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { api, MemoryJournal } from '../src/sdk/index.ts';
import { FileJournal } from '../src/sdk/node.ts';
import { SUBPROTOCOL } from '../src/protocol/messages.ts';
import { WebSocket as NodeWebSocket } from 'ws';
import { createEnvelope, DocState } from '../src/core/index.ts';
import { setup, createDoc, client, until, online, TOKENS } from './helpers.ts';

test('first slice: two clients edit, get durable receipts, and a restart keeps accepted text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-test-'));
  let server = await setup({ dataDir: dir });
  const doc = await createDoc(server);
  const a = await client(server, 'ada', doc);
  const g = await client(server, 'grace', doc);
  await online(a, g);
  await a.text.insertAt(0, 'hello');
  await g.map.set('theme', 'dark');
  await Promise.all([a.flush(), g.flush()]);
  await until(() => a.status().head === 2 && g.status().head === 2, 'both at head 2');
  assert.equal(g.text.value(), 'hello');
  assert.equal(a.map.get('theme'), 'dark');
  assert.equal(a.committedDigest(), g.committedDigest());

  const hist = await api(server.url, TOKENS.ada).history(doc);
  assert.equal(hist.events.length, 2);

  await Promise.all([a.close(), g.close()]);
  await server.close();
  server = await setup({ dataDir: dir });
  const fresh = await client(server, 'grace', doc);
  await online(fresh);
  assert.equal(fresh.text.value(), 'hello');
  assert.equal(fresh.map.get('theme'), 'dark');
  await fresh.close();
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('offline edits on both sides converge after reconnect, nothing acknowledged is lost', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const a = await client(server, 'ada', doc);
  const g = await client(server, 'grace', doc);
  await online(a, g);
  await a.text.insertAt(0, 'AB');
  await a.flush();
  await until(() => g.text.value() === 'AB');

  g.setOnline(false);
  await until(() => g.status().state === 'OFFLINE_EDITABLE');
  await a.text.insertAt(1, 'x'); // AxB
  await a.map.set('k', 'from-ada');
  await g.text.insertAt(1, 'y'); // AyB (offline)
  await g.text.deleteRange(0, 1); // delete A
  await g.map.set('k', 'from-grace');
  assert.equal(g.status().queued, 3);
  await a.flush();

  g.setOnline(true);
  await g.flush();
  await until(() => a.status().head === g.status().head && a.status().head === 6, 'same head');
  assert.equal(a.text.value(), g.text.value());
  assert.deepEqual(a.map.entries(), g.map.entries());
  assert.equal(a.committedDigest(), g.committedDigest());
  assert.ok(a.text.value().includes('x') && a.text.value().includes('y') && !a.text.value().includes('A'));
  await Promise.all([a.close(), g.close()]);
  await server.close();
});

test('the local file journal survives a client restart while offline', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sf-j-')), 'grace.json');
  let g = await client(server, 'grace', doc, new FileJournal(file));
  await online(g);
  g.setOnline(false);
  await until(() => g.status().state === 'OFFLINE_EDITABLE');
  await g.text.insertAt(0, 'written offline');
  await g.close(); // "app quits" with a queued edit
  g = await client(server, 'grace', doc, new FileJournal(file));
  assert.equal(g.text.value(), 'written offline'); // visible immediately from the journal
  await g.flush();
  const exp = await api(server.url, TOKENS.ada).exportDoc(doc);
  assert.equal(exp.text, 'written offline');
  await g.close();
  await server.close();
});

test('duplicate submit returns the original receipt; a different op on the same counter is ACTOR_CONFLICT', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const ada = api(server.url, TOKENS.ada);
  const { actor } = await ada.registerActor(doc);
  const env = createEnvelope(new DocState(doc, 1), actor, { kind: 'insert', after: 'ROOT', text: 'hi' });
  const forged = { ...env, op: { kind: 'insert', after: 'ROOT', text: 'ho' } };

  const ws = new WebSocket(server.wsUrl, SUBPROTOCOL);
  const msgs: any[] = [];
  ws.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'HELLO', ticket: (await ada.ticket(doc)).ticket, gen: 1, cursor: 0 }));
  await until(() => msgs.some((m) => m.type === 'READY'));
  ws.send(JSON.stringify({ type: 'SUBMIT', env }));
  ws.send(JSON.stringify({ type: 'SUBMIT', env }));
  ws.send(JSON.stringify({ type: 'SUBMIT', env: forged }));
  await until(() => msgs.filter((m) => m.type === 'ACK' || m.type === 'NACK').length === 3);
  const replies = msgs.filter((m) => m.type === 'ACK' || m.type === 'NACK');
  assert.equal(replies[0].seq, 1);
  assert.equal(replies[1].type, 'ACK');
  assert.equal(replies[1].seq, 1);
  assert.equal(replies[2].type, 'NACK');
  assert.equal(replies[2].code, 'ACTOR_CONFLICT');
  assert.equal((await ada.getDocument(doc)).head, 1);
  ws.close();
  await server.close();
});

test('admission rejects forged clocks and edits for another document', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const other = await createDoc(server);
  const ada = api(server.url, TOKENS.ada);
  const { actor } = await ada.registerActor(doc);
  const ws = new WebSocket(server.wsUrl, SUBPROTOCOL);
  const msgs: any[] = [];
  ws.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'HELLO', ticket: (await ada.ticket(doc)).ticket, gen: 1, cursor: 0 }));
  await until(() => msgs.some((m) => m.type === 'READY'));
  const env = createEnvelope(new DocState(doc, 1), actor, { kind: 'mapSet', key: 'k', value: 1 });
  ws.send(JSON.stringify({ type: 'SUBMIT', env: { ...env, clock: 50 } }));
  await until(() => msgs.some((m) => m.type === 'NACK'));
  assert.equal(msgs.find((m) => m.type === 'NACK').code, 'INVALID_OP');
  ws.send(JSON.stringify({ type: 'SUBMIT', env: { ...env, doc: other } }));
  await until(() => msgs.filter((m) => m.type === 'NACK').length === 2);
  assert.equal(msgs.filter((m) => m.type === 'NACK')[1].code, 'FORBIDDEN');
  ws.close();
  await server.close();
});

test('tickets are single use; frames with duplicate keys are refused', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const { ticket } = await api(server.url, TOKENS.ada).ticket(doc);
  const hello = async (text: string) => {
    const ws = new WebSocket(server.wsUrl, SUBPROTOCOL);
    const msgs: any[] = [];
    ws.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
    const closed = new Promise((r) => (ws.onclose = r));
    await new Promise((r) => (ws.onopen = r));
    ws.send(text);
    await until(() => msgs.length > 0);
    return { msgs, ws, closed };
  };
  const first = await hello(JSON.stringify({ type: 'HELLO', ticket, gen: 1, cursor: 0 }));
  await until(() => first.msgs.some((m) => m.type === 'READY'), 'READY');
  first.ws.close();
  const second = await hello(JSON.stringify({ type: 'HELLO', ticket, gen: 1, cursor: 0 }));
  assert.equal(second.msgs[0].code, 'AUTH_REQUIRED');
  await second.closed;
  const dup = await hello(`{"type":"HELLO","ticket":"x","ticket":"y","gen":1,"cursor":0}`);
  assert.equal(dup.msgs[0].code, 'INVALID_OP');
  await server.close();
});

test('wrong subprotocol and foreign origins are refused at upgrade', async () => {
  const server = await setup();
  const noProto = new WebSocket(server.wsUrl);
  const code = await new Promise<number>((r) => (noProto.onclose = (e) => r(e.code)));
  assert.notEqual(code, 1000);
  const foreign = new NodeWebSocket(server.wsUrl, SUBPROTOCOL, { origin: 'https://evil.example' });
  foreign.on('error', () => {});
  const status = await new Promise<number>((r) =>
    foreign.on('unexpected-response', (req, res) => {
      r(res.statusCode ?? 0);
      req.destroy();
    }),
  );
  assert.equal(status, 403);
  await server.close();
});

test('permissions: viewers read only, non-members see 404, revoked editors keep their draft', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const lin = await client(server, 'lin', doc);
  await online(lin);
  await assert.rejects(lin.text.insertAt(0, 'nope'), (e: any) => e.code === 'FORBIDDEN');

  const ws2 = await api(server.url, TOKENS.grace).createWorkspace('Grace private');
  const privateDoc = await api(server.url, TOKENS.grace).createDocument(ws2.id, 'mine');
  await assert.rejects(api(server.url, TOKENS.ada).getDocument(privateDoc.id), (e: any) => e.status === 404);

  const g = await client(server, 'grace', doc, new MemoryJournal());
  await online(g);
  g.setOnline(false);
  await until(() => g.status().state === 'OFFLINE_EDITABLE');
  await g.text.insertAt(0, 'draft');
  await api(server.url, TOKENS.ada).setMember(doc, 'grace', 'none');
  g.setOnline(true);
  await until(() => g.status().state === 'RECOVERY_REQUIRED', 'recovery');
  const draft = g.exportPending();
  assert.equal(draft.pending.length, 1);
  assert.equal(draft.draftText, 'draft');
  assert.equal((await api(server.url, TOKENS.ada).exportDoc(doc)).text, '');
  await Promise.all([lin.close(), g.close()]);
  await server.close();
});

test('an open socket is closed when access is revoked', async () => {
  const server = await setup();
  const doc = await createDoc(server);
  const g = await client(server, 'grace', doc);
  await online(g);
  await api(server.url, TOKENS.ada).setMember(doc, 'grace', 'none');
  await until(() => g.status().state === 'RECOVERY_REQUIRED', 'socket revoked');
  assert.equal(g.status().error?.code, 'FORBIDDEN');
  await g.close();
  await server.close();
});

test('HTTP control plane returns stable problem bodies', async () => {
  const server = await setup();
  const r1 = await fetch(`${server.url}/v1/workspaces`);
  assert.equal(r1.status, 401);
  const body = await r1.json();
  assert.equal(body.code, 'AUTH_REQUIRED');
  assert.ok(body.requestId);
  const r2 = await fetch(`${server.url}/v1/workspaces`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKENS.ada}`, 'content-type': 'application/json' },
    body: '{"name": ""}',
  });
  assert.equal(r2.status, 400);
  const ready = await (await fetch(`${server.url}/readyz`)).json();
  assert.equal(ready.status, 'ready');
  await server.close();
});
