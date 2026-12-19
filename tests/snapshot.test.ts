// Checkpoint format: canonical, verified on decode, chunked on UTF-8 boundaries, and exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkText,
  createEnvelope,
  decodeSnapshot,
  DocState,
  encodeSnapshot,
  oracleProjection,
  seedEnvelopes,
  snapshotHash,
  SyncError,
  toSnapshot,
  utf8Length,
  type Envelope,
} from '../src/core/index.ts';

const DOC = '00000000-0000-4000-8000-00000000d0c0';
const X = '00000000-0000-4000-8000-00000000000a';
const Y = '00000000-0000-4000-8000-00000000000b';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

function local(state: DocState, actor: string, op: Envelope['op']) {
  const env = createEnvelope(state, actor, op);
  state.validate(env);
  state.apply(env);
  return env;
}

function randomDoc(seed: number, steps = 60) {
  const rand = rng(seed);
  const s = new DocState(DOC, 1);
  const log: Envelope[] = [];
  for (let i = 0; i < steps; i++) {
    const actor = rand() < 0.5 ? X : Y;
    const vis = s.visible();
    const r = rand();
    if (r < 0.55 || !vis.length) {
      const after = !vis.length || rand() < 0.1 ? 'ROOT' : s.atomTuple(vis[Math.floor(rand() * vis.length)]!.key);
      log.push(local(s, actor, { kind: 'insert', after, text: ['a', 'bc', '🙂', 'é', 'xyz'][Math.floor(rand() * 5)]! }));
    } else if (r < 0.8) {
      log.push(local(s, actor, { kind: 'delete', ids: [s.atomTuple(vis[Math.floor(rand() * vis.length)]!.key)] }));
    } else if (r < 0.95) {
      log.push(local(s, actor, { kind: 'mapSet', key: ['k', 'theme', 'n'][Math.floor(rand() * 3)]!, value: Math.floor(rand() * 9) }));
    } else {
      log.push(local(s, actor, { kind: 'mapDelete', key: 'k' }));
    }
  }
  return { state: s, log };
}

test('snapshot: an empty document round-trips', () => {
  const s = new DocState(DOC, 3);
  const back = decodeSnapshot(encodeSnapshot(s), s.digest());
  assert.equal(back.gen, 3);
  assert.equal(back.text(), '');
  assert.equal(back.digest(), s.digest());
});

for (let seed = 1; seed <= 25; seed++) {
  test(`snapshot: random document #${seed} round-trips with the same digest, projection and anchors`, () => {
    const { state, log } = randomDoc(seed);
    const text = encodeSnapshot(state);
    const back = decodeSnapshot(text, state.digest());
    assert.equal(back.digest(), state.digest());
    assert.deepEqual(back.projection(), state.projection());
    assert.deepEqual(back.projection(), oracleProjection(log));
    for (const k of state.atoms.keys()) assert.equal(back.indexAfter(k), state.indexAfter(k));
    assert.equal(encodeSnapshot(back), text, 'canonical: re-encoding gives the same bytes');
  });
}

test('snapshot: a restored state keeps accepting new operations like the original', () => {
  const { state } = randomDoc(77, 40);
  const back = decodeSnapshot(encodeSnapshot(state));
  const a = local(state, X, { kind: 'insert', after: 'ROOT', text: 'new' });
  back.validate(a);
  back.apply(a);
  const b = local(back, Y, { kind: 'mapSet', key: 'after', value: true });
  state.validate(b);
  state.apply(b);
  assert.equal(back.digest(), state.digest());
});

test('snapshot: rows are sorted so the bytes do not depend on insertion order', () => {
  const one = new DocState(DOC, 1);
  const two = new DocState(DOC, 1);
  const ex = local(one, X, { kind: 'insert', after: 'ROOT', text: 'x' });
  const ey = createEnvelope(two, Y, { kind: 'insert', after: 'ROOT', text: 'y' });
  two.apply(ey);
  two.apply(ex);
  one.apply(ey);
  assert.equal(encodeSnapshot(one), encodeSnapshot(two));
  assert.deepEqual(
    toSnapshot(one).actors.map((r) => r[0]),
    [X, Y],
  );
});

test('snapshot: a wrong expected digest is refused', () => {
  const { state } = randomDoc(5, 20);
  assert.throws(() => decodeSnapshot(encodeSnapshot(state), '0'.repeat(64)), /digest mismatch/);
});

const TAMPER: [string, (s: Record<string, unknown>) => void][] = [
  ['an unknown format', (s) => (s.format = 'other.v9')],
  ['a non-uuid doc', (s) => (s.doc = 'doc')],
  ['generation 0', (s) => (s.gen = 0)],
  ['a missing atoms section', (s) => delete s.atoms],
  ['an atom row of the wrong length', (s) => (s.atoms as unknown[]).push([X, 1])],
  ['an atom from an unknown operation', (s) => (s.atoms as unknown[]).push([X, 999, 0, 'ROOT', 'z', 0])],
  ['an atom with two characters', (s) => ((s.atoms as unknown[][])[0]![4] = 'ab')],
  ['an atom whose parent is unknown', (s) => ((s.atoms as unknown[][])[0]![3] = `${Y}:9:9`)],
  ['an actor row with mismatched clocks and deps', (s) => ((s.actors as unknown[][])[0]![1] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41])],
  ['a zero clock', (s) => (((s.actors as unknown[][])[0]![1] as number[])[0] = 0)],
  ['a register with a bad actor', (s) => (s.registers as unknown[]).push(['k', 1, 0, 1, 'x', 1])],
];
for (const [name, mutate] of TAMPER) {
  test(`snapshot: decode refuses ${name}`, () => {
    const { state } = randomDoc(9, 30);
    const obj = JSON.parse(encodeSnapshot(state)) as Record<string, unknown>;
    mutate(obj);
    assert.throws(
      () => decodeSnapshot(JSON.stringify(obj), state.digest()),
      (e: unknown) => e instanceof SyncError && e.code === 'INVALID_OP',
    );
  });
}

test('snapshot: non-canonical or duplicate-key JSON is refused', () => {
  assert.throws(() => decodeSnapshot('{"format":"x","format":"y"}'), /not canonical JSON/);
  assert.throws(() => decodeSnapshot('not json'), /not canonical JSON/);
});

test('snapshot: hash is SHA-256 of the exact bytes', () => {
  assert.equal(snapshotHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

for (const [name, text, max] of [
  ['ASCII', 'a'.repeat(100), 30],
  ['emoji never split', '🙂'.repeat(50), 30],
  ['mixed widths', 'aé€🙂'.repeat(40), 17],
  ['exact multiple', 'x'.repeat(90), 30],
] as const) {
  test(`chunkText: ${name}`, () => {
    const chunks = chunkText(text, max);
    assert.equal(chunks.join(''), text);
    assert.ok(chunks.every((c) => utf8Length(c) <= max));
    assert.ok(chunks.every((c) => c.length > 0));
  });
}

test('chunkText: empty text is one empty chunk; default size is 40 KiB', () => {
  assert.deepEqual(chunkText(''), ['']);
  const big = 'z'.repeat(100 * 1024);
  const chunks = chunkText(big);
  assert.equal(chunks.length, 3);
  assert.equal(utf8Length(chunks[0]!), 40 * 1024);
});

test('seed: server-authored operations recreate text and map, 256 scalars per insert', () => {
  const text = '🙂'.repeat(600) + '\nend';
  const envs = seedEnvelopes(DOC, 2, X, text, { theme: 'dark', n: 3 });
  const inserts = envs.filter((e) => e.op.kind === 'insert');
  assert.equal(inserts.length, 3);
  assert.ok(inserts.every((e) => e.op.kind === 'insert' && [...e.op.text].length <= 256));
  const s = new DocState(DOC, 2);
  for (const e of envs) {
    s.validate(e);
    s.apply(e);
  }
  assert.equal(s.text(), text);
  assert.deepEqual(s.mapEntries(), { n: 3, theme: 'dark' });
  assert.ok(envs.every((e) => e.gen === 2 && e.actor === X));
});

test('seed: empty text and map produce no operations', () => {
  assert.deepEqual(seedEnvelopes(DOC, 1, X, '', {}), []);
});

test('anchors: anchorAt and indexAfter are inverse, and deleted anchors fall back in place', () => {
  const s = new DocState(DOC, 1);
  local(s, X, { kind: 'insert', after: 'ROOT', text: 'hello' });
  for (let i = 0; i <= 5; i++) assert.equal(s.indexAfter(s.anchorAt(i)), i);
  assert.equal(s.anchorAt(0), 'ROOT');
  assert.equal(s.anchorAt(99), s.anchorAt(5));
  const e = s.anchorAt(2); // after "he"
  local(s, Y, { kind: 'delete', ids: [s.atomTuple(e)] });
  assert.equal(s.text(), 'hllo');
  assert.equal(s.indexAfter(e), 1, 'cursor stays where the deleted "e" was');
  assert.equal(s.indexAfter(`${Y}:9:9`), null);
});

test('state: clone is deep and digests diverge after independent edits', () => {
  const { state } = randomDoc(3, 20);
  const c = state.clone();
  assert.equal(c.digest(), state.digest());
  local(c, X, { kind: 'insert', after: 'ROOT', text: '!' });
  assert.notEqual(c.digest(), state.digest());
  assert.equal(state.text().startsWith('!') && !c.text().startsWith('!'), false);
});

test('state: opCount and atomCount follow the log', () => {
  const s = new DocState(DOC, 1);
  local(s, X, { kind: 'insert', after: 'ROOT', text: 'abc' });
  local(s, X, { kind: 'mapSet', key: 'k', value: 1 });
  local(s, Y, { kind: 'delete', ids: [[X, 1, 1]] });
  assert.equal(s.opCount(), 3);
  assert.equal(s.atomCount(), 3, 'tombstones are kept');
  assert.equal(s.text(), 'ac');
});

for (let seed = 101; seed <= 115; seed++) {
  test(`visible-order cache matches a full rebuild after every apply, with concurrent merges (#${seed})`, () => {
    const rand = rng(seed);
    const { log: base } = randomDoc(seed, 20);
    const a = new DocState(DOC, 1);
    const b = new DocState(DOC, 1);
    for (const e of base) {
      a.apply(e);
      b.apply(e);
    }
    // Both sides type concurrently (each sees only its own edits).
    const typeOn = (s: DocState, actor: string, steps: number) => {
      const out: Envelope[] = [];
      for (let i = 0; i < steps; i++) {
        const vis = s.visible();
        const after = !vis.length || rand() < 0.2 ? 'ROOT' : s.atomTuple(vis[Math.floor(rand() * vis.length)]!.key);
        if (vis.length && rand() < 0.25) out.push(local(s, actor, { kind: 'delete', ids: [s.atomTuple(vis[Math.floor(rand() * vis.length)]!.key)] }));
        else out.push(local(s, actor, { kind: 'insert', after, text: ['q', 'rs', 'tuv'][Math.floor(rand() * 3)]! }));
      }
      return out;
    };
    const fromA = typeOn(a, X, 15);
    const fromB = typeOn(b, Y, 15);
    const check = (s: DocState) => assert.deepEqual(s.visible(), decodeSnapshot(encodeSnapshot(s), s.digest()).visible());
    for (const e of fromB) {
      a.apply(e);
      check(a);
    }
    for (const e of fromA) {
      b.apply(e);
      check(b);
    }
    assert.equal(a.text(), b.text());
    assert.equal(a.digest(), b.digest());
  });
}
