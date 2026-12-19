import { randomBytes } from 'node:crypto';
import { createEnvelope, type DocState, type Envelope } from '../core/index.ts';
import type { DevUser } from './app.ts';
import type { Principal, Store } from './store.ts';

export const DEMO_TITLE = 'Demo notes';
export const DEMO_WORKSPACE = 'Demo workspace';

/** Sample documents for the demo profile. All content is invented sample text. */
export const SAMPLE_DOCS: { title: string; text: string; map: Record<string, string | number | boolean | null> }[] = [
  {
    title: 'Launch checklist',
    text: [
      'Launch checklist for the Harbor release',
      '',
      '[x] Freeze the feature branch',
      '[x] Run the offline-replay soak test',
      '[ ] Write the upgrade notes',
      '[ ] Rehearse the restore drill',
      '[ ] Announce the maintenance window',
      '',
    ].join('\n'),
    map: { status: 'in review', owner: 'ada', priority: 2, due: '2027-01-15', public: false },
  },
  {
    title: 'Field notes',
    text: [
      'Field notes: offline editing on the train',
      '',
      'Tunnel at 08:14, connection lost for 3 minutes.',
      'Kept typing; the status bar showed "offline, 4 queued".',
      'Back online at 08:17 and the edits replayed in order.',
      '',
    ].join('\n'),
    map: { weather: 'rain', mood: 'focused' },
  },
  { title: DEMO_TITLE, text: '', map: {} },
];

type Step = (s: DocState, actor: string) => Envelope['op'];

/**
 * Apply scripted edits as `user` through normal admission, so the demo has a real
 * multi-author history (receipts, clocks, dependencies) to browse.
 */
export async function scriptedEdits(store: Store, user: Principal, docId: string, steps: Step[]) {
  const { actor } = await store.registerActor(user, docId);
  for (const step of steps) {
    const head = (await store.docHead(docId))!;
    const { state } = await store.stateAt(store.db, docId, head.gen, head.head);
    await store.admit(user, docId, createEnvelope(state, actor, step(state, actor)));
  }
}

const keyAt = (s: DocState, index: number) => s.atomTuple(s.visible()[index]!.key);

/** Loopback demo profile: three local identities with fresh random tokens, and sample documents. */
export async function seedDemo(store: Store): Promise<{ docId: string; docs: string[]; users: DevUser[] }> {
  const users: DevUser[] = [
    { id: 'ada', name: 'Ada (owner)', token: randomBytes(18).toString('base64url'), operator: true },
    { id: 'grace', name: 'Grace (editor)', token: randomBytes(18).toString('base64url') },
    { id: 'lin', name: 'Lin (viewer)', token: randomBytes(18).toString('base64url') },
  ];
  for (const u of users) await store.upsertPrincipal(u.id, u.name, u.token, u.operator ?? false);
  const ada: Principal = { id: 'ada', name: 'Ada (owner)' };
  const grace: Principal = { id: 'grace', name: 'Grace (editor)' };
  const docs: string[] = [];
  let workspace: string | null = null;
  for (const sample of SAMPLE_DOCS) {
    let id = await store.findDocumentByTitle('ada', sample.title);
    if (!id) {
      workspace ??= (await store.listWorkspaces(ada)).find((w) => w.name === DEMO_WORKSPACE)?.id ?? (await store.createWorkspace(ada, DEMO_WORKSPACE)).id;
      id = (await store.createDocument(ada, workspace, sample.title)).id;
      await store.setMember(ada, id, 'grace', 'editor');
      await store.setMember(ada, id, 'lin', 'viewer');
      if (sample.text || Object.keys(sample.map).length) await store.seedDocument(id, sample.text, sample.map);
      if (sample.title === 'Launch checklist') {
        // Grace ticks a box and adds a line; Ada changes the status. Real admissions.
        await scriptedEdits(store, grace, id, [
          (s) => ({ kind: 'delete', ids: [keyAt(s, s.text().indexOf('[ ] Write') + 1)] }),
          (s) => ({ kind: 'insert', after: keyAt(s, s.text().indexOf('[] Write')), text: 'x' }),
          (s) => ({ kind: 'insert', after: keyAt(s, [...s.text()].length - 1), text: '[ ] Thank the beta testers\n' }),
        ]);
        await scriptedEdits(store, ada, id, [() => ({ kind: 'mapSet', key: 'status', value: 'ready to ship' })]);
        await store.maybeCheckpoint(id, true);
      }
    }
    docs.push(id);
  }
  return { docId: docs[docs.length - 1]!, docs, users };
}
