# Running SyncFabric

## Profiles

| Profile | How | Database | Use it for |
| --- | --- | --- | --- |
| Demo | `npm run demo` or `docker compose up` | PGlite in memory | Trying the console. Hands local test tokens to the page and binds to `127.0.0.1` only. |
| Development | `npm start` | PGlite in `./.syncfabric-data`, or `DATABASE_URL` | Building an app against the SDK. Migrates on start. |
| Production | `syncfabric serve --production` | `DATABASE_URL` (required) | Real deployments. Does not migrate on start; run `syncfabric migrate` first. |

## Configuration

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Without it, embedded PGlite is used. |
| `SYNCFABRIC_DATA` | PGlite data folder (default `./.syncfabric-data`). |
| `SYNCFABRIC_USERS` | `id:Name:token,...`; tokens must be at least 16 characters and are stored hashed. |
| `SYNCFABRIC_OPERATORS` | User ids that may see `/v1/ops/*` and `/metrics`. |
| `SYNCFABRIC_ORIGINS` | Browser origins allowed to open a WebSocket. |
| `SYNCFABRIC_BROKER` | `none` (default) or `pg-notify`. |
| `SYNCFABRIC_REPLICA` | Replica name shown in metrics and the console. |
| `SYNCFABRIC_SNAPSHOT_INTERVAL` | Events between automatic checkpoints (default 1000). |
| `SYNCFABRIC_METRICS_PUBLIC` | `1` to serve `/metrics` without a token (behind a private network only). |
| `SYNCFABRIC_PROFILE` | `production` is the same as `--production`. |
| `PORT`, `HOST` | Listen address (default `127.0.0.1:8787`). |

Every token in this repository is a fake test value. Generate your own for any real use.

## A two-replica cluster

```bash
docker compose --profile cluster up --build
```

This starts PostgreSQL 16, runs `migrate` once, then starts `replica-a` on port 8801 and
`replica-b` on port 8802, both with the `pg-notify` broker. An edit sent to either replica reaches
clients of both. Stop one replica and its clients reconnect to the other with their journals
intact.

## Health and draining

- `GET /healthz` is the liveness check: the process is up.
- `GET /readyz` is the readiness check: the database answers and the replica is not draining. A
  broker outage does **not** fail readiness; it only slows fanout.
- On `SIGTERM` or `SIGINT` the replica drains: `/readyz` turns 503, new tickets get
  `503 DRAINING`, open sockets close with 1012 so clients move elsewhere, then the process exits.

## Metrics

`GET /metrics` serves Prometheus text to operators. The main series:

| Metric | What to watch |
| --- | --- |
| `syncfabric_admission_seconds` | Admission latency histogram; the plan's ACK target is p95 at most 250 ms. |
| `syncfabric_lock_wait_seconds` | Time waiting for a document's row lock; grows with one hot document. |
| `syncfabric_ops_accepted_total`, `_duplicate_total`, `_rejected_total` | Write volume, retries answered from receipts, and rejections by code. |
| `syncfabric_busy_total` | Backpressure replies; a steady rate means the replica is at capacity. |
| `syncfabric_outbox_pending`, `syncfabric_outbox_oldest_age_seconds` | Hints not yet published; a growing age means the broker is down. |
| `syncfabric_broker_up` | 1 when the broker is connected. |
| `syncfabric_sockets_active`, `syncfabric_rooms_active` | Load on this replica. |
| `syncfabric_slow_consumer_closed_total` | Clients closed because they could not keep up. |
| `syncfabric_presence_dropped_total` | Presence updates dropped by the rate limit. |
| `syncfabric_snapshots_sent_total`, `syncfabric_replay_seconds` | Cold starts and catch-up cost. |

Logs are JSON lines with a request or trace id. They never contain document text or map values.
Incoming `traceparent` headers are honoured and echoed.

## Backup, restore and verification

```bash
syncfabric backup --out backup.json      # every table, with a SHA-256 per table
syncfabric restore --in backup.json      # into an EMPTY, migrated database; verifies every document
syncfabric verify                        # replay every document, check hashes and checkpoints
syncfabric verify --doc <id> --json
syncfabric doctor                        # schema version, counts, readiness
syncfabric migrate --dry-run
```

`restore` refuses a file whose table hashes don't match, a schema newer than the code, or a target
database that already holds data. Run a restore drill regularly: `npm run demo:cli` step 11 shows
one.

## Upgrades

1. Back up.
2. Run `syncfabric migrate --dry-run`, then `syncfabric migrate`, with the new version.
3. Roll replicas one at a time. Each drains before it exits, and clients reconnect to the others.
