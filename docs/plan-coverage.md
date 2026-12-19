# Plan coverage

How SyncFabric 0.2.0 maps onto the components of the SyncFabric design plan.
"Done" means it works end to end and has tests; "Partial" says what is still missing.

| ID | Component | Status | Where | Notes |
| --- | --- | --- | --- | --- |
| SF-C01 | Workspace and identity | Partial | `store.ts`, `app.ts` | Workspaces, documents, owner/editor/viewer roles, invites, operator role, `If-Match` policy revisions. Users are static bearer tokens from configuration; the plan's OIDC provider (Keycloak) is not wired in. |
| SF-C02 | Actor registration and leases | Done | `store.ts` | Per-generation actors, 7-day leases with renewal, revocation when write access is removed, 32 actors per generation. |
| SF-C03 | Typed operation codec | Done | `core/canonical.ts`, `core/envelope.ts` | Strict parser, canonical encoding, size and shape limits, JSON Schema for the wire format. |
| SF-C04 | Causal frontier and clocks | Done | `core/envelope.ts` | Own-counter chain, causally closed deps, exact Lamport clock, atom coverage. |
| SF-C05 | Sequence CRDT reducer | Done | `core/document.ts`, `core/oracle.ts` | RGA over code points, checked against an oracle reducer in property tests; incremental visible-order cache. |
| SF-C06 | Map CRDT reducer | Done | `core/document.ts` | Last-writer-wins by (clock, actor), deletes as tombstones. |
| SF-C07 | Admission and receipt transaction | Done | `store.ts` | One row-locked transaction: checks, event, receipt, dedupe, outbox row, checkpoint. |
| SF-C08 | Checkpoint and generation lifecycle | Done | `store.ts`, `core/snapshot.ts` | Verified checkpoints every N events, manual checkpoints, generation rollover with archive. |
| SF-C09 | WebSocket protocol and replay | Done | `server/sync.ts`, `protocol/messages.ts` | Tickets, catch-up by events or chunked verified snapshot, live fanout, close codes. |
| SF-C10 | Browser and Node offline journal | Done | `sdk/journal.ts`, `sdk/node.ts` | IndexedDB, localStorage, file and memory journals; journal-first writes; compaction. |
| SF-C11 | Reconciliation and rejection recovery | Done | `sdk/client.ts` | Exact replay of pending envelopes, `RECOVERY_REQUIRED` with `exportPending()`, reset from server. |
| SF-C12 | Presence and cursor awareness | Done | `server/sync.ts`, `web/` | Anchored carets, 30 s TTL, rate limit, cross-replica presence, peer carets in the console. |
| SF-C13 | Horizontal fanout and outbox | Partial | `outbox.ts`, `broker.ts` | Transactional outbox, PostgreSQL `LISTEN/NOTIFY` and in-memory brokers, durable head poll as the fallback. The plan's Valkey/Redis transport is not built; see [ADR 0002](adr/0002-pg-notify-before-valkey.md). |
| SF-C14 | Backpressure and resource isolation | Done | `server/sync.ts` | Admission semaphore and `BUSY`, per-socket submit and presence buckets, per-user connection cap, slow-consumer close, drain. |
| SF-C15 | Client SDK and example integration | Done | `sdk/`, `web/` | `SyncClient` with text and map APIs, subscriptions, presence; the React console is the example integration. Not published to npm. |
| SF-C16 | History, export and restore | Done | `store.ts`, `backup.ts` | History and revisions, portable export and import, logical backup and verified restore, `verify` command. |
| SF-C17 | Security and observability | Partial | `app.ts`, `metrics.ts` | Hashed tokens, origin allowlist, strict CSP, audit log, Prometheus metrics, `traceparent` propagation, logs without content. No OpenTelemetry exporter and no OIDC yet. |
| SF-C18 | Distribution and operational lifecycle | Partial | `Dockerfile`, `compose.yaml`, CI, `cli.ts` | Container image, compose with a two-replica cluster, CI, `migrate`, `doctor`, drain on SIGTERM. No Helm chart, SBOM or signed releases. |

## Proposed targets from the plan

The plan lists proposed performance targets rather than hard requirements. Where this repository
stands, from [benchmarks.md](benchmarks.md) on a shared cloud machine:

| Target in the plan | Measured here |
| --- | --- |
| Durable ACK p95 at most 250 ms | ACK p50 about 10 ms on embedded PGlite |
| Online remote propagation p95 at most 500 ms (healthy broker) | p95 about 18 ms on one replica; about 130 ms across replicas via the outbox hint in the demo |
| Propagation at most 2.5 s in polling mode | About 1.3 s with the broker down in the demo |
| Reconnect with a 1,000-event suffix within 5 s | Covered by tests, not timed in the benchmark |

## Out of scope, as the plan says

Rich text, nested shared types, peer-to-peer trust, end-to-end encryption and multi-region are
future major work in the plan and are not attempted here.
