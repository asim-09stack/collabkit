import { RGAText, type OpId, type Operation } from '@collabkit/crdt';
import {
  PROTOCOL_VERSION,
  decodeServerMessage,
  encode,
  type ClientMessage,
  type Cursor,
  type ErrorCode,
  type Peer,
} from '@collabkit/protocol';

import { Backoff, type BackoffOptions } from './backoff.js';
import { Emitter } from './emitter.js';

export type ConnectionStatus = 'offline' | 'connecting' | 'online';

/** The subset of the WebSocket API this client uses. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

export interface CollabClientOptions {
  url: string;
  room: string;
  /** Stable per-browser id; two tabs must not share one. */
  replica: string;
  name: string;
  colour: string;
  /** Injected so the same client runs in a browser and under test in Node. */
  socketFactory?: SocketFactory;
  backoff?: BackoffOptions;
  /** Delay before a reconnect attempt is scheduled; 0 disables reconnection. */
  autoReconnect?: boolean;
  setTimeoutImpl?: (handler: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (handle: unknown) => void;
}

export interface ClientEvents extends Record<string, unknown> {
  change: { text: string; local: boolean };
  status: ConnectionStatus;
  peers: Peer[];
  error: { code: ErrorCode | 'DECODE_ERROR'; message: string };
}

/**
 * A local-first collaboration client.
 *
 * Edits are applied to the local replica immediately and sent afterwards, so
 * typing never waits for the network. If the socket is down they queue in the
 * document itself — there is no separate outbox to keep consistent, because
 * the operation log already records everything and the server's version vector
 * says exactly which parts it has not seen.
 */
export class CollabClient {
  readonly document: RGAText;
  readonly replica: string;
  private readonly options: CollabClientOptions;
  private readonly events = new Emitter<ClientEvents>();
  private readonly backoff: Backoff;
  private readonly socketFactory: SocketFactory;
  private readonly schedule: (handler: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;

  private socket: SocketLike | null = null;
  private status: ConnectionStatus = 'offline';
  private reconnectHandle: unknown = null;
  private closedByUser = false;
  private remotePeers = new Map<string, Peer>();
  private localCursor: Cursor | null = null;

  constructor(options: CollabClientOptions) {
    this.options = options;
    this.replica = options.replica;
    this.document = new RGAText(options.replica);
    this.backoff = new Backoff(options.backoff);
    this.socketFactory =
      options.socketFactory ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.schedule = options.setTimeoutImpl ?? ((handler, ms) => setTimeout(handler, ms));
    this.cancel = options.clearTimeoutImpl ?? ((handle) => clearTimeout(handle as never));
  }

  // ---------------------------------------------------------------- surface

  get text(): string {
    return this.document.text;
  }

  get connection(): ConnectionStatus {
    return this.status;
  }

  get peers(): Peer[] {
    return [...this.remotePeers.values()];
  }

  on<K extends keyof ClientEvents>(
    event: K,
    listener: (value: ClientEvents[K]) => void,
  ): () => void {
    return this.events.on(event, listener);
  }

  // -------------------------------------------------------------- lifecycle

  connect(): void {
    if (this.socket || this.status === 'connecting') return;
    this.closedByUser = false;
    this.setStatus('connecting');

    const socket = this.socketFactory(this.options.url);
    this.socket = socket;

    // Every handler is guarded by socket identity. A socket closed moments
    // before can still deliver its `close` event *after* a replacement has
    // been opened, and an unguarded handler would then null out the live
    // socket and schedule a reconnect on top of the one already running.
    const current = (): boolean => this.socket === socket;

    socket.onopen = () => {
      if (current()) this.handleOpen();
    };
    socket.onmessage = (event) => {
      if (current()) this.handleMessage(String(event.data));
    };
    socket.onclose = () => {
      if (current()) this.handleClose();
    };
    socket.onerror = () => {
      // `error` is always followed by `close`; reconnection is handled there
      // so the two paths cannot both fire a retry.
    };
  }

  /** Close the connection and stop reconnecting. Local edits still work. */
  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectHandle !== null) {
      this.cancel(this.reconnectHandle);
      this.reconnectHandle = null;
    }
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, 'client disconnect');
    this.remotePeers.clear();
    this.events.emit('peers', []);
    this.setStatus('offline');
  }

  destroy(): void {
    this.disconnect();
    this.events.removeAll();
  }

  // ------------------------------------------------------------ local edits

  insert(index: number, text: string): void {
    this.publish(this.document.insert(index, text));
  }

  delete(index: number, count: number): void {
    this.publish(this.document.delete(index, count));
  }

  replace(index: number, count: number, text: string): void {
    this.publish(this.document.replace(index, count, text));
  }

  /**
   * Reconcile the document with a complete new string.
   *
   * A textarea reports its new value, not the edit that produced it, so the
   * client recovers the edit by diffing: find the common prefix and suffix and
   * treat the middle as a replacement. For ordinary typing this is a
   * single-character operation, which is what keeps concurrent edits elsewhere
   * in the document untouched.
   */
  setText(next: string): void {
    const current = this.document.text;
    if (current === next) return;

    let prefix = 0;
    const limit = Math.min(current.length, next.length);
    while (prefix < limit && current[prefix] === next[prefix]) prefix += 1;

    let suffix = 0;
    while (
      suffix < limit - prefix &&
      current[current.length - 1 - suffix] === next[next.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    const removed = current.length - prefix - suffix;
    const inserted = next.slice(prefix, next.length - suffix);

    const operations: Operation[] = [];
    if (removed > 0) operations.push(...this.document.delete(prefix, removed));
    if (inserted.length > 0) operations.push(...this.document.insert(prefix, inserted));
    this.publish(operations);
  }

  /** Report the local cursor so peers can render it. */
  setCursor(anchorIndex: number, headIndex: number = anchorIndex): void {
    const cursor: Cursor = {
      anchor: this.document.anchorAt(anchorIndex),
      head: this.document.anchorAt(headIndex),
    };
    this.localCursor = cursor;
    this.send({ type: 'presence', cursor });
  }

  /** Visible index of a peer's cursor in *this* replica's current text. */
  indexOfCursor(anchor: OpId | null): number {
    return this.document.indexOfAnchor(anchor);
  }

  private publish(operations: Operation[]): void {
    if (operations.length === 0) return;
    this.events.emit('change', { text: this.document.text, local: true });
    this.send({ type: 'ops', operations });
  }

  // -------------------------------------------------------------- transport

  private handleOpen(): void {
    this.backoff.reset();
    this.setStatus('online');
    // The version vector is the whole of catch-up: the server replies with the
    // difference rather than the history.
    this.send({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      room: this.options.room,
      replica: this.replica,
      name: this.options.name,
      colour: this.options.colour,
      version: this.document.version(),
    });
  }

  private handleMessage(raw: string): void {
    const decoded = decodeServerMessage(raw);
    if (!decoded.ok) {
      this.events.emit('error', { code: 'DECODE_ERROR', message: decoded.reason });
      return;
    }
    const message = decoded.value;

    switch (message.type) {
      case 'welcome': {
        const applied = this.document.applyAll(message.operations);
        this.remotePeers = new Map(message.peers.map((peer) => [peer.replica, peer]));
        this.events.emit('peers', this.peers);
        if (applied > 0) this.events.emit('change', { text: this.document.text, local: false });

        // Anything we hold that the server's version does not cover is what it
        // missed while we were away — including edits made entirely offline.
        const unsent = this.document.operationsSince(message.version);
        if (unsent.length > 0) this.send({ type: 'ops', operations: unsent });
        if (this.localCursor) this.send({ type: 'presence', cursor: this.localCursor });
        break;
      }
      case 'ops': {
        if (this.document.applyAll(message.operations) > 0) {
          this.events.emit('change', { text: this.document.text, local: false });
        }
        break;
      }
      case 'presence': {
        this.remotePeers.set(message.peer.replica, message.peer);
        this.events.emit('peers', this.peers);
        break;
      }
      case 'left': {
        if (this.remotePeers.delete(message.replica)) this.events.emit('peers', this.peers);
        break;
      }
      case 'error': {
        this.events.emit('error', { code: message.code, message: message.message });
        break;
      }
      case 'pong':
        break;
    }
  }

  private handleClose(): void {
    this.socket = null;
    this.remotePeers.clear();
    this.events.emit('peers', []);
    this.setStatus('offline');

    if (this.closedByUser || this.options.autoReconnect === false) return;
    const delay = this.backoff.next();
    this.reconnectHandle = this.schedule(() => {
      this.reconnectHandle = null;
      this.connect();
    }, delay);
  }

  private send(message: ClientMessage): void {
    const socket = this.socket;
    // Silently dropping while offline is correct: the operation log already
    // holds the edit, and the next `welcome` replays whatever was missed.
    if (!socket || this.status !== 'online') return;
    try {
      socket.send(encode(message));
    } catch (error) {
      this.events.emit('error', {
        code: 'DECODE_ERROR',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.events.emit('status', status);
  }
}
