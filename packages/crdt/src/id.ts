/**
 * Operation identity.
 *
 * Every character ever inserted carries an id that is unique across the whole
 * system and never reused. That is what lets replicas refer to the same
 * character without agreeing on an index — indices shift under concurrent
 * edits, identities do not.
 */

export type ReplicaId = string;

export interface OpId {
  readonly replica: ReplicaId;
  /**
   * Gap-free sequence number for this replica, starting at 1.
   *
   * Kept separate from `lamport` on purpose. A version vector can only answer
   * "I have everything up to N" if the numbering has no holes, and a Lamport
   * clock necessarily skips values when it jumps forward on receive. Mixing
   * the two roles into one field silently breaks catch-up: a replica whose
   * first operation is numbered 7 never establishes a contiguous prefix.
   */
  readonly counter: number;
  /**
   * Lamport timestamp, used only to order concurrent operations.
   *
   * Advanced past anything observed, so "happens-before" implies a lower
   * timestamp and the resulting order is consistent with causality.
   */
  readonly lamport: number;
}

/** Compact string form, used as a Map key and on the wire. */
export type OpKey = string;

/** Identity of an operation: replica and sequence, without the timestamp. */
export function key(id: OpId): OpKey {
  return `${id.replica}:${id.counter}`;
}

/**
 * Split a key back into its parts.
 *
 * The timestamp is not encoded in a key, so this returns identity only — it is
 * for diagnostics and map inspection, not for reconstructing an operation.
 */
export function parseKey(value: OpKey): Omit<OpId, 'lamport'> {
  const separator = value.lastIndexOf(':');
  if (separator <= 0) {
    throw new Error(`Malformed operation key "${value}"`);
  }
  const digits = value.slice(separator + 1);
  const counter = Number(digits);
  // Counters start at 1, so 0 is as invalid as a missing or non-numeric
  // suffix. `Number('')` is 0, which is why the emptiness check is explicit.
  if (digits.length === 0 || !Number.isInteger(counter) || counter < 1) {
    throw new Error(`Malformed operation key "${value}"`);
  }
  return { replica: value.slice(0, separator), counter };
}

export function equals(a: OpId | null, b: OpId | null): boolean {
  if (a === null || b === null) return a === b;
  // Identity is (replica, counter); the timestamp is derived from them.
  return a.counter === b.counter && a.replica === b.replica;
}

/**
 * Total order over ids: Lamport timestamp first, replica id as the tie-break.
 *
 * The tie-break must be *deterministic and identical on every replica* — it is
 * what makes two concurrent inserts at the same position resolve the same way
 * everywhere. Any stable comparison works; lexicographic replica id is simply
 * the cheapest one every peer can compute without coordinating.
 */
export function compare(a: OpId, b: OpId): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  return a.replica < b.replica ? -1 : a.replica > b.replica ? 1 : 0;
}

/**
 * Issues operation ids.
 *
 * Maintains the two numbers an id carries: a gap-free local sequence, and a
 * Lamport timestamp that jumps past anything observed from other replicas.
 */
export class LamportClock {
  private sequence = 0;
  private lamport = 0;

  constructor(readonly replica: ReplicaId) {}

  /** Allocate the next id for a locally generated operation. */
  tick(): OpId {
    this.sequence += 1;
    this.lamport += 1;
    return { replica: this.replica, counter: this.sequence, lamport: this.lamport };
  }

  /**
   * Fold a remote id in.
   *
   * Only the timestamp moves: another replica's sequence says nothing about
   * how many operations *this* replica has produced.
   */
  observe(id: OpId): void {
    if (id.lamport > this.lamport) this.lamport = id.lamport;
  }

  get current(): number {
    return this.lamport;
  }

  get sequenceNumber(): number {
    return this.sequence;
  }
}
