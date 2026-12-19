// Node-only journal: one JSON file, written atomically (temp file + fsync + rename).
import fs from 'node:fs';
import path from 'node:path';
import type { Journal, JournalData } from './journal.ts';

export class FileJournal implements Journal {
  constructor(private file: string) {}
  async load(): Promise<JournalData | null> {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as JournalData;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  async save(data: JournalData): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }
  async clear(): Promise<void> {
    fs.rmSync(this.file, { force: true });
  }
}

export * from './index.ts';
