// Backup, restore and the operator CLI (plan SF-C16 history, export and restore; SF-C18 operational lifecycle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openPglite, migrate, SCHEMA_VERSION } from '../src/server/db.ts';
import { BACKUP_FORMAT, checkBackup, createBackup, restoreBackup } from '../src/server/backup.ts';
import { Store } from '../src/server/store.ts';
import { newStore, newDoc, writer, ADA } from './store-helpers.ts';

const run = promisify(execFile);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cli = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: root, env: { ...process.env, DATABASE_URL: '', ...env }, timeout: 60_000 });
const cliFails = async (args: string[], env: Record<string, string> = {}) => {
  try {
    await cli(args, env);
  } catch (e) {
    return e as { code: number; stdout: string; stderr: string };
  }
  throw new Error(`expected "${args.join(' ')}" to fail`);
};

async function populated() {
  const { store } = await newStore({ snapshotInterval: 3 });
  const a = (await newDoc(store, 'Alpha')).doc;
  const b = (await newDoc(store, 'Beta')).doc;
  const wa = await writer(store, ADA, a);
  for (const ch of 'hello backup') await wa.type(ch);
  const wb = await writer(store, ADA, b);
  for (const ch of 'second') await wb.type(ch);
  return { store, a, b };
}

test('a backup has a manifest with per-table row counts and checksums', async () => {
  const { store } = await populated();
  const file = await createBackup(store.db);
  assert.equal(file.manifest.format, BACKUP_FORMAT);
  assert.equal(file.manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(file.manifest.tables.documents!.rows, 2);
  assert.equal(file.manifest.tables.events!.rows, 'hello backup'.length + 'second'.length);
  assert.ok(file.manifest.tables.snapshots!.rows >= 4);
  for (const meta of Object.values(file.manifest.tables)) assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  checkBackup(JSON.parse(JSON.stringify(file)));
  await store.db.close();
});

test('restore into an empty database reproduces every document and verifies it', async () => {
  const { store, a, b } = await populated();
  const file = JSON.parse(JSON.stringify(await createBackup(store.db)));
  const target = await openPglite();
  await migrate(target);
  const report = await restoreBackup(target, file);
  assert.equal(report.documents, 2);
  assert.equal(report.verified, 2);
  assert.deepEqual(report.problems, []);
  const restored = new Store(target);
  for (const id of [a, b]) {
    const head = (await store.docHead(id))!.head;
    const x = await store.revisionAt(ADA, id, head);
    const y = await restored.revisionAt(ADA, id, head);
    assert.equal(y.digest, x.digest);
    assert.equal(y.text, x.text);
  }
  await store.db.close();
  await target.close();
});

test('restore refuses tampered, truncated, foreign-format, wrong-schema backups and non-empty targets', async () => {
  const { store } = await populated();
  const good = JSON.stringify(await createBackup(store.db));
  const cases: [string, (f: any) => void, RegExp][] = [
    ['edited row', (f) => (f.tables.events[0].seq = 999), /checksum mismatch in table events/],
    ['dropped row', (f) => f.tables.events.pop(), /checksum mismatch in table events/],
    ['missing table', (f) => delete f.tables.snapshots, /missing table snapshots/],
    ['wrong format', (f) => (f.manifest.format = 'something.else'), /not a syncfabric.backup.v1 file/],
    ['future schema', (f) => (f.manifest.schemaVersion = SCHEMA_VERSION + 1), /restores v\d+ only/],
  ];
  for (const [name, mutate, re] of cases) {
    const f = JSON.parse(good);
    mutate(f);
    const target = await openPglite();
    await migrate(target);
    await assert.rejects(restoreBackup(target, f), re, name);
    await target.close();
  }
  await assert.rejects(restoreBackup(store.db, JSON.parse(good)), /not empty/);
  const unmigrated = await openPglite();
  await assert.rejects(restoreBackup(unmigrated, JSON.parse(good)), /run "syncfabric migrate" first/);
  await unmigrated.close();
  await store.db.close();
});

test('CLI: help, unknown command and option errors', async () => {
  const help = await cli(['help']);
  for (const word of ['serve', 'migrate', 'verify', 'backup', 'restore', 'doctor']) assert.match(help.stdout, new RegExp(`\\b${word}\\b`));
  const unknown = await cliFails(['frobnicate']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown command "frobnicate"/);
  assert.match((await cliFails(['backup'])).stderr, /backup needs --out FILE/);
  assert.match((await cliFails(['restore'])).stderr, /restore needs --in FILE/);
  assert.match((await cliFails(['serve', '--expose-demo', '--memory'])).stderr, /only makes sense with --demo/);
  assert.match((await cliFails(['serve', '--demo', '--production'])).stderr, /cannot run with the production profile/);
  assert.match((await cliFails(['serve', '--demo', '--memory', '--host', '0.0.0.0'])).stderr, /only binds to 127.0.0.1/);
  assert.match((await cliFails(['serve', '--production'])).stderr, /needs DATABASE_URL/);
  assert.match((await cliFails(['serve', '--memory', '--broker', 'carrier-pigeon'])).stderr, /unknown broker/);
  assert.match((await cliFails(['serve', '--memory'], { SYNCFABRIC_USERS: 'ada:Ada:short' })).stderr, /token >= 16 chars/);
});

test('CLI: migrate --dry-run, migrate, doctor, verify, backup and restore on a data directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cli-'));
  const data = path.join(dir, 'data');
  const copy = path.join(dir, 'copy');
  const out = path.join(dir, 'backup.json');
  try {
    const dry = await cli(['migrate', '--dry-run', '--data', data]);
    assert.match(dry.stdout, /schema version: 0/);
    assert.match(dry.stdout, /would apply v1/);
    assert.doesNotMatch(dry.stdout, /applied:/);

    const doctorBefore = await cliFails(['doctor', '--data', data]);
    assert.match(doctorBefore.stdout, /needs migration/);

    const applied = await cli(['migrate', '--data', data]);
    assert.match(applied.stdout, new RegExp(`now v${SCHEMA_VERSION}`));
    assert.match((await cli(['migrate', '--data', data])).stdout, /nothing to do/);

    // Put real documents in it through the store.
    const db = await openPglite(data);
    const { store } = await newStore({ db, snapshotInterval: 4 });
    const docId = (await newDoc(store, 'CLI doc')).doc;
    const w = await writer(store, ADA, docId);
    for (const ch of 'verified from the command line') await w.type(ch);
    await db.close();

    const doctor = await cli(['doctor', '--data', data]);
    assert.match(doctor.stdout, /documents: 1/);
    assert.match(doctor.stdout, /status: ok/);

    const verify = await cli(['verify', '--json', '--data', data]);
    const report = JSON.parse(verify.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.documents[0].generations[0].eventsChecked, 'verified from the command line'.length);
    assert.match((await cli(['verify', '--data', data])).stdout, /1\/1 documents verified/);

    assert.match((await cli(['backup', '--out', out, '--data', data])).stdout, /1 documents, 30 events/);
    const restored = await cli(['restore', '--in', out, '--data', copy]);
    assert.match(restored.stdout, /restored 1 documents \(30 events\); verified 1\/1/);
    assert.match((await cliFails(['restore', '--in', out, '--data', copy])).stderr, /not empty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
