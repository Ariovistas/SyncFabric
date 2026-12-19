# ADR 0003: Embedded PGlite by default

## Status

Accepted (0.1.0).

## Context

The project should run with one command on a laptop and in CI, without asking people to install
PostgreSQL first, but production must use a real PostgreSQL.

## Decision

With no `DATABASE_URL`, SyncFabric runs PGlite (PostgreSQL compiled to WebAssembly) in-process,
on disk in `./.syncfabric-data` or in memory with `--memory`. The same SQL and the same migrations
run on both. The production profile refuses to start without `DATABASE_URL`.

## Consequences

- `npm run demo`, `npm run demo:cli` and most tests need nothing but Node.
- PGlite is single-process, so multi-replica tests share one PGlite in-process; a separate test
  runs two replicas against real PostgreSQL when `SYNCFABRIC_TEST_DATABASE_URL` is set, and CI
  provides one.
