// Independent slow reference reducer (plan S04 "Independent oracle").
// It rebuilds the document from the complete set of valid ops with its own
// tree building, sorting and traversal. It must NOT call DocState.

import type { Envelope, Scalar } from './envelope.ts';

export function oracleProjection(ops: Envelope[]): { text: string; map: Record<string, Scalar> } {
  type Node = { key: string; parent: string; ch: string; clock: number; actor: string; n: number; i: number };
  const nodes: Node[] = [];
  const dead = new Set<string>();
  const regs: { key: string; value: Scalar; del: boolean; clock: number; actor: string; n: number }[] = [];

  for (const e of ops) {
    const op = e.op;
    if (op.kind === 'insert') {
      const chars = Array.from(op.text);
      chars.forEach((ch, i) => {
        const parent = i === 0 ? (op.after === 'ROOT' ? 'ROOT' : op.after.join(':')) : `${e.actor}:${e.n}:${i - 1}`;
        nodes.push({ key: `${e.actor}:${e.n}:${i}`, parent, ch, clock: e.clock, actor: e.actor, n: e.n, i });
      });
    } else if (op.kind === 'delete') {
      for (const id of op.ids) dead.add(id.join(':'));
    } else {
      regs.push({ key: op.key, value: op.kind === 'mapSet' ? op.value : null, del: op.kind === 'mapDelete', clock: e.clock, actor: e.actor, n: e.n });
    }
  }

  // Newer first: a positive result means x should come before y.
  const newer = (x: Node, y: Node): number => {
    if (x.clock !== y.clock) return y.clock - x.clock;
    if (x.actor !== y.actor) return x.actor > y.actor ? -1 : 1;
    if (x.n !== y.n) return y.n - x.n;
    return y.i - x.i;
  };
  let text = '';
  const walk = (parent: string) => {
    const kids = nodes.filter((nd) => nd.parent === parent).sort(newer);
    for (const k of kids) {
      if (!dead.has(k.key)) text += k.ch;
      walk(k.key);
    }
  };
  walk('ROOT');

  const winners = new Map<string, (typeof regs)[number]>();
  for (const r of regs) {
    const w = winners.get(r.key);
    const beats =
      !w || r.clock > w.clock || (r.clock === w.clock && (r.actor > w.actor || (r.actor === w.actor && r.n > w.n)));
    if (beats) winners.set(r.key, r);
  }
  const map: Record<string, Scalar> = {};
  for (const [k, w] of winners) if (!w.del) map[k] = w.value;
  return { text, map };
}
