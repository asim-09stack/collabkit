import { RGAText, type Operation } from '@collabkit/crdt';
import type { Cursor, Peer, ServerMessage } from '@collabkit/protocol';
import type { VersionVector } from '@collabkit/crdt';

export interface RoomMember {
  readonly replica: string;
  name: string;
  colour: string;
  cursor: Cursor | null;
  /** Delivers a message to this member. */
  send(message: ServerMessage): void;
  /** Closes this member's connection, used when a newer one replaces it. */
  close(code: number, reason: string): void;
}

export interface RoomOptions {
  readonly name: string;
  readonly maxMembers?: number;
  /** Called whenever the document changes, for debounced persistence. */
  onChange?: (room: Room) => void;
}

/**
 * One collaborative document and the peers currently editing it.
 *
 * The server keeps its own replica of the CRDT. That is not required for
 * correctness — peers would converge without it — but it is what lets a client
 * that was offline for an hour receive exactly the operations it missed, and
 * what makes the document survive every peer disconnecting.
 */
export class Room {
  readonly name: string;
  readonly document: RGAText;
  private readonly members = new Map<string, RoomMember>();
  private readonly maxMembers: number;
  private readonly onChange: ((room: Room) => void) | undefined;

  constructor(options: RoomOptions) {
    this.name = options.name;
    this.document = new RGAText(`server:${options.name}`);
    this.maxMembers = options.maxMembers ?? 64;
    this.onChange = options.onChange;
  }

  get size(): number {
    return this.members.size;
  }

  get isEmpty(): boolean {
    return this.members.size === 0;
  }

  get isFull(): boolean {
    return this.members.size >= this.maxMembers;
  }

  has(replica: string): boolean {
    return this.members.has(replica);
  }

  peers(exclude?: string): Peer[] {
    return [...this.members.values()]
      .filter((member) => member.replica !== exclude)
      .map((member) => ({
        replica: member.replica,
        name: member.name,
        colour: member.colour,
        cursor: member.cursor,
      }));
  }

  /**
   * Add a member and return the operations they are missing.
   *
   * Catch-up is a difference, not a replay: the client sends the version
   * vector of what it already has, and gets back only what it lacks. A client
   * reconnecting after a brief drop receives a handful of operations rather
   * than the whole history.
   */
  join(member: RoomMember, version: VersionVector): Operation[] {
    this.members.set(member.replica, member);
    return this.document.operationsSince(version);
  }

  /**
   * Remove a member.
   *
   * `expected` guards against a stale close: a client that reconnects faster
   * than the server notices the old socket's death would otherwise have its
   * fresh membership deleted by the old connection's close handler.
   */
  leave(replica: string, expected?: RoomMember): void {
    const current = this.members.get(replica);
    if (!current) return;
    if (expected && current !== expected) return;
    this.members.delete(replica);
    this.broadcast({ type: 'left', replica });
  }

  /**
   * Disconnect an existing member so a newer connection can take its place.
   *
   * A reconnecting client reuses its replica id — that is what makes its
   * operation history continuous — so the newest connection for a replica
   * wins rather than being refused.
   */
  evict(replica: string, reason: string): boolean {
    const member = this.members.get(replica);
    if (!member) return false;
    this.members.delete(replica);
    try {
      member.close(4000, reason);
    } catch {
      // The socket may already be gone; eviction has still happened.
    }
    return true;
  }

  /**
   * Apply operations from a member and fan them out.
   *
   * Only operations the server had not already seen are relayed, so a client
   * retransmitting after a reconnect cannot cause an echo storm.
   */
  receive(from: string, operations: Operation[]): Operation[] {
    const accepted: Operation[] = [];
    for (const operation of operations) {
      if (this.document.apply(operation).applied) accepted.push(operation);
    }
    if (accepted.length === 0) return accepted;

    this.broadcast({ type: 'ops', from, operations: accepted }, from);
    this.onChange?.(this);
    return accepted;
  }

  updatePresence(replica: string, cursor: Cursor | null): Peer | null {
    const member = this.members.get(replica);
    if (!member) return null;
    member.cursor = cursor;
    const peer: Peer = {
      replica: member.replica,
      name: member.name,
      colour: member.colour,
      cursor,
    };
    this.broadcast({ type: 'presence', peer }, replica);
    return peer;
  }

  /** Send to every member, optionally skipping the originator. */
  broadcast(message: ServerMessage, exclude?: string): void {
    for (const member of this.members.values()) {
      if (member.replica === exclude) continue;
      try {
        member.send(message);
      } catch {
        // A failed send means a socket died mid-broadcast; the close handler
        // removes it. Dropping one delivery must not abort the rest.
      }
    }
  }

  version(): VersionVector {
    return this.document.version();
  }

  get text(): string {
    return this.document.text;
  }
}
