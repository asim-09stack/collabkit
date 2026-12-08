import { RGAText, type Operation } from '../src/index.js';

/**
 * Deterministic PRNG.
 *
 * Property tests must be reproducible: a failure that cannot be replayed is a
 * failure that cannot be fixed, so the seed is always explicit.
 */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Perform one random edit on a replica and return the operations produced. */
export function randomEdit(document: RGAText, random: () => number): Operation[] {
  if (random() < 0.65 || document.length === 0) {
    const at = Math.floor(random() * (document.length + 1));
    const length = 1 + Math.floor(random() * 4);
    let text = '';
    for (let i = 0; i < length; i += 1) {
      text += String.fromCharCode(97 + Math.floor(random() * 26));
    }
    return document.insert(at, text);
  }
  const at = Math.floor(random() * document.length);
  return document.delete(at, 1 + Math.floor(random() * 3));
}

/** Exchange every replica's full history until all have seen everything. */
export function syncAll(replicas: readonly RGAText[], random?: () => number): void {
  for (let pass = 0; pass < 2; pass += 1) {
    for (const source of replicas) {
      const history = random ? shuffle(source.history(), random) : source.history();
      for (const target of replicas) {
        if (target !== source) target.applyAll(history);
      }
    }
  }
}

export function texts(replicas: readonly RGAText[]): string[] {
  return replicas.map((replica) => replica.text);
}

export function allEqual(values: readonly string[]): boolean {
  return values.every((value) => value === values[0]);
}
