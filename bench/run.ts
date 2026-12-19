// SyncFabric benchmarks (plan "Performance and capacity": proposed targets). Three questions, all measured on this machine:
//   1. Core: how fast does the sequence CRDT apply local typing and remote events, and how
//      big is a snapshot, next to Yjs doing the same edits?
//   2. Admission: how many envelopes per second does one replica accept into the database?
//   3. End to end: how long from one client's keystroke to another client seeing it?
//
//   npm run bench               full run, writes docs/benchmarks.md and docs/bench/*.svg
//   npm run bench -- --quick    small run for CI, prints results only
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import * as Y from 'yjs';
import { createEnvelope, DocState, encodeSnapshot, decodeSnapshot, type Envelope } from '../src/core/index.ts';
import { startServer } from '../src/server/app.ts';
import { api, httpAuth, MemoryJournal, SyncClient } from '../src/sdk/index.ts';

const quick = process.argv.includes('--quick');
const write = !quick && !process.argv.includes('--no-write');
const N = quick ? 1000 : 10_000;
const ROUNDS = quick ? 30 : 300;
const ADMIT = quick ? 200 : 2000;

const ms = (t: number) => Math.round(t * 100) / 100;
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const rand = (() => {
  let x = 0x9e3779b9;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
})();

// ---- 1. core vs Yjs ----------------------------------------------------------------------
function coreBench() {
  const doc = '00000000-0000-4000-8000-000000000001';
  const actor = '00000000-0000-4000-8000-0000000000a1';
  const positions = Array.from({ length: N }, (_, i) => (i < 10 ? 0 : Math.floor(rand() * i)));

  // SyncFabric: local typing at random positions, one envelope per character.
  const sf = new DocState(doc, 1);
  const envs: Envelope[] = [];
  let t = performance.now();
  for (let i = 0; i < N; i++) {
    const vis = sf.visible();
    const p = positions[i]!;
    const after = p === 0 ? 'ROOT' : sf.atomTuple(vis[p - 1]!.key);
    const env = createEnvelope(sf, actor, { kind: 'insert', after, text: 'x' });
    sf.apply(env);
    envs.push(env);
  }
  const sfLocal = performance.now() - t;

  // Remote apply: a fresh replica receives the same envelopes.
  const remote = new DocState(doc, 1);
  t = performance.now();
  for (const e of envs) remote.apply(e);
  const sfRemote = performance.now() - t;
  if (remote.digest() !== sf.digest()) throw new Error('replicas diverged');

  t = performance.now();
  const snap = encodeSnapshot(sf);
  const sfEncode = performance.now() - t;
  t = performance.now();
  decodeSnapshot(snap, sf.digest());
  const sfDecode = performance.now() - t;

  // Yjs: the same edits.
  const yd = new Y.Doc();
  const yt = yd.getText('t');
  const updates: Uint8Array[] = [];
  yd.on('update', (u: Uint8Array) => updates.push(u));
  t = performance.now();
  for (let i = 0; i < N; i++) yt.insert(positions[i]!, 'x');
  const yLocal = performance.now() - t;
  const yr = new Y.Doc();
  t = performance.now();
  for (const u of updates) Y.applyUpdate(yr, u);
  const yRemote = performance.now() - t;
  t = performance.now();
  const ysnap = Y.encodeStateAsUpdate(yd);
  const yEncode = performance.now() - t;
  t = performance.now();
  Y.applyUpdate(new Y.Doc(), ysnap);
  const yDecode = performance.now() - t;
  if (yr.getText('t').toString().length !== N) throw new Error('yjs diverged');

  return {
    n: N,
    rows: [
      { metric: `Local typing, ${N} chars (ms)`, sf: ms(sfLocal), yjs: ms(yLocal) },
      { metric: `Remote apply, ${N} events (ms)`, sf: ms(sfRemote), yjs: ms(yRemote) },
      { metric: 'Snapshot encode (ms)', sf: ms(sfEncode), yjs: ms(yEncode) },
      { metric: 'Snapshot decode + verify (ms)', sf: ms(sfDecode), yjs: ms(yDecode) },
      { metric: 'Snapshot size (KiB)', sf: ms(Buffer.byteLength(snap) / 1024), yjs: ms(ysnap.byteLength / 1024) },
      { metric: 'Message size per edit (bytes)', sf: pct(envs.map((e) => Buffer.byteLength(JSON.stringify(e))), 50), yjs: pct(updates.map((u) => u.byteLength), 50) },
    ],
  };
}

// ---- 2 and 3. a real replica ----------------------------------------------------------------
const TOK = { ada: 'bench-token-ada-000000000', grace: 'bench-token-grace-0000000' };

async function serverBench() {
  const server = await startServer({
    port: 0,
    pollMs: 1000,
    users: [
      { id: 'ada', name: 'Ada', token: TOK.ada },
      { id: 'grace', name: 'Grace', token: TOK.grace },
    ],
    sync: { submitsPerSecond: 100_000 },
  });
  try {
    const ada = api(server.url, TOK.ada);
    const ws = await ada.createWorkspace('Bench');
    const doc = (await ada.createDocument(ws.id, 'Bench')).id;
    await ada.setMember(doc, 'grace', 'editor');

    // Admission throughput straight into the store (no sockets): one actor appending.
    const { actor } = await ada.registerActor(doc);
    const state = new DocState(doc, 1);
    let after: 'ROOT' | [string, number, number] = 'ROOT';
    const t0 = performance.now();
    for (let i = 0; i < ADMIT; i++) {
      const env = createEnvelope(state, actor, { kind: 'insert', after, text: 'a' });
      state.apply(env);
      after = [actor, env.n, 0];
      await server.store.admit({ id: 'ada', name: 'Ada' }, doc, env);
    }
    const admitMs = performance.now() - t0;

    // End to end: Ada types one character, time until Grace's client shows it.
    const open = (user: 'ada' | 'grace') => SyncClient.open({ url: server.wsUrl, doc, auth: httpAuth(server.url, TOK[user], doc), journal: new MemoryJournal() });
    const a = await open('ada');
    const g = await open('grace');
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 10_000;
      while (!cond()) {
        if (Date.now() > end) throw new Error('timed out');
        await new Promise((r) => setImmediate(r));
      }
    };
    await until(() => a.status().state === 'ONLINE' && g.status().state === 'ONLINE');
    const lat: number[] = [];
    const ack: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const target = g.text.length() + 1;
      const s = performance.now();
      await a.text.insertAt(0, 'k');
      const flushed = a.flush().then(() => ack.push(performance.now() - s));
      await until(() => g.text.length() === target);
      lat.push(performance.now() - s);
      await flushed;
    }
    await Promise.all([a.close(), g.close()]);
    return {
      admitted: ADMIT,
      admitPerSec: Math.round((ADMIT / admitMs) * 1000),
      admitMeanMs: ms(admitMs / ADMIT),
      rounds: ROUNDS,
      e2e: { p50: ms(pct(lat, 50)), p95: ms(pct(lat, 95)), p99: ms(pct(lat, 99)), max: ms(Math.max(...lat)) },
      ack: { p50: ms(pct(ack, 50)), p95: ms(pct(ack, 95)), p99: ms(pct(ack, 99)) },
      latencies: lat,
    };
  } finally {
    await server.close();
  }
}

// ---- charts (plain SVG, readable on light and dark GitHub themes) --------------------------
function barChart(title: string, rows: { metric: string; sf: number; yjs: number }[]) {
  const W = 760, rowH = 46, top = 48, left = 300, barMax = 400;
  const H = top + rows.length * rowH + 30;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="13">`);
  parts.push(`<rect width="${W}" height="${H}" rx="10" fill="#ffffff"/>`);
  parts.push(`<text x="20" y="28" font-size="15" font-weight="600" fill="#1f2328">${title}</text>`);
  parts.push(`<rect x="${W - 210}" y="16" width="12" height="12" rx="2" fill="#2f6feb"/><text x="${W - 192}" y="27" fill="#1f2328">SyncFabric</text>`);
  parts.push(`<rect x="${W - 105}" y="16" width="12" height="12" rx="2" fill="#bf8700"/><text x="${W - 87}" y="27" fill="#1f2328">Yjs</text>`);
  rows.forEach((r, i) => {
    const y = top + i * rowH;
    const max = Math.max(r.sf, r.yjs) || 1;
    parts.push(`<text x="20" y="${y + 22}" fill="#1f2328">${r.metric}</text>`);
    for (const [j, [v, color]] of ([[r.sf, '#2f6feb'], [r.yjs, '#bf8700']] as const).entries()) {
      const w = Math.max(2, (v / max) * barMax * 0.82);
      parts.push(`<rect x="${left}" y="${y + 6 + j * 17}" width="${w.toFixed(1)}" height="14" rx="3" fill="${color}"/>`);
      parts.push(`<text x="${left + w + 6}" y="${y + 17 + j * 17}" fill="#57606a">${v}</text>`);
    }
  });
  parts.push(`<text x="20" y="${H - 10}" font-size="11" fill="#57606a">Shorter is better. Same edits, same machine, one run of npm run bench.</text>`);
  parts.push('</svg>');
  return parts.join('\n');
}

function histogram(title: string, xs: number[]) {
  const W = 720, H = 260, left = 50, bottom = 40, top = 44;
  const hi = Math.ceil(pct(xs, 99) * 1.2) || 1;
  const bins = 30;
  const counts = new Array(bins).fill(0) as number[];
  for (const x of xs) counts[Math.min(bins - 1, Math.floor((x / hi) * bins))]!++;
  const cmax = Math.max(...counts);
  const bw = (W - left - 20) / bins;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="12">`,
    `<rect width="${W}" height="${H}" rx="10" fill="#ffffff"/>`,
    `<text x="20" y="28" font-size="15" font-weight="600" fill="#1f2328">${title}</text>`,
  ];
  counts.forEach((c, i) => {
    const h = (c / cmax) * (H - top - bottom);
    parts.push(`<rect x="${(left + i * bw + 1).toFixed(1)}" y="${(H - bottom - h).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="#2f6feb"/>`);
  });
  for (const p of [50, 95, 99]) {
    const v = pct(xs, p);
    const x = left + (v / hi) * (W - left - 20);
    parts.push(`<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${top}" y2="${H - bottom}" stroke="#cf222e" stroke-dasharray="4 3"/>`);
    parts.push(`<text x="${(x + 4).toFixed(1)}" y="${top + 12 + (p === 95 ? 14 : p === 99 ? 28 : 0)}" fill="#cf222e">p${p} ${ms(v)} ms</text>`);
  }
  parts.push(`<line x1="${left}" x2="${W - 20}" y1="${H - bottom}" y2="${H - bottom}" stroke="#d0d7de"/>`);
  for (let i = 0; i <= 4; i++) {
    const v = (hi / 4) * i;
    const x = left + (v / hi) * (W - left - 20);
    parts.push(`<text x="${x.toFixed(1)}" y="${H - bottom + 16}" text-anchor="middle" fill="#57606a">${ms(v)} ms</text>`);
  }
  parts.push(`<text x="20" y="${H - 8}" font-size="11" fill="#57606a">${xs.length} keystrokes, client A to client B through one replica (WebSocket + embedded PGlite).</text>`);
  parts.push('</svg>');
  return parts.join('\n');
}

// ---- main ----------------------------------------------------------------------------------
const core = coreBench();
console.log(`\nCore CRDT vs Yjs (${core.n} edits)`);
console.table(core.rows);
const srv = await serverBench();
console.log(`Admission: ${srv.admitted} envelopes at ${srv.admitPerSec}/s (${srv.admitMeanMs} ms each, embedded PGlite)`);
console.log(`Keystroke to other client (${srv.rounds} rounds): p50 ${srv.e2e.p50} ms, p95 ${srv.e2e.p95} ms, p99 ${srv.e2e.p99} ms`);
console.log(`Keystroke to durable receipt: p50 ${srv.ack.p50} ms, p95 ${srv.ack.p95} ms`);

if (write) {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const dir = path.join(root, 'docs', 'bench');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'core-vs-yjs.svg'), barChart(`Core CRDT vs Yjs, ${core.n} random-position inserts`, core.rows));
  fs.writeFileSync(path.join(dir, 'e2e-latency.svg'), histogram('Keystroke to other client, one replica', srv.latencies));
  const machine = `${os.cpus()[0]?.model ?? 'unknown CPU'} x${os.cpus().length}, Node ${process.versions.node}, ${os.platform()}`;
  const md = `# Benchmarks

Measured with \`npm run bench\` on ${new Date().toISOString().slice(0, 10)}, ${machine}.
Numbers are from one run on a shared cloud machine, so treat them as rough. Re-run on your own machine; \`npm run bench -- --quick\` is the small version CI runs.

## Core CRDT next to Yjs

Both libraries apply the same ${core.n} single-character inserts at random positions.
SyncFabric's core is a plain RGA in TypeScript with canonical JSON envelopes and SHA-256 digests;
Yjs is a heavily optimised binary CRDT. The point is not to beat Yjs, it is to show the core is
fast enough for documents of this size and to be honest about where it pays for being
verifiable (bigger messages, slower local typing).

![Core vs Yjs](bench/core-vs-yjs.svg)

| Metric | SyncFabric | Yjs |
| --- | ---: | ---: |
${core.rows.map((r) => `| ${r.metric} | ${r.sf} | ${r.yjs} |`).join('\n')}

## Admission

${srv.admitted} envelopes admitted one by one into embedded PGlite (row-locked transaction, receipt,
dedupe, outbox row, checkpoint every 1000): **${srv.admitPerSec} envelopes/s**, ${srv.admitMeanMs} ms each.
PostgreSQL on real disks will differ; admission is the place to scale out with more replicas.

## Keystroke to another client

Two SDK clients on one replica, ${srv.rounds} keystrokes. Time from Ada's \`insertAt\` to Grace's
client showing the character, and to Ada holding a durable receipt.

![End-to-end latency](bench/e2e-latency.svg)

| | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Keystroke to other client (ms) | ${srv.e2e.p50} | ${srv.e2e.p95} | ${srv.e2e.p99} |
| Keystroke to durable receipt (ms) | ${srv.ack.p50} | ${srv.ack.p95} | ${srv.ack.p99} |

The plan's proposed targets are p95 durable ACK at most 250 ms and p95 online remote propagation at
most 500 ms (2.5 s in polling mode). These are loopback numbers with one replica and no load, so they
only show that the replica adds little on top of the network; they are not a load test.
`;
  fs.writeFileSync(path.join(root, 'docs', 'benchmarks.md'), md);
  console.log('\nwrote docs/benchmarks.md and docs/bench/*.svg');
}
process.exit(0);
