# Architecture

SyncFabric has one rule that everything else follows: **the SQL database is the only authority**.
Replicas are stateless processes in front of it, brokers only make things faster, and clients only
ever count an edit as done when they hold a durable receipt for it.

```mermaid
flowchart LR
  subgraph Device["Browser or Node app"]
    UI[Editor / app code] --> SDK[SyncClient SDK]
    SDK <--> J[(Local journal<br/>IndexedDB, localStorage,<br/>file or memory)]
  end

  SDK -- "HTTP: tickets, docs, members" --> API
  SDK <-- "WebSocket syncfabric.v1" --> HUB

  subgraph Replica["Replica (Node 22, Express 5 + ws)"]
    API[Control plane /v1] --> STORE
    HUB[Sync hub: rooms, presence,<br/>backpressure, drain] --> STORE
    STORE[Store: admission<br/>transaction] --> OUT[Outbox publisher]
    MET[Metrics + health]
  end

  STORE <--> DB[(PostgreSQL 16<br/>or embedded PGlite)]
  OUT -- "hint" --> BR{{Broker<br/>pg-notify, memory or none}}
  BR -- "hint, presence" --> HUB2[Sync hub on<br/>other replicas]
  HUB2 -. "durable head poll<br/>(always on)" .-> DB
```

## The pieces

| Piece | Where | What it does |
| --- | --- | --- |
| Canonical codec | `src/core/canonical.ts` | Strict JSON parser (no duplicate keys, floats, deep nesting or lone surrogates) and one canonical encoding, so the same op always has the same bytes and the same SHA-256. |
| Envelope | `src/core/envelope.ts` | The unit of change: actor, counter, causal deps, Lamport clock and one op. All the causal rules are checked here, on the client and the server alike. |
| Document | `src/core/document.ts` | RGA sequence CRDT for text (Unicode code points) and an LWW map ordered by logical clock. Computes a canonical state digest. |
| Oracle | `src/core/oracle.ts` | A slow, obviously correct reducer used only in tests to check the fast one. |
| Snapshot | `src/core/snapshot.ts` | Encodes a document state for checkpoints and cold clients; decoding re-checks the digest. |
| Store | `src/server/store.ts` | Workspaces, documents, members, invites, actors, tickets, admission, checkpoints, generations, history, export, import and verification. |
| Sync hub | `src/server/sync.ts` | The WebSocket side: handshake, catch-up, live fanout, presence, rate limits, slow consumers, drain. |
| Outbox and brokers | `src/server/outbox.ts`, `broker.ts` | Publishes a hint for each accepted event so other replicas wake up quickly. |
| Backup | `src/server/backup.ts` | Logical backup with per-table SHA-256 and a restore that verifies every document. |
| SDK | `src/sdk/` | `SyncClient`, journals, the HTTP helper and reconnect logic. |
| Console | `web/` | React 19 app: Studio, two-user offline Lab, History and Operations. |

## Life of one keystroke

1. The app calls `client.text.insertAt(5, 'x')`. The SDK builds an envelope with the next counter
   for its actor, deps on everything it has seen, and a clock one above the highest dependency.
2. The envelope is written to the local journal **first**. Only then does the promise resolve and
   the speculative view show the character. A crash after this point loses nothing.
3. If the socket is open, the SDK sends `SUBMIT`. Offline, it waits; the journal keeps the exact
   bytes.
4. The replica parses the frame strictly and checks the envelope's shape. It then runs one SQL
   transaction:
   - lock the document row (`SELECT ... FOR UPDATE`),
   - check membership and role, actor lease and revocation,
   - look for an existing receipt (same bytes: return it; different bytes: `ACTOR_CONFLICT`),
   - check that `n` is the next counter and every dependency is already accepted,
   - check the clock and that every referenced atom is covered by the deps,
   - insert the event with the next sequence number, its receipt and an outbox row,
   - every N events, build a checkpoint, decode it again and compare digests before storing it.
5. After commit the replica sends `ACK` to the writer and `EVENTS` to every socket in that room.
   The outbox publisher sends a hint through the broker so other replicas fetch the new events
   from SQL and deliver them to their sockets.
6. The writer's SDK removes the envelope from its pending queue when the `ACK` arrives.

If the connection drops between steps 3 and 6 the SDK simply sends the same bytes again on
reconnect. The receipt makes that safe: a retried op returns its original sequence number.

## Why replicas can't disagree

- The sequence of accepted events for a document is decided by one row lock in one database.
- A replica never applies an event it didn't read from SQL; brokers carry only "something new at
  seq N" hints and presence, never events.
- If the broker is down, each room polls the durable head every second, so delivery slows but
  nothing is lost. `/readyz` stays green; the broker shows as degraded in metrics.
- Every replica and every client can compute the state digest. The tests, the demo and the
  `verify` command compare digests rather than trusting that things look the same.

## Offline and recovery

- Edits made offline stay in the journal until the server accepts them. On reconnect the SDK first
  catches up (events or a verified snapshot), then replays its pending envelopes in counter order.
- If the server rejects an op for a reason that won't go away (`FORBIDDEN`, `LEASE_EXPIRED`,
  `ACTOR_CONFLICT`, `INVALID_OP`), the client moves to `RECOVERY_REQUIRED`. Nothing is merged or
  dropped silently; `exportPending()` hands the unaccepted text to the app.
- A generation rollover starts a fresh history from the current state. Clients follow it on their
  own; pending edits from the old generation go to recovery rather than being rebased by guesswork.

## Scaling and limits

- Many replicas can share one PostgreSQL. Admission is serialized per document, so different
  documents scale out across replicas; one very hot document is limited by its row lock.
- Each replica caps concurrent admissions with a semaphore and answers `BUSY` when the queue is
  full. Each socket has a submit and a presence token bucket, each user a connection cap, and a
  socket whose send buffer passes the limit is closed with 1013.
- Limits per generation (actors, events, text length) are in `src/core/limits.ts`.

See [ADRs](adr/) for the main design choices and [plan-coverage.md](plan-coverage.md) for how this
maps onto the design plan.
