/**
 * Minimal typed event emitter.
 *
 * Node's EventEmitter is not available in a browser bundle and `EventTarget`
 * loses type information at the boundary, so this is ~30 lines instead of a
 * dependency.
 */
export type Listener<T> = (value: T) => void;

export class Emitter<Events extends Record<string, unknown>> {
  private readonly listeners = new Map<keyof Events, Set<Listener<never>>>();

  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener as Listener<never>);
    this.listeners.set(event, set);
    return () => void set.delete(listener as Listener<never>);
  }

  emit<K extends keyof Events>(event: K, value: Events[K]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      try {
        (listener as Listener<Events[K]>)(value);
      } catch {
        // A subscriber throwing must not stop the others, and must never
        // propagate into the socket handler that triggered the emit.
      }
    }
  }

  removeAll(): void {
    this.listeners.clear();
  }
}
