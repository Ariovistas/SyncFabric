#!/usr/bin/env node
// syncfabric CLI: serve | demo | migrate | verify | backup | restore | doctor
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { startServer, type DevUser } from './server/app.ts';
import { createBackup, restoreBackup } from './server/backup.ts';
import { NullBroker, PgNotifyBroker, type Broker } from './server/broker.ts';
import { openDb, migrate, MIGRATIONS, schemaVersion, SCHEMA_VERSION } from './server/db.ts';
import { Store } from './server/store.ts';
import { seedDemo } from './server/seed.ts';
import { runScenario } from './scenario.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
    data: { type: 'string' },
    memory: { type: 'boolean' },
    demo: { type: 'boolean' },
    'expose-demo': { type: 'boolean' },
    name: { type: 'string' },
    broker: { type: 'string' },
    production: { type: 'boolean' },
    doc: { type: 'string' },
    out: { type: 'string' },
    in: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const cmd = positionals[0] ?? 'serve';
const log = (msg: string, fields?: object) => console.log(JSON.stringify({ t: new Date().toISOString(), level: 'info', msg, ...fields }));

const USAGE = `syncfabric <command> [options]

  serve      run one replica          --demo [--expose-demo] --port N --host H --data DIR | --memory --name NAME
                                      --broker none|pg-notify --production
  demo       scripted terminal walkthrough (no browser, temp database)
  migrate    apply schema migrations  --dry-run
  verify     replay every document and check hashes and checkpoints   --doc ID --json
  backup     write a logical backup    --out FILE
  restore    restore into an empty database and verify   --in FILE
  doctor     print database facts and readiness

Environment: DATABASE_URL (PostgreSQL; default is embedded PGlite in ./.syncfabric-data),
SYNCFABRIC_USERS=id:Name:token,..., SYNCFABRIC_OPERATORS=id,..., SYNCFABRIC_ORIGINS=url,...,
SYNCFABRIC_PROFILE=production, SYNCFABRIC_BROKER=pg-notify, SYNCFABRIC_METRICS_PUBLIC=1,
SYNCFABRIC_SNAPSHOT_INTERVAL=1000, SYNCFABRIC_DEMO_EXPOSE=1 (containers only), PORT, HOST.`;

function usersFromEnv(): DevUser[] {
  const operators = new Set((process.env.SYNCFABRIC_OPERATORS ?? '').split(',').filter(Boolean));
  return (process.env.SYNCFABRIC_USERS ?? '')
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [id, name, token] = entry.split(':');
      if (!id || !name || !token || token.length < 16) throw new Error('SYNCFABRIC_USERS entries must be id:Name:token (token >= 16 chars)');
      return { id, name, token, operator: operators.has(id) };
    });
}

const dataDir = () => (values.memory ? undefined : (values.data ?? process.env.SYNCFABRIC_DATA ?? './.syncfabric-data'));
const openFromEnv = () => openDb({ databaseUrl: process.env.DATABASE_URL, dataDir: dataDir() });

async function serve() {
  const databaseUrl = process.env.DATABASE_URL;
  const port = Number(values.port ?? process.env.PORT ?? 8787);
  const host = values.host ?? process.env.HOST ?? '127.0.0.1';
  const production = values.production || process.env.SYNCFABRIC_PROFILE === 'production';
  if (values.demo && production) throw new Error('the demo profile cannot run with the production profile');
  const exposeDemo = Boolean(values['expose-demo']) || process.env.SYNCFABRIC_DEMO_EXPOSE === '1';
  if (values.demo && !exposeDemo && host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error('the demo profile only binds to 127.0.0.1 (it hands out local test tokens); in a container use --expose-demo and publish the port on 127.0.0.1');
  }
  if (exposeDemo && !values.demo) throw new Error('--expose-demo only makes sense with --demo');
  if (production && !databaseUrl) throw new Error('the production profile needs DATABASE_URL (external PostgreSQL)');
  const db = await openFromEnv();
  if (!production) await migrate(db);
  const store = new Store(db);
  const demo = values.demo ? await seedDemo(store) : undefined;
  const origins = process.env.SYNCFABRIC_ORIGINS?.split(',').filter(Boolean);
  const brokerKind = values.broker ?? process.env.SYNCFABRIC_BROKER ?? 'none';
  let broker: Broker = new NullBroker();
  if (brokerKind === 'pg-notify') {
    if (!databaseUrl) throw new Error('--broker pg-notify needs DATABASE_URL');
    broker = await new PgNotifyBroker(databaseUrl, log).start();
  } else if (brokerKind !== 'none') throw new Error(`unknown broker "${brokerKind}"`);
  const interval = Number(process.env.SYNCFABRIC_SNAPSHOT_INTERVAL ?? 1000);
  const server = await startServer({
    db,
    port,
    host,
    users: usersFromEnv(),
    demo,
    demoExposed: exposeDemo,
    allowedOrigins: origins,
    log,
    accessLog: true,
    replicaName: values.name ?? process.env.SYNCFABRIC_REPLICA,
    broker,
    production,
    migrate: !production,
    metricsPublic: process.env.SYNCFABRIC_METRICS_PUBLIC === '1',
    snapshotInterval: Number.isSafeInteger(interval) && interval > 0 ? interval : 1000,
  });
  console.log(`\nSyncFabric replica "${server.replica}" listening on ${server.url}`);
  console.log(`  database: ${databaseUrl ? 'PostgreSQL (DATABASE_URL)' : dataDir() ? `embedded PGlite at ${dataDir()}` : 'embedded PGlite in memory'}`);
  console.log(`  broker:   ${broker.kind}   profile: ${production ? 'production' : 'development'}`);
  if (demo) {
    console.log(`\n  Web console: open ${server.url}/ in your browser.`);
    console.log(`  LOCAL DEVELOPMENT CREDENTIALS (${exposeDemo ? 'EXPOSED to this container network: publish the port on 127.0.0.1 only' : 'loopback only'}, regenerated each start):`);
    for (const u of demo.users) console.log(`    ${u.id.padEnd(6)} ${u.token}`);
    console.log('');
  }
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log('draining', { signal });
    await server.drain(5000);
    await server.close();
    await broker.close();
    await db.close().catch(() => {});
    log('stopped');
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

async function migrateCmd() {
  const db = await openFromEnv();
  try {
    const before = await schemaVersion(db);
    const todo = MIGRATIONS.filter((m) => m.version > before);
    console.log(`schema version: ${before} (this build: ${SCHEMA_VERSION})`);
    if (!todo.length) return console.log('nothing to do');
    for (const m of todo) console.log(`  ${values['dry-run'] ? 'would apply' : 'applying'} v${m.version}: ${m.name}`);
    if (values['dry-run']) return;
    const applied = await migrate(db);
    console.log(`applied: ${applied.join(', ') || 'none (another process got there first)'}; now v${await schemaVersion(db)}`);
  } finally {
    await db.close();
  }
}

async function verify() {
  const db = await openFromEnv();
  try {
    await migrate(db);
    const store = new Store(db);
    const ids = values.doc ? [values.doc] : await store.allDocumentIds();
    let bad = 0;
    const results = [];
    for (const id of ids) {
      const r = await store.verifyDocument(id);
      results.push(r);
      if (!r.ok) bad++;
      if (!values.json) {
        const gens = r.generations.map((g) => `g${g.gen}:${g.eventsChecked} events/${g.snapshotsChecked} checkpoints`).join(' ');
        console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${id}  ${JSON.stringify(r.title)}  ${gens}`);
        for (const p of r.problems) console.log(`     - ${p}`);
      }
    }
    if (values.json) console.log(JSON.stringify({ ok: bad === 0, documents: results }, null, 2));
    else console.log(`\n${ids.length - bad}/${ids.length} documents verified`);
    if (bad) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

async function backup() {
  if (!values.out) throw new Error('backup needs --out FILE');
  const db = await openFromEnv();
  try {
    await migrate(db);
    const file = await createBackup(db);
    fs.writeFileSync(values.out, JSON.stringify(file));
    const t = file.manifest.tables;
    console.log(`wrote ${values.out}: ${t.documents!.rows} documents, ${t.events!.rows} events, ${t.snapshots!.rows} checkpoints (schema v${file.manifest.schemaVersion})`);
  } finally {
    await db.close();
  }
}

async function restore() {
  if (!values.in) throw new Error('restore needs --in FILE');
  const file = JSON.parse(fs.readFileSync(values.in, 'utf8')) as unknown;
  const db = await openFromEnv();
  try {
    await migrate(db);
    const r = await restoreBackup(db, file);
    console.log(`restored ${r.documents} documents (${r.rows.events} events); verified ${r.verified}/${r.documents}`);
    for (const p of r.problems) console.log(`  - ${p}`);
    if (r.problems.length) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

async function doctor() {
  const db = await openFromEnv();
  try {
    const version = await schemaVersion(db);
    console.log(`database: ${db.kind}\nschema version: ${version} (this build: ${SCHEMA_VERSION})`);
    if (version < SCHEMA_VERSION) {
      console.log('status: needs migration (run "syncfabric migrate")');
      process.exitCode = 1;
      return;
    }
    const c = await new Store(db).counts();
    const outbox = await new Store(db).outboxStats();
    console.log(`documents: ${c.docs}\naccepted events: ${c.events}\ncheckpoints: ${c.snapshots}\nprincipals: ${c.principals}`);
    console.log(`outbox pending: ${outbox.pending}\nstatus: ok`);
  } finally {
    await db.close();
  }
}

const commands: Record<string, () => Promise<void>> = { serve, demo: runScenario, migrate: migrateCmd, verify, backup, restore, doctor };
if (values.help || cmd === 'help') {
  console.log(USAGE);
  process.exit(0);
}
const main = commands[cmd];
if (!main) {
  console.error(`unknown command "${cmd}"\n\n${USAGE}`);
  process.exit(2);
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
