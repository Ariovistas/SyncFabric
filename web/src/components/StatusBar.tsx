import type { Status } from '../../../src/sdk/index.ts';
import { ago, STATE_LABEL } from '../lib/format.ts';

const TONE: Record<string, string> = {
  ONLINE: 'ok',
  SYNCING: 'busy',
  CONNECTING: 'busy',
  OFFLINE_EDITABLE: 'warn',
  RECOVERY_REQUIRED: 'bad',
  CLOSED: 'muted',
};

/** One line that always answers "are my edits safe?" (plan SF-C15 status contract). */
export function StatusBar({ status }: { status: Status | null }) {
  if (!status) return <div className="statusbar" role="status">Loading local journal…</div>;
  const tone = TONE[status.state] ?? 'muted';
  const saved = status.queued === 0 ? 'all edits accepted' : `${status.queued} edit${status.queued === 1 ? '' : 's'} saved on this device, waiting to sync`;
  return (
    <div className={`statusbar tone-${tone}`} role="status" aria-live="polite">
      <span className={`dot dot-${tone}`} aria-hidden="true" />
      <strong>{STATE_LABEL[status.state] ?? status.state}</strong>
      <span className="sep">·</span>
      <span>{saved}</span>
      <span className="sep">·</span>
      <span>
        gen {status.gen}, seq {status.head}
      </span>
      <span className="sep">·</span>
      <span>synced {ago(status.lastSyncAt)}</span>
      {status.role && <span className={`badge role-${status.role}`}>{status.role}</span>}
    </div>
  );
}
