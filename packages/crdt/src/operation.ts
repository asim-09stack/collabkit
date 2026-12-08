import { key, type OpId } from './id.js';

/**
 * The two operations a text CRDT needs.
 *
 * Both are immutable facts about the document rather than instructions:
 * "character X was inserted after character Y" stays true no matter what else
 * happened concurrently, which is why replays and re-orderings converge.
 */
export type Operation = InsertOperation | DeleteOperation;

export interface InsertOperation {
  readonly type: 'insert';
  readonly id: OpId;
  /** The character this one follows. `null` means the start of the document. */
  readonly after: OpId | null;
  /** Exactly one character. Runs are split so every character is addressable. */
  readonly value: string;
}

export interface DeleteOperation {
  readonly type: 'delete';
  readonly id: OpId;
  /** The character being removed. */
  readonly target: OpId;
}

export function isInsert(operation: Operation): operation is InsertOperation {
  return operation.type === 'insert';
}

export function isDelete(operation: Operation): operation is DeleteOperation {
  return operation.type === 'delete';
}

/**
 * What must already be applied before an operation can be.
 *
 * An insert depends on the character it follows; a delete depends on the
 * character it removes. Delivering an operation before its dependency would
 * leave the document unable to place it, so the dependency is explicit and the
 * document buffers until it arrives.
 */
export function dependency(operation: Operation): OpId | null {
  return isInsert(operation) ? operation.after : operation.target;
}

export function operationKey(operation: Operation): string {
  return key(operation.id);
}
