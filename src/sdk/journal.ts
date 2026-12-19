// Local journal: the client's durable record of accepted events and unaccepted intent.
// "Queued" means the journal save finished (plan SF-C10).

import type { Envelope } from '../core/envelope.ts';
import type { WireEvent } from '../protocol/messages.ts';

/** A verified compacted base: everything up to `seq` folded into one snapshot. */
export interface JournalBase {
  seq: number;
  digest: string;
  state: string; // canonical snapshot text (syncfabric.state.v1)
}

export interface JournalData {
  v: 1 | 2;
  doc: string;
  gen: number;
  actor: string | null;
  leaseUntil: string | null;
  cursor: number;
  /** v2: accepted state up to base.seq (from a server snapshot or local compaction). */
  base?: JournalBase | null;
  events: WireEvent[]; // accepted events after base, in sequence order
  pending: Envelope[]; // local intent not yet incorporated
}

export interface Journal {
  load(): Promise<JournalData | null>;
  save(data: JournalData): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryJournal implements Journal {
  private data: string | null = null;
  async load() {
    return this.data ? (JSON.parse(this.data) as JournalData) : null;
  }
  async save(data: JournalData) {
    this.data = JSON.stringify(data);
  }
  async clear() {
    this.data = null;
  }
}

/** Small browser journal on localStorage (≈5 MB quota). Prefer IndexedDBJournal. */
export class LocalStorageJournal implements Journal {
  constructor(private key: string) {}
  async load() {
    const raw = globalThis.localStorage?.getItem(this.key);
    return raw ? (JSON.parse(raw) as JournalData) : null;
  }
  async save(data: JournalData) {
    globalThis.localStorage.setItem(this.key, JSON.stringify(data));
  }
  async clear() {
    globalThis.localStorage.removeItem(this.key);
  }
}

/**
 * Browser journal on IndexedDB (plan SF-C10). One record per document key, written in a
 * single readwrite transaction; the save resolves only after the transaction completes,
 * so "queued" really means durable in the browser.
 */
export class IndexedDBJournal implements Journal {
  private dbp: Promise<IDBDatabase> | null = null;
  constructor(
    private key: string,
    private dbName = 'syncfabric',
    private factory: IDBFactory | undefined = globalThis.indexedDB,
  ) {}

  static available(): boolean {
    return typeof globalThis.indexedDB !== 'undefined';
  }

  private open(): Promise<IDBDatabase> {
    if (!this.factory) return Promise.reject(new Error('IndexedDB is not available'));
    this.dbp ??= new Promise((resolve, reject) => {
      const req = this.factory!.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('journals')) req.result.createObjectStore('journals');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB open blocked by another tab'));
    });
    return this.dbp;
  }

  private async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('journals', mode);
      let result: T | undefined;
      const req = fn(tx.objectStore('journals'));
      if (req) req.onsuccess = () => (result = req.result);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted (quota?)'));
    });
  }

  async load(): Promise<JournalData | null> {
    const raw = await this.run<string>('readonly', (s) => s.get(this.key) as IDBRequest<string>);
    return raw ? (JSON.parse(raw) as JournalData) : null;
  }
  async save(data: JournalData): Promise<void> {
    const text = JSON.stringify(data);
    await this.run('readwrite', (s) => {
      s.put(text, this.key);
    });
  }
  async clear(): Promise<void> {
    await this.run('readwrite', (s) => {
      s.delete(this.key);
    });
  }
  close() {
    void this.dbp?.then((db) => db.close());
    this.dbp = null;
  }
}
