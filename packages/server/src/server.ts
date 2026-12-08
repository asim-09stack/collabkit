import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';

import {
  LIMITS,
  PROTOCOL_VERSION,
  decodeClientMessage,
  encode,
  type ErrorCode,
  type ServerMessage,
} from '@collabkit/protocol';
import { WebSocketServer, type WebSocket } from 'ws';

import type { ServerConfig } from './config.js';
import { SnapshotStore } from './persistence.js';
import { TokenBucket } from './rate-limit.js';
import { Room, type RoomMember } from './room.js';

/** Per-connection state, built up as the handshake completes. */
interface Session {
  readonly socket: WebSocket;
  readonly budget: TokenBucket;
  alive: boolean;
  room: Room | null;
  member: RoomMember | null;
  /**
   * Serialises message handling for this connection.
   *
   * The handshake is asynchronous (a room may have to be restored from disk),
   * and WebSocket `message` events fire synchronously regardless. Without this
   * chain the operations a client sends immediately after `hello` overtake the
   * join and are rejected as NOT_JOINED. Ordering also matters in its own
   * right: operations must be applied in the order the peer sent them.
   */
  queue: Promise<void>;
}

export interface SyncServerOptions {
  config: ServerConfig;
  /** Injected so tests can control snapshot behaviour. */
  snapshots?: SnapshotStore;
}

/**
 * WebSocket synchronisation server.
 *
 * The server relays operations and holds a replica for catch-up; it never
 * arbitrates. Two clients that never reach the server still converge once they
 * exchange operations by any route, which is the property that makes the
 * system tolerate the server being down.
 */
export class SyncServer {
  private readonly config: ServerConfig;
  private readonly snapshots: SnapshotStore;
  private readonly http: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Room>();
  private readonly sessions = new Set<Session>();
  /** Pending evictions for rooms whose last member left. */
  private readonly idleRooms = new Map<string, NodeJS.Timeout>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(options: SyncServerOptions) {
    this.config = options.config;
    this.snapshots =
      options.snapshots ?? new SnapshotStore(this.config.dataDir, this.config.snapshotDebounceMs);

    this.http = createServer((request, response) => this.handleHttp(request, response));
    this.wss = new WebSocketServer({ server: this.http, maxPayload: LIMITS.maxMessageBytes });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
  }

  // -------------------------------------------------------------- lifecycle

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.http.listen(this.config.port, this.config.host, resolve);
    });
    this.startHeartbeat();
    return this.port;
  }

  get port(): number {
    const address = this.http.address();
    if (address === null || typeof address === 'string') return this.config.port;
    return address.port;
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  get connectionCount(): number {
    return this.sessions.size;
  }

  room(name: string): Room | undefined {
    return this.rooms.get(name);
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const timer of this.idleRooms.values()) clearTimeout(timer);
    this.idleRooms.clear();
    await this.snapshots.flush(this.rooms.values());
    for (const session of this.sessions) session.socket.terminate();
    this.sessions.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  /**
   * Close sockets that stopped responding.
   *
   * A TCP connection can stay open long after the peer is gone; without a
   * liveness check those ghosts accumulate in rooms and their cursors linger
   * on everyone's screen.
   */
  private startHeartbeat(): void {
    this.heartbeat = setInterval(() => {
      for (const session of this.sessions) {
        if (!session.alive) {
          session.socket.terminate();
          continue;
        }
        session.alive = false;
        session.socket.ping();
      }
    }, this.config.heartbeatIntervalMs);
    this.heartbeat.unref?.();
  }

  // ------------------------------------------------------------------- http

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    if (request.url === '/health') {
      const body = JSON.stringify({
        status: 'ok',
        rooms: this.rooms.size,
        connections: this.sessions.size,
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(body);
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not found' }));
  }

  // -------------------------------------------------------------- websocket

  private handleConnection(socket: WebSocket): void {
    const session: Session = {
      socket,
      budget: new TokenBucket(this.config.rateLimitBurst, this.config.rateLimitPerSecond),
      alive: true,
      room: null,
      member: null,
      queue: Promise.resolve(),
    };
    this.sessions.add(session);

    socket.on('pong', () => {
      session.alive = true;
    });
    socket.on('message', (raw) => {
      const text = raw.toString();
      session.queue = session.queue
        .then(() => this.handleMessage(session, text))
        .catch(() => {
          // A handler that throws must not poison the queue for later messages.
        });
    });
    socket.on('close', () => this.handleClose(session));
    socket.on('error', () => this.handleClose(session));
  }

  private handleClose(session: Session): void {
    if (!this.sessions.delete(session)) return;
    const { room, member } = session;
    if (!room || !member) return;

    // Identity-guarded: this session may already have been replaced by a
    // reconnect using the same replica id.
    room.leave(member.replica, member);
    if (room.isEmpty) this.scheduleRoomEviction(room.name);
  }

  /**
   * Drop an empty room once its idle window elapses.
   *
   * The room holds the document, so eviction is deferred rather than
   * immediate: a client that drops and reconnects a second later must find its
   * text still there.
   */
  private scheduleRoomEviction(name: string): void {
    const existing = this.idleRooms.get(name);
    if (existing) clearTimeout(existing);
    if (this.config.roomIdleTtlMs === 0) {
      this.rooms.delete(name);
      return;
    }
    const timer = setTimeout(() => {
      this.idleRooms.delete(name);
      const room = this.rooms.get(name);
      if (room?.isEmpty) this.rooms.delete(name);
    }, this.config.roomIdleTtlMs);
    timer.unref?.();
    this.idleRooms.set(name, timer);
  }

  private cancelRoomEviction(name: string): void {
    const timer = this.idleRooms.get(name);
    if (!timer) return;
    clearTimeout(timer);
    this.idleRooms.delete(name);
  }

  private async handleMessage(session: Session, raw: string): Promise<void> {
    const decoded = decodeClientMessage(raw);
    if (!decoded.ok) {
      this.fail(session, decoded.code, decoded.reason);
      return;
    }

    const message = decoded.value;
    if (message.type === 'ping') {
      this.send(session, { type: 'pong' });
      session.alive = true;
      return;
    }

    if (message.type === 'hello') {
      await this.handleHello(session, message);
      return;
    }

    if (!session.room || !session.member) {
      this.fail(session, 'NOT_JOINED', 'send a hello message before anything else');
      return;
    }

    if (message.type === 'ops') {
      // Cost scales with work requested, so one huge message cannot slip
      // through a per-message limit.
      if (!session.budget.take(message.operations.length)) {
        this.fail(session, 'RATE_LIMITED', 'operation rate exceeded');
        return;
      }
      const accepted = session.room.receive(session.member.replica, message.operations);
      if (accepted.length > 0) this.snapshots.schedule(session.room);
      return;
    }

    if (message.type === 'presence') {
      if (!session.budget.take(1)) return; // Presence is lossy by nature; drop quietly.
      session.room.updatePresence(session.member.replica, message.cursor);
    }
  }

  private async handleHello(
    session: Session,
    message: Extract<import('@collabkit/protocol').ClientMessage, { type: 'hello' }>,
  ): Promise<void> {
    if (session.room) {
      this.fail(session, 'ALREADY_JOINED', 'this connection has already joined a room');
      return;
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      this.fail(session, 'PROTOCOL_MISMATCH', `server speaks protocol ${PROTOCOL_VERSION}`);
      return;
    }

    const room = await this.roomFor(message.room);
    if (room.isFull) {
      this.fail(session, 'ROOM_FULL', `room "${room.name}" is at capacity`);
      return;
    }
    // A reconnecting client reuses its replica id, and the server may not have
    // noticed the old socket die yet. The newest connection wins; refusing it
    // would lock a client out of its own document after a flaky reconnect.
    room.evict(message.replica, 'replaced by a newer connection');
    this.cancelRoomEviction(room.name);

    const member: RoomMember = {
      replica: message.replica,
      name: message.name,
      colour: message.colour,
      cursor: null,
      send: (outgoing) => this.send(session, outgoing),
      close: (code, reason) => session.socket.close(code, reason),
    };

    const missing = room.join(member, message.version);
    session.room = room;
    session.member = member;

    this.send(session, {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      room: room.name,
      operations: missing,
      version: room.version(),
      peers: room.peers(member.replica),
    });

    // Announce the newcomer so existing peers render their cursor immediately.
    room.broadcast(
      {
        type: 'presence',
        peer: { replica: member.replica, name: member.name, colour: member.colour, cursor: null },
      },
      member.replica,
    );
  }

  private async roomFor(name: string): Promise<Room> {
    const existing = this.rooms.get(name);
    if (existing) return existing;

    const room = new Room({
      name,
      maxMembers: this.config.maxMembersPerRoom,
      onChange: (changed) => this.snapshots.schedule(changed),
    });
    // Restore before the room is published, so no client can observe it empty.
    room.document.applyAll(await this.snapshots.load(name));
    this.rooms.set(name, room);
    return room;
  }

  private send(session: Session, message: ServerMessage): void {
    if (session.socket.readyState !== session.socket.OPEN) return;
    session.socket.send(encode(message));
  }

  private fail(session: Session, code: ErrorCode, message: string): void {
    this.send(session, { type: 'error', code, message });
    // Protocol violations end the connection; a rate-limited client is told to
    // slow down but kept alive.
    if (code !== 'RATE_LIMITED') session.socket.close(1008, code);
  }
}
