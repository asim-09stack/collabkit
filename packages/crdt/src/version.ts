import type { OpId, ReplicaId } from './id.js';

/**
 * Per-replica high-water marks.
 *
 * A version vector answers "what have I already seen?" in one small object, so
 * a reconnecting client can ask for exactly the operations it is missing
 * instead of replaying the entire history.
 */
export type VersionVector = Record<ReplicaId, number>;

export function emptyVersion(): VersionVector {
  return {};
}

export function seen(version: VersionVector, id: OpId): boolean {
  return (version[id.replica] ?? 0) >= id.counter;
}

/** Record an id, returning a new vector. */
export function record(version: VersionVector, id: OpId): VersionVector {
  const current = version[id.replica] ?? 0;
  if (current >= id.counter) return version;
  return { ...version, [id.replica]: id.counter };
}

/** Element-wise maximum: the union of everything either side has seen. */
export function merge(a: VersionVector, b: VersionVector): VersionVector {
  const out: VersionVector = { ...a };
  for (const [replica, counter] of Object.entries(b)) {
    if ((out[replica] ?? 0) < counter) out[replica] = counter;
  }
  return out;
}

/** True when `a` has seen everything `b` has. */
export function dominates(a: VersionVector, b: VersionVector): boolean {
  return Object.entries(b).every(([replica, counter]) => (a[replica] ?? 0) >= counter);
}

/**
 * True when neither vector dominates the other — the two replicas have
 * genuinely diverged and both hold operations the other is missing.
 */
export function concurrent(a: VersionVector, b: VersionVector): boolean {
  return !dominates(a, b) && !dominates(b, a);
}

export function clone(version: VersionVector): VersionVector {
  return { ...version };
}
