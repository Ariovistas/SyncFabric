// Web console: pure helpers and server-side render smoke tests of the components.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cps, diffText, lineCol, toCp, toUtf16 } from '../web/src/lib/text.ts';
import { ago, bytes, colorFor, ms, opSummary, shortId, STATE_LABEL } from '../web/src/lib/format.ts';
import { parseRoute } from '../web/src/app.tsx';
import { StatusBar } from '../web/src/components/StatusBar.tsx';
import { PresenceList } from '../web/src/components/Presence.tsx';
import type { Peer, Status } from '../src/sdk/index.ts';

const apply = (before: string, c: { at: number; removed: number; inserted: string } | null) =>
  c ? [...cps(before).slice(0, c.at), ...cps(c.inserted), ...cps(before).slice(c.at + c.removed)].join('') : before;

const DIFFS: [string, string, string, number?][] = [
  ['append', 'abc', 'abcd'],
  ['prepend', 'abc', 'zabc'],
  ['middle insert', 'abc', 'aXbc'],
  ['delete one', 'abc', 'ac'],
  ['delete all', 'abc', ''],
  ['replace a span', 'hello world', 'hello there'],
  ['emoji insert', 'a🙂b', 'a🙂🎉b'],
  ['emoji delete', 'a🙂🎉b', 'a🎉b'],
  ['paste over selection', 'one two three', 'one 2 three'],
  ['repeated chars typed at start', 'aa', 'aaa', 1],
  ['repeated chars typed at end', 'aa', 'aaa', 3],
  ['newline split', 'ab', 'a\nb'],
];
for (const [name, before, after, hint] of DIFFS) {
  test(`web diffText: ${name} reproduces the new text`, () => {
    const c = diffText(before, after, hint);
    assert.equal(apply(before, c), after);
  });
}

test('web diffText: no change is null; the caret hint picks the typed position', () => {
  assert.equal(diffText('same', 'same'), null);
  assert.deepEqual(diffText('aa', 'aaa', 1), { at: 0, removed: 0, inserted: 'a' });
  assert.deepEqual(diffText('aa', 'aaa', 3), { at: 2, removed: 0, inserted: 'a' });
  assert.deepEqual(diffText('abc', 'ac'), { at: 1, removed: 1, inserted: '' });
});

test('web text: UTF-16 and code point offsets convert both ways', () => {
  const s = 'a🙂b🎉c';
  assert.equal(cps(s).length, 5);
  assert.equal(toCp(s, 3), 2); // after "a🙂"
  assert.equal(toUtf16(s, 2), 3);
  for (let cp = 0; cp <= 5; cp++) assert.equal(toCp(s, toUtf16(s, cp)), cp);
});

for (const [index, line, col] of [
  [0, 1, 1],
  [3, 1, 4],
  [4, 2, 1],
  [6, 2, 3],
  [7, 3, 1],
] as const) {
  test(`web lineCol: index ${index} is line ${line}, col ${col}`, () => assert.deepEqual(lineCol('abc\nde\nf', index), { line, col }));
}

test('web format: ago() buckets', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const at = (s: number) => new Date(now - s * 1000).toISOString();
  assert.equal(ago(null), 'never');
  assert.equal(ago(at(2), now), 'just now');
  assert.equal(ago(at(30), now), '30s ago');
  assert.equal(ago(at(600), now), '10m ago');
  assert.equal(ago(at(7200), now), '2h ago');
  assert.equal(ago(at(5 * 86400), now), '5d ago');
  assert.equal(ago(at(-60), now), 'just now', 'clock skew never shows negative times');
});

test('web format: bytes, ms and shortId', () => {
  assert.equal(bytes(null), '—');
  assert.equal(bytes(512), '512 B');
  assert.equal(bytes(2048), '2.0 KiB');
  assert.equal(bytes(3 * 1024 * 1024), '3.0 MiB');
  assert.equal(ms(null), '—');
  assert.equal(ms(0.0042), '4.20 ms');
  assert.equal(ms(0.25), '250 ms');
  assert.equal(shortId('abcdef0123456789'), 'abcdef01');
  assert.equal(shortId(null), '—');
});

for (const [op, out] of [
  [{ kind: 'insert', text: 'hi' }, 'insert "hi"'],
  [{ kind: 'insert', text: 'x'.repeat(60) }, `insert "${'x'.repeat(40)}…"`],
  [{ kind: 'delete', ids: [[1], [2]] }, 'delete 2 chars'],
  [{ kind: 'delete', ids: [[1]] }, 'delete 1 char'],
  [{ kind: 'mapSet', key: 'theme', value: 'dark' }, 'set theme = "dark"'],
  [{ kind: 'mapDelete', key: 'theme' }, 'remove theme'],
  [{ kind: 'zap' }, 'unknown op'],
  [null, 'unknown op'],
] as const) {
  test(`web opSummary: ${JSON.stringify(op)}`, () => assert.equal(opSummary(op), out));
}

test('web format: colorFor is stable and comes from the palette', () => {
  assert.equal(colorFor('ada'), colorFor('ada'));
  assert.match(colorFor('grace'), /^#[0-9a-f]{6}$/);
  assert.ok(Object.keys(STATE_LABEL).includes('OFFLINE_EDITABLE'));
});

for (const [hash, page, doc] of [
  ['', 'studio', null],
  ['#/lab', 'lab', null],
  ['#/ops', 'ops', null],
  ['#/history/0b7c2a8e-1d2f-4e5a-9b6c-7d8e9f0a1b2c', 'history', '0b7c2a8e-1d2f-4e5a-9b6c-7d8e9f0a1b2c'],
  ['#/studio/not a doc id!', 'studio', null],
  ['#/nowhere', 'studio', null],
  ['#history', 'history', null],
] as const) {
  test(`web route: ${JSON.stringify(hash)} -> ${page}`, () => assert.deepEqual(parseRoute(hash), { page, doc }));
}

const status = (over: Partial<Status> = {}): Status => ({
  state: 'ONLINE',
  actor: 'a',
  gen: 2,
  head: 41,
  queued: 0,
  leaseUntil: null,
  lastSyncAt: null,
  error: null,
  session: 's',
  role: 'editor',
  journalEvents: 0,
  baseSeq: 0,
  ...over,
});

test('web StatusBar: online and fully accepted', () => {
  const html = renderToStaticMarkup(createElement(StatusBar, { status: status() }));
  assert.match(html, /Online/);
  assert.match(html, /all edits accepted/);
  assert.match(html, /gen 2, seq 41/);
  assert.match(html, /role-editor/);
});

test('web StatusBar: offline with queued edits says they are saved on this device', () => {
  const html = renderToStaticMarkup(createElement(StatusBar, { status: status({ state: 'OFFLINE_EDITABLE', queued: 3 }) }));
  assert.match(html, /Offline \(edits saved locally\)/);
  assert.match(html, /3 edits saved on this device/);
  assert.match(html, /tone-warn/);
});

test('web StatusBar: recovery state uses the alert tone; no status shows loading', () => {
  assert.match(renderToStaticMarkup(createElement(StatusBar, { status: status({ state: 'RECOVERY_REQUIRED' }) })), /tone-bad/);
  assert.match(renderToStaticMarkup(createElement(StatusBar, { status: null })), /Loading local journal/);
});

test('web PresenceList: empty and populated', () => {
  assert.match(renderToStaticMarkup(createElement(PresenceList, { peers: [], text: '' })), /Nobody else/);
  const peers: Peer[] = [
    { session: 's1', user: 'grace', name: 'Grace', role: 'editor', anchor: 'ROOT', status: 'active', expiresIn: 30, index: 4 },
    { session: 's2', user: 'lin', name: 'Lin', role: 'viewer', anchor: 'x', status: 'idle', expiresIn: 10, index: null },
  ];
  const html = renderToStaticMarkup(createElement(PresenceList, { peers, text: 'abc\ndef' }));
  assert.match(html, /Grace/);
  assert.match(html, /line 2, col 1/);
  assert.match(html, /position unknown/);
  assert.match(html, /status-idle/);
  assert.ok(!html.includes('abc'), 'presence never renders document text');
});
