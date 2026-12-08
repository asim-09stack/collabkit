import { RGAText } from '@collabkit/crdt';
import type { ServerMessage } from '@collabkit/protocol';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Room, SnapshotStore, TokenBucket, loadConfig, type RoomMember } from '../src/index.js';

function member(
  replica: string,
  sink: ServerMessage[] = [],
): RoomMember & { sent: ServerMessage[] } {
  return {
    replica,
    name: replica,
    colour: '#000000',
    cursor: null,
    sent: sink,
    send: (message) => sink.push(message),
    close: () => undefined,
  };
}

describe('TokenBucket', () => {
  it('rejects a nonsensical configuration', () => {
    expect(() => new TokenBucket(0, 1)).toThrow(/capacity/);
    expect(() => new TokenBucket(1, 0)).toThrow(/refillPerSecond/);
  });

  it('starts full and spends down', () => {
    const bucket = new TokenBucket(10, 1, 0);
    expect(bucket.take(4, 0)).toBe(true);
    expect(bucket.available).toBe(6);
  });

  it('refuses a request larger than the remaining budget', () => {
    const bucket = new TokenBucket(5, 1, 0);
    expect(bucket.take(5, 0)).toBe(true);
    expect(bucket.take(1, 0)).toBe(false);
  });

  it('refills over time, capped at capacity', () => {
    const bucket = new TokenBucket(10, 5, 0);
    bucket.take(10, 0);
    expect(bucket.take(1, 0)).toBe(false);
    expect(bucket.take(5, 1_000)).toBe(true); // one second refills five
    bucket.take(0, 100_000);
    expect(bucket.available).toBe(10);
  });

  it('absorbs a burst that a per-second cap would reject', () => {
    // A paste is hundreds of operations in one tick; that must not be throttled.
    const bucket = new TokenBucket(2_000, 200, 0);
    expect(bucket.take(1_500, 0)).toBe(true);
  });
});

describe('Room', () => {
  it('tracks membership and capacity', () => {
    const room = new Room({ name: 'r', maxMembers: 2 });
    expect(room.isEmpty).toBe(true);
    room.join(member('a'), {});
    room.join(member('b'), {});
    expect(room.size).toBe(2);
    expect(room.isFull).toBe(true);
    expect(room.has('a')).toBe(true);
  });

  it('returns the operations a joiner is missing', () => {
    const room = new Room({ name: 'r' });
    const author = new RGAText('author');
    room.receive('author', author.insert(0, 'abcdef'));
    expect(room.text).toBe('abcdef');
    expect(room.join(member('late'), {}).length).toBe(6);
    expect(room.join(member('caughtup'), room.version())).toEqual([]);
  });

  it('relays only operations it had not already seen', () => {
    const room = new Room({ name: 'r' });
    const watcher = member('watcher');
    room.join(watcher, {});
    const author = new RGAText('author');
    const operations = author.insert(0, 'ab');

    expect(room.receive('author', operations)).toHaveLength(2);
    expect(room.receive('author', operations)).toHaveLength(0);
    // One broadcast, not two: a retransmitting client cannot cause an echo.
    expect(watcher.sent.filter((message) => message.type === 'ops')).toHaveLength(1);
  });

  it('does not echo operations back to their author', () => {
    const room = new Room({ name: 'r' });
    const author = member('author');
    const other = member('other');
    room.join(author, {});
    room.join(other, {});
    const document = new RGAText('author');
    room.receive('author', document.insert(0, 'x'));
    expect(author.sent).toHaveLength(0);
    expect(other.sent).toHaveLength(1);
  });

  it('notifies a change listener only when something changed', () => {
    const onChange = vi.fn();
    const room = new Room({ name: 'r', onChange });
    const document = new RGAText('author');
    const operations = document.insert(0, 'x');
    room.receive('author', operations);
    room.receive('author', operations);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('broadcasts presence to everyone but the mover', () => {
    const room = new Room({ name: 'r' });
    const alice = member('alice');
    const bob = member('bob');
    room.join(alice, {});
    room.join(bob, {});

    const peer = room.updatePresence('alice', { anchor: null, head: null });
    expect(peer?.replica).toBe('alice');
    expect(bob.sent).toHaveLength(1);
    expect(alice.sent).toHaveLength(0);
    expect(room.updatePresence('ghost', null)).toBeNull();
  });

  it('announces a departure', () => {
    const room = new Room({ name: 'r' });
    const alice = member('alice');
    room.join(alice, {});
    room.join(member('bob'), {});
    room.leave('bob');
    expect(alice.sent).toContainEqual({ type: 'left', replica: 'bob' });
  });

  it('ignores a stale leave from a replaced connection', () => {
    const room = new Room({ name: 'r' });
    const original = member('alice');
    room.join(original, {});
    const replacement = member('alice');
    room.evict('alice', 'replaced');
    room.join(replacement, {});

    room.leave('alice', original); // the old connection's close, arriving late
    expect(room.has('alice')).toBe(true);
  });

  it('evicts a member so a newer connection can replace it', () => {
    const room = new Room({ name: 'r' });
    const closed: string[] = [];
    const occupant = { ...member('alice'), close: () => closed.push('alice') };
    room.join(occupant, {});
    expect(room.evict('alice', 'replaced')).toBe(true);
    expect(room.evict('alice', 'replaced')).toBe(false);
    expect(closed).toEqual(['alice']);
    expect(room.isEmpty).toBe(true);
  });

  it('survives a member whose send throws mid-broadcast', () => {
    const room = new Room({ name: 'r' });
    const healthy = member('healthy');
    room.join(
      {
        ...member('broken'),
        send: () => {
          throw new Error('socket gone');
        },
      },
      {},
    );
    room.join(healthy, {});
    expect(() => room.broadcast({ type: 'pong' })).not.toThrow();
    expect(healthy.sent).toHaveLength(1);
  });

  it('lists peers excluding the caller', () => {
    const room = new Room({ name: 'r' });
    room.join(member('a'), {});
    room.join(member('b'), {});
    expect(room.peers('a').map((peer) => peer.replica)).toEqual(['b']);
  });
});

describe('SnapshotStore', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'collabkit-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('is disabled without a directory', async () => {
    const store = new SnapshotStore('');
    expect(store.enabled).toBe(false);
    expect(await store.load('r')).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it('round-trips a room', async () => {
    const store = new SnapshotStore(directory, 0);
    const room = new Room({ name: 'notes' });
    const author = new RGAText('author');
    room.receive('author', author.insert(0, 'persisted text'));

    await store.save(room);
    expect(await store.list()).toEqual(['notes']);
    const restored = await store.restore('notes');
    expect(restored.text).toBe('persisted text');
  });

  it('encodes room names so they cannot escape the directory', async () => {
    const store = new SnapshotStore(directory, 0);
    const room = new Room({ name: '../escape' });
    const author = new RGAText('author');
    room.receive('author', author.insert(0, 'x'));
    await store.save(room);
    expect(await store.list()).toEqual(['../escape']);
    expect((await store.restore('../escape')).text).toBe('x');
  });

  it('returns nothing for an unknown or corrupt snapshot', async () => {
    const store = new SnapshotStore(directory, 0);
    expect(await store.load('missing')).toEqual([]);
    await writeFile(join(directory, 'broken.json'), 'not json', 'utf8');
    expect(await store.load('broken')).toEqual([]);
  });

  it('ignores a snapshot written by a future format', async () => {
    const store = new SnapshotStore(directory, 0);
    await writeFile(
      join(directory, 'future.json'),
      JSON.stringify({ version: 2, room: 'future', savedAt: '', operations: [] }),
      'utf8',
    );
    expect(await store.load('future')).toEqual([]);
  });

  it('debounces repeated saves and flushes on demand', async () => {
    const store = new SnapshotStore(directory, 10_000);
    const room = new Room({ name: 'debounced' });
    const author = new RGAText('author');
    room.receive('author', author.insert(0, 'abc'));

    store.schedule(room);
    store.schedule(room);
    expect(await store.list()).toEqual([]); // nothing written yet

    await store.flush([room]);
    expect((await store.restore('debounced')).text).toBe('abc');
  });
});

describe('configuration', () => {
  it('applies defaults', () => {
    const config = loadConfig({});
    expect(config.port).toBe(8787);
    expect(config.maxMembersPerRoom).toBe(64);
    expect(config.dataDir).toBe('');
    expect(config.roomIdleTtlMs).toBe(300_000);
  });

  it('coerces environment strings', () => {
    const config = loadConfig({ PORT: '9000', MAX_MEMBERS_PER_ROOM: '4' });
    expect(config.port).toBe(9000);
    expect(config.maxMembersPerRoom).toBe(4);
  });

  it('rejects an out-of-range value with an actionable message', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/port/);
    expect(() => loadConfig({ MAX_MEMBERS_PER_ROOM: '0' })).toThrow(/maxMembersPerRoom/);
  });
});
