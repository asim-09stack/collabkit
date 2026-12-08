import { describe, expect, it } from 'vitest';

import { RGAText, compare, key, type Operation } from '../src/index.js';

describe('RGAText: local editing', () => {
  it('starts empty', () => {
    const document = new RGAText('a');
    expect(document.text).toBe('');
    expect(document.length).toBe(0);
    expect(document.elementCount).toBe(0);
  });

  it('inserts at the start, middle and end', () => {
    const document = new RGAText('a');
    document.insert(0, 'world');
    document.insert(0, 'hello ');
    document.insert(document.length, '!');
    document.insert(5, ',');
    expect(document.text).toBe('hello, world!');
  });

  it('emits one operation per character', () => {
    const document = new RGAText('a');
    const operations = document.insert(0, 'abc');
    expect(operations).toHaveLength(3);
    expect(operations.every((operation) => operation.type === 'insert')).toBe(true);
  });

  it('chains a multi-character insert so each character follows the previous', () => {
    const document = new RGAText('a');
    const [first, second, third] = document.insert(0, 'abc') as Operation[];
    expect((first as { after: unknown }).after).toBeNull();
    expect(key((second as { after: NonNullable<unknown> }).after as never)).toBe(key(first!.id));
    expect(key((third as { after: NonNullable<unknown> }).after as never)).toBe(key(second!.id));
  });

  it('ignores an empty insert and a non-positive delete', () => {
    const document = new RGAText('a');
    expect(document.insert(0, '')).toEqual([]);
    expect(document.delete(0, 0)).toEqual([]);
    expect(document.delete(0, -3)).toEqual([]);
  });

  it('clamps out-of-range indices instead of throwing', () => {
    const document = new RGAText('a');
    document.insert(0, 'abc');
    document.insert(-10, 'X');
    document.insert(999, 'Y');
    expect(document.text).toBe('XabcY');
    expect(document.delete(999, 5)).toEqual([]);
  });

  it('deletes a range and keeps tombstones for anchoring', () => {
    const document = new RGAText('a');
    document.insert(0, 'abcdef');
    document.delete(1, 3);
    expect(document.text).toBe('aef');
    expect(document.elementCount).toBe(6);
  });

  it('deleting twice is harmless', () => {
    const document = new RGAText('a');
    document.insert(0, 'abc');
    document.delete(0, 1);
    document.delete(0, 1);
    expect(document.text).toBe('c');
  });

  it('replaces a range in one call', () => {
    const document = new RGAText('a');
    document.insert(0, 'the quick fox');
    document.replace(4, 5, 'slow');
    expect(document.text).toBe('the slow fox');
  });

  it('handles unicode by code unit consistently', () => {
    const document = new RGAText('a');
    document.insert(0, 'héllo');
    document.delete(1, 1);
    expect(document.text).toBe('hllo');
  });
});

describe('RGAText: remote application', () => {
  it('reports whether an operation changed anything', () => {
    const author = new RGAText('author');
    const operations = author.insert(0, 'hi');
    const replica = new RGAText('replica');
    expect(replica.apply(operations[0]!)).toEqual({ applied: true, buffered: false });
    expect(replica.apply(operations[0]!)).toEqual({ applied: false, buffered: false });
  });

  it('advances its clock past remote operations', () => {
    const a = new RGAText('a');
    const b = new RGAText('b');
    a.insert(0, 'aaaaa');
    b.applyAll(a.history());
    const [next] = b.insert(0, 'z');
    // The Lamport rule: anything created after observing a remote id outranks it.
    expect(next!.id.lamport).toBeGreaterThan(a.history().at(-1)!.id.lamport);
    // The sequence, by contrast, counts only this replica's own operations.
    expect(next!.id.counter).toBe(1);
  });

  it('ignores a delete targeting an unknown character once buffered', () => {
    const replica = new RGAText('replica');
    const phantom: Operation = {
      type: 'delete',
      id: { replica: 'ghost', counter: 1, lamport: 1 },
      target: { replica: 'ghost', counter: 99, lamport: 99 },
    };
    expect(replica.apply(phantom).buffered).toBe(true);
    expect(replica.text).toBe('');
  });
});

describe('RGAText: synchronisation surface', () => {
  it('tracks a contiguous version vector', () => {
    const document = new RGAText('a');
    document.insert(0, 'abc');
    expect(document.version()).toEqual({ a: 3 });
  });

  it('does not advance the version across a gap', () => {
    const author = new RGAText('author');
    const operations = author.insert(0, 'abcd');
    const replica = new RGAText('replica');

    // Deliver the third operation first: it is buffered, so nothing advances.
    replica.apply(operations[2]!);
    expect(replica.version()).toEqual({});

    replica.apply(operations[0]!);
    expect(replica.version()).toEqual({ author: 1 });

    // Filling the gap releases the buffered operation and advances past both.
    replica.apply(operations[1]!);
    expect(replica.version()).toEqual({ author: 3 });
  });

  it('returns only the operations a peer is missing', () => {
    const author = new RGAText('author');
    author.insert(0, 'abcde');
    const behind = { author: 2 };
    const missing = author.operationsSince(behind);
    expect(missing).toHaveLength(3);
    expect(missing[0]!.id.counter).toBe(3);
    expect(author.operationsSince(author.version())).toEqual([]);
  });

  it('round-trips through a snapshot', () => {
    const author = new RGAText('author');
    author.insert(0, 'hello world');
    author.delete(0, 6);
    const restored = RGAText.fromSnapshot('restored', author.snapshot());
    expect(restored.text).toBe(author.text);
    expect(restored.version()).toEqual(author.version());
  });

  it('keeps the history in integration order', () => {
    const document = new RGAText('a');
    document.insert(0, 'ab');
    document.delete(0, 1);
    expect(document.history().map((operation) => operation.type)).toEqual([
      'insert',
      'insert',
      'delete',
    ]);
  });
});

describe('RGAText: cursor anchoring', () => {
  it('anchors a cursor to a character, not an index', () => {
    const a = new RGAText('a');
    a.insert(0, 'hello world');
    const b = RGAText.fromSnapshot('b', a.snapshot());

    const anchor = a.anchorAt(6); // the "w"
    expect(a.indexOfAnchor(anchor)).toBe(6);

    // Someone else types at the start; the index shifts but the anchor does not.
    b.insert(0, '>>> ');
    a.applyAll(b.history());
    expect(a.indexOfAnchor(anchor)).toBe(10);
    expect(a.text[10]).toBe('w');
  });

  it('returns the document end for a null anchor', () => {
    const document = new RGAText('a');
    document.insert(0, 'abc');
    expect(document.indexOfAnchor(null)).toBe(3);
    expect(document.anchorAt(3)).toBeNull();
  });

  it('falls back to the end when the anchored character was deleted', () => {
    const document = new RGAText('a');
    document.insert(0, 'abc');
    const anchor = document.anchorAt(1);
    document.delete(1, 1);
    // The tombstone keeps its place, so the cursor lands where the character was.
    expect(document.indexOfAnchor(anchor)).toBe(1);
  });
});

describe('operation ids', () => {
  it('orders by timestamp, then replica', () => {
    const id = (replica: string, lamport: number) => ({ replica, counter: 1, lamport });
    expect(compare(id('a', 1), id('a', 2))).toBeLessThan(0);
    expect(compare(id('a', 2), id('b', 2))).toBeLessThan(0);
    expect(compare(id('b', 2), id('b', 2))).toBe(0);
  });
});
