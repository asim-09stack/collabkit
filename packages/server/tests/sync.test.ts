import type { CollabClient } from '@collabkit/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { SyncServer } from '../src/index.js';
import { connected, makeClient, nodeSocketFactory, startServer, waitFor } from './helpers.js';

/**
 * Integration tests over real WebSocket connections.
 *
 * Nothing here is mocked: an actual server is started on an ephemeral port and
 * actual clients connect to it. The convergence guarantee only matters if it
 * survives the transport.
 */
let teardown: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of teardown.reverse()) await close();
  teardown = [];
});

async function harness(roomName = 'room'): Promise<{
  server: SyncServer;
  url: string;
  join: (name: string) => Promise<CollabClient>;
}> {
  const { server, url, close } = await startServer();
  teardown.push(close);
  return {
    server,
    url,
    join: async (name: string) => {
      const client = makeClient(url, roomName, name);
      teardown.push(() => client.destroy());
      await connected(client);
      return client;
    },
  };
}

describe('two clients editing one document', () => {
  it('propagates an edit from one client to the other', async () => {
    const { join } = await harness();
    const alice = await join('Alice');
    const bob = await join('Bob');

    alice.insert(0, 'hello');
    await waitFor(() => bob.text === 'hello', 'bob to receive the insert');
    expect(bob.text).toBe('hello');
  });

  it('converges when both edit concurrently', async () => {
    const { join } = await harness();
    const alice = await join('Alice');
    const bob = await join('Bob');

    alice.insert(0, 'hello world');
    await waitFor(() => bob.text === 'hello world', 'initial sync');

    // Neither has seen the other's change at the moment it is made.
    alice.insert(5, ',');
    bob.insert(11, '!');

    await waitFor(
      () => alice.text === bob.text && alice.text.length === 13,
      'convergence after concurrent edits',
    );
    expect(alice.text).toBe('hello, world!');
    expect(bob.text).toBe(alice.text);
  });

  it('converges with three clients all typing at once', async () => {
    const { join } = await harness();
    const clients = [await join('A'), await join('B'), await join('C')];

    clients[0]!.insert(0, 'base');
    await waitFor(() => clients.every((client) => client.text === 'base'), 'seed sync');

    clients[0]!.insert(0, 'aaa');
    clients[1]!.insert(4, 'bbb');
    clients[2]!.insert(0, 'ccc');

    await waitFor(
      () => new Set(clients.map((client) => client.text)).size === 1,
      'three-way convergence',
    );
    const texts = clients.map((client) => client.text);
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toHaveLength(13);
  });

  it('replicates deletes', async () => {
    const { join } = await harness();
    const alice = await join('Alice');
    const bob = await join('Bob');

    alice.insert(0, 'abcdef');
    await waitFor(() => bob.text === 'abcdef', 'insert sync');
    bob.delete(1, 3);
    await waitFor(() => alice.text === 'aef', 'delete sync');
    expect(alice.text).toBe('aef');
  });
});

describe('catch-up', () => {
  it('sends a late joiner the whole document', async () => {
    const { join } = await harness();
    const alice = await join('Alice');
    alice.insert(0, 'written before anyone else arrived');
    await waitFor(() => alice.connection === 'online', 'alice online');

    const bob = await join('Bob');
    await waitFor(() => bob.text.length > 0, 'bob catch-up');
    expect(bob.text).toBe('written before anyone else arrived');
  });

  it('sends only the difference to a client that already has history', async () => {
    const { server, url, join } = await harness('diffroom');
    const alice = await join('Alice');
    alice.insert(0, 'abcdef');
    await waitFor(() => server.room('diffroom')?.text === 'abcdef', 'server applied');

    // A fresh client that already knows everything receives nothing new.
    const informed = makeClient(url, 'diffroom', 'Informed');
    teardown.push(() => informed.destroy());
    informed.document.applyAll(alice.document.history());
    const before = informed.document.history().length;
    await connected(informed);
    await waitFor(() => informed.connection === 'online', 'informed online');
    expect(informed.document.history().length).toBe(before);
    expect(informed.text).toBe('abcdef');
  });

  it('keeps the document after every client leaves', async () => {
    const { server, join } = await harness('persistent');
    const alice = await join('Alice');
    alice.insert(0, 'survives');
    await waitFor(() => server.room('persistent')?.text === 'survives', 'server has text');

    alice.destroy();
    await waitFor(() => server.room('persistent') !== undefined, 'room retained');

    const bob = await join('Bob');
    await waitFor(() => bob.text === 'survives', 'bob receives retained document');
  });
});

describe('offline editing', () => {
  it('merges edits made while disconnected on reconnect', async () => {
    const { url, join } = await harness('offline');
    const alice = await join('Alice');
    const bob = makeClient(url, 'offline', 'Bob');
    teardown.push(() => bob.destroy());
    await connected(bob);

    alice.insert(0, 'shared');
    await waitFor(() => bob.text === 'shared', 'initial sync');

    // Bob goes offline and keeps typing; Alice edits the same document.
    bob.disconnect();
    await waitFor(() => bob.connection === 'offline', 'bob offline');
    bob.insert(6, ' from bob');
    alice.insert(0, 'ALICE ');
    expect(bob.text).toBe('shared from bob');

    await connected(bob);
    await waitFor(
      () => alice.text === bob.text && alice.text.includes('from bob'),
      'convergence after reconnect',
    );
    expect(alice.text).toContain('ALICE ');
    expect(alice.text).toContain('from bob');
    expect(bob.text).toBe(alice.text);
  });

  it('does not duplicate operations when a client resends after reconnecting', async () => {
    const { url, join } = await harness('resend');
    const alice = await join('Alice');
    const bob = makeClient(url, 'resend', 'Bob');
    teardown.push(() => bob.destroy());
    await connected(bob);

    bob.insert(0, 'xyz');
    await waitFor(() => alice.text === 'xyz', 'first delivery');

    bob.disconnect();
    await waitFor(() => bob.connection === 'offline', 'bob offline');
    await connected(bob);
    await waitFor(() => bob.connection === 'online', 'bob back online');

    // The server already has these operations, so nothing should change.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(alice.text).toBe('xyz');
    expect(bob.text).toBe('xyz');
  });
});

describe('presence', () => {
  it('announces peers on join and removes them on leave', async () => {
    const { join } = await harness('presence');
    const alice = await join('Alice');
    const bob = await join('Bob');

    await waitFor(() => alice.peers.length === 1, 'alice sees bob');
    expect(alice.peers[0]?.name).toBe('Bob');
    await waitFor(() => bob.peers.length === 1, 'bob sees alice');

    bob.destroy();
    await waitFor(() => alice.peers.length === 0, 'alice sees bob leave');
  });

  it('shares cursor positions that survive concurrent edits', async () => {
    const { join } = await harness('cursors');
    const alice = await join('Alice');
    const bob = await join('Bob');

    alice.insert(0, 'hello world');
    await waitFor(() => bob.text === 'hello world', 'text sync');

    bob.setCursor(6);
    await waitFor(() => alice.peers[0]?.cursor != null, 'alice receives the cursor');

    const cursor = alice.peers[0]!.cursor!;
    expect(alice.indexOfCursor(cursor.anchor)).toBe(6);

    // Alice types before the cursor; the anchor keeps pointing at the same character.
    alice.insert(0, '>>> ');
    expect(alice.indexOfCursor(cursor.anchor)).toBe(10);
  });
});

describe('protocol enforcement', () => {
  it('reports a protocol mismatch and closes the socket', async () => {
    const { url } = await harness();
    const { default: WebSocket } = await import('ws');
    const socket = new WebSocket(url);
    const messages: string[] = [];
    await new Promise<void>((resolve) => socket.on('open', () => resolve()));
    socket.on('message', (data) => messages.push(data.toString()));
    socket.send(
      JSON.stringify({
        type: 'hello',
        protocol: 99,
        room: 'r',
        replica: 'x',
        name: 'X',
        colour: '#000000',
        version: {},
      }),
    );
    await waitFor(() => messages.length > 0, 'an error reply');
    expect(JSON.parse(messages[0]!)).toMatchObject({ type: 'error', code: 'PROTOCOL_MISMATCH' });
    socket.close();
  });

  it('rejects operations sent before joining', async () => {
    const { url } = await harness();
    const { default: WebSocket } = await import('ws');
    const socket = new WebSocket(url);
    const messages: string[] = [];
    await new Promise<void>((resolve) => socket.on('open', () => resolve()));
    socket.on('message', (data) => messages.push(data.toString()));
    socket.send(
      JSON.stringify({
        type: 'ops',
        operations: [
          {
            type: 'insert',
            id: { replica: 'a', counter: 1, lamport: 1 },
            after: null,
            value: 'x',
          },
        ],
      }),
    );
    await waitFor(() => messages.length > 0, 'an error reply');
    expect(JSON.parse(messages[0]!)).toMatchObject({ type: 'error', code: 'NOT_JOINED' });
    socket.close();
  });

  it('rejects a malformed frame', async () => {
    const { url } = await harness();
    const { default: WebSocket } = await import('ws');
    const socket = new WebSocket(url);
    const messages: string[] = [];
    await new Promise<void>((resolve) => socket.on('open', () => resolve()));
    socket.on('message', (data) => messages.push(data.toString()));
    socket.send('definitely not json');
    await waitFor(() => messages.length > 0, 'an error reply');
    expect(JSON.parse(messages[0]!)).toMatchObject({ type: 'error', code: 'MALFORMED_MESSAGE' });
    socket.close();
  });

  it('answers a ping', async () => {
    const { url } = await harness();
    const { default: WebSocket } = await import('ws');
    const socket = new WebSocket(url);
    const messages: string[] = [];
    await new Promise<void>((resolve) => socket.on('open', () => resolve()));
    socket.on('message', (data) => messages.push(data.toString()));
    socket.send(JSON.stringify({ type: 'ping' }));
    await waitFor(() => messages.length > 0, 'a pong');
    expect(JSON.parse(messages[0]!)).toEqual({ type: 'pong' });
    socket.close();
  });

  it('lets a newer connection take over an existing replica id', async () => {
    // A reconnecting client reuses its replica id, and the server may not have
    // noticed the old socket die yet. Refusing the new connection would lock a
    // client out of its own document, so the newest one wins.
    const { server, url } = await harness('takeover');
    const { CollabClient } = await import('@collabkit/client');

    const first = makeClient(url, 'takeover', 'First');
    teardown.push(() => first.destroy());
    await connected(first);
    first.insert(0, 'written by the first connection');
    await waitFor(() => server.room('takeover')?.text.length === 31, 'server applied');

    const second = new CollabClient({
      url,
      room: 'takeover',
      replica: first.replica,
      name: 'Second',
      colour: '#000000',
      socketFactory: nodeSocketFactory,
      autoReconnect: false,
    });
    teardown.push(() => second.destroy());

    const errors: string[] = [];
    second.on('error', (error) => errors.push(error.code));
    await connected(second);

    await waitFor(() => second.text.length === 31, 'the newcomer receives the document');
    expect(errors).toEqual([]);
    expect(server.room('takeover')?.size).toBe(1);
  });
});

describe('health endpoint', () => {
  it('reports room and connection counts', async () => {
    const { server, join } = await harness('health');
    await join('Alice');
    const response = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', rooms: 1, connections: 1 });

    const missing = await fetch(`http://127.0.0.1:${server.port}/nope`);
    expect(missing.status).toBe(404);
  });
});
