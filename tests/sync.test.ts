// Protocol-level tests for the WebSocket side of a replica (plan SF-C09, SF-C12, SF-C13, SF-C14).
// These drive raw sockets so every frame the server sends is visible, and every frame is
// checked against docs/protocol.schema.json at the end.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WebSocket as NodeWebSocket } from 'ws';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { startServer, type RunningServer, type ServerOptions } from '../src/server/app.ts';
import { Semaphore } from '../src/server/sync.ts';
import { api } from '../src/sdk/index.ts';
import { createEnvelope, DocState, sha256Hex } from '../src/core/index.ts';
import { CLOSE, SUBPROTOCOL } from '../src/protocol/messages.ts';
import { createDoc, client, online, until, TOKENS, type User } from './helpers.ts';

const sentFrames: unknown[] = [];
const receivedFrames: unknown[] = [];

async function boot(extra: Partial<ServerOptions> = {}) {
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

interface Raw {
  ws: NodeWebSocket;
  msgs: Record<string, any>[];
  closed: Promise<{ code: number; reason: string }>;
  send(msg: object): void;
  wait(type: string, count?: number): Promise<Record<string, any>>;
}

async function open(server: RunningServer, protocol: string | undefined = SUBPROTOCOL): Promise<Raw> {
  const ws = protocol ? new NodeWebSocket(server.wsUrl, protocol) : new NodeWebSocket(server.wsUrl);
  const msgs: Record<string, any>[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    msgs.push(m);
    receivedFrames.push(m);
  });
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: String(reason) })));
  ws.on('error', () => {});
  await new Promise<void>((r, j) => {
    ws.once('open', () => r());
    ws.once('error', j);
  });
  return {
    ws,
    msgs,
    closed,
    send(msg) {
      sentFrames.push(msg);
      ws.send(JSON.stringify(msg));
    },
    async wait(type, count = 1) {
      await until(() => msgs.filter((m) => m.type === type).length >= count, `${count} x ${type}`);
      return msgs.filter((m) => m.type === type)[count - 1]!;
    },
  };
}

async function join(server: RunningServer, user: User, doc: string, hello: object = {}): Promise<Raw> {
  const raw = await open(server);
  const { ticket } = await api(server.url, TOKENS[user]).ticket(doc);
  raw.send({ type: 'HELLO', ticket, gen: 1, cursor: 0, ...hello });
  return raw;
}

const ready = async (server: RunningServer, user: User, doc: string, hello: object = {}) => {
  const raw = await join(server, user, doc, hello);
  await raw.wait('READY');
  return raw;
};

/** Write `n` single-character inserts through the SDK so the server holds real history. */
async function seed(server: RunningServer, doc: string, n: number) {
  const a = await client(server, 'ada', doc);
  await online(a);
  for (let i = 0; i < n; i++) await a.text.insertAt(a.text.value().length, String.fromCharCode(97 + (i % 26)));
  await a.flush();
  await until(() => a.status().head === n, `head ${n}`);
  const text = a.text.value();
  await a.close();
  return text;
}

test('PING is answered with PONG echoing the client timestamp', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const raw = await ready(server, 'ada', doc);
    raw.send({ type: 'PING', t: 1234 });
    assert.equal((await raw.wait('PONG')).t, 1234);
    raw.ws.close();
  } finally {
    await server.close();
  }
});

test('READY reports generation, head, role, session and replica name', async () => {
  const server = await boot({ replicaName: 'replica-test' });
  try {
    const doc = await createDoc(server);
    await seed(server, doc, 3);
    const owner = await ready(server, 'ada', doc);
    const viewer = await ready(server, 'lin', doc);
    const r1 = await owner.wait('READY');
    const r2 = await viewer.wait('READY');
    assert.deepEqual([r1.gen, r1.head, r1.role, r1.replica], [1, 3, 'owner', 'replica-test']);
    assert.equal(r2.role, 'viewer');
    assert.notEqual(r1.session, r2.session);
    owner.ws.close();
    viewer.ws.close();
  } finally {
    await server.close();
  }
});

test('handshake rules: HELLO first, once, within the timeout, on the right subprotocol', async () => {
  const server = await boot({ sync: { helloTimeoutMs: 250 } });
  try {
    const doc = await createDoc(server);

    const silent = await open(server);
    assert.equal((await silent.closed).code, CLOSE.policy);
    assert.equal(silent.msgs[0]?.code, 'AUTH_REQUIRED');

    const early = await open(server);
    early.send({ type: 'PING' });
    assert.equal((await early.closed).code, CLOSE.policy);
    assert.equal(early.msgs[0]?.code, 'AUTH_REQUIRED');

    const twice = await ready(server, 'ada', doc);
    twice.send({ type: 'HELLO', ticket: 'x', gen: 1, cursor: 0 });
    assert.equal((await twice.closed).code, CLOSE.policy);
    assert.equal(twice.msgs.at(-1)?.code, 'INVALID_OP');

    const strange = await ready(server, 'ada', doc);
    strange.send({ type: 'TELEPORT' });
    await strange.closed;
    assert.match(strange.msgs.at(-1)?.message, /unknown message type/);

    const noProto = await open(server, undefined);
    assert.equal((await noProto.closed).code, CLOSE.policy);
  } finally {
    await server.close();
  }
});

test('malformed, binary and oversized frames are refused', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);

    const garbage = await ready(server, 'ada', doc);
    garbage.ws.send('{"type":"PING",');
    await garbage.closed;
    assert.equal(garbage.msgs.at(-1)?.code, 'INVALID_OP');

    const array = await ready(server, 'ada', doc);
    array.ws.send('[1,2,3]');
    await array.closed;
    assert.equal(array.msgs.at(-1)?.message, 'malformed frame');

    const binary = await ready(server, 'ada', doc);
    binary.ws.send(Buffer.from([1, 2, 3]));
    await binary.closed;
    assert.match(binary.msgs.at(-1)?.message, /binary/);

    const huge = await ready(server, 'ada', doc);
    huge.ws.send(JSON.stringify({ type: 'PING', pad: 'x'.repeat(70 * 1024) }));
    assert.equal((await huge.closed).code, CLOSE.tooBig);
    // The replica survives an oversized frame and keeps serving others.
    const after = await ready(server, 'ada', doc);
    after.send({ type: 'PING', t: 2 });
    await after.wait('PONG');
    after.ws.close();
  } finally {
    await server.close();
  }
});

test('bad tickets, foreign documents and future cursors are refused at HELLO', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    await seed(server, doc, 2);

    const forged = await open(server);
    forged.send({ type: 'HELLO', ticket: 'not-a-real-ticket', gen: 1, cursor: 0 });
    assert.equal((await forged.closed).code, CLOSE.policy);
    assert.equal(forged.msgs[0]?.code, 'AUTH_REQUIRED');

    const ahead = await join(server, 'ada', doc, { cursor: 99 });
    await ahead.closed;
    assert.equal(ahead.msgs[0]?.code, 'RESYNC_REQUIRED');

    // A ticket is bound to its document: grace has no ticket for a doc she cannot see.
    const ada = api(server.url, TOKENS.ada);
    const ws = await ada.createWorkspace('Private');
    const secret = await ada.createDocument(ws.id, 'Secret');
    await assert.rejects(api(server.url, TOKENS.grace).ticket(secret.id));
  } finally {
    await server.close();
  }
});

test('a client that is behind gets EVENTS from its cursor, in order, then READY', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const text = await seed(server, doc, 6);
    const raw = await ready(server, 'grace', doc, { cursor: 2 });
    const events = raw.msgs.filter((m) => m.type === 'EVENTS').flatMap((m) => m.events);
    assert.deepEqual(
      events.map((e) => e.seq),
      [3, 4, 5, 6],
    );
    assert.equal(raw.msgs.findIndex((m) => m.type === 'READY') > raw.msgs.findIndex((m) => m.type === 'EVENTS'), true);
    assert.equal(text.length, 6);
    raw.ws.close();
  } finally {
    await server.close();
  }
});

test('a cold client receives the latest verified checkpoint in chunks, then only the tail', async () => {
  const server = await boot({ snapshotInterval: 5 });
  try {
    const doc = await createDoc(server);
    await seed(server, doc, 12);
    const raw = await ready(server, 'grace', doc);
    const begin = raw.msgs.find((m) => m.type === 'SNAPSHOT_BEGIN')!;
    assert.ok(begin, 'snapshot sent');
    assert.equal(begin.seq, 10);
    const chunks = raw.msgs.filter((m) => m.type === 'SNAPSHOT_CHUNK');
    assert.equal(chunks.length, begin.chunks);
    assert.deepEqual(
      chunks.map((c) => c.i),
      [...Array(begin.chunks).keys()],
    );
    const state = chunks.map((c) => c.data).join('');
    assert.equal(sha256Hex(state), begin.sha256);
    assert.equal(Buffer.byteLength(state), begin.bytes);
    assert.equal(raw.msgs.find((m) => m.type === 'SNAPSHOT_END')?.seq, 10);
    const tail = raw.msgs.filter((m) => m.type === 'EVENTS').flatMap((m) => m.events.map((e: { seq: number }) => e.seq));
    assert.deepEqual(tail, [11, 12]);
    assert.equal((await raw.wait('READY')).head, 12);
    raw.ws.close();

    // A client that opts out of snapshots replays the full log instead.
    const full = await ready(server, 'grace', doc, { snapshot: false });
    assert.equal(full.msgs.some((m) => m.type === 'SNAPSHOT_BEGIN'), false);
    assert.equal(full.msgs.filter((m) => m.type === 'EVENTS').flatMap((m) => m.events).length, 12);
    full.ws.close();
  } finally {
    await server.close();
  }
});

test('a client far behind its cursor also gets a snapshot (threshold)', async () => {
  const server = await boot({ snapshotInterval: 4, sync: { snapshotThreshold: 3 } });
  try {
    const doc = await createDoc(server);
    await seed(server, doc, 9);
    const near = await ready(server, 'grace', doc, { cursor: 7 });
    assert.equal(near.msgs.some((m) => m.type === 'SNAPSHOT_BEGIN'), false);
    const far = await ready(server, 'grace', doc, { cursor: 2 });
    assert.equal(far.msgs.find((m) => m.type === 'SNAPSHOT_BEGIN')?.seq, 8);
    assert.equal((await far.wait('READY')).head, 9);
    near.ws.close();
    far.ws.close();
  } finally {
    await server.close();
  }
});

test('live edits fan out to every other socket in the room, receipts go to the writer', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const { actor } = await api(server.url, TOKENS.ada).registerActor(doc);
    const writer = await ready(server, 'ada', doc);
    const watcher = await ready(server, 'grace', doc);
    const state = new DocState(doc, 1);
    const env = createEnvelope(state, actor, { kind: 'insert', after: 'ROOT', text: 'hi' });
    writer.send({ type: 'SUBMIT', env });
    const ack = await writer.wait('ACK');
    assert.deepEqual([ack.actor, ack.n, ack.seq, ack.head], [actor, 1, 1, 1]);
    assert.match(ack.hash, /^[0-9a-f]{64}$/);
    const ev = await watcher.wait('EVENTS');
    assert.deepEqual(ev.events[0].env, env);
    assert.equal(watcher.msgs.some((m) => m.type === 'ACK'), false);
    writer.ws.close();
    watcher.ws.close();
  } finally {
    await server.close();
  }
});

test('viewers are refused on SUBMIT and the socket is closed', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const viewer = await ready(server, 'lin', doc);
    const env = createEnvelope(new DocState(doc, 1), '00000000-0000-4000-8000-000000000001', { kind: 'mapSet', key: 'k', value: 1 });
    viewer.send({ type: 'SUBMIT', env });
    const nack = await viewer.wait('NACK');
    assert.equal(nack.code, 'FORBIDDEN');
    assert.equal(nack.retryable, false);
    assert.equal((await viewer.closed).code, CLOSE.policy);
  } finally {
    await server.close();
  }
});

test('garbage SUBMIT bodies get a NACK, not a crash', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const raw = await ready(server, 'ada', doc);
    raw.send({ type: 'SUBMIT', env: 'nope' });
    raw.send({ type: 'SUBMIT', env: { v: 9 } });
    raw.send({ type: 'SUBMIT' });
    await raw.wait('NACK', 3);
    for (const n of raw.msgs.filter((m) => m.type === 'NACK')) assert.equal(n.code, 'INVALID_OP');
    raw.send({ type: 'PING', t: 1 });
    await raw.wait('PONG');
    raw.ws.close();
  } finally {
    await server.close();
  }
});

test('revoking access closes an open socket with FORBIDDEN', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const grace = await ready(server, 'grace', doc);
    await api(server.url, TOKENS.ada).setMember(doc, 'grace', 'none');
    assert.equal((await grace.closed).code, CLOSE.policy);
    assert.equal(grace.msgs.at(-1)?.code, 'FORBIDDEN');
  } finally {
    await server.close();
  }
});

test('rollover sends GEN_CHANGED and closes with 4001; a stale cursor is told the new generation', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    await seed(server, doc, 3);
    const live = await ready(server, 'grace', doc, { cursor: 3 });
    const rolled = await api(server.url, TOKENS.ada).rollover(doc);
    assert.equal(rolled.gen, 2);
    const changed = await live.wait('GEN_CHANGED');
    assert.equal(changed.gen, 2);
    assert.equal((await live.closed).code, CLOSE.genChanged);

    const stale = await join(server, 'grace', doc, { gen: 1, cursor: 3 });
    assert.equal((await stale.wait('GEN_CHANGED')).gen, 2);
    assert.equal((await stale.closed).code, CLOSE.genChanged);

    const fresh = await ready(server, 'grace', doc, { gen: 2, cursor: 0 });
    assert.equal((await fresh.wait('READY')).gen, 2);
    fresh.ws.close();
  } finally {
    await server.close();
  }
});

test('the SDK follows a rollover to the new generation and keeps the text', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const g = await client(server, 'grace', doc);
    await online(g);
    await g.text.insertAt(0, 'carry me');
    await g.flush();
    await api(server.url, TOKENS.ada).rollover(doc);
    await until(() => g.status().gen === 2 && g.status().state === 'ONLINE', 'grace on gen 2');
    assert.equal(g.text.value(), 'carry me');
    await g.text.insertAt(0, '> ');
    await g.flush();
    await until(() => g.status().head >= 1, 'accepted on gen 2');
    await g.close();
  } finally {
    await server.close();
  }
});

test('presence: carets reach other sessions without document text, and malformed presence is refused', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await ready(server, 'ada', doc);
    const g = await ready(server, 'grace', doc);
    a.send({ type: 'PRESENCE', anchor: 'ROOT', status: 'active' });
    await until(() => g.msgs.some((m) => m.type === 'PRESENCE_STATE' && m.sessions.some((s: any) => s.user === 'ada')), 'ada visible');
    const state = g.msgs.filter((m) => m.type === 'PRESENCE_STATE').at(-1)!;
    const ada = state.sessions.find((s: any) => s.user === 'ada');
    assert.deepEqual(Object.keys(ada).sort(), ['anchor', 'expiresIn', 'name', 'role', 'session', 'status', 'user']);
    assert.equal(ada.anchor, 'ROOT');
    assert.equal(ada.role, 'owner');
    assert.ok(ada.expiresIn > 0 && ada.expiresIn <= 30_000);

    g.send({ type: 'PRESENCE', anchor: 'not an atom', status: 'active' });
    await g.closed;
    assert.equal(g.msgs.at(-1)?.code, 'INVALID_OP');

    const bad = await ready(server, 'grace', doc);
    bad.send({ type: 'PRESENCE', anchor: null, status: 'dancing' });
    await bad.closed;
    assert.equal(bad.msgs.at(-1)?.message, 'malformed presence');
    a.ws.close();
  } finally {
    await server.close();
  }
});

test('presence expires after its TTL and disappears when a socket leaves', async () => {
  const server = await boot({ sync: { presenceTtlMs: 300 } });
  try {
    const doc = await createDoc(server);
    const a = await ready(server, 'ada', doc);
    const g = await ready(server, 'grace', doc);
    const last = () => g.msgs.filter((m) => m.type === 'PRESENCE_STATE').at(-1)?.sessions ?? [];
    a.send({ type: 'PRESENCE', anchor: null, status: 'idle' });
    await until(() => last().length === 1, 'ada present');
    await until(() => last().length === 0, 'ada expired', 3000);

    a.send({ type: 'PRESENCE', anchor: 'ROOT', status: 'active' });
    await until(() => last().length === 1, 'ada back');
    a.ws.close();
    await until(() => last().length === 0, 'ada gone after close', 3000);
    g.ws.close();
  } finally {
    await server.close();
  }
});

test('presence floods are dropped quietly by the per-socket budget', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const a = await ready(server, 'ada', doc);
    for (let i = 0; i < 50; i++) a.send({ type: 'PRESENCE', anchor: 'ROOT', status: i % 2 ? 'active' : 'idle' });
    a.send({ type: 'PING', t: 7 });
    await a.wait('PONG');
    assert.equal(a.ws.readyState, NodeWebSocket.OPEN);
    const dropped = server.metrics.presenceDropped.total();
    assert.ok(dropped >= 30, `dropped ${dropped}`);
    a.ws.close();
  } finally {
    await server.close();
  }
});

test('submit rate limit answers BUSY with retryable=true', async () => {
  const server = await boot({ sync: { submitsPerSecond: 2 } });
  try {
    const doc = await createDoc(server);
    const { actor } = await api(server.url, TOKENS.ada).registerActor(doc);
    const raw = await ready(server, 'ada', doc);
    const state = new DocState(doc, 1);
    for (let i = 0; i < 4; i++) {
      const env = createEnvelope(state, actor, { kind: 'mapSet', key: `k${i}`, value: i });
      state.apply(env);
      raw.send({ type: 'SUBMIT', env });
    }
    await until(() => raw.msgs.filter((m) => m.type === 'ACK' || m.type === 'NACK').length === 4, '4 replies');
    const nacks = raw.msgs.filter((m) => m.type === 'NACK');
    assert.equal(raw.msgs.filter((m) => m.type === 'ACK').length, 2);
    assert.equal(nacks.length, 2);
    for (const n of nacks) assert.deepEqual([n.code, n.retryable], ['BUSY', true]);
    raw.ws.close();
  } finally {
    await server.close();
  }
});

test('per-principal connection cap answers BUSY and closes with 1013', async () => {
  const server = await boot({ sync: { maxConnectionsPerPrincipal: 2 } });
  try {
    const doc = await createDoc(server);
    const one = await ready(server, 'grace', doc);
    const two = await ready(server, 'grace', doc);
    const three = await join(server, 'grace', doc);
    assert.equal((await three.closed).code, CLOSE.overload);
    assert.equal(three.msgs[0]?.code, 'BUSY');
    // Other people are not affected, and a slot frees up when a socket closes.
    const ada = await ready(server, 'ada', doc);
    one.ws.close();
    await one.closed;
    await until(() => true);
    await new Promise((r) => setTimeout(r, 50));
    const again = await ready(server, 'grace', doc);
    for (const r of [two, ada, again]) r.ws.close();
  } finally {
    await server.close();
  }
});

test('draining closes sockets with 1012 so clients move to another replica', async () => {
  const server = await boot();
  try {
    const doc = await createDoc(server);
    const raw = await ready(server, 'grace', doc);
    await server.drain(500);
    assert.equal((await raw.closed).code, CLOSE.restart);
    assert.equal((await fetch(`${server.url}/readyz`)).status, 503);
  } finally {
    await server.close();
  }
});

test('Semaphore: bounded concurrency with a bounded queue', async () => {
  const s = new Semaphore(2, 1);
  const r1 = await s.acquire();
  const r2 = await s.acquire();
  assert.equal(s.inUse, 2);
  const third = s.acquire();
  assert.equal(s.waiting, 1);
  assert.equal(await s.acquire(), null, 'queue full means BUSY');
  r1!();
  r1!(); // double release is harmless
  const r3 = await third;
  assert.equal(s.inUse, 2);
  assert.equal(s.waiting, 0);
  r2!();
  r3!();
  assert.equal(s.inUse, 0);
});

test('every frame sent and received in this file matches docs/protocol.schema.json', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../docs/protocol.schema.json', import.meta.url), 'utf8'));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addSchema(schema);
  const server = ajv.getSchema(`${schema.$id}#/$defs/ServerMessage`)!;
  const clientMsg = ajv.getSchema(`${schema.$id}#/$defs/ClientMessage`)!;
  assert.ok(receivedFrames.length > 100, `saw ${receivedFrames.length} frames`);
  const types = new Set<string>();
  for (const f of receivedFrames) {
    types.add((f as { type: string }).type);
    assert.ok(server(f), `server frame ${JSON.stringify(f).slice(0, 200)}: ${ajv.errorsText(server.errors)}`);
  }
  for (const t of ['SNAPSHOT_BEGIN', 'SNAPSHOT_CHUNK', 'SNAPSHOT_END', 'EVENTS', 'READY', 'ACK', 'NACK', 'PRESENCE_STATE', 'GEN_CHANGED', 'ERROR', 'PONG']) {
    assert.ok(types.has(t), `covered ${t}`);
  }
  const wellFormed = sentFrames.filter((f) => {
    const m = f as { type?: string; env?: unknown; anchor?: unknown; status?: unknown; pad?: unknown };
    return ['HELLO', 'PING', 'SUBMIT', 'PRESENCE'].includes(m.type ?? '') && m.pad === undefined && !(m.type === 'SUBMIT' && typeof m.env !== 'object') && !(m.type === 'SUBMIT' && (m.env as { v?: number })?.v === 9) && !(m.type === 'PRESENCE' && (m.anchor === 'not an atom' || m.status === 'dancing')) && !(m.type === 'HELLO' && (m as { cursor?: number }).cursor === undefined);
  });
  assert.ok(wellFormed.length > 30);
  for (const f of wellFormed) assert.ok(clientMsg(f), `client frame ${JSON.stringify(f).slice(0, 200)}: ${ajv.errorsText(clientMsg.errors)}`);
  assert.equal(clientMsg({ type: 'PRESENCE', anchor: 'not an atom', status: 'active' }), false);
  assert.equal(clientMsg({ type: 'SUBMIT', env: { v: 9 } }), false);
});

after(() => {
  // Nothing global to clean up; every test closes its own server.
});
