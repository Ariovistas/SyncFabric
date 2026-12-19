// Display helpers (pure, unit-tested).

export const shortId = (id: string | null | undefined, n = 8): string => (id ? id.slice(0, n) : '—');

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

export function ms(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  const v = seconds * 1000;
  return v < 10 ? `${v.toFixed(2)} ms` : `${Math.round(v)} ms`;
}

interface OpLike {
  kind?: string;
  text?: string;
  ids?: unknown[];
  key?: string;
  value?: unknown;
}

/** One-line human summary of an operation (never longer than ~48 characters of content). */
export function opSummary(op: unknown): string {
  const o = (op ?? {}) as OpLike;
  const clip = (s: string) => {
    const shown = JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}…` : s);
    return shown;
  };
  switch (o.kind) {
    case 'insert':
      return `insert ${clip(o.text ?? '')}`;
    case 'delete':
      return `delete ${o.ids?.length ?? 0} char${o.ids?.length === 1 ? '' : 's'}`;
    case 'mapSet':
      return `set ${o.key} = ${JSON.stringify(o.value)}`;
    case 'mapDelete':
      return `remove ${o.key}`;
    default:
      return 'unknown op';
  }
}

const PALETTE = ['#0ea5e9', '#f97316', '#a855f7', '#22c55e', '#ef4444', '#eab308', '#14b8a6', '#ec4899'];

/** Stable color for a user id. */
export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

export const STATE_LABEL: Record<string, string> = {
  CONNECTING: 'Connecting',
  SYNCING: 'Syncing',
  ONLINE: 'Online',
  OFFLINE_EDITABLE: 'Offline (edits saved locally)',
  RECOVERY_REQUIRED: 'Needs attention',
  CLOSED: 'Closed',
};
