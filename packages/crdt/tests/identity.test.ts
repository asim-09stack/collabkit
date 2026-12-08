import { describe, expect, it } from 'vitest';

import {
  LamportClock,
  clone,
  compare,
  concurrent,
  dominates,
  emptyVersion,
  equals,
  key,
  merge,
  parseKey,
  record,
  seen,
} from '../src/index.js';

describe('operation keys', () => {
  it('round-trips the identity half of an id', () => {
    const id = { replica: 'alice', counter: 42, lamport: 99 };
    // A key encodes identity only; the timestamp is not recoverable from it.
    expect(parseKey(key(id))).toEqual({ replica: 'alice', counter: 42 });
  });

  it('tolerates a colon inside the replica id', () => {
    const id = { replica: 'server:room-7', counter: 3, lamport: 3 };
    expect(parseKey(key(id))).toEqual({ replica: 'server:room-7', counter: 3 });
  });

  it('rejects malformed keys', () => {
    for (const malformed of ['', 'nocolon', ':5', 'a:', 'a:x', 'a:-1', 'a:1.5']) {
      expect(() => parseKey(malformed)).toThrow(/Malformed operation key/);
    }
  });

  it('compares ids for equality including nulls', () => {
    expect(equals(null, null)).toBe(true);
    expect(equals(null, { replica: 'a', counter: 1, lamport: 1 })).toBe(false);
    expect(
      equals({ replica: 'a', counter: 1, lamport: 1 }, { replica: 'a', counter: 1, lamport: 9 }),
    ).toBe(true);
    expect(
      equals({ replica: 'a', counter: 1, lamport: 1 }, { replica: 'b', counter: 1, lamport: 1 }),
    ).toBe(false);
  });

  it('orders by Lamport timestamp, then replica', () => {
    const ids = [
      { replica: 'b', counter: 1, lamport: 1 },
      { replica: 'a', counter: 2, lamport: 2 },
      { replica: 'a', counter: 1, lamport: 1 },
    ];
    expect([...ids].sort(compare)).toEqual([
      { replica: 'a', counter: 1, lamport: 1 },
      { replica: 'b', counter: 1, lamport: 1 },
      { replica: 'a', counter: 2, lamport: 2 },
    ]);
  });

  it('ignores the sequence number when ordering', () => {
    // A replica that has produced many operations must not outrank a peer
    // merely by having a higher sequence.
    const busy = { replica: 'a', counter: 500, lamport: 2 };
    const fresh = { replica: 'b', counter: 1, lamport: 7 };
    expect(compare(busy, fresh)).toBeLessThan(0);
  });
});

describe('LamportClock', () => {
  it('issues a gap-free sequence', () => {
    const clock = new LamportClock('a');
    expect([clock.tick(), clock.tick(), clock.tick()].map((id) => id.counter)).toEqual([1, 2, 3]);
  });

  it('keeps the sequence gap-free even after observing a distant peer', () => {
    const clock = new LamportClock('a');
    clock.tick();
    clock.observe({ replica: 'b', counter: 1, lamport: 50 });
    const next = clock.tick();
    // This is the property a version vector depends on.
    expect(next.counter).toBe(2);
    // ...while the timestamp still outranks what was observed.
    expect(next.lamport).toBe(51);
  });

  it('never moves the timestamp backwards', () => {
    const clock = new LamportClock('a');
    clock.observe({ replica: 'b', counter: 1, lamport: 10 });
    clock.observe({ replica: 'c', counter: 1, lamport: 3 });
    expect(clock.current).toBe(10);
  });
});

describe('version vectors', () => {
  it('starts empty and records high-water marks', () => {
    let version = emptyVersion();
    expect(seen(version, { replica: 'a', counter: 1, lamport: 1 })).toBe(false);
    version = record(version, { replica: 'a', counter: 3, lamport: 3 });
    expect(seen(version, { replica: 'a', counter: 3, lamport: 3 })).toBe(true);
    expect(seen(version, { replica: 'a', counter: 4, lamport: 4 })).toBe(false);
  });

  it('never regresses a mark', () => {
    const version = record(record(emptyVersion(), { replica: 'a', counter: 5, lamport: 5 }), {
      replica: 'a',
      counter: 2,
      lamport: 2,
    });
    expect(version).toEqual({ a: 5 });
  });

  it('merges element-wise', () => {
    expect(merge({ a: 3, b: 1 }, { b: 7, c: 2 })).toEqual({ a: 3, b: 7, c: 2 });
  });

  it('recognises domination', () => {
    expect(dominates({ a: 3, b: 2 }, { a: 2 })).toBe(true);
    expect(dominates({ a: 2 }, { a: 3 })).toBe(false);
    expect(dominates({ a: 1 }, {})).toBe(true);
  });

  it('recognises genuine divergence', () => {
    expect(concurrent({ a: 2 }, { b: 2 })).toBe(true);
    expect(concurrent({ a: 2 }, { a: 1 })).toBe(false);
    expect(concurrent({ a: 1 }, { a: 1 })).toBe(false);
  });

  it('clones without aliasing', () => {
    const original = { a: 1 };
    const copy = clone(original);
    copy.a = 9;
    expect(original.a).toBe(1);
  });
});
