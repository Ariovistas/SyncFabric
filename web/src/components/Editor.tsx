// Plain-text editor bound to the SDK. Local input becomes one delete + one insert at code
// point positions; remote changes keep the local caret on the same character (by atom id).
// Remote carets are drawn on a mirror layer under the transparent textarea.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Peer, SyncClient } from '../../../src/sdk/index.ts';
import { colorFor } from '../lib/format.ts';
import { cps, diffText, toCp, toUtf16 } from '../lib/text.ts';

interface Props {
  client: SyncClient | null;
  text: string;
  peers: Peer[];
  readOnly: boolean;
  label: string;
  onError(message: string): void;
  rows?: number;
}

export function Editor({ client, text, peers, readOnly, label, onError, rows = 16 }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const [local, setLocal] = useState(text);
  const composing = useRef(false);
  const caretKey = useRef<string | null>(null);
  const caretCp = useRef<number | null>(null);

  // Remote update: replace the value, then put the caret back after the same character.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || composing.current || text === el.value) {
      if (text !== local && !composing.current) setLocal(text);
      return;
    }
    const focused = document.activeElement === el;
    setLocal(text);
    el.value = text;
    if (focused && client) {
      const key = caretKey.current;
      const idx = key === null ? 0 : client.text.indexOf(key) + 1;
      const pos = toUtf16(text, Math.max(0, idx));
      el.setSelectionRange(pos, pos);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const rememberCaret = () => {
    const el = ref.current;
    if (!el || !client) return;
    const cp = toCp(el.value, el.selectionStart);
    caretKey.current = cp === 0 ? null : client.text.idAt(cp - 1);
    caretCp.current = cp;
    client.presence.set(cp, 'active');
  };

  const commit = async () => {
    const el = ref.current;
    if (!el || !client) return;
    const before = client.text.value();
    const after = el.value;
    const change = diffText(before, after, toCp(after, el.selectionStart));
    if (!change) return;
    try {
      if (change.removed > 0) await client.text.deleteRange(change.at, change.removed);
      if (change.inserted) await client.text.insertAt(change.at, change.inserted);
    } catch (e) {
      onError((e as Error).message);
      const v = client.text.value();
      el.value = v;
      setLocal(v);
    }
    rememberCaret();
  };

  useEffect(() => {
    const el = ref.current;
    const m = mirror.current;
    if (!el || !m) return;
    const sync = () => {
      m.scrollTop = el.scrollTop;
    };
    el.addEventListener('scroll', sync);
    return () => el.removeEventListener('scroll', sync);
  }, []);

  // Mirror layer: text split at peer caret positions.
  const chars = cps(local);
  const marks = peers
    .filter((p) => p.index !== null && p.status !== 'away')
    .map((p) => ({ ...p, at: Math.min(p.index!, chars.length) }))
    .sort((a, b) => a.at - b.at);
  const parts: React.ReactNode[] = [];
  let last = 0;
  marks.forEach((p, i) => {
    parts.push(chars.slice(last, p.at).join(''));
    parts.push(
      <span key={p.session} className="peer-caret" style={{ ['--c' as string]: colorFor(p.user) }} data-name={p.name.split(' ')[0]} aria-hidden="true">
        {''}
      </span>,
    );
    last = p.at;
    if (i === marks.length - 1) parts.push(chars.slice(last).join(''));
  });
  if (!marks.length) parts.push(local);

  return (
    <div className="editor">
      <div className="editor-mirror" ref={mirror} aria-hidden="true">
        {parts}
        {'\n'}
      </div>
      <textarea
        ref={ref}
        aria-label={label}
        className="editor-input"
        rows={rows}
        spellCheck={false}
        readOnly={readOnly || !client}
        defaultValue={text}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => {
          composing.current = false;
          void commit();
        }}
        onInput={(e) => {
          setLocal((e.target as HTMLTextAreaElement).value);
          if (!composing.current) void commit();
        }}
        onSelect={rememberCaret}
        onFocus={rememberCaret}
        onBlur={() => client?.presence.set(caretCp.current, 'idle')}
        placeholder={readOnly ? 'Read only' : 'Start typing. Edits are saved locally first, then synced.'}
      />
    </div>
  );
}
