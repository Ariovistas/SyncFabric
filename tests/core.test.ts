import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize,
  parseStrict,
  sha256Hex,
  DocState,
  createEnvelope,
  parseEnvelope,
  oracleProjection,
  SyncError,
  type Envelope,
} from '../src/core/index.ts';

const DOC = '00000000-0000-4000-8000-00000000d0c0';
const X = '00000000-0000-4000-8000-00000000000a';
const Y = '00000000-0000-4000-8000-00000000000b';
const Z = '00000000-0000-4000-8000-00000000000c';

test('sha256 matches known vectors', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('a'.repeat(1000)), '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
});

test('canonical JSON sorts keys and rejects floats', () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}');
  assert.throws(() => canonicalize({ a: 1.5 }));
  assert.throws(() => canonicalize({ a: 2 ** 60 }));
});

test('strict parser rejects duplicate keys, floats and trailing data', () => {
  assert.deepEqual(parseStrict('{"a":1,"b":[2,"c"]}'), { a: 1, b: [2, 'c'] });
  assert.throws(() => parseStrict('{"a":1,"a":2}'), /duplicate key/);
  assert.throws(() => parseStrict('{"a":1.0}'), /integers/);
  assert.throws(() => parseStrict('{"a":1} x'), /trailing/);
  assert.throws(() => parseStrict('[' .repeat(40) + ']'.repeat(40)), /deep/);
});

function local(state: DocState, actor: string, op: Envelope['op']): Envelope {
  const env = createEnvelope(state, actor, op);
  state.validate(env);
  state.apply(env);
  return env;
}

test('worked example from the plan: concurrent inserts after A give "Ayx"', () => {
  const base = new DocState(DOC, 1);
  const a = local(base, X, { kind: 'insert', after: 'ROOT', text: 'A' });
  const rx = base.clone();
  const ry = base.clone();
  const ex = local(rx, X, { kind: 'insert', after: [X, 1, 0], text: 'x' });
  const ey = local(ry, Y, { kind: 'insert', after: [X, 1, 0], text: 'y' });
  assert.equal(ex.clock, ey.clock); // same clock: actor breaks the tie, Y > X sorts first
  rx.apply(ey);
  ry.apply(ex);
  assert.equal(rx.text(), 'Ayx');
  assert.equal(rx.digest(), ry.digest());
  // Deleting A hides only A, and inserting after the tombstone still works.
  const del = local(rx, X, { kind: 'delete', ids: [[X, 1, 0]] });
  assert.equal(rx.text(), 'yx');
  ry.apply(del);
  const z = local(ry, Y, { kind: 'insert', after: [X, 1, 0], text: 'z' });
  rx.apply(z);
  assert.equal(rx.text(), 'zyx');
  assert.equal(rx.digest(), ry.digest());
  assert.ok(a);
});

test('worked example from the plan: concurrent map set vs delete', () => {
  const base = new DocState(DOC, 1);
  local(base, X, { kind: 'mapSet', key: 'title', value: 'Notes' });
  const ra = base.clone();
  const rb = base.clone();
  const set = local(ra, X, { kind: 'mapSet', key: 'theme', value: 'blue' });
  const del = local(rb, Y, { kind: 'mapDelete', key: 'theme' });
  ra.apply(del);
  rb.apply(set);
  assert.deepEqual(ra.mapEntries(), { title: 'Notes' }); // Y > X at the same clock: delete wins
  assert.equal(ra.digest(), rb.digest());
  local(ra, X, { kind: 'mapSet', key: 'theme', value: 'green' }); // later write, higher clock
  assert.equal(ra.mapEntries().theme, 'green');
});

test('validation rejects forged clocks, gaps and references outside deps', () => {
  const s = new DocState(DOC, 1);
  local(s, X, { kind: 'insert', after: 'ROOT', text: 'hi' });
  const ok = createEnvelope(s, Y, { kind: 'insert', after: [X, 1, 1], text: '!' });
  assert.throws(() => s.validate({ ...ok, clock: 99 }), (e: SyncError) => e.code === 'INVALID_OP');
  assert.throws(() => s.validate({ ...ok, n: 3, deps: { ...ok.deps, [Y]: 2 } }), (e: SyncError) => e.code === 'DEPENDENCY_GAP');
  const blind = createEnvelope(new DocState(DOC, 1), Y, { kind: 'insert', after: [X, 1, 0], text: '?' });
  assert.throws(() => s.validate(blind), (e: SyncError) => e.code === 'INVALID_OP');
  assert.throws(() => s.validate({ ...ok, gen: 2 }), (e: SyncError) => e.code === 'GEN_CHANGED');
  s.validate(ok);
});

test('parseEnvelope enforces the wire contract', () => {
  const s = new DocState(DOC, 1);
  const env = createEnvelope(s, X, { kind: 'insert', after: 'ROOT', text: 'é😀' });
  assert.deepEqual(parseEnvelope(JSON.parse(JSON.stringify(env))), env);
  assert.throws(() => parseEnvelope({ ...env, extra: 1 }), /unknown field/);
  assert.throws(() => parseEnvelope({ ...env, op: { kind: 'insert', after: 'ROOT', text: '\ud83d' } }), /well-formed/);
  assert.throws(() => parseEnvelope({ ...env, op: { kind: 'insert', after: 'ROOT', text: 'x'.repeat(257) } }), /256/);
  assert.throws(() => parseEnvelope({ ...env, op: { kind: 'mapSet', key: '', value: 1 } }), /1-128/);
  assert.throws(() => parseEnvelope({ ...env, op: { kind: 'mapSet', key: 'k', value: 1.5 } }), /map value/);
});

test('emoji are single atoms (code points, not UTF-16 units)', () => {
  const s = new DocState(DOC, 1);
  local(s, X, { kind: 'insert', after: 'ROOT', text: 'a😀b' });
  assert.equal(s.atoms.size, 3);
  local(s, X, { kind: 'delete', ids: [[X, 1, 1]] });
  assert.equal(s.text(), 'ab');
});

// --- Property test: random causal schedules converge and match the oracle ---------------

function rng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: 150 random 3-replica schedules converge to the oracle', () => {
  const actors = [X, Y, Z];
  for (let trial = 0; trial < 150; trial++) {
    const rand = rng(1000 + trial);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const replicas = actors.map(() => new DocState(DOC, 1));
    const all: Envelope[] = [];
    const inbox: Envelope[][] = actors.map(() => []);
    const steps = 20 + Math.floor(rand() * 40);
    for (let step = 0; step < steps; step++) {
      const r = Math.floor(rand() * actors.length);
      const s = replicas[r]!;
      // deliver some of this replica's inbox (in causal order: retry until stuck)
      if (rand() < 0.5) deliver(s, inbox[r]!, Math.floor(rand() * 4));
      const vis = s.visible();
      const roll = rand();
      let op: Envelope['op'];
      if (roll < 0.5 || vis.length === 0) {
        const after = vis.length === 0 || rand() < 0.1 ? 'ROOT' : s.atomTuple(pick(vis).key);
        op = { kind: 'insert', after, text: pick(['a', 'bc', 'xyz', '😀', 'Q']) };
      } else if (roll < 0.75) {
        op = { kind: 'delete', ids: [s.atomTuple(pick(vis).key)] };
      } else if (roll < 0.95) {
        op = { kind: 'mapSet', key: pick(['theme', 'title', 'k']), value: pick(['red', 'blue', 7, true, null]) };
      } else {
        op = { kind: 'mapDelete', key: pick(['theme', 'title', 'k']) };
      }
      const env = local(s, actors[r]!, op);
      all.push(env);
      inbox.forEach((box, i) => i !== r && box.push(env));
    }
    replicas.forEach((s, i) => deliver(s, inbox[i]!, Infinity));
    const expected = oracleProjection(all);
    const digest = replicas[0]!.digest();
    for (const s of replicas) {
      assert.equal(s.digest(), digest, `trial ${trial}: digests differ`);
      assert.deepEqual(s.projection(), expected, `trial ${trial}: differs from oracle`);
    }
  }
});

function deliver(s: DocState, box: Envelope[], max: number) {
  let delivered = 0;
  let progress = true;
  while (progress && delivered < max) {
    progress = false;
    for (let i = 0; i < box.length && delivered < max; i++) {
      const env = box[i]!;
      if (s.has(env)) { box.splice(i--, 1); continue; }
      try {
        s.validate(env);
      } catch (e) {
        if (e instanceof SyncError && e.code === 'DEPENDENCY_GAP') continue;
        throw e;
      }
      s.apply(env);
      box.splice(i--, 1);
      delivered++;
      progress = true;
    }
  }
}
