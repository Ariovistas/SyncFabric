# SyncFabric wire protocol (`syncfabric.v1`)

This page describes what goes over the WebSocket between a client and a replica. Every frame is
also described by a machine-readable JSON Schema, [`protocol.schema.json`](protocol.schema.json),
and the test suite checks every frame it records against that schema.

## Connecting

1. `POST /v1/docs/{id}/tickets` with your bearer token returns a single-use ticket that expires in
   60 seconds. Only its SHA-256 is stored. A replica that is draining answers `503 DRAINING`.
2. Open a WebSocket to `/v1/sync` with subprotocol `syncfabric.v1`. Browsers must come from an
   allowed origin. No secrets go in the URL.
3. Send `HELLO` within 5 seconds. The server consumes the ticket and binds the socket to that user,
   document and generation. It then catches you up (see below) and sends `READY`.

All frames are UTF-8 JSON text, at most 64 KiB. The server rejects binary frames, duplicate keys,
floats, unsafe integers, lone surrogates and unknown message types. Compression is off.

## Catching up

The client says what it already has with `cursor` (the last sequence number it applied in this
generation, 0 for none) and whether it accepts a snapshot.

- **Warm client** (cursor within 500 events of the head, or `snapshot: false`): the server sends
  `EVENTS` batches from `cursor + 1` to the head, in order, with no gaps.
- **Cold client** (cursor 0 or more than 500 events behind, and a verified checkpoint exists):
  the server sends `SNAPSHOT_BEGIN`, the snapshot in chunks of at most 40 KiB, `SNAPSHOT_END`,
  then only the events after the checkpoint. The client joins the chunks, checks the SHA-256 of
  the bytes and the state digest, and only then replaces its state. A snapshot that fails either
  check is thrown away.

After `READY` the client receives live `EVENTS` for everything accepted from anyone, including its
own operations (which it already shows speculatively).

## Client → server

| Message | Fields |
| --- | --- |
| `HELLO` | `ticket`, `gen`, `cursor`, optional `snapshot` (default `true`) |
| `SUBMIT` | `env` (one canonical envelope, see below) |
| `PRESENCE` | `anchor` (atom key the caret sits after, `"ROOT"`, or `null`), `status` (`active`, `idle`, `away`) |
| `PING` | optional `t` |

## Server → client

| Message | Fields |
| --- | --- |
| `SNAPSHOT_BEGIN` | `gen`, `seq`, `digest`, `sha256`, `bytes`, `chunks` |
| `SNAPSHOT_CHUNK` | `i`, `data` (one piece of the canonical snapshot text) |
| `SNAPSHOT_END` | `seq` |
| `EVENTS` | `from`, `to`, `events: [{seq, env}]` (consecutive, ascending) |
| `READY` | `gen`, `head`, `role`, `session`, optional `replica` |
| `ACK` | `actor`, `n`, `hash`, `seq`, `head` |
| `NACK` | `actor`, `n`, `code`, `retryable`, `message` |
| `PRESENCE_STATE` | `sessions: [{session, user, name, role, anchor, status, expiresIn}]` |
| `GEN_CHANGED` | `gen`, `head` (the socket then closes with 4001) |
| `ERROR` | `code`, `message` (the socket then closes) |
| `PONG` | optional `t` |

## Envelope

```json
{"v":1,"doc":"<uuid>","gen":1,"actor":"<uuid>","n":3,"deps":{"<actor>":2},"clock":3,
 "op":{"kind":"insert","after":"ROOT","text":"hi"}}
```

- `deps[actor]` must be `n - 1` (omitted when `n = 1`).
- `clock` must equal `1 + max(clock of (d, deps[d]))`.
- `deps` must be causally closed: every dependency's own dependencies are covered.
- Atom IDs are `[actor, counter, index]`; an atom you reference must be covered by `deps` (or be
  your own earlier op).
- Ops: `insert {after, text}` (at most 256 code points, no lone surrogates), `delete {ids}` (at
  most 256), `mapSet {key, value}` (key 1-128 UTF-8 bytes; value string up to 4 KiB, safe
  integer, boolean or null), `mapDelete {key}`. The encoded envelope is at most 16 KiB.

The receipt identity is `(doc, gen, actor, n)` plus the SHA-256 of the canonical envelope. The same
bytes again return the original `seq`; different bytes on a used counter are `ACTOR_CONFLICT`.

## Presence

Presence is lossy and never durable. A session's entry lives for 30 seconds unless refreshed and
disappears when its socket closes. Each socket may send about 10 presence updates per second;
extra updates are dropped and counted in `syncfabric_presence_dropped_total`. The server sends
`PRESENCE_STATE` to each room at most every 100 ms. Carets travel as atom anchors (`actor:n:i` or
`ROOT`), so a peer's caret stays next to the same character while text is inserted before it.
Presence never contains document text, and it crosses replicas through the broker only; it is not
stored in SQL.

## Generations

An owner or operator can roll a document over (`POST /v1/docs/{id}/rollover`). The current
generation is archived and a new one starts from the current state, written as a few server
operations. Connected clients get `GEN_CHANGED` and a 4001 close; the SDK reconnects to the new
generation on its own. A `HELLO` for an old generation gets `GEN_CHANGED` straight away.

## Close codes

| Code | When |
| --- | --- |
| 1000 | Normal close |
| 1001 | Server shutting down |
| 1008 | Policy: bad ticket, no subprotocol, `HELLO` missing or late, forbidden, bad frame |
| 1009 | Frame bigger than 64 KiB |
| 1011 | Internal error |
| 1012 | Replica draining or restarting; reconnect (to another replica) |
| 1013 | Overloaded: too many connections for one user, or a slow consumer that fell too far behind |
| 4001 | Generation changed; reconnect with the new generation |

## Error codes

| Code | Retry? | Meaning |
| --- | --- | --- |
| `AUTH_REQUIRED` | no | Missing, used or expired ticket |
| `FORBIDDEN` | no | No access, viewer writing, or actor revoked |
| `GEN_CHANGED` | no | Document moved to another generation |
| `LEASE_EXPIRED` | no | Actor lease (7 days) ran out |
| `ACTOR_CONFLICT` | no | Counter already used by a different op |
| `INVALID_OP` | no | Malformed op, forged clock, bad reference |
| `DEPENDENCY_GAP` | yes | A dependency or your previous counter isn't accepted yet |
| `LIMIT_REACHED` | no | A per-generation or per-op limit |
| `BUSY` | yes | Rate limited or the replica is at capacity |
| `COMMIT_UNKNOWN` | yes | Resend the same bytes; dedupe makes it safe |
| `RESYNC_REQUIRED` | no | Cursor ahead of the server |

HTTP errors use one JSON body, `{code, requestId, message, retryable}`, with the same codes, plus `PRECONDITION_FAILED` (412, a
stale `If-Match` policy revision on a membership change) and `DRAINING` (503).
