# ADR 0001: SQL is the only authority

## Status

Accepted (0.1.0).

## Context

A sync service can let replicas accept writes and reconcile later, or it can decide the order of
accepted writes in one place. The first is faster to write to; the second is much easier to reason
about, back up, audit and restore.

## Decision

Every accepted operation is decided inside one PostgreSQL transaction that takes a row lock on the
document. The event, its receipt and its outbox row are written in the same transaction. Replicas
never apply anything they didn't read back from SQL, and brokers only carry hints.

## Consequences

- One very hot document is limited by its row lock (about 470 admissions per second on embedded
  PGlite here). Different documents scale out across replicas.
- A broker outage can only slow delivery, never lose or reorder it.
- Backup, restore and `verify` work on one source of truth.
