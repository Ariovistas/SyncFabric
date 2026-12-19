# ADR 0002: PostgreSQL LISTEN/NOTIFY before Valkey

## Status

Accepted (0.2.0).

## Context

The plan proposes a Redis-compatible transport (Valkey, pending a license review) for hints and
cross-replica presence. Adding it means one more service to run, secure and monitor, and its
licensing still needs that review.

## Decision

Ship a small `Broker` interface with three implementations: `none` (single replica), an in-memory
bus for tests, and PostgreSQL `LISTEN/NOTIFY`, which needs nothing beyond the database replicas
already use. Delivery correctness never depends on the broker: each room also polls the durable
head.

## Consequences

- A two-replica cluster needs only PostgreSQL (see the `cluster` profile in `compose.yaml`).
- `NOTIFY` payloads are small and fan out to every listener, which is fine for a handful of
  replicas. A Valkey broker can be added behind the same interface when that stops being true.
- A replica with no broker leaves fresh outbox rows for at least 10 seconds so that replicas
  which do have a broker can still publish them.
