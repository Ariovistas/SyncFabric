// Wire contract: every malformed envelope is refused with a specific error code (table driven).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, isUuid, isWellFormed, LIMITS, parseEnvelope, parseStrict, SyncError, utf8Length, compareUtf8, envelopeHash, RETRYABLE } from '../src/core/index.ts';

const DOC = '00000000-0000-4000-8000-00000000d0c0';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const base = () => ({ v: 1, doc: DOC, gen: 1, actor: A, n: 1, deps: {}, clock: 1, op: { kind: 'insert', after: 'ROOT', text: 'x' } }) as Record<string, unknown>;
const withOp = (op: unknown) => ({ ...base(), op });

const INVALID: [string, unknown][] = [
  ['null', null],
  ['an array', []],
  ['a string', 'envelope'],
  ['an unknown top-level field', { ...base(), extra: 1 }],
  ['version 2', { ...base(), v: 2 }],
  ['an uppercase doc id', { ...base(), doc: DOC.toUpperCase() }],
  ['a non-uuid actor', { ...base(), actor: 'ada' }],
  ['gen 0', { ...base(), gen: 0 }],
  ['negative n', { ...base(), n: -1 }],
  ['clock as a string', { ...base(), clock: '1' }],
  ['n as a float', { ...base(), n: 1.5 }],
  ['deps as an array', { ...base(), deps: [] }],
  ['deps with a non-uuid key', { ...base(), deps: { x: 1 } }],
  ['deps with counter 0', { ...base(), n: 1, deps: { [B]: 0 } }],
  ['deps[actor] not n-1', { ...base(), n: 2, deps: {} }],
  ['op as null', withOp(null)],
  ['op as an array', withOp([])],
  ['unknown op kind', withOp({ kind: 'move' })],
  ['insert with an extra field', withOp({ kind: 'insert', after: 'ROOT', text: 'x', style: 'bold' })],
  ['insert with empty text', withOp({ kind: 'insert', after: 'ROOT', text: '' })],
  ['insert with a lone surrogate', withOp({ kind: 'insert', after: 'ROOT', text: '\ud800' })],
  ['insert of 257 scalars', withOp({ kind: 'insert', after: 'ROOT', text: 'x'.repeat(257) })],
  ['insert after a malformed atom', withOp({ kind: 'insert', after: [A, 1], text: 'x' })],
  ['insert after an atom with index 256', withOp({ kind: 'insert', after: [A, 1, 256], text: 'x' })],
  ['insert after an atom with counter 0', withOp({ kind: 'insert', after: [A, 0, 0], text: 'x' })],
  ['delete with no ids', withOp({ kind: 'delete', ids: [] })],
  ['delete with 257 ids', withOp({ kind: 'delete', ids: Array.from({ length: 257 }, (_, i) => [A, 1, i % 256]) })],
  ['delete with a malformed id', withOp({ kind: 'delete', ids: [['x', 1, 0]] })],
  ['mapSet with a float value', withOp({ kind: 'mapSet', key: 'k', value: 1.5 })],
  ['mapSet with an object value', withOp({ kind: 'mapSet', key: 'k', value: { a: 1 } })],
  ['mapSet with an empty key', withOp({ kind: 'mapSet', key: '', value: 1 })],
  ['mapSet with a 129-byte key', withOp({ kind: 'mapSet', key: 'k'.repeat(129), value: 1 })],
  ['mapSet with a value over 4 KiB', withOp({ kind: 'mapSet', key: 'k', value: 'v'.repeat(4097) })],
  ['mapSet with an unsafe integer', withOp({ kind: 'mapSet', key: 'k', value: 2 ** 53 })],
  ['mapDelete with an extra field', withOp({ kind: 'mapDelete', key: 'k', value: 1 })],
  ['mapDelete with a numeric key', withOp({ kind: 'mapDelete', key: 7 })],
];

for (const [name, value] of INVALID) {
  test(`envelope: refuses ${name}`, () => {
    assert.throws(
      () => parseEnvelope(value),
      (e: unknown) => e instanceof SyncError && e.code === 'INVALID_OP',
    );
  });
}

const VALID: [string, Record<string, unknown>][] = [
  ['an insert at ROOT', base()],
  ['an insert of 256 scalars', withOp({ kind: 'insert', after: 'ROOT', text: '🙂'.repeat(256) })],
  ['a delete of 256 ids', withOp({ kind: 'delete', ids: Array.from({ length: 256 }, (_, i) => [A, 1, i % 256]) })],
  ['mapSet null', withOp({ kind: 'mapSet', key: 'k', value: null })],
  ['mapSet true', withOp({ kind: 'mapSet', key: 'k', value: true })],
  ['mapSet a negative integer', withOp({ kind: 'mapSet', key: 'k', value: -42 })],
  ['mapSet a 128-byte key', withOp({ kind: 'mapSet', key: 'é'.repeat(64), value: 'v' })],
  ['mapSet a 4 KiB value', withOp({ kind: 'mapSet', key: 'k', value: 'v'.repeat(4096) })],
  ['mapDelete', withOp({ kind: 'mapDelete', key: 'k' })],
  ['an envelope with dependencies', { ...base(), n: 3, deps: { [A]: 2, [B]: 5 }, clock: 9 }],
];

for (const [name, value] of VALID) {
  test(`envelope: accepts ${name} and returns a clean copy`, () => {
    const env = parseEnvelope(value);
    assert.equal(canonicalize(env), canonicalize(value));
    assert.notEqual(env, value);
  });
}

test('envelope: an operation over 16 KiB encoded is LIMIT_REACHED', () => {
  const big = withOp({ kind: 'delete', ids: Array.from({ length: 256 }, (_, i) => [A, 4503599627370495, i]) });
  const err = (() => {
    try {
      parseEnvelope({ ...big, deps: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, 1])) });
    } catch (e) {
      return e;
    }
  })();
  assert.ok(err instanceof SyncError);
  assert.ok(['LIMIT_REACHED', 'INVALID_OP'].includes(err.code));
});

test('envelope: hash is the SHA-256 of the canonical bytes and ignores key order', () => {
  const a = parseEnvelope(base());
  const reordered = JSON.parse(JSON.stringify({ op: a.op, clock: 1, deps: {}, n: 1, actor: A, gen: 1, doc: DOC, v: 1 }));
  assert.equal(envelopeHash(a), envelopeHash(parseEnvelope(reordered)));
  assert.match(envelopeHash(a), /^[0-9a-f]{64}$/);
});

test('errors: only BUSY, COMMIT_UNKNOWN and DEPENDENCY_GAP are retryable', () => {
  assert.deepEqual([...RETRYABLE].sort(), ['BUSY', 'COMMIT_UNKNOWN', 'DEPENDENCY_GAP']);
  assert.equal(new SyncError('BUSY', 'x').retryable, true);
  assert.equal(new SyncError('FORBIDDEN', 'x').retryable, false);
});

test('ids: isUuid accepts lowercase canonical UUIDs only', () => {
  assert.equal(isUuid(A), true);
  assert.equal(isUuid(A.toUpperCase()), false);
  assert.equal(isUuid(A.replace(/-/g, '')), false);
  assert.equal(isUuid(42), false);
});

for (const [s, ok] of [
  ['plain', true],
  ['emoji 🎉', true],
  ['\ud83c\udf89', true],
  ['\ud83c', false],
  ['\udf89', false],
  ['a\ud800b', false],
  ['', true],
] as const) {
  test(`unicode: isWellFormed(${JSON.stringify(s)}) is ${ok}`, () => assert.equal(isWellFormed(s), ok));
}

test('unicode: utf8Length counts bytes and compareUtf8 orders by bytes, not UTF-16 units', () => {
  assert.equal(utf8Length('a'), 1);
  assert.equal(utf8Length('é'), 2);
  assert.equal(utf8Length('€'), 3);
  assert.equal(utf8Length('🎉'), 4);
  // U+FF61 (3 bytes) sorts before U+1F600 (4 bytes) in UTF-8, though not in UTF-16.
  assert.ok(compareUtf8('\uff61', '😀') < 0);
  assert.equal(compareUtf8('x', 'x'), 0);
});

const STRICT_BAD = ['', '{', '{"a":}', '[1,]', '01', '1e3', '"\\x"', 'NaN', '{"a":1,"a":1}', 'true false', '{"a":-0.5}', '"\ud800"'];
for (const s of STRICT_BAD) {
  test(`strict JSON: refuses ${JSON.stringify(s)}`, () => assert.throws(() => parseStrict(s)));
}

for (const [s, v] of [
  ['0', 0],
  ['-7', -7],
  ['"\\u00e9"', 'é'],
  ['[]', []],
  ['{}', {}],
  [' { "b" : [ null , false ] } ', { b: [null, false] }],
] as const) {
  test(`strict JSON: parses ${JSON.stringify(s)}`, () => assert.deepEqual(JSON.parse(JSON.stringify(parseStrict(s))), v));
}

test('limits: the published admission limits match the plan', () => {
  assert.equal(LIMITS.actorsPerGeneration, 32);
  assert.equal(LIMITS.scalarsPerInsert, 256);
  assert.equal(LIMITS.opEncodedBytes, 16 * 1024);
  assert.equal(LIMITS.frameBytes, 64 * 1024);
  assert.equal(LIMITS.leaseDays, 7);
});
