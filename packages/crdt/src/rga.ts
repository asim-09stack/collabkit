import { LamportClock, compare, equals, key, type OpId, type OpKey, type ReplicaId } from './id.js';
import { dependency, isInsert, type Operation } from './operation.js';
import { emptyVersion, seen, type VersionVector } from './version.js';

/**
 * One character in the document.
 *
 * Deleted characters stay as tombstones because other replicas may still refer
 * to them: an insert that arrives later and says "after X" needs X to exist as
 * an anchor even if X is no longer visible.
 */
interface Element {
  readonly id: OpId;
  readonly value: string;
  readonly after: OpId | null;
  deleted: boolean;
}

export interface ApplyResult {
  /** False when the operation was already applied or is still buffered. */
  applied: boolean;
  /** True when the operation is waiting for a dependency to arrive. */
  buffered: boolean;
}

export interface Snapshot {
  readonly operations: readonly Operation[];
  readonly version: VersionVector;
}

/**
 * A Replicated Growable Array over text.
 *
 * Every replica applies the same set of operations in whatever order they
 * arrive and ends up with the same string. The guarantee rests on three
 * properties, each of which has a test:
 *
 * - **Commutative.** Concurrent operations may be applied in either order.
 * - **Idempotent.** Applying the same operation twice changes nothing.
 * - **Causally ordered.** An operation is held back until the character it
 *   refers to exists, so "insert after X" is always placeable.
 *
 * Concurrent inserts at the same position are ordered by a total order over
 * operation ids. Every replica computes that order identically without
 * coordinating, which is what removes the need for a server to arbitrate.
 */
export class RGAText {
  private readonly clock: LamportClock;
  /** Document order, tombstones included. */
  private elements: Element[] = [];
  private readonly byKey = new Map<OpKey, Element>();
  /**
   * Contiguous high-water mark per replica.
   *
   * Deliberately *not* used as the duplicate check: a version vector only
   * answers "have I seen everything up to N", so an out-of-order arrival from
   * the same replica would be mistaken for a duplicate and silently dropped.
   * It advances only across a gap-free prefix, which is what makes
   * `operationsSince` a correct catch-up query.
   */
  private versionVector: VersionVector = emptyVersion();
  /** Every operation id integrated so far; the real idempotence check. */
  private readonly applied = new Set<OpKey>();
  /** Applied operations, in the order they were integrated. */
  private readonly log: Operation[] = [];
  /** Operations waiting on a dependency, keyed by the id they are waiting for. */
  private readonly pending = new Map<OpKey, Operation[]>();
  private cachedText: string | null = null;

  constructor(readonly replica: ReplicaId) {
    this.clock = new LamportClock(replica);
  }

  // ------------------------------------------------------------ local edits

  /**
   * Insert text at a visible index, returning the operations to broadcast.
   *
   * The operations are already applied locally — the caller sees its own edit
   * immediately and the network catches up later.
   */
  insert(index: number, text: string): Operation[] {
    if (text.length === 0) return [];
    const position = this.clampIndex(index);

    const operations: Operation[] = [];
    // Each character anchors to the one before it, so a multi-character insert
    // forms a chain that cannot be interleaved by a concurrent edit.
    let anchor = this.elementBeforeVisibleIndex(position);
    for (const character of text) {
      const operation: Operation = {
        type: 'insert',
        id: this.clock.tick(),
        after: anchor ? anchor.id : null,
        value: character,
      };
      this.integrate(operation);
      operations.push(operation);
      anchor = this.byKey.get(key(operation.id)) ?? anchor;
    }
    return operations;
  }

  /** Delete `count` visible characters starting at `index`. */
  delete(index: number, count: number): Operation[] {
    if (count <= 0) return [];
    const start = this.clampIndex(index);
    const targets = this.visibleSlice(start, count);

    const operations: Operation[] = [];
    for (const element of targets) {
      const operation: Operation = {
        type: 'delete',
        id: this.clock.tick(),
        target: element.id,
      };
      this.integrate(operation);
      operations.push(operation);
    }
    return operations;
  }

  /** Replace a range in one step; the ordering matters for cursor stability. */
  replace(index: number, count: number, text: string): Operation[] {
    return [...this.delete(index, count), ...this.insert(index, text)];
  }

  // ----------------------------------------------------------- remote edits

  /**
   * Apply a remote operation.
   *
   * Returns whether it was integrated. An operation whose dependency has not
   * arrived is buffered and replayed automatically once it does, so callers
   * never have to order the network themselves.
   */
  apply(operation: Operation): ApplyResult {
    if (this.applied.has(key(operation.id))) {
      return { applied: false, buffered: false };
    }

    const required = dependency(operation);
    if (required !== null && !this.byKey.has(key(required))) {
      const waiting = this.pending.get(key(required)) ?? [];
      // Guard against the same operation being buffered twice.
      if (!waiting.some((queued) => equals(queued.id, operation.id))) {
        waiting.push(operation);
      }
      this.pending.set(key(required), waiting);
      return { applied: false, buffered: true };
    }

    this.integrate(operation);
    this.drainPending(operation.id);
    return { applied: true, buffered: false };
  }

  /** Apply many operations, returning how many were integrated. */
  applyAll(operations: Iterable<Operation>): number {
    let applied = 0;
    for (const operation of operations) {
      if (this.apply(operation).applied) applied += 1;
    }
    return applied;
  }

  /** Operations held back waiting for a dependency. */
  get pendingCount(): number {
    let total = 0;
    for (const queued of this.pending.values()) total += queued.length;
    return total;
  }

  private drainPending(arrived: OpId): void {
    const queue = this.pending.get(key(arrived));
    if (!queue) return;
    this.pending.delete(key(arrived));
    for (const operation of queue) {
      // Re-enter through apply(): a buffered operation may itself unblock
      // others, and this keeps that cascade in one place.
      this.apply(operation);
    }
  }

  // ------------------------------------------------------------- integration

  private integrate(operation: Operation): void {
    this.clock.observe(operation.id);
    this.applied.add(key(operation.id));
    this.advanceVersion(operation.id.replica);
    this.log.push(operation);
    this.cachedText = null;

    if (!isInsert(operation)) {
      const target = this.byKey.get(key(operation.target));
      if (target) target.deleted = true;
      return;
    }

    const element: Element = {
      id: operation.id,
      value: operation.value,
      after: operation.after,
      deleted: false,
    };
    this.elements.splice(this.integrationIndex(element), 0, element);
    this.byKey.set(key(element.id), element);
  }

  /**
   * Where a newly inserted element belongs.
   *
   * Scanning starts just after the anchor and skips every element with a
   * greater id. Those are necessarily concurrent inserts at the same anchor,
   * or elements inserted after them; ordering by id descending gives every
   * replica the same arrangement.
   *
   * The scan stops at the first smaller id, because that element was anchored
   * earlier in the document and must stay after this one.
   */
  private integrationIndex(element: Element): number {
    let position = element.after === null ? 0 : this.indexOf(element.after) + 1;
    while (position < this.elements.length) {
      const candidate = this.elements[position]!;
      if (compare(candidate.id, element.id) < 0) break;
      position += 1;
    }
    return position;
  }

  /**
   * Extend a replica's high-water mark across whatever contiguous run is now
   * present. An operation arriving out of order fills a gap, which can make
   * several later operations contiguous at once.
   */
  private advanceVersion(replica: ReplicaId): void {
    let next = (this.versionVector[replica] ?? 0) + 1;
    // Identity keys are `replica:counter`, so the prefix can be probed without
    // reconstructing a full id.
    while (this.applied.has(`${replica}:${next}`)) {
      this.versionVector = { ...this.versionVector, [replica]: next };
      next += 1;
    }
  }

  private indexOf(id: OpId): number {
    const target = key(id);
    for (let position = 0; position < this.elements.length; position += 1) {
      if (key(this.elements[position]!.id) === target) return position;
    }
    // Causal delivery guarantees the anchor exists before this is reached.
    throw new Error(`Anchor ${target} is not present in the document`);
  }

  // ----------------------------------------------------------------- reading

  get text(): string {
    if (this.cachedText === null) {
      let out = '';
      for (const element of this.elements) {
        if (!element.deleted) out += element.value;
      }
      this.cachedText = out;
    }
    return this.cachedText;
  }

  get length(): number {
    return this.text.length;
  }

  /** Total elements including tombstones; the real memory cost of the document. */
  get elementCount(): number {
    return this.elements.length;
  }

  version(): VersionVector {
    return { ...this.versionVector };
  }

  /** Every applied operation, in integration order. */
  history(): readonly Operation[] {
    return this.log;
  }

  /**
   * Operations the peer described by `version` has not seen.
   *
   * This is the whole of catch-up: a reconnecting client sends what it has and
   * receives exactly the difference.
   */
  operationsSince(version: VersionVector): Operation[] {
    return this.log.filter((operation) => !seen(version, operation.id));
  }

  snapshot(): Snapshot {
    return { operations: [...this.log], version: this.version() };
  }

  /** Rebuild a document from a snapshot, under a (possibly different) replica id. */
  static fromSnapshot(replica: ReplicaId, snapshot: Snapshot): RGAText {
    const document = new RGAText(replica);
    document.applyAll(snapshot.operations);
    return document;
  }

  // ----------------------------------------------------------- cursor anchors

  /**
   * The id of the character at a visible index, for anchoring a cursor.
   *
   * A cursor stored as an integer drifts whenever anyone edits earlier in the
   * document. Stored as a character id it does not, because the id names a
   * specific character rather than a position.
   */
  anchorAt(index: number): OpId | null {
    const visible = this.visibleElements();
    const element = visible[this.clampIndex(index)];
    return element ? element.id : null;
  }

  /** Visible index of an anchored character; falls back to the document end. */
  indexOfAnchor(anchor: OpId | null): number {
    if (anchor === null) return this.length;
    const target = key(anchor);
    let index = 0;
    for (const element of this.elements) {
      if (key(element.id) === target) return index;
      if (!element.deleted) index += 1;
    }
    return this.length;
  }

  // ---------------------------------------------------------------- internals

  private visibleElements(): Element[] {
    return this.elements.filter((element) => !element.deleted);
  }

  private elementBeforeVisibleIndex(index: number): Element | null {
    if (index === 0) return null;
    const visible = this.visibleElements();
    return visible[index - 1] ?? visible.at(-1) ?? null;
  }

  private visibleSlice(start: number, count: number): Element[] {
    return this.visibleElements().slice(start, start + count);
  }

  private clampIndex(index: number): number {
    if (!Number.isFinite(index)) return this.length;
    return Math.max(0, Math.min(Math.trunc(index), this.length));
  }
}
