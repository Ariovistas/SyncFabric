# Benchmarks

Measured with `npm run bench` on 2026-12-18, Intel(R) Xeon(R) Processor @ 2.10GHz x4, Node 22.23.5, linux.
Numbers are from one run on a shared cloud machine, so treat them as rough. Re-run on your own machine; `npm run bench -- --quick` is the small version CI runs.

## Core CRDT next to Yjs

Both libraries apply the same 10000 single-character inserts at random positions.
SyncFabric's core is a plain RGA in TypeScript with canonical JSON envelopes and SHA-256 digests;
Yjs is a heavily optimised binary CRDT. The point is not to beat Yjs, it is to show the core is
fast enough for documents of this size and to be honest about where it pays for being
verifiable (bigger messages, slower local typing).

![Core vs Yjs](bench/core-vs-yjs.svg)

| Metric | SyncFabric | Yjs |
| --- | ---: | ---: |
| Local typing, 10000 chars (ms) | 522.03 | 140.38 |
| Remote apply, 10000 events (ms) | 20.89 | 82.08 |
| Snapshot encode (ms) | 18.8 | 10.28 |
| Snapshot decode + verify (ms) | 138.36 | 17.43 |
| Snapshot size (KiB) | 1467 | 164.54 |
| Message size per edit (bytes) | 272 | 27 |

## Admission

2000 envelopes admitted one by one into embedded PGlite (row-locked transaction, receipt,
dedupe, outbox row, checkpoint every 1000): **476 envelopes/s**, 2.1 ms each.
PostgreSQL on real disks will differ; admission is the place to scale out with more replicas.

## Keystroke to another client

Two SDK clients on one replica, 300 keystrokes. Time from Ada's `insertAt` to Grace's
client showing the character, and to Ada holding a durable receipt.

![End-to-end latency](bench/e2e-latency.svg)

| | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Keystroke to other client (ms) | 11.62 | 17.69 | 22.73 |
| Keystroke to durable receipt (ms) | 9.54 | 15.05 | 20.46 |

The plan's proposed targets are p95 durable ACK at most 250 ms and p95 online remote propagation at
most 500 ms (2.5 s in polling mode). These are loopback numbers with one replica and no load, so they
only show that the replica adds little on top of the network; they are not a load test.
