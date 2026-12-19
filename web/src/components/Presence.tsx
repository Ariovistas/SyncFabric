import type { Peer } from '../../../src/sdk/index.ts';
import { colorFor } from '../lib/format.ts';
import { lineCol } from '../lib/text.ts';

export function PresenceList({ peers, text }: { peers: Peer[]; text: string }) {
  return (
    <section className="card" aria-labelledby="presence-h">
      <h3 id="presence-h">Who is here</h3>
      {peers.length === 0 ? (
        <p className="muted">Nobody else is in this document right now.</p>
      ) : (
        <ul className="peers">
          {peers.map((p) => {
            const where = p.index === null ? 'position unknown' : (({ line, col }) => `line ${line}, col ${col}`)(lineCol(text, p.index));
            return (
              <li key={p.session}>
                <span className="avatar" style={{ background: colorFor(p.user) }} aria-hidden="true">
                  {p.name.slice(0, 1)}
                </span>
                <span className="peer-name">{p.name}</span>
                <span className={`badge status-${p.status}`}>{p.status}</span>
                <span className="muted small">{where}</span>
              </li>
            );
          })}
        </ul>
      )}
      <p className="hint">Presence is lossy and expires after 30 s. It carries a caret anchor, never document text.</p>
    </section>
  );
}
