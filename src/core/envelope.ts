import { canonicalize, utf8Length } from './canonical.ts';
import { sha256Hex } from './sha256.ts';
import { LIMITS } from './limits.ts';

/** An atom identifier: [actor, counter, index] or the reserved string ROOT. */
export type AtomTuple = [actor: string, counter: number, index: number];
export type AtomRef = AtomTuple | 'ROOT';
export type Scalar = string | number | boolean | null;

export type Op =
  | { kind: 'insert'; after: AtomRef; text: string }
  | { kind: 'delete'; ids: AtomTuple[] }
  | { kind: 'mapSet'; key: string; value: Scalar }
  | { kind: 'mapDelete'; key: string };

/** The causal envelope (plan S04 "Canonical data and causal envelope"). */
export interface Envelope {
  v: 1;
  doc: string;
  gen: number;
  actor: string;
  n: number;
  deps: Record<string, number>;
  clock: number;
  op: Op;
}

export type ErrorCode =
  | 'AUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'GEN_CHANGED'
  | 'LEASE_EXPIRED'
  | 'ACTOR_CONFLICT'
  | 'INVALID_OP'
  | 'DEPENDENCY_GAP'
  | 'LIMIT_REACHED'
  | 'BUSY'
  | 'COMMIT_UNKNOWN'
  | 'RESYNC_REQUIRED';

export const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['BUSY', 'COMMIT_UNKNOWN', 'DEPENDENCY_GAP']);

export class SyncError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
  get retryable(): boolean {
    return RETRYABLE.has(this.code);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

const posInt = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 1;

/** True if the string has no lone surrogates (it is a sequence of Unicode scalar values). */
export function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

function invalid(msg: string): never {
  throw new SyncError('INVALID_OP', msg);
}

function checkKeys(obj: Record<string, unknown>, allowed: string[], what: string) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) invalid(`unknown field ${what}.${k}`);
}

function atomTuple(x: unknown): AtomTuple {
  if (!Array.isArray(x) || x.length !== 3) invalid('atom id must be [actor, counter, index]');
  const [a, c, i] = x as unknown[];
  if (!isUuid(a) || !posInt(c) || !Number.isSafeInteger(i) || (i as number) < 0 || (i as number) >= LIMITS.scalarsPerInsert) {
    invalid('malformed atom id');
  }
  return [a, c as number, i as number];
}

function mapKey(x: unknown): string {
  if (typeof x !== 'string' || !isWellFormed(x)) invalid('map key must be a well-formed string');
  const len = utf8Length(x);
  if (len < LIMITS.mapKeyMinBytes || len > LIMITS.mapKeyMaxBytes) invalid('map key must be 1-128 UTF-8 bytes');
  return x;
}

/** Structural validation of an untrusted value. Returns a clean, typed copy. */
export function parseEnvelope(x: unknown): Envelope {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) invalid('envelope must be an object');
  const e = x as Record<string, unknown>;
  checkKeys(e, ['v', 'doc', 'gen', 'actor', 'n', 'deps', 'clock', 'op'], 'envelope');
  if (e.v !== 1) invalid('unsupported envelope version');
  if (!isUuid(e.doc) || !isUuid(e.actor)) invalid('doc and actor must be lowercase UUIDs');
  if (!posInt(e.gen) || !posInt(e.n) || !posInt(e.clock)) invalid('gen, n and clock must be positive integers');
  if (typeof e.deps !== 'object' || e.deps === null || Array.isArray(e.deps)) invalid('deps must be an object');
  const deps: Record<string, number> = {};
  for (const [a, k] of Object.entries(e.deps as Record<string, unknown>)) {
    if (!isUuid(a) || !posInt(k)) invalid('deps entries must be actor -> positive counter');
    deps[a] = k;
  }
  if (Object.keys(deps).length > LIMITS.actorsPerGeneration) invalid('too many dependencies');
  const n = e.n as number;
  const actor = e.actor as string;
  if ((deps[actor] ?? 0) !== n - 1) invalid('deps[actor] must equal n - 1');

  if (typeof e.op !== 'object' || e.op === null || Array.isArray(e.op)) invalid('op must be an object');
  const o = e.op as Record<string, unknown>;
  let op: Op;
  switch (o.kind) {
    case 'insert': {
      checkKeys(o, ['kind', 'after', 'text'], 'op');
      const after: AtomRef = o.after === 'ROOT' ? 'ROOT' : atomTuple(o.after);
      if (typeof o.text !== 'string' || o.text.length === 0 || !isWellFormed(o.text)) {
        invalid('insert text must be a non-empty well-formed string');
      }
      if ([...o.text].length > LIMITS.scalarsPerInsert) invalid('insert exceeds 256 scalars');
      op = { kind: 'insert', after, text: o.text };
      break;
    }
    case 'delete': {
      checkKeys(o, ['kind', 'ids'], 'op');
      if (!Array.isArray(o.ids) || o.ids.length === 0) invalid('delete ids must be a non-empty array');
      if (o.ids.length > LIMITS.idsPerDelete) invalid('delete exceeds 256 ids');
      op = { kind: 'delete', ids: o.ids.map(atomTuple) };
      break;
    }
    case 'mapSet': {
      checkKeys(o, ['kind', 'key', 'value'], 'op');
      const v = o.value;
      const ok =
        v === null ||
        typeof v === 'boolean' ||
        Number.isSafeInteger(v) ||
        (typeof v === 'string' && isWellFormed(v) && utf8Length(v) <= LIMITS.mapValueMaxBytes);
      if (!ok) invalid('map value must be a string, safe integer, boolean or null');
      op = { kind: 'mapSet', key: mapKey(o.key), value: v as Scalar };
      break;
    }
    case 'mapDelete':
      checkKeys(o, ['kind', 'key'], 'op');
      op = { kind: 'mapDelete', key: mapKey(o.key) };
      break;
    default:
      invalid('unknown op kind');
  }
  const env: Envelope = { v: 1, doc: e.doc as string, gen: e.gen as number, actor, n, deps, clock: e.clock as number, op };
  if (utf8Length(canonicalize(env)) > LIMITS.opEncodedBytes) throw new SyncError('LIMIT_REACHED', 'operation exceeds 16 KiB');
  return env;
}

export function envelopeHash(env: Envelope): string {
  return sha256Hex(canonicalize(env));
}

export const atomKey = (a: AtomTuple): string => `${a[0]}:${a[1]}:${a[2]}`;
export const refKey = (r: AtomRef): string => (r === 'ROOT' ? 'ROOT' : atomKey(r));
