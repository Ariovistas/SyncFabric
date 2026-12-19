// WebSocket application protocol `syncfabric.v1` (plan S04 "Socket state machine and wire contract").
//
//   client                               server
//   HELLO {ticket, gen, cursor}  ──────▶
//                                ◀──────  SNAPSHOT_BEGIN / SNAPSHOT_CHUNK* / SNAPSHOT_END   (cold or far-behind clients)
//                                ◀──────  EVENTS*                                           (catch-up tail by cursor)
//                                ◀──────  READY {gen, head, role, session}
//   SUBMIT {env}                 ──────▶
//                                ◀──────  ACK | NACK
//                                ◀──────  EVENTS (live)          PRESENCE_STATE (lossy)
//   PRESENCE {anchor, status}    ──────▶
//   PING                         ──────▶  PONG
//                                ◀──────  GEN_CHANGED, then close 4001
//                                ◀──────  ERROR, then close 1008

import type { Envelope, ErrorCode } from '../core/envelope.ts';

export const SUBPROTOCOL = 'syncfabric.v1';

export type PresenceStatus = 'active' | 'idle' | 'away';

export type ClientMessage =
  | { type: 'HELLO'; ticket: string; gen: number; cursor: number; snapshot?: boolean }
  | { type: 'SUBMIT'; env: Envelope }
  | { type: 'PRESENCE'; anchor: string | null; status: PresenceStatus }
  | { type: 'PING'; t?: number };

export interface WireEvent {
  seq: number;
  env: Envelope;
}

/** What other sessions see about one connection. Never contains document text. */
export interface PresenceView {
  session: string;
  user: string;
  name: string;
  role: string;
  /** Atom key the caret sits after ("ROOT" = start of document), or null when unknown. */
  anchor: string | null;
  status: PresenceStatus;
  /** Milliseconds until this entry expires unless refreshed. */
  expiresIn: number;
}

export type ServerMessage =
  | { type: 'SNAPSHOT_BEGIN'; gen: number; seq: number; digest: string; sha256: string; bytes: number; chunks: number }
  | { type: 'SNAPSHOT_CHUNK'; i: number; data: string }
  | { type: 'SNAPSHOT_END'; seq: number }
  | { type: 'EVENTS'; from: number; to: number; events: WireEvent[] }
  | { type: 'READY'; gen: number; head: number; role: string; session: string; replica?: string }
  | { type: 'ACK'; actor: string; n: number; hash: string; seq: number; head: number }
  | { type: 'NACK'; actor?: string; n?: number; code: ErrorCode; retryable: boolean; message: string }
  | { type: 'PRESENCE_STATE'; sessions: PresenceView[] }
  | { type: 'GEN_CHANGED'; gen: number; head: number }
  | { type: 'ERROR'; code: ErrorCode; message: string }
  | { type: 'PONG'; t?: number };

export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  policy: 1008,
  tooBig: 1009,
  internal: 1011,
  restart: 1012,
  overload: 1013,
  genChanged: 4001,
} as const;

/** Presence anchors are atom keys `actor:counter:index` or ROOT. */
export const ANCHOR_RE = /^(ROOT|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[1-9]\d{0,8}:\d{1,4})$/;
