// The deterministic CRDT document: an RGA-style sequence of Unicode scalars plus a
// flat last-writer-wins map (plan S04 "Sequence CRDT" and "Register map and state hash").
// No clocks, randomness, I/O or Date.now() in here: same accepted ops => same state.

import { canonicalize, compareUtf8 } from './canonical.ts';
import { sha256Hex } from './sha256.ts';
import { LIMITS } from './limits.ts';
import {
  atomKey,
  refKey,
  SyncError,
  type AtomRef,
  type AtomTuple,
  type Envelope,
  type Scalar,
} from './envelope.ts';

/** Version tuple (clock, actor, counter, index). Unique per atom; total order. */
type Version = [clock: number, actor: string, counter: number, index: number];

interface Atom {
  id: AtomTuple;
  parent: string; // key of the parent atom, or ROOT
  ch: string; // one Unicode scalar value
  version: Version;
  deleted: boolean;
}

interface Register {
  value: Scalar;
  deleted: boolean;
  version: [clock: number, actor: string, counter: number];
}

interface ActorLog {
  clocks: number[]; // clocks[k-1] = clock of op (actor, k)
  deps: Record<string, number>[]; // deps[k-1] = declared deps of op (actor, k)
}

function compareVersion(a: Version, b: Version): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] - b[2];
  return a[3] - b[3];
}

function compareRegister(a: Register['version'], b: Register['version']): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return a[2] - b[2];
}

export interface Projection {
  text: string;
  map: Record<string, Scalar>;
}

export class DocState {
  readonly atoms = new Map<string, Atom>();
  /** parent key -> child keys, sorted by descending version (newest first). */
  readonly children = new Map<string, string[]>();
  readonly registers = new Map<string, Register>();
  readonly actors = new Map<string, ActorLog>();
  private visibleCache: { key: string; ch: string }[] | null = null;
  /** atom key -> number of visible atoms up to and including it in document order (tombstones included). */
  private rankCache: Map<string, number> | null = null;

  constructor(
    readonly doc: string,
    readonly gen: number,
  ) {}

  /** Highest accepted counter per actor (the causal frontier). */
  frontier(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [a, log] of this.actors) out[a] = log.clocks.length;
    return out;
  }

  counterOf(actor: string): number {
    return this.actors.get(actor)?.clocks.length ?? 0;
  }

  clockOf(actor: string, k: number): number | undefined {
    return this.actors.get(actor)?.clocks[k - 1];
  }

  /** Clock a new op would need for the given dependency vector. */
  clockFor(deps: Record<string, number>): number {
    let max = 0;
    for (const [a, k] of Object.entries(deps)) max = Math.max(max, this.clockOf(a, k) ?? 0);
    return max + 1;
  }

  has(env: Envelope): boolean {
    return this.counterOf(env.actor) >= env.n;
  }

  /**
   * Full semantic validation against this (authoritative) state. Throws SyncError.
   * Checks: identity, contiguous counter, causal closure of deps, clock, references, limits.
   */
  validate(env: Envelope): void {
    if (env.doc !== this.doc) throw new SyncError('INVALID_OP', 'operation is for another document');
    if (env.gen !== this.gen) throw new SyncError('GEN_CHANGED', `document is at generation ${this.gen}`);
    const have = this.counterOf(env.actor);
    if (env.n <= have) throw new SyncError('ACTOR_CONFLICT', 'counter already used');
    if (env.n > have + 1) throw new SyncError('DEPENDENCY_GAP', `expected counter ${have + 1}`);
    if (!this.actors.has(env.actor) && this.actors.size >= LIMITS.actorsPerGeneration) {
      throw new SyncError('LIMIT_REACHED', 'actor limit for this generation');
    }
    // Every declared dependency must be accepted, and the vector must be causally closed.
    for (const [d, k] of Object.entries(env.deps)) {
      if (this.counterOf(d) < k) throw new SyncError('DEPENDENCY_GAP', `missing dependency ${d}:${k}`);
      const theirDeps = this.actors.get(d)!.deps[k - 1]!;
      for (const [d2, k2] of Object.entries(theirDeps)) {
        if ((env.deps[d2] ?? 0) < k2) throw new SyncError('INVALID_OP', 'dependency vector is not causally closed');
      }
    }
    if (env.clock !== this.clockFor(env.deps)) throw new SyncError('INVALID_OP', 'clock does not match declared frontier');
    const covered = (id: AtomTuple) =>
      (id[0] === env.actor ? id[1] < env.n : (env.deps[id[0]] ?? 0) >= id[1]) && this.atoms.has(atomKey(id));
    const op = env.op;
    switch (op.kind) {
      case 'insert':
        if (op.after !== 'ROOT' && !covered(op.after)) throw new SyncError('INVALID_OP', 'anchor is unknown or outside deps');
        if (this.atoms.size + [...op.text].length > LIMITS.textAtomsPerGeneration) {
          throw new SyncError('LIMIT_REACHED', 'text atom limit for this generation');
        }
        break;
      case 'delete':
        for (const id of op.ids) if (!covered(id)) throw new SyncError('INVALID_OP', 'deleted atom is unknown or outside deps');
        break;
      case 'mapSet':
        if (!this.registers.has(op.key) && this.registers.size >= LIMITS.mapKeysPerGeneration) {
          throw new SyncError('LIMIT_REACHED', 'map key limit for this generation');
        }
        break;
      case 'mapDelete':
        break;
    }
  }

  /** Apply a causally ready op. Returns false if it was already applied. */
  apply(env: Envelope): boolean {
    if (this.has(env)) return false;
    if (env.n !== this.counterOf(env.actor) + 1) throw new SyncError('DEPENDENCY_GAP', 'op applied out of causal order');
    let log = this.actors.get(env.actor);
    if (!log) this.actors.set(env.actor, (log = { clocks: [], deps: [] }));
    log.clocks.push(env.clock);
    log.deps.push(env.deps);

    const op = env.op;
    if (op.kind === 'insert') {
      const root = refKey(op.after);
      let parent = root;
      let index = 0;
      let firstSlot = -1;
      const added: { key: string; ch: string }[] = [];
      for (const ch of op.text) {
        const id: AtomTuple = [env.actor, env.n, index];
        const key = atomKey(id);
        const atom: Atom = { id, parent, ch, version: [env.clock, env.actor, env.n, index], deleted: false };
        this.atoms.set(key, atom);
        const slot = this.insertChild(parent, key, atom.version);
        if (index === 0) firstSlot = slot;
        added.push({ key, ch });
        parent = key;
        index++;
      }
      // Fast path (local typing, and most remote inserts): when the new run became the first
      // child of a visible parent, preorder puts it right after that parent, so the cached
      // visible list can be patched instead of rebuilt by walking the whole tree.
      const cache = this.visibleCache;
      this.visibleCache = null;
      if (cache && firstSlot === 0) {
        let at = -1;
        if (root === 'ROOT') at = 0;
        else if (!this.atoms.get(root)!.deleted) {
          for (let i = cache.length - 1; i >= 0; i--) {
            if (cache[i]!.key === root) {
              at = i + 1;
              break;
            }
          }
        }
        if (at >= 0) {
          // A new array: callers may still hold the previous one.
          this.visibleCache = cache.slice(0, at).concat(added, cache.slice(at));
        }
      }
      this.rankCache = null;
    } else if (op.kind === 'delete') {
      for (const id of op.ids) {
        const atom = this.atoms.get(atomKey(id));
        if (atom && !atom.deleted) {
          atom.deleted = true;
          this.visibleCache = null;
          this.rankCache = null;
        }
      }
    } else {
      const version: Register['version'] = [env.clock, env.actor, env.n];
      const cur = this.registers.get(op.key);
      if (!cur || compareRegister(version, cur.version) > 0) {
        this.registers.set(op.key, {
          value: op.kind === 'mapSet' ? op.value : null,
          deleted: op.kind === 'mapDelete',
          version,
        });
      }
    }
    return true;
  }

  /** Number of atoms (visible and deleted). */
  atomCount(): number {
    return this.atoms.size;
  }

  /** Total number of accepted operations in this state. */
  opCount(): number {
    let n = 0;
    for (const l of this.actors.values()) n += l.clocks.length;
    return n;
  }

  /**
   * Visible index of a cursor anchored just after atom `key` ('ROOT' = start of text).
   * Works for deleted anchors too: the cursor falls back to where the deleted character was
   * (plan S05 "Cursor anchors resolve after deletions using documented fallback").
   * Unknown anchors resolve to null.
   */
  indexAfter(key: string): number | null {
    if (key === 'ROOT') return 0;
    if (!this.atoms.has(key)) return null;
    if (!this.rankCache) {
      const rank = new Map<string, number>();
      let visible = 0;
      const stack: string[] = [...(this.children.get('ROOT') ?? [])].reverse();
      while (stack.length) {
        const k = stack.pop()!;
        if (!this.atoms.get(k)!.deleted) visible++;
        rank.set(k, visible);
        const kids = this.children.get(k);
        if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
      }
      this.rankCache = rank;
    }
    return this.rankCache.get(key) ?? null;
  }

  /** Anchor key for a cursor at visible index `index` (the atom just before it, or ROOT). */
  anchorAt(index: number): string {
    if (index <= 0) return 'ROOT';
    const vis = this.visible();
    return vis[Math.min(index, vis.length) - 1]!.key;
  }

  /** Last known clock and dependency vector of every actor (enough to create new envelopes). */
  actorLog(actor: string): { clocks: readonly number[]; deps: readonly Record<string, number>[] } | undefined {
    return this.actors.get(actor);
  }

  /** @internal used by snapshot restore */
  restoreAtom(id: AtomTuple, parent: string, ch: string, deleted: boolean, clock: number) {
    const key = atomKey(id);
    this.atoms.set(key, { id, parent, ch, version: [clock, id[0], id[1], id[2]], deleted });
  }

  /** @internal used by snapshot restore */
  restoreRegister(key: string, value: Scalar, deleted: boolean, version: [number, string, number]) {
    this.registers.set(key, { value, deleted, version });
  }

  /** @internal used by snapshot restore */
  restoreActor(actor: string, clocks: number[], deps: Record<string, number>[]) {
    this.actors.set(actor, { clocks, deps });
  }

  /** @internal used by snapshot restore: rebuild child order from atom versions. */
  rebuildChildren() {
    this.children.clear();
    for (const [key, atom] of this.atoms) this.insertChild(atom.parent, key, atom.version);
    this.visibleCache = null;
    this.rankCache = null;
  }

  private insertChild(parent: string, key: string, version: Version): number {
    let list = this.children.get(parent);
    if (!list) this.children.set(parent, (list = []));
    // binary search for descending order
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareVersion(this.atoms.get(list[mid]!)!.version, version) > 0) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, key);
    return lo;
  }

  /** Visible atoms in document order (iterative preorder; no recursion). */
  visible(): { key: string; ch: string }[] {
    if (this.visibleCache) return this.visibleCache;
    const out: { key: string; ch: string }[] = [];
    const stack: string[] = [...(this.children.get('ROOT') ?? [])].reverse();
    while (stack.length) {
      const key = stack.pop()!;
      const atom = this.atoms.get(key)!;
      if (!atom.deleted) out.push({ key, ch: atom.ch });
      const kids = this.children.get(key);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
    this.visibleCache = out;
    return out;
  }

  text(): string {
    return this.visible().map((v) => v.ch).join('');
  }

  mapEntries(): Record<string, Scalar> {
    const out: Record<string, Scalar> = {};
    for (const key of [...this.registers.keys()].sort(compareUtf8)) {
      const r = this.registers.get(key)!;
      if (!r.deleted) out[key] = r.value;
    }
    return out;
  }

  projection(): Projection {
    return { text: this.text(), map: this.mapEntries() };
  }

  atomTuple(key: string): AtomTuple {
    const a = this.atoms.get(key);
    if (!a) throw new Error(`unknown atom ${key}`);
    return a.id;
  }

  /** Canonical full semantic state (tombstones and versions included). */
  canonicalState() {
    const text = [...this.atoms.values()]
      .sort((a, b) => (a.id[0] !== b.id[0] ? (a.id[0] < b.id[0] ? -1 : 1) : a.id[1] - b.id[1] || a.id[2] - b.id[2]))
      .map((a) => [a.id, a.parent, a.ch, a.deleted]);
    const map = [...this.registers.entries()]
      .sort((a, b) => compareUtf8(a[0], b[0]))
      .map(([k, r]) => [k, r.value, r.deleted, r.version]);
    return { v: 1, doc: this.doc, gen: this.gen, state: { text, map, frontier: this.frontier() } };
  }

  /** SHA-256 over the canonical state. Equal digests == identical replicas. */
  digest(): string {
    return sha256Hex(canonicalize(this.canonicalState()));
  }

  clone(): DocState {
    const s = new DocState(this.doc, this.gen);
    for (const [k, a] of this.atoms) s.atoms.set(k, { ...a });
    for (const [k, list] of this.children) s.children.set(k, [...list]);
    for (const [k, r] of this.registers) s.registers.set(k, { ...r });
    for (const [k, l] of this.actors) s.actors.set(k, { clocks: [...l.clocks], deps: [...l.deps] });
    return s;
  }
}

/** Build the envelope for a new local op on top of `state` (the creator's current view). */
export function createEnvelope(state: DocState, actor: string, op: Envelope['op']): Envelope {
  const deps = state.frontier();
  for (const [a, k] of Object.entries(deps)) if (k === 0) delete deps[a];
  const n = state.counterOf(actor) + 1;
  if (n === 1) delete deps[actor];
  const clock = state.clockFor(deps);
  return { v: 1, doc: state.doc, gen: state.gen, actor, n, deps, clock, op };
}

export type { AtomRef };
