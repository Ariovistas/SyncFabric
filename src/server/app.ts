// One SyncFabric replica: Express HTTP control plane + ws sync on the same HTTP server,
// plus the outbox publisher, replica heartbeat, metrics and the optional web console.

import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { SyncError } from '../core/index.ts';
import { NullBroker, type Broker } from './broker.ts';
import { openDb, migrate, schemaVersion, SCHEMA_VERSION, type Db } from './db.ts';
import { Metrics } from './metrics.ts';
import { OutboxPublisher } from './outbox.ts';
import { HttpError, Store, type Principal, type Role } from './store.ts';
import { SyncHub, type SyncOptions } from './sync.ts';

export interface DevUser {
  id: string;
  name: string;
  token: string;
  operator?: boolean;
}

export interface ServerOptions {
  port?: number;
  host?: string;
  databaseUrl?: string;
  dataDir?: string; // PGlite directory; omit for in-memory
  db?: Db; // inject an already-open database (several replicas can share one in tests)
  users?: DevUser[];
  allowedOrigins?: string[];
  pollMs?: number;
  /** Demo profile: serves the web console and hands its loopback-only test tokens to the page. */
  demo?: { docId: string; docs?: string[]; users: DevUser[] };
  /**
   * Hand the demo's test tokens to non-loopback clients too. Only for a container whose port is
   * published on the host's loopback interface (see compose.yaml); never on a shared network.
   */
  demoExposed?: boolean;
  log?: (msg: string, fields?: object) => void;
  /** Log one structured line per HTTP request. */
  accessLog?: boolean;
  replicaName?: string;
  broker?: Broker;
  /** Production profile refuses the demo profile and wildcard origins. */
  production?: boolean;
  /** Serve /metrics without a token (for a private scrape network). Default false. */
  metricsPublic?: boolean;
  snapshotInterval?: number;
  sync?: Partial<Omit<SyncOptions, 'allowedOrigins' | 'broker' | 'metrics' | 'log' | 'replica'>>;
  /** Run migrations on start (default true). Production deployments may run `syncfabric migrate` instead. */
  migrate?: boolean;
  outboxIntervalMs?: number;
  heartbeatMs?: number;
}

export interface RunningServer {
  url: string;
  wsUrl: string;
  port: number;
  replica: string;
  store: Store;
  hub: SyncHub;
  db: Db;
  metrics: Metrics;
  outbox: OutboxPublisher;
  broker: Broker;
  /** Refuse new work, close sockets with 1012, finish in-flight admissions. */
  drain(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const here = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIST = path.resolve(here, '../../web/dist');

type AuthedRequest = Request & { user: Principal; requestId: string; traceId: string };

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1';
  if (opts.production && opts.demo) throw new Error('the demo profile cannot run in production mode');
  if (opts.production && opts.allowedOrigins?.includes('*')) throw new Error('wildcard origins are not allowed in production');
  const db = opts.db ?? (await openDb({ databaseUrl: opts.databaseUrl, dataDir: opts.dataDir }));
  if (opts.migrate !== false) await migrate(db);
  const version = await schemaVersion(db);
  if (version < SCHEMA_VERSION) throw new Error(`database schema is v${version}; run "syncfabric migrate" (needs v${SCHEMA_VERSION})`);
  const metrics = new Metrics();
  const store = new Store(db, { metrics, snapshotInterval: opts.snapshotInterval });
  for (const u of opts.users ?? []) await store.upsertPrincipal(u.id, u.name, u.token, u.operator ?? false);
  const port = opts.port ?? 8787;
  const replica = opts.replicaName ?? `replica-${process.pid}-${randomBytes(2).toString('hex')}`;
  const broker = opts.broker ?? new NullBroker();
  const startedAt = new Date();
  const log = opts.log ?? (() => {});

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use((req, res, next) => {
    const r = req as AuthedRequest;
    r.requestId = randomUUID();
    const tp = TRACEPARENT.exec(String(req.headers.traceparent ?? ''));
    r.traceId = tp ? tp[1]! : randomBytes(16).toString('hex');
    res.setHeader('X-Request-Id', r.requestId);
    res.setHeader('traceparent', `00-${r.traceId}-${randomBytes(8).toString('hex')}-01`);
    res.setHeader('X-SyncFabric-Replica', replica);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const t0 = process.hrtime.bigint();
    res.on('finish', () => {
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'other';
      metrics.http.inc({ route, status: `${Math.floor(res.statusCode / 100)}xx` });
      if (opts.accessLog) {
        log('http', {
          method: req.method,
          route,
          status: res.statusCode,
          ms: Number(process.hrtime.bigint() - t0) / 1e6,
          requestId: r.requestId,
          traceId: r.traceId,
          user: r.user?.id,
        });
      }
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', replica });
  });

  app.get('/readyz', async (_req, res) => {
    if (hub.isDraining) {
      res.status(503).json({ status: 'draining', replica });
      return;
    }
    try {
      const v = await schemaVersion(db);
      res.json({ status: 'ready', replica, db: db.kind, schema: v, broker: broker.status(), ...hub.stats() });
    } catch {
      res.status(503).json({ status: 'not-ready', replica });
    }
  });

  const bearer = async (req: Request) => {
    const h = req.headers.authorization ?? '';
    return store.authenticate(h.startsWith('Bearer ') ? h.slice(7) : undefined);
  };

  app.get('/metrics', async (req, res, next) => {
    try {
      if (!opts.metricsPublic) {
        const u = await bearer(req);
        if (!u?.operator) throw new HttpError(u ? 403 : 401, u ? 'FORBIDDEN' : 'AUTH_REQUIRED', 'operator token required');
      }
      metrics.sockets.set(hub.stats().connections);
      metrics.rooms.set(hub.stats().rooms);
      metrics.cacheDocs.set(store.cachedDocuments());
      metrics.brokerUp.set(broker.status() === 'ok' ? 1 : 0);
      res.type('text/plain; version=0.0.4').send(metrics.prometheus());
    } catch (e) {
      next(e);
    }
  });

  if (opts.demo) {
    const demo = opts.demo;
    app.use((_req, res, next) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      );
      next();
    });
    app.get('/demo/config', (req, res) => {
      if (!opts.demoExposed && !LOOPBACK.has(req.socket.remoteAddress ?? '')) {
        res.status(404).end();
        return;
      }
      res.json({
        docId: demo.docId,
        docs: demo.docs ?? [demo.docId],
        users: demo.users,
        replica,
        notice: 'Local development credentials. Never use in production.',
      });
    });
    if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
      app.use('/', express.static(WEB_DIST, { index: 'index.html', maxAge: 0 }));
      // Client-side routes (#/...) are hash based, so only "/" needs the shell.
    }
  }

  const auth = async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const user = await bearer(req);
      if (!user) return next(new HttpError(401, 'AUTH_REQUIRED', 'missing or invalid bearer token'));
      (req as AuthedRequest).user = user;
      next();
    } catch (e) {
      next(e);
    }
  };
  const v1 = express.Router();
  // Portable imports carry a full snapshot; everything else is small.
  v1.post('/workspaces/:id/imports', express.json({ limit: '8mb' }));
  v1.use(express.json({ limit: '64kb' }));
  v1.use(auth);
  const uid = (req: Request) => (req as AuthedRequest).user;
  const uuidParam = (req: Request, name: string, what: string) => {
    const id = String(req.params[name]);
    if (!UUID.test(id)) throw new HttpError(404, 'NOT_FOUND', `${what} not found`);
    return id;
  };
  const docParam = (req: Request) => uuidParam(req, 'id', 'document');
  const str = (x: unknown, field: string, max = 200) => {
    if (typeof x !== 'string' || x.trim().length === 0 || x.length > max) throw new HttpError(400, 'BAD_REQUEST', `${field} must be a non-empty string of at most ${max} characters`);
    return x.trim();
  };
  const int = (x: unknown, field: string, dflt: number) => {
    if (x === undefined) return dflt;
    const n = Number(x);
    if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'BAD_REQUEST', `${field} must be a non-negative integer`);
    return n;
  };
  const ifMatch = (req: Request) => (req.headers['if-match'] as string | undefined) ?? undefined;
  const operatorOnly = (req: Request) => {
    if (!uid(req).operator) throw new HttpError(403, 'FORBIDDEN', 'operator role required');
  };

  v1.get('/me', (req, res) => {
    const u = uid(req);
    res.json({ id: u.id, name: u.name, operator: !!u.operator });
  });
  v1.get('/users', async (_req, res) => {
    res.json({ items: (await store.listPrincipals()).map((p) => ({ id: p.id, name: p.display_name })) });
  });
  v1.post('/workspaces', async (req, res) => {
    const ws = await store.createWorkspace(uid(req), str(req.body?.name, 'name'));
    res.status(201).location(`/v1/workspaces/${ws.id}`).json(ws);
  });
  v1.get('/workspaces', async (req, res) => {
    res.json({ items: await store.listWorkspaces(uid(req)) });
  });
  v1.post('/workspaces/:id/docs', async (req, res) => {
    const wsId = uuidParam(req, 'id', 'workspace');
    const doc = await store.createDocument(uid(req), wsId, str(req.body?.title, 'title'));
    res.status(201).location(`/v1/docs/${doc.id}`).json(doc);
  });
  v1.post('/workspaces/:id/imports', async (req, res) => {
    const wsId = uuidParam(req, 'id', 'workspace');
    const title = req.query.title === undefined ? undefined : str(req.query.title, 'title');
    const out = await store.importPortable(uid(req), wsId, req.body, title);
    res.status(201).location(`/v1/docs/${out.id}`).json(out);
  });
  v1.get('/docs', async (req, res) => {
    res.json({ items: await store.listDocuments(uid(req)) });
  });
  v1.get('/docs/:id', async (req, res) => {
    const doc = await store.getDocument(uid(req), docParam(req));
    res.setHeader('ETag', `"${doc.policyRev}"`);
    res.json(doc);
  });
  v1.delete('/docs/:id', async (req, res) => {
    const docId = docParam(req);
    const out = await store.archiveDocument(uid(req), docId, ifMatch(req));
    await hub.announceAccess(docId);
    void hub.poll();
    res.json(out);
  });
  v1.put('/docs/:id/members/:user', async (req, res) => {
    const role = req.body?.role;
    if (!['owner', 'editor', 'viewer', 'none'].includes(role)) throw new HttpError(400, 'BAD_REQUEST', 'role must be owner, editor, viewer or none');
    const docId = docParam(req);
    const out = await store.setMember(uid(req), docId, String(req.params.user), role === 'none' ? null : (role as Role), ifMatch(req));
    await hub.announceAccess(docId); // re-check access for open sockets right away, on every replica
    res.setHeader('ETag', `"${out.policyRev}"`);
    res.json(out);
  });
  v1.post('/docs/:id/invites', async (req, res) => {
    const role = req.body?.role ?? 'editor';
    const ttl = int(req.body?.ttlMinutes, 'ttlMinutes', 60 * 24);
    res.status(201).json(await store.createInvite(uid(req), docParam(req), role, ttl));
  });
  v1.post('/invites/accept', async (req, res) => {
    const out = await store.acceptInvite(uid(req), str(req.body?.code, 'code', 200));
    res.json(out);
  });
  v1.post('/docs/:id/actors', async (req, res) => {
    res.status(201).json(await store.registerActor(uid(req), docParam(req)));
  });
  v1.post('/docs/:id/actors/:actor/renew', async (req, res) => {
    const actor = uuidParam(req, 'actor', 'actor');
    res.json(await store.renewActor(uid(req), docParam(req), actor));
  });
  v1.post('/docs/:id/tickets', async (req, res) => {
    if (hub.isDraining) throw new HttpError(503, 'DRAINING', 'replica is draining; retry on another replica');
    res.status(201).json(await store.issueTicket(uid(req), docParam(req)));
  });
  v1.get('/docs/:id/history', async (req, res) => {
    const after = int(req.query.after, 'after', 0);
    const limit = int(req.query.limit, 'limit', 100);
    const gen = req.query.gen === undefined ? undefined : int(req.query.gen, 'gen', 1);
    res.json(await store.history(uid(req), docParam(req), after, limit, gen));
  });
  v1.get('/docs/:id/revisions/:seq', async (req, res) => {
    const seq = int(req.params.seq, 'seq', 0);
    const gen = req.query.gen === undefined ? undefined : int(req.query.gen, 'gen', 1);
    res.json(await store.revisionAt(uid(req), docParam(req), seq, gen, req.query.verify === '1' || req.query.verify === 'true'));
  });
  v1.get('/docs/:id/generations', async (req, res) => {
    res.json({ items: await store.generations(uid(req), docParam(req)) });
  });
  v1.post('/docs/:id/rollover', async (req, res) => {
    const docId = docParam(req);
    const out = await store.rollover(uid(req), docId, ifMatch(req));
    await hub.announceAccess(docId);
    void hub.poll(); // tell open sockets about the new generation now
    res.json(out);
  });
  v1.post('/docs/:id/checkpoints', async (req, res) => {
    const docId = docParam(req);
    const d = await store.getDocument(uid(req), docId);
    if (d.role !== 'owner' && !uid(req).operator) throw new HttpError(403, 'FORBIDDEN', 'only the owner can do this');
    const out = await store.maybeCheckpoint(docId, true);
    res.status(out ? 201 : 200).json(out ?? { seq: null, message: 'already checkpointed at head' });
  });
  v1.get('/docs/:id/export', async (req, res) => {
    res.json(await store.exportDoc(uid(req), docParam(req)));
  });
  v1.post('/docs/:id/exports', async (req, res) => {
    const out = await store.portableExport(uid(req), docParam(req));
    res.setHeader('Content-Disposition', `attachment; filename="syncfabric-${out.doc.slice(0, 8)}-g${out.gen}-${out.head}.json"`);
    res.status(201).json(out);
  });
  v1.get('/docs/:id/audit', async (req, res) => {
    res.json({ items: await store.auditLog(uid(req), docParam(req), int(req.query.limit, 'limit', 50)) });
  });
  v1.get('/ops/overview', async (req, res) => {
    operatorOnly(req);
    const [counts, replicas, outbox] = await Promise.all([store.counts(), store.listReplicas(), store.outboxStats()]);
    const q = (h: { quantile(q: number): number | null }) => ({ p50: h.quantile(0.5), p95: h.quantile(0.95), p99: h.quantile(0.99) });
    res.json({
      replica,
      startedAt: startedAt.toISOString(),
      db: db.kind,
      schema: SCHEMA_VERSION,
      broker: { kind: broker.kind, status: broker.status() },
      counts,
      outbox,
      replicas,
      hub: hub.stats(),
      rooms: hub.roomSummary(),
      ops: {
        accepted: metrics.accepted.total(),
        duplicates: metrics.duplicates.total(),
        rejected: metrics.rejected.byLabel('code'),
        busy: metrics.busy.byLabel('reason'),
        checkpoints: metrics.checkpoints.total(),
        snapshotsSent: metrics.snapshotsSent.total(),
        gapRepair: metrics.gapRepair.total(),
        hintsPublished: metrics.hintsPublished.total(),
        hintsReceived: metrics.hintsReceived.total(),
        presenceDropped: metrics.presenceDropped.total(),
        slowConsumers: metrics.slowConsumers.total(),
      },
      latency: { admission: q(metrics.admission), lockWait: q(metrics.lockWait), replay: q(metrics.replay) },
      eventLoopLagP95: metrics.loopLag.get(),
      failures: metrics.failures.slice(0, 20),
    });
  });
  v1.post('/ops/verify/:id', async (req, res) => {
    operatorOnly(req);
    res.json(await store.verifyDocument(docParam(req)));
  });
  app.use('/v1', v1);

  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'no such route')));
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const r = req as AuthedRequest;
    const base = { requestId: r.requestId, traceId: r.traceId };
    if (err instanceof HttpError) {
      if (err.status === 503) res.setHeader('Retry-After', '1');
      res.status(err.status).json({ code: err.code, ...base, message: err.message, retryable: err.status === 503 });
    } else if (err instanceof SyncError) {
      res.status(409).json({ code: err.code, ...base, message: err.message, retryable: err.retryable });
    } else if ((err as { type?: string })?.type === 'entity.parse.failed') {
      res.status(400).json({ code: 'BAD_REQUEST', ...base, message: 'malformed JSON', retryable: false });
    } else if ((err as { type?: string })?.type === 'entity.too.large') {
      res.status(413).json({ code: 'TOO_LARGE', ...base, message: 'request body is too large', retryable: false });
    } else {
      log('http error', { ...base, error: String(err) });
      res.status(500).json({ code: 'INTERNAL', ...base, message: 'internal error', retryable: true });
    }
  });

  const server = http.createServer(app);
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  const allowedOrigins = opts.allowedOrigins ?? [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const hub = new SyncHub(store, {
    ...opts.sync,
    allowedOrigins,
    pollMs: opts.pollMs ?? opts.sync?.pollMs,
    log: opts.log,
    replica,
    broker,
    metrics,
  });
  hub.attach(server);


  const outbox = new OutboxPublisher(store, { replica, broker, metrics, log, intervalMs: opts.outboxIntervalMs }).start();
  const beat = async () => {
    try {
      await store.heartbeat(replica, startedAt, { ...hub.stats(), accepted: metrics.accepted.total(), broker: broker.status() });
    } catch {
      /* best effort */
    }
  };
  await beat();
  const heartbeat = setInterval(() => void beat(), opts.heartbeatMs ?? 5000);
  heartbeat.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const actualPort = (server.address() as { port: number }).port;
  if (opts.allowedOrigins === undefined && port === 0) {
    allowedOrigins.push(`http://localhost:${actualPort}`, `http://127.0.0.1:${actualPort}`);
  }
  const url = `http://${host}:${actualPort}`;
  let closed = false;
  return {
    url,
    wsUrl: `ws://${host}:${actualPort}/v1/sync`,
    port: actualPort,
    replica,
    store,
    hub,
    db,
    metrics,
    outbox,
    broker,
    drain: (timeoutMs?: number) => hub.drain(timeoutMs),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      await hub.close();
      await outbox.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      metrics.close();
      if (!opts.broker) await broker.close();
      if (!opts.db) await db.close();
    },
  };
}
