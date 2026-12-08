import { encode, type ClientMessage, type ServerMessage } from '@collabkit/protocol';
import { describe, expect, it, vi } from 'vitest';

import { Backoff, CollabClient, Emitter, type SocketLike } from '../src/index.js';

/** A scriptable stand-in for a WebSocket, so transport behaviour is testable. */
class FakeSocket implements SocketLike {
  static instances: FakeSocket[] = [];
  readyState = 1;
  sent: ClientMessage[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientMessage);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({});
  }

  open(): void {
    this.onopen?.({});
  }

  deliver(message: ServerMessage): void {
    this.onmessage?.({ data: encode(message) });
  }

  /** Messages of one type, for concise assertions. */
  ofType<T extends ClientMessage['type']>(type: T): Array<Extract<ClientMessage, { type: T }>> {
    return this.sent.filter((message) => message.type === type) as never;
  }
}

function makeClient(options: { autoReconnect?: boolean } = {}) {
  FakeSocket.instances = [];
  const timers: Array<{ handler: () => void; ms: number }> = [];
  const client = new CollabClient({
    url: 'ws://test',
    room: 'r',
    replica: 'alice',
    name: 'Alice',
    colour: '#4f8cff',
    socketFactory: (url) => new FakeSocket(url),
    autoReconnect: options.autoReconnect ?? false,
    backoff: { random: () => 1 },
    setTimeoutImpl: (handler, ms) => {
      timers.push({ handler, ms });
      return timers.length - 1;
    },
    clearTimeoutImpl: () => undefined,
  });
  return { client, timers, socket: () => FakeSocket.instances.at(-1)! };
}

function connect(harness: ReturnType<typeof makeClient>): FakeSocket {
  harness.client.connect();
  const socket = harness.socket();
  socket.open();
  return socket;
}

const welcome = (
  overrides: Partial<Extract<ServerMessage, { type: 'welcome' }>> = {},
): ServerMessage => ({
  type: 'welcome',
  protocol: 1,
  room: 'r',
  operations: [],
  version: {},
  peers: [],
  ...overrides,
});

describe('local editing', () => {
  it('applies edits immediately, before any network round trip', () => {
    const harness = makeClient();
    harness.client.insert(0, 'hello');
    expect(harness.client.text).toBe('hello');
    expect(harness.client.connection).toBe('offline');
  });

  it('emits a local change event', () => {
    const harness = makeClient();
    const changes: Array<{ text: string; local: boolean }> = [];
    harness.client.on('change', (change) => changes.push(change));
    harness.client.insert(0, 'hi');
    expect(changes).toEqual([{ text: 'hi', local: true }]);
  });

  it('supports delete and replace', () => {
    const harness = makeClient();
    harness.client.insert(0, 'abcdef');
    harness.client.delete(1, 2);
    expect(harness.client.text).toBe('adef');
    harness.client.replace(0, 1, 'X');
    expect(harness.client.text).toBe('Xdef');
  });
});

describe('setText diffing', () => {
  it('turns a whole-value update into a minimal edit', () => {
    const harness = makeClient();
    const socket = connect(harness);
    socket.deliver(welcome());
    socket.sent.length = 0;

    harness.client.insert(0, 'the quick brown fox');
    socket.sent.length = 0;

    harness.client.setText('the quick red fox');
    const operations = socket.ofType('ops').flatMap((message) => message.operations);
    // "brown" -> "red": five deletes and three inserts, not a whole rewrite.
    expect(operations.filter((operation) => operation.type === 'delete')).toHaveLength(5);
    expect(operations.filter((operation) => operation.type === 'insert')).toHaveLength(3);
    expect(harness.client.text).toBe('the quick red fox');
  });

  it('treats a single keystroke as one insert', () => {
    const harness = makeClient();
    harness.client.insert(0, 'abc');
    const before = harness.client.document.history().length;
    harness.client.setText('abcd');
    expect(harness.client.document.history().length).toBe(before + 1);
  });

  it('handles insertion at the start and in the middle', () => {
    const harness = makeClient();
    harness.client.setText('world');
    harness.client.setText('hello world');
    expect(harness.client.text).toBe('hello world');
    harness.client.setText('hello cruel world');
    expect(harness.client.text).toBe('hello cruel world');
  });

  it('handles clearing the document', () => {
    const harness = makeClient();
    harness.client.setText('something');
    harness.client.setText('');
    expect(harness.client.text).toBe('');
  });

  it('does nothing when the text is unchanged', () => {
    const harness = makeClient();
    harness.client.setText('same');
    const before = harness.client.document.history().length;
    harness.client.setText('same');
    expect(harness.client.document.history().length).toBe(before);
  });

  it('handles a repeated-character edit without corrupting the text', () => {
    const harness = makeClient();
    harness.client.setText('aaa');
    harness.client.setText('aaaa');
    expect(harness.client.text).toBe('aaaa');
    harness.client.setText('aa');
    expect(harness.client.text).toBe('aa');
  });
});

describe('handshake and catch-up', () => {
  it('announces its version so the server can send only the difference', () => {
    const harness = makeClient();
    harness.client.insert(0, 'abc');
    const socket = connect(harness);
    const [hello] = socket.ofType('hello');
    expect(hello).toMatchObject({ room: 'r', replica: 'alice', version: { alice: 3 } });
  });

  it('applies the operations in a welcome', () => {
    const harness = makeClient();
    const socket = connect(harness);
    const remote = new CollabClient({
      url: 'ws://other',
      room: 'r',
      replica: 'bob',
      name: 'Bob',
      colour: '#000000',
      socketFactory: (url) => new FakeSocket(url),
    });
    remote.insert(0, 'from bob');

    socket.deliver(welcome({ operations: [...remote.document.history()], version: { bob: 8 } }));
    expect(harness.client.text).toBe('from bob');
  });

  it('sends the server whatever it is missing, including offline work', () => {
    const harness = makeClient();
    harness.client.insert(0, 'offline edit');
    const socket = connect(harness);
    socket.sent.length = 0;

    socket.deliver(welcome({ version: {} }));
    const operations = socket.ofType('ops').flatMap((message) => message.operations);
    expect(operations).toHaveLength(12);
  });

  it('sends nothing when the server already has everything', () => {
    const harness = makeClient();
    harness.client.insert(0, 'abc');
    const socket = connect(harness);
    socket.sent.length = 0;
    socket.deliver(welcome({ version: { alice: 3 } }));
    expect(socket.ofType('ops')).toHaveLength(0);
  });

  it('records peers from the welcome', () => {
    const harness = makeClient();
    const socket = connect(harness);
    socket.deliver(
      welcome({ peers: [{ replica: 'bob', name: 'Bob', colour: '#000000', cursor: null }] }),
    );
    expect(harness.client.peers.map((peer) => peer.name)).toEqual(['Bob']);
  });
});

describe('remote messages', () => {
  it('applies broadcast operations and emits a remote change', () => {
    const harness = makeClient();
    const socket = connect(harness);
    socket.deliver(welcome());
    const changes: boolean[] = [];
    harness.client.on('change', (change) => changes.push(change.local));

    const remote = new CollabClient({
      url: 'ws://other',
      room: 'r',
      replica: 'bob',
      name: 'Bob',
      colour: '#000000',
      socketFactory: (url) => new FakeSocket(url),
    });
    remote.insert(0, 'hi');
    socket.deliver({ type: 'ops', from: 'bob', operations: [...remote.document.history()] });

    expect(harness.client.text).toBe('hi');
    expect(changes).toEqual([false]);
  });

  it('tracks peers joining and leaving', () => {
    const harness = makeClient();
    const socket = connect(harness);
    socket.deliver(welcome());
    socket.deliver({
      type: 'presence',
      peer: { replica: 'bob', name: 'Bob', colour: '#000000', cursor: null },
    });
    expect(harness.client.peers).toHaveLength(1);
    socket.deliver({ type: 'left', replica: 'bob' });
    expect(harness.client.peers).toHaveLength(0);
  });

  it('surfaces server errors', () => {
    const harness = makeClient();
    const socket = connect(harness);
    const errors: string[] = [];
    harness.client.on('error', (error) => errors.push(error.code));
    socket.deliver({ type: 'error', code: 'ROOM_FULL', message: 'full' });
    expect(errors).toEqual(['ROOM_FULL']);
  });

  it('reports an undecodable frame without throwing', () => {
    const harness = makeClient();
    const socket = connect(harness);
    const errors: string[] = [];
    harness.client.on('error', (error) => errors.push(error.code));
    socket.onmessage?.({ data: 'not json' });
    expect(errors).toEqual(['DECODE_ERROR']);
    expect(harness.client.connection).toBe('online');
  });
});

describe('connection lifecycle', () => {
  it('reports status transitions', () => {
    const harness = makeClient();
    const statuses: string[] = [];
    harness.client.on('status', (status) => statuses.push(status));
    const socket = connect(harness);
    socket.close();
    expect(statuses).toEqual(['connecting', 'online', 'offline']);
  });

  it('ignores a duplicate connect while one is in flight', () => {
    const harness = makeClient();
    harness.client.connect();
    harness.client.connect();
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('reconnects with backoff after an unexpected close', () => {
    const harness = makeClient({ autoReconnect: true });
    const socket = connect(harness);
    socket.close();
    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]!.ms).toBe(500);

    harness.timers[0]!.handler();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('does not reconnect after an explicit disconnect', () => {
    const harness = makeClient({ autoReconnect: true });
    connect(harness);
    harness.client.disconnect();
    expect(harness.timers).toHaveLength(0);
    expect(harness.client.connection).toBe('offline');
  });

  it('ignores a late close event from a socket that was replaced', () => {
    // A socket closed moments before can still deliver its close event after a
    // replacement is open; acting on it would orphan the live connection.
    const harness = makeClient({ autoReconnect: true });
    const first = connect(harness);
    harness.client.disconnect();
    harness.client.connect();
    const second = harness.socket();
    second.open();
    expect(harness.client.connection).toBe('online');

    first.onclose?.({});
    expect(harness.client.connection).toBe('online');
    expect(harness.timers).toHaveLength(0);
  });

  it('drops outbound messages while offline rather than throwing', () => {
    const harness = makeClient();
    expect(() => harness.client.insert(0, 'offline')).not.toThrow();
    expect(harness.client.text).toBe('offline');
  });

  it('clears peers on disconnect', () => {
    const harness = makeClient();
    const socket = connect(harness);
    socket.deliver(
      welcome({ peers: [{ replica: 'bob', name: 'Bob', colour: '#000000', cursor: null }] }),
    );
    socket.close();
    expect(harness.client.peers).toEqual([]);
  });
});

describe('cursors', () => {
  it('publishes an anchored cursor and resolves peer cursors to indices', () => {
    const harness = makeClient();
    const socket = connect(harness);
    socket.deliver(welcome());
    harness.client.insert(0, 'hello world');
    socket.sent.length = 0;

    harness.client.setCursor(6);
    const [presence] = socket.ofType('presence');
    expect(presence?.cursor?.anchor).not.toBeNull();
    expect(harness.client.indexOfCursor(presence!.cursor!.anchor)).toBe(6);
  });

  it('republishes the cursor after reconnecting', () => {
    const harness = makeClient({ autoReconnect: true });
    const first = connect(harness);
    first.deliver(welcome());
    harness.client.insert(0, 'abc');
    harness.client.setCursor(1);

    first.close();
    harness.timers[0]!.handler();
    const second = harness.socket();
    second.open();
    second.sent.length = 0;
    second.deliver(welcome({ version: { alice: 3 } }));
    expect(second.ofType('presence')).toHaveLength(1);
  });
});

describe('Backoff', () => {
  it('grows geometrically and caps', () => {
    const backoff = new Backoff({ initialMs: 100, maxMs: 500, multiplier: 2, random: () => 1 });
    expect([backoff.next(), backoff.next(), backoff.next(), backoff.next()]).toEqual([
      100, 200, 400, 500,
    ]);
  });

  it('applies full jitter within the cap', () => {
    const backoff = new Backoff({ initialMs: 1_000, random: () => 0.25 });
    expect(backoff.next()).toBe(250);
  });

  it('resets after a successful connection', () => {
    const backoff = new Backoff({ initialMs: 100, random: () => 1 });
    backoff.next();
    backoff.next();
    expect(backoff.attempts).toBe(2);
    backoff.reset();
    expect(backoff.next()).toBe(100);
  });
});

describe('Emitter', () => {
  it('subscribes, unsubscribes and isolates throwing listeners', () => {
    const emitter = new Emitter<{ tick: number }>();
    const seen: number[] = [];
    const off = emitter.on('tick', (value) => seen.push(value));
    emitter.on('tick', () => {
      throw new Error('boom');
    });
    const other = vi.fn();
    emitter.on('tick', other);

    emitter.emit('tick', 1);
    off();
    emitter.emit('tick', 2);

    expect(seen).toEqual([1]);
    expect(other).toHaveBeenCalledTimes(2);
  });

  it('removes every listener', () => {
    const emitter = new Emitter<{ tick: number }>();
    const listener = vi.fn();
    emitter.on('tick', listener);
    emitter.removeAll();
    emitter.emit('tick', 1);
    expect(listener).not.toHaveBeenCalled();
  });
});
