// Demo profile configuration: loopback-only local test identities served by the replica.
import { api, type Api } from '../../../src/sdk/index.ts';

export interface DemoUser {
  id: string;
  name: string;
  token: string;
  operator?: boolean;
}

export interface DemoConfig {
  docId: string;
  docs: string[];
  users: DemoUser[];
  replica: string;
  notice: string;
}

export async function loadConfig(): Promise<DemoConfig> {
  const res = await fetch('/demo/config');
  if (!res.ok) throw new Error('This console runs in the local demo profile. Start it with "npm run demo".');
  return (await res.json()) as DemoConfig;
}

export const wsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/sync`;

export const apiFor = (user: DemoUser): Api => api(location.origin, user.token);

const KEY = 'syncfabric:user';
export const savedUser = (): string | null => sessionStorage.getItem(KEY);
export const saveUser = (id: string) => sessionStorage.setItem(KEY, id);
