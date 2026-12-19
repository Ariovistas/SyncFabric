# Security

SyncFabric is a portfolio project. It is built carefully and tested, but it has not had an
independent security review. Put it behind TLS and your own identity layer before any real use.

## What it does

- **Authentication.** Bearer tokens for the HTTP API, stored only as SHA-256. WebSocket access only
  through single-use tickets that expire after 60 seconds and are sent in the first frame, never
  in the URL.
- **Authorization.** Owner, editor and viewer roles per document; an operator role for
  `/v1/ops/*` and `/metrics`. Access is checked on every admission and every delivery batch. A membership
  change is also sent to other replicas through the broker, so a removed user's open sockets
  close right away.
  Removing write access revokes that user's actors. Membership changes use `If-Match` policy
  revisions so two owners can't overwrite each other's changes.
- **Input handling.** Exact origin allowlist and required subprotocol at upgrade; 64 KiB frame
  cap with no compression; binary frames refused. A strict JSON parser rejects duplicate keys,
  floats, unsafe integers, deep nesting and lone surrogates. Every op is schema-checked and
  size-limited. All SQL is parameterized.
- **Resource limits.** Admission semaphore, per-socket submit and presence rate limits, a
  per-user connection cap, send-buffer limit with slow-consumer close, and per-generation limits
  on actors, events and text size.
- **Privacy in logs and metrics.** Document text and map values are never logged or put in
  metrics. Presence carries anchors, never text.
- **Web console.** All text is rendered as text, never HTML. The server sends a strict Content
  Security Policy, `X-Content-Type-Options`, `Referrer-Policy` and frame protection headers.
- **Integrity.** Every accepted op has a receipt with the SHA-256 of its canonical bytes.
  Checkpoints, snapshots and backups are checked against digests before they are trusted.

## Known limits

- Users and tokens come from configuration. A real identity provider (OIDC) is not wired in yet.
- The demo profile hands its local test tokens to the browser. It refuses to bind anywhere but
  `127.0.0.1` unless you pass `--expose-demo`, which is meant only for a container whose port is
  published on `127.0.0.1`. Never run the demo profile on a shared network.
- Local journals keep drafts in plain text on the device. There is no end-to-end encryption.
- Revoking access stops future reads and writes; it cannot take back copies people already have.
- TLS is not built in. Terminate TLS at a reverse proxy.
- Every token, password and key in this repository (tests, compose file, docs) is a fake test
  value.

## Reporting a vulnerability

Please report vulnerabilities privately to the repository owner through GitHub's private
vulnerability reporting, rather than in a public issue. Include the version, what you did and what
happened.
