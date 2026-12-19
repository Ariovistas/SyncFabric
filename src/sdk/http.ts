// Small HTTP client for the control plane, plus the ticket/actor provider the sync client needs.

export interface AuthProvider {
  ticket(): Promise<string>;
  registerActor(): Promise<{ actor: string; gen: number; leaseUntil: string }>;
  renewActor?(actor: string): Promise<{ leaseUntil: string }>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface DocSummary {
  id: string;
  title: string;
  workspace: string;
  workspaceName: string;
  gen: number;
  head: number;
  role: 'owner' | 'editor' | 'viewer';
}

export function api(baseUrl: string, token: string) {
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    if (!res.ok) throw new ApiError(res.status, json.code ?? 'HTTP_ERROR', json.message ?? res.statusText);
    return json as T;
  };
  const match = (rev?: number): Record<string, string> => (rev === undefined ? {} : { 'if-match': `"${rev}"` });
  return {
    me: () => call<{ id: string; name: string; operator: boolean }>('GET', '/v1/me'),
    users: () => call<{ items: { id: string; name: string }[] }>('GET', '/v1/users'),
    createWorkspace: (name: string) => call<{ id: string }>('POST', '/v1/workspaces', { name }),
    listWorkspaces: () => call<{ items: { id: string; name: string; owner_id: string }[] }>('GET', '/v1/workspaces'),
    createDocument: (workspace: string, title: string) =>
      call<{ id: string; gen: number }>('POST', `/v1/workspaces/${workspace}/docs`, { title }),
    listDocuments: () => call<{ items: DocSummary[] }>('GET', '/v1/docs'),
    getDocument: (doc: string) =>
      call<{
        id: string;
        title: string;
        gen: number;
        head: number;
        role: string;
        policyRev: number;
        members?: { user: string; name: string; role: string }[];
      }>('GET', `/v1/docs/${doc}`),
    archiveDocument: (doc: string, policyRev?: number) => call<{ archived: boolean }>('DELETE', `/v1/docs/${doc}`, undefined, match(policyRev)),
    setMember: (doc: string, user: string, role: 'owner' | 'editor' | 'viewer' | 'none', policyRev?: number) =>
      call<{ user: string; role: string | null; policyRev: number }>('PUT', `/v1/docs/${doc}/members/${encodeURIComponent(user)}`, { role }, match(policyRev)),
    createInvite: (doc: string, role: 'editor' | 'viewer', ttlMinutes = 60) =>
      call<{ code: string; role: string; expiresAt: string }>('POST', `/v1/docs/${doc}/invites`, { role, ttlMinutes }),
    acceptInvite: (code: string) => call<{ doc: string; role: string }>('POST', '/v1/invites/accept', { code }),
    registerActor: (doc: string) => call<{ actor: string; gen: number; leaseUntil: string }>('POST', `/v1/docs/${doc}/actors`),
    renewActor: (doc: string, actor: string) => call<{ leaseUntil: string }>('POST', `/v1/docs/${doc}/actors/${actor}/renew`),
    ticket: (doc: string) => call<{ ticket: string }>('POST', `/v1/docs/${doc}/tickets`),
    history: (doc: string, after = 0, limit = 100, gen?: number) =>
      call<{ gen: number; head: number; events: { seq: number; actor: string; user: string; n: number; clock: number; sha256: string; acceptedAt: string; op: unknown }[] }>(
        'GET',
        `/v1/docs/${doc}/history?after=${after}&limit=${limit}${gen ? `&gen=${gen}` : ''}`,
      ),
    revision: (doc: string, seq: number, opts: { gen?: number; verify?: boolean } = {}) =>
      call<{ gen: number; seq: number; head: number; digest: string; checkpoint: number | null; verified?: boolean; atoms: number; text: string; map: Record<string, unknown> }>(
        'GET',
        `/v1/docs/${doc}/revisions/${seq}?${opts.gen ? `gen=${opts.gen}&` : ''}${opts.verify ? 'verify=1' : ''}`,
      ),
    generations: (doc: string) =>
      call<{ items: { gen: number; status: string; head: number; createdAt: string; archivedAt: string | null; snapshots: number; lastSnapshot: number | null }[] }>(
        'GET',
        `/v1/docs/${doc}/generations`,
      ),
    rollover: (doc: string, policyRev?: number) =>
      call<{ gen: number; head: number; previous: { gen: number; head: number; digest: string } }>('POST', `/v1/docs/${doc}/rollover`, undefined, match(policyRev)),
    checkpoint: (doc: string) => call<{ seq: number | null; bytes?: number }>('POST', `/v1/docs/${doc}/checkpoints`),
    exportDoc: (doc: string) =>
      call<{ digest: string; text: string; map: Record<string, unknown>; head: number; gen: number; title: string }>('GET', `/v1/docs/${doc}/export`),
    portableExport: (doc: string) =>
      call<{ schema: string; digest: string; snapshot: string; snapshotSha256: string; text: string; head: number; gen: number; title: string }>('POST', `/v1/docs/${doc}/exports`),
    importPortable: (workspace: string, body: unknown, title?: string) =>
      call<{ id: string; title: string; head: number; sourceDigest: string }>(
        'POST',
        `/v1/workspaces/${workspace}/imports${title ? `?title=${encodeURIComponent(title)}` : ''}`,
        body,
      ),
    audit: (doc: string) => call<{ items: { id: number; user: string; type: string; at: string; metadata: unknown }[] }>('GET', `/v1/docs/${doc}/audit`),
    overview: () => call<Record<string, unknown>>('GET', '/v1/ops/overview'),
    verify: (doc: string) =>
      call<{ ok: boolean; problems: string[]; generations: { gen: number; head: number; eventsChecked: number; snapshotsChecked: number; digest: string }[] }>(
        'POST',
        `/v1/ops/verify/${doc}`,
      ),
  };
}

export type Api = ReturnType<typeof api>;

/** Auth provider backed by a bearer token (beta: local dev tokens; plan: OIDC session). */
export function httpAuth(baseUrl: string, token: string, doc: string): AuthProvider {
  const a = api(baseUrl, token);
  return {
    ticket: async () => (await a.ticket(doc)).ticket,
    registerActor: () => a.registerActor(doc),
    renewActor: (actor) => a.renewActor(doc, actor),
  };
}
