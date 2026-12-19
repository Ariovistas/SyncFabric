import { useState } from 'react';
import type { Scalar } from '../../../src/core/index.ts';
import type { SyncClient } from '../../../src/sdk/index.ts';

function parseValue(raw: string): Scalar {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (/^-?\d{1,15}$/.test(t)) return Number(t);
  return raw;
}

/** The document's last-writer-wins settings map. */
export function MapPanel({ client, map, readOnly, onError }: { client: SyncClient | null; map: Record<string, Scalar>; readOnly: boolean; onError(m: string): void }) {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const keys = Object.keys(map).sort();
  const run = (p: Promise<unknown> | undefined) => p?.catch((e: Error) => onError(e.message));
  return (
    <section className="card" aria-labelledby="map-h">
      <h3 id="map-h">Document settings</h3>
      {keys.length === 0 && <p className="muted">No settings yet.</p>}
      <table className="kv">
        <tbody>
          {keys.map((k) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>
                <code>{JSON.stringify(map[k])}</code>
              </td>
              <td className="right">
                {!readOnly && (
                  <button className="link" onClick={() => run(client?.map.remove(k))} aria-label={`Remove ${k}`}>
                    remove
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!readOnly && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!key.trim()) return;
            void run(client?.map.set(key.trim(), parseValue(value)));
            setKey('');
            setValue('');
          }}
        >
          <input aria-label="Setting name" placeholder="name" value={key} maxLength={128} onChange={(e) => setKey(e.target.value)} />
          <input aria-label="Setting value" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} />
          <button type="submit">Set</button>
        </form>
      )}
    </section>
  );
}
