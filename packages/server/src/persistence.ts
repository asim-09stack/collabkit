import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RGAText, type Operation } from '@collabkit/crdt';

import type { Room } from './room.js';

interface SnapshotFile {
  readonly version: 1;
  readonly room: string;
  readonly savedAt: string;
  readonly operations: readonly Operation[];
}

/**
 * Room snapshots on disk.
 *
 * The operation log *is* the document, so persistence is just writing it out.
 * Writes go to a temporary file and are renamed into place, because a snapshot
 * truncated by a crash would be worse than no snapshot at all.
 *
 * Saves are debounced: a burst of typing produces hundreds of operations a
 * second, and writing on each one would dominate the server's work.
 */
export class SnapshotStore {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private ready: Promise<void> | null = null;

  constructor(
    private readonly directory: string,
    private readonly debounceMs = 2_000,
  ) {}

  get enabled(): boolean {
    return this.directory.length > 0;
  }

  /** Queue a save, collapsing repeated calls within the debounce window. */
  schedule(room: Room): void {
    if (!this.enabled) return;
    const existing = this.timers.get(room.name);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(room.name);
      void this.save(room).catch(() => undefined);
    }, this.debounceMs);
    // Never hold the process open for a pending snapshot.
    timer.unref?.();
    this.timers.set(room.name, timer);
  }

  async save(room: Room): Promise<void> {
    if (!this.enabled) return;
    await this.ensureDirectory();
    const payload: SnapshotFile = {
      version: 1,
      room: room.name,
      savedAt: new Date().toISOString(),
      operations: room.document.history(),
    };
    const target = this.pathFor(room.name);
    const staging = `${target}.tmp`;
    await writeFile(staging, JSON.stringify(payload), 'utf8');
    await rename(staging, target);
  }

  /** Load a room's operations, or an empty list when none were stored. */
  async load(roomName: string): Promise<Operation[]> {
    if (!this.enabled) return [];
    try {
      const raw = await readFile(this.pathFor(roomName), 'utf8');
      const parsed = JSON.parse(raw) as SnapshotFile;
      if (parsed.version !== 1) return [];
      return [...parsed.operations];
    } catch {
      return [];
    }
  }

  /** Room names with a stored snapshot. */
  async list(): Promise<string[]> {
    if (!this.enabled) return [];
    try {
      const entries = await readdir(this.directory);
      return entries
        .filter((entry) => entry.endsWith('.json'))
        .map((entry) => decodeURIComponent(entry.slice(0, -'.json'.length)));
    } catch {
      return [];
    }
  }

  /** Flush every pending save; used on shutdown. */
  async flush(rooms: Iterable<Room>): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const room of rooms) await this.save(room);
  }

  /** Rebuild a document from a snapshot without a live room. */
  async restore(roomName: string): Promise<RGAText> {
    const document = new RGAText(`snapshot:${roomName}`);
    document.applyAll(await this.load(roomName));
    return document;
  }

  private pathFor(roomName: string): string {
    // Room names come from clients, so they are encoded rather than trusted
    // as path components.
    return join(this.directory, `${encodeURIComponent(roomName)}.json`);
  }

  private async ensureDirectory(): Promise<void> {
    this.ready ??= mkdir(this.directory, { recursive: true }).then(() => undefined);
    await this.ready;
  }
}
