# Changelog

## 0.2.0 (2026-12-18)

A large step towards the full design plan: most of its eighteen components now work end to end.

### Added
- **Web console** (React 19, esbuild): Studio with documents, members, invites and a map panel;
  a two-user offline lab with IndexedDB journals and peer carets; a history browser with
  revisions and receipts; and an operations dashboard with latency, counters, replicas and rooms.
- **Checkpoints and generations**: verified checkpoints every N events, manual checkpoints,
  generation rollover with archived history, and clients that follow a rollover on their own.
- **Snapshot transfer**: cold or far-behind clients get the latest verified checkpoint in chunks,
  then only the event tail.
- **Presence**: anchored carets and status with a 30-second expiry, rate limit and cross-replica
  delivery.
- **Horizontal fanout**: transactional outbox, PostgreSQL `LISTEN/NOTIFY` and in-memory brokers,
  durable head poll as the fallback, replica heartbeats.
- **Backpressure**: admission semaphore with `BUSY`, per-socket submit and presence rate limits,
  per-user connection caps, slow-consumer close, graceful drain with 1012 closes.
- **Lifecycle**: schema migrations (v2), `migrate`, `verify`, `backup` and `restore` commands,
  portable export and import, invites, archiving, an audit log and `If-Match` policy revisions.
- **Observability**: Prometheus metrics, `traceparent` propagation, operator role and overview.
- **SDK**: `IndexedDBJournal`, presence API, local compaction into a verified base, snapshot
  acceptance, rollover handling, `resetFromServer()`.
- JSON Schema for every WebSocket frame (`docs/protocol.schema.json`).
- Benchmarks against Yjs plus admission and end-to-end latency (`npm run bench`), with charts.
- Dockerfile, Docker Compose with a two-replica PostgreSQL cluster profile, GitHub Actions CI,
  ESLint.
- Docs: architecture, protocol, operations, benchmarks, plan coverage and three ADRs.
- Tests grew from 20 to 327.

### Fixed
- A frame over 64 KiB raised an unhandled WebSocket error that crashed the replica. It is now
  refused with close code 1009 and counted.
- A replica without a broker could claim and retire outbox rows before replicas with a broker
  published them, so cross-replica edits fell back to the slower poll. Such a replica now leaves
  fresh rows alone for 10 seconds.
- Local typing rebuilt the whole visible order on every keystroke. Inserts at the front of a
  parent now patch the cache in place, which makes typing 10,000 characters about 16 times faster.

## 0.1.0-beta (2026-12-17)

First working slice of the design plan.

- Core: canonical JSON codec with strict parser, SHA-256, causal envelope, RGA-style text CRDT,
  LWW map, state digest, independent oracle reducer.
- Server: Express control plane, `syncfabric.v1` WebSocket sync, row-locked admission with durable
  receipts, single-use tickets, roles, revocation, history and export, PGlite or PostgreSQL.
- SDK: journal-first offline queue, speculative view, exact replay on reconnect, recovery export;
  memory, localStorage and file journals.
- Demos: two-pane browser demo and scripted terminal demo.
- 20 tests, including a 150-schedule convergence property test and a two-replica PostgreSQL test.
