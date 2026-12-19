# SyncFabric

[![CI](https://github.com/Ariovistas/SyncFabric/actions/workflows/ci.yml/badge.svg)](https://github.com/Ariovistas/SyncFabric/actions/workflows/ci.yml)
![Node 22](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-336791?logo=postgresql&logoColor=white)
![React 19 console](https://img.shields.io/badge/console-React%2019-149eca?logo=react&logoColor=white)
![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)

**Edit offline. Reconnect. Converge with evidence.**

SyncFabric is a sync backend and client SDK for collaborative apps. A Node.js server keeps the
accepted history of every document in PostgreSQL; a TypeScript SDK lets people keep editing while
offline, saves every edit to a local journal first, and replays the exact bytes on reconnect so
every replica ends up with the same state, checked by a SHA-256 digest rather than by eye.

It comes with a React console (a document studio, a two-user offline lab, a history browser and an
operations dashboard), a scripted end-to-end demo, a two-replica Docker Compose cluster,
benchmarks against Yjs and 327 automated tests.

![Two users on one document, converged with the same digest](docs/screenshots/lab.png)

| Studio | History | Operations |
| --- | --- | --- |
| ![Studio](docs/screenshots/studio.png) | ![History](docs/screenshots/history.png) | ![Operations](docs/screenshots/operations.png) |

---

## Try it in one minute

You need **Node.js 22.4 or newer**. No database to install: by default SyncFabric runs
[PGlite](https://pglite.dev), real PostgreSQL compiled to WebAssembly, inside the process.

```bash
npm ci
npm run demo:cli      # the whole story in the terminal, about 10 seconds
npm run demo          # the web console on http://127.0.0.1:8787
```

Or with Docker:

```bash
docker compose up --build                       # console on http://localhost:8787
docker compose --profile cluster up --build     # PostgreSQL + two replicas sharing it
```

### In the console

1. Open **Two-user lab**. Ada and Grace each have their own SDK client, WebSocket and IndexedDB
   journal, and each sees the other's caret.
2. Press **Go offline** on Grace. Type in both panes and set different themes.
3. Press **Go online**. Both panes merge, the badge turns green and shows one shared digest.
4. Open **History** to step through every accepted event with its receipt, or **Operations** for
   live admission latency, counters, replicas and open rooms.

The demo profile makes three local identities (Ada owner and operator, Grace editor, Lin viewer)
with fresh random tokens each start, and binds to `127.0.0.1` only.

## The scripted demo

`npm run demo:cli` runs eleven checks against a real server and real SDK clients:

```text
SyncFabric — scripted demo

1. Two clients open the same document on one server
  ✓ each edit got one durable SQL event + receipt (head 2)
2. Grace loses the network; both keep editing
  Grace  "* Shopping list:\n- eggs\n"  map={"theme":"blue"}  [OFFLINE_EDITABLE, head 2, queued 3]
  ✓ Grace has 3 edits saved in her local journal, not yet accepted
3. Grace reconnects: exact envelopes are replayed, remote events merged
  Ada    "* Shopping list:\n- eggs\n- milk\n"  map={"theme":"blue"}  [ONLINE, head 7, queued 0]
  Grace  "* Shopping list:\n- eggs\n- milk\n"  map={"theme":"blue"}  [ONLINE, head 7, queued 0]
  ✓ converged: identical state digest 572e57bab9ae98cc…
4. A retried operation returns its original receipt (no second event)
5. Restart the server: accepted text comes back from durable SQL
6. Permissions: a viewer cannot write; a revoked editor keeps their draft
  ✓ Grace: FORBIDDEN -> RECOVERY_REQUIRED; 1 unaccepted edit kept for export, nothing silently merged
7. Checkpoints: a cold device starts from a verified snapshot, not the whole log
  ✓ new device: base snapshot at seq 47, 0 events replayed after it
8. Presence: carets travel as anchors, never as text
9. Two replicas share one database; a broker outage only slows fanout
  ✓ edit on replica-a reached a client of replica-b in 129 ms (outbox hint)
  ✓ broker down: still delivered in 1299 ms by the durable head poll
10. Generation rollover: archive history, start fresh, clients follow
11. Backup and restore drill
  ✓ restored into an empty database and replayed: 3/3 documents verified, 0 problems
```

(Shortened. Digests change from run to run because actor ids are random; within a run every
replica agrees.)

## Features

- **Offline first.** Every edit is written to a local journal (IndexedDB, localStorage, a file in
  Node, or memory) before it counts as queued. On reconnect the SDK catches up, then sends the
  saved envelopes in order. Nothing acknowledged is ever lost; nothing unaccepted is silently
  merged.
- **Plain text and a settings map.** Text is an RGA sequence CRDT over Unicode code points; the
  map is last-writer-wins by logical clock, never wall time.
- **One durable authority.** Each op is admitted in one PostgreSQL transaction with a row lock:
  membership, actor lease, counter, causal deps, clock and references are all checked, and the
  event, its receipt and an outbox row are written together. Retrying the same bytes returns the
  original receipt.
- **Evidence, not vibes.** Every replica and client can compute a digest of its canonical state.
  A separate slow oracle reducer checks the fast one in property tests, and `syncfabric verify`
  replays every document against its stored hashes and checkpoints.
- **Cold starts from snapshots.** Verified checkpoints every N events; a new device downloads the
  latest one in chunks, checks it, and replays only the tail.
- **Presence.** Carets travel as atom anchors, so they stay next to the same character while
  others type. Lossy by design, rate limited, and never stored.
- **Many replicas, one database.** A transactional outbox publishes hints through PostgreSQL
  `LISTEN/NOTIFY`; if the broker is down, a durable head poll still delivers everything.
- **Backpressure.** Admission queue with `BUSY`, per-socket rate limits, per-user connection caps,
  slow-consumer close, and graceful drain on `SIGTERM`.
- **Permissions that hold.** Owner, editor and viewer roles, invites, single-use 60-second
  WebSocket tickets, origin allowlist, access re-checked on every write and every delivery batch.
- **Lifecycle.** History and revisions, generation rollover, portable export and import, logical
  backup with per-table SHA-256, verified restore, migrations and a `doctor` command.
- **Observable.** Prometheus metrics, `traceparent` propagation, JSON logs without content, an
  audit log, and an operations dashboard.

## How it works

```mermaid
flowchart LR
  subgraph Device["Browser or Node app"]
    UI[App] --> SDK[SyncClient SDK]
    SDK <--> J[(Local journal)]
  end
  SDK -- "HTTP /v1: tickets, docs, members" --> R
  SDK <-- "WebSocket syncfabric.v1" --> R
  subgraph R["Replica (Express 5 + ws)"]
    HUB[Sync hub] --> ST[Admission transaction]
    ST --> OB[Outbox publisher]
  end
  ST <--> DB[(PostgreSQL or PGlite)]
  OB -- hint --> BR{{pg-notify broker}}
  BR --> R2[Other replicas]
  R2 -. "head poll" .-> DB
```

One keystroke: the SDK builds an envelope `{v, doc, gen, actor, n, deps, clock, op}`, saves it to
the journal, shows it speculatively and sends `SUBMIT`. The replica admits it in one row-locked
transaction, answers `ACK` with the sequence number, and sends `EVENTS` to every socket in the
room; other replicas wake on the outbox hint and read the event from SQL. Full walk-through in
[docs/architecture.md](docs/architecture.md).

## Using it in your own app

```ts
import { SyncClient, httpAuth, IndexedDBJournal } from 'syncfabric/sdk';

const client = await SyncClient.open({
  url: 'ws://localhost:8787/v1/sync',
  doc: docId,
  auth: httpAuth('http://localhost:8787', token, docId),
  journal: new IndexedDBJournal(`notes:${docId}`), // FileJournal from 'syncfabric/sdk/node' in Node
});

await client.text.insertAt(0, 'Shopping list:\n'); // resolves once saved locally
await client.map.set('theme', 'dark');
client.presence.set(15);                             // my caret, as a code-point index
client.subscribe((view, status) => render(view.text, view.map, status.state));
await client.flush();                                // resolves once the server accepted everything
```

| SDK | Does |
| --- | --- |
| `text.insertAt(i, s)`, `text.deleteRange(i, n)` | Edit by code-point index; resolves when saved in the journal |
| `text.insertAfter(atom, s)`, `text.delete(ids)`, `text.idAt(i)`, `text.indexOf(id)` | The same with stable atom ids |
| `map.get(k)`, `map.set(k, v)`, `map.remove(k)` | Settings map (string, safe integer, boolean, null) |
| `presence.set(index, status)`, `presence.peers()`, `presence.subscribe(fn)` | Carets and status of other sessions |
| `subscribe(fn)`, `status()` | Changes and state: `CONNECTING`, `SYNCING`, `ONLINE`, `OFFLINE_EDITABLE`, `RECOVERY_REQUIRED`, `CLOSED` |
| `flush({timeout})` | Wait until every queued op is accepted |
| `exportPending()`, `resetFromServer()` | Recover a draft after a final rejection, then start clean |
| `onGeneration(fn)`, `setOnline(bool)`, `close()` | Rollover events, simulate network loss, shut down |

Options include `compactAfter` (fold accepted events into a verified local base),
`acceptSnapshots` and `followGenerations`. The SDK ships as TypeScript source, so use it through a
bundler such as esbuild or Vite, or run Node code with `tsx`.

### HTTP API

All `/v1` routes need `Authorization: Bearer <token>`. Errors share one body:
`{code, requestId, message, retryable}`. Documents you can't see answer `404`, not `403`.

| Route | What it does |
| --- | --- |
| `POST /v1/workspaces`, `GET /v1/workspaces` | Create and list workspaces |
| `POST /v1/workspaces/:id/docs`, `GET /v1/docs`, `GET /v1/docs/:id`, `DELETE /v1/docs/:id` | Create, list, read (with an `ETag`) and archive documents |
| `PUT /v1/docs/:id/members/:user` | Set a role (`If-Match` policy revision); dropping write access revokes actors |
| `POST /v1/docs/:id/invites`, `POST /v1/invites/accept` | Single-use invites |
| `POST /v1/docs/:id/actors`, `.../actors/:actor/renew` | Register a device actor (7-day lease) and renew it |
| `POST /v1/docs/:id/tickets` | 60-second single-use WebSocket ticket |
| `GET /v1/docs/:id/history`, `GET /v1/docs/:id/revisions/:seq`, `GET /v1/docs/:id/audit` | Accepted events with receipts, the document at any revision, the audit log |
| `GET /v1/docs/:id/generations`, `POST /v1/docs/:id/rollover`, `POST /v1/docs/:id/checkpoints` | Generation lifecycle and manual checkpoints |
| `GET /v1/docs/:id/export`, `POST /v1/docs/:id/exports`, `POST /v1/workspaces/:id/imports` | Plain export, portable export and verified import |
| `GET /v1/ops/overview`, `POST /v1/ops/verify/:id`, `GET /metrics` | Operator dashboard data, verification, Prometheus |
| `GET /healthz`, `GET /readyz` | Liveness and readiness |

The WebSocket protocol is in [docs/protocol.md](docs/protocol.md), with a JSON Schema for every
frame in [docs/protocol.schema.json](docs/protocol.schema.json).

### Server and CLI

```bash
npx syncfabric serve --data ./data                  # embedded PGlite on disk
DATABASE_URL=postgres://... npx syncfabric migrate  # then
DATABASE_URL=postgres://... npx syncfabric serve --production --broker pg-notify
npx syncfabric verify | backup --out f | restore --in f | doctor
```

Configuration, metrics, drain, backups and upgrades: [docs/operations.md](docs/operations.md).

## Benchmarks

From `npm run bench` on a shared 4-core cloud machine (rough numbers; rerun on yours):

![SyncFabric core next to Yjs](docs/bench/core-vs-yjs.svg)

- Keystroke to another client on one replica: **p50 11.6 ms, p95 17.7 ms**.
- Admission into embedded PGlite: about **470 ops per second** per document.
- Next to Yjs, SyncFabric applies remote edits faster but types locally slower and sends bigger
  messages, which is the price of canonical JSON envelopes and SHA-256 receipts.

Details and the latency chart: [docs/benchmarks.md](docs/benchmarks.md).

## Tests

```bash
npm test             # 327 tests; 1 is skipped unless a real PostgreSQL is set
npm run lint && npm run typecheck
npm run check        # lint, typecheck, tests and the scripted demo
```

| Suite | Covers |
| --- | --- |
| `core`, `envelope`, `snapshot` | Codec, strict parser, every envelope rule, the plan's worked examples, a 150-schedule convergence property test against the oracle, snapshot round-trips and tamper checks, cache vs full rebuild |
| `store` | Auth, roles, invites, actors and leases, admission and receipts, checkpoints, rollover, export and import, audit, verify, outbox |
| `http` | Every control-plane route, problem bodies, headers, `traceparent`, ETags, operator routes, drain |
| `sync` | The wire protocol frame by frame: handshake, catch-up, snapshots, fanout, presence, rate limits, drain, and a JSON Schema check of every frame |
| `sdk` | Journals (including IndexedDB through `fake-indexeddb`), text, map and presence APIs, compaction, recovery, rollover |
| `server`, `replicas-memory`, `replicas` | End-to-end clients, two replicas with a broker, broker outage, failover; `replicas` needs `SYNCFABRIC_TEST_DATABASE_URL` |
| `backup-cli`, `web` | Backup and restore refusals, every CLI command, and the console's own logic |

CI runs lint, typecheck, the web build, all tests against a PostgreSQL 16 service, the scripted
demo, a quick benchmark and a Docker build with a readiness check.

## Project layout

```text
src/core/        canonical JSON, SHA-256, envelopes, CRDT document, oracle, snapshots, limits
src/protocol/    WebSocket message types and close codes
src/server/      database and migrations, Store (admission), sync hub, outbox, brokers, metrics, backup
src/sdk/         SyncClient, journals, HTTP helpers
src/cli.ts       serve | demo | migrate | verify | backup | restore | doctor
web/             React 19 console (built with esbuild)
bench/           benchmark against Yjs, admission and end-to-end latency
tests/           node:test suites
docs/            architecture, protocol and schema, operations, benchmarks, ADRs, plan coverage
```

## Status and what's next

Version 0.2.0. This builds most of the
[SyncFabric design plan](docs/plan-coverage.md). Still to
come from the plan: an OIDC identity provider, a Valkey/Redis broker, an OpenTelemetry exporter,
a published npm package, a Helm chart and signed releases. Rich text, end-to-end encryption and
multi-region are out of scope, as the plan says. See [CHANGELOG.md](CHANGELOG.md) and
[SECURITY.md](SECURITY.md).

## License

Apache License 2.0, as the plan proposes. See [LICENSE](LICENSE).

---

Part of [my software portfolio](https://ariovistas.github.io): projects across AI, security, cloud, DevOps, backend and web.
