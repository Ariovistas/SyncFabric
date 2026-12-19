// Checkpoint / snapshot codec (plan SF-C08 "Checkpoint and generation lifecycle").
//
// A snapshot is the complete semantic state at one sequence: every atom (tombstones
// included), every register with its winning version, and every actor's clock and
// dependency log. Nothing is dropped, so a replica rebuilt from a snapshot validates new
// operations exactly like a replica that replayed the whole event log.

import { canonicalize, parseStrict, utf8Length } from './canonical.ts';
import { createEnvelope, DocState } from './document.ts';
import { isUuid, SyncError, type AtomTuple, type Envelope, type Scalar } from './envelope.ts';
import { LIMITS } from './limits.ts';
import { sha256Hex } from './sha256.ts';

export const SNAPSHOT_FORMAT = 'syncfabric.state.v1';

/** [actor, counter, index, parentKey, scalar, deleted 0|1] */
type AtomRow = [string, number, number, string, string, 0 | 1];
/** [key, value, deleted 0|1, clock, actor, counter] */
type RegisterRow = [string, Scalar, 0 | 1, number, string, number];
/** [actor, clocks, deps] */
type ActorRow = [string, number[], Record<string, number>[]];

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  doc: string;
  gen: number;
  atoms: AtomRow[];
  registers: RegisterRow[];
  actors: ActorRow[];
}

const byActor = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function toSnapshot(state: DocState): Snapshot {
  const atoms: AtomRow[] = [...state.atoms.values()]
    .sort((x, y) => byActor(x.id[0], y.id[0]) || x.id[1] - y.id[1] || x.id[2] - y.id[2])
    .map((a) => [a.id[0], a.id[1], a.id[2], a.parent, a.ch, a.deleted ? 1 : 0]);
  const registers: RegisterRow[] = [...state.registers.entries()]
    .sort((x, y) => byActor(x[0], y[0]))
    .map(([k, r]) => [k, r.value, r.deleted ? 1 : 0, r.version[0], r.version[1], r.version[2]]);
  const actors: ActorRow[] = [...state.actors.entries()]
    .sort((x, y) => byActor(x[0], y[0]))
    .map(([a, l]) => [a, [...l.clocks], l.deps.map((d) => ({ ...d }))]);
  return { format: SNAPSHOT_FORMAT, doc: state.doc, gen: state.gen, atoms, registers, actors };
}

/** Canonical bytes of a snapshot (what is stored and streamed). */
export function encodeSnapshot(state: DocState): string {
  return canonicalize(toSnapshot(state));
}

function bad(msg: string): never {
  throw new SyncError('INVALID_OP', `snapshot: ${msg}`);
}

/**
 * Rebuild a DocState from untrusted snapshot bytes. Structure is checked strictly and, when
 * `expectDigest` is given, the rebuilt state must hash to it (otherwise it is rejected).
 */
export function decodeSnapshot(text: string, expectDigest?: string): DocState {
  let raw: unknown;
  try {
    raw = parseStrict(text);
  } catch {
    bad('not canonical JSON');
  }
  const s = raw as Partial<Snapshot>;
  if (!s || typeof s !== 'object' || s.format !== SNAPSHOT_FORMAT) bad('unknown format');
  if (!isUuid(s.doc) || !Number.isSafeInteger(s.gen) || (s.gen as number) < 1) bad('bad identity');
  if (!Array.isArray(s.atoms) || !Array.isArray(s.registers) || !Array.isArray(s.actors)) bad('missing sections');
  if (s.atoms.length > LIMITS.textAtomsPerGeneration) bad('too many atoms');
  const state = new DocState(s.doc as string, s.gen as number);
  const clocks = new Map<string, number[]>();
  for (const row of s.actors as unknown[]) {
    if (!Array.isArray(row) || row.length !== 3) bad('bad actor row');
    const [a, cl, deps] = row as [unknown, unknown, unknown];
    if (!isUuid(a) || !Array.isArray(cl) || !Array.isArray(deps) || cl.length !== deps.length) bad('bad actor row');
    if (!cl.every((c) => Number.isSafeInteger(c) && c >= 1)) bad('bad clock');
    state.restoreActor(a, cl as number[], deps as Record<string, number>[]);
    clocks.set(a, cl as number[]);
  }
  const keys = new Set<string>();
  for (const row of s.atoms as unknown[]) {
    if (!Array.isArray(row) || row.length !== 6) bad('bad atom row');
    keys.add(`${row[0]}:${row[1]}:${row[2]}`);
  }
  for (const row of s.atoms as unknown[]) {
    const [a, n, i, parent, ch, del] = row as [string, number, number, string, string, number];
    const clock = clocks.get(a)?.[n - 1];
    if (clock === undefined) bad('atom from unknown operation');
    if (typeof parent !== 'string' || (parent !== 'ROOT' && !keys.has(parent))) bad('atom parent is unknown');
    if (typeof ch !== 'string' || [...ch].length !== 1) bad('atom must hold one scalar');
    state.restoreAtom([a, n, i] as AtomTuple, parent, ch, del === 1, clock);
  }
  for (const row of s.registers as unknown[]) {
    if (!Array.isArray(row) || row.length !== 6) bad('bad register row');
    const [k, v, del, clock, a, n] = row as RegisterRow;
    if (typeof k !== 'string' || !isUuid(a)) bad('bad register row');
    state.restoreRegister(k, v, del === 1, [clock, a, n]);
  }
  state.rebuildChildren();
  if (expectDigest !== undefined && state.digest() !== expectDigest) bad('digest mismatch');
  return state;
}

/** Split snapshot bytes into transport chunks (plan: <= 40 KiB raw per chunk). */
export function chunkText(text: string, maxBytes = 40 * 1024): string[] {
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of text) {
    const b = utf8Length(ch);
    if (bytes + b > maxBytes) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  if (cur || out.length === 0) out.push(cur);
  return out;
}

export const snapshotHash = (text: string): string => sha256Hex(text);

/**
 * Server-authored operations that recreate a visible projection in a fresh generation
 * (plan "Rollover": successor seeded by server-authored operations, each <= 256 scalars).
 */
export function seedEnvelopes(doc: string, gen: number, actor: string, text: string, map: Record<string, Scalar>): Envelope[] {
  const state = new DocState(doc, gen);
  const out: Envelope[] = [];
  const push = (op: Envelope['op']) => {
    const env = createEnvelope(state, actor, op);
    state.apply(env);
    out.push(env);
  };
  const chars = [...text];
  let anchor: AtomTuple | 'ROOT' = 'ROOT';
  for (let i = 0; i < chars.length; i += LIMITS.scalarsPerInsert) {
    const chunk = chars.slice(i, i + LIMITS.scalarsPerInsert);
    push({ kind: 'insert', after: anchor, text: chunk.join('') });
    anchor = [actor, out.length, chunk.length - 1];
  }
  for (const key of Object.keys(map).sort()) push({ kind: 'mapSet', key, value: map[key]! });
  return out;
}
