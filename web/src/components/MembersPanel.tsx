import { useState } from 'react';
import type { Api } from '../../../src/sdk/index.ts';
import { usePoll } from '../lib/useClient.ts';

const ROLES = ['owner', 'editor', 'viewer', 'none'] as const;

/** Owner-only sharing: members with optimistic concurrency (If-Match), and single-use invites. */
export function MembersPanel({ api, docId }: { api: Api; docId: string }) {
  const { data, error, reload } = usePoll(() => api.getDocument(docId), [docId]);
  const users = usePoll(() => api.users(), []);
  const [msg, setMsg] = useState<string | null>(null);
  const [invite, setInvite] = useState<string | null>(null);
  if (error) return <p className="alert">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (data.role !== 'owner') return <p className="muted">Only the owner can change who has access.</p>;
  const members = new Map((data.members ?? []).map((m) => [m.user, m.role]));
  const set = async (user: string, role: (typeof ROLES)[number]) => {
    try {
      await api.setMember(docId, user, role, data.policyRev);
      setMsg(`${user} is now ${role === 'none' ? 'removed' : role}.`);
    } catch (e) {
      setMsg((e as Error).message);
    }
    reload();
  };
  return (
    <section className="card" aria-labelledby="members-h">
      <h3 id="members-h">Sharing</h3>
      <table className="kv">
        <tbody>
          {(users.data?.items ?? []).map((u) => (
            <tr key={u.id}>
              <th scope="row">{u.name}</th>
              <td>
                <select
                  aria-label={`Role for ${u.name}`}
                  value={members.get(u.id) ?? 'none'}
                  disabled={members.get(u.id) === 'owner'}
                  onChange={(e) => void set(u.id, e.target.value as (typeof ROLES)[number])}
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <button onClick={() => api.createInvite(docId, 'viewer', 60).then((i) => setInvite(i.code), (e: Error) => setMsg(e.message))}>Create viewer invite</button>
        <button onClick={() => api.createInvite(docId, 'editor', 60).then((i) => setInvite(i.code), (e: Error) => setMsg(e.message))}>Create editor invite</button>
      </div>
      {invite && (
        <p className="small">
          Single-use code (valid 60 min): <code className="select">{invite}</code>
        </p>
      )}
      {msg && <p className="small muted" role="status">{msg}</p>}
      <p className="hint">Policy revision {data.policyRev}. Changes send If-Match, so two owners cannot silently overwrite each other.</p>
    </section>
  );
}
