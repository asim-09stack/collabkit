import { describe, expect, it } from 'vitest';

import { RGAText, type Operation } from '../src/index.js';
import { allEqual, randomEdit, rng, shuffle, syncAll, texts } from './helpers.js';

/**
 * The three properties that make a CRDT a CRDT. If any of these fails, two
 * users editing the same document can end up looking at different text, which
 * is the only bug in this system that really matters.
 */
describe('convergence properties', () => {
  describe('commutativity', () => {
    it('applies concurrent operations in either order with the same result', () => {
      const seeds = [1, 2, 3, 4, 5];
      for (const seed of seeds) {
        const random = rng(seed);
        const base = new RGAText('base');
        base.insert(0, 'shared starting text');

        const left = RGAText.fromSnapshot('left', base.snapshot());
        const right = RGAText.fromSnapshot('right', base.snapshot());
        const leftOps = randomEdit(left, random);
        const rightOps = randomEdit(right, random);

        const forward = RGAText.fromSnapshot('a', base.snapshot());
        forward.applyAll(leftOps);
        forward.applyAll(rightOps);

        const backward = RGAText.fromSnapshot('b', base.snapshot());
        backward.applyAll(rightOps);
        backward.applyAll(leftOps);

        expect(backward.text).toBe(forward.text);
      }
    });

    it('is order independent for an arbitrary shuffle of a long history', () => {
      const random = rng(99);
      const source = new RGAText('source');
      for (let i = 0; i < 40; i += 1) randomEdit(source, random);

      const inOrder = new RGAText('x');
      inOrder.applyAll(source.history());

      for (let trial = 0; trial < 10; trial += 1) {
        const shuffled = new RGAText('y');
        shuffled.applyAll(shuffle(source.history(), rng(trial + 1)));
        expect(shuffled.text).toBe(inOrder.text);
        expect(shuffled.pendingCount).toBe(0);
      }
    });
  });

  describe('idempotence', () => {
    it('applying the same operation twice changes nothing', () => {
      const author = new RGAText('author');
      const operations = author.insert(0, 'hello');

      const replica = new RGAText('replica');
      replica.applyAll(operations);
      const once = replica.text;

      expect(replica.applyAll(operations)).toBe(0);
      expect(replica.text).toBe(once);
    });

    it('survives a duplicated and reordered stream', () => {
      const random = rng(7);
      const author = new RGAText('author');
      for (let i = 0; i < 25; i += 1) randomEdit(author, random);

      const replica = new RGAText('replica');
      const noisy = shuffle([...author.history(), ...author.history()], rng(8));
      replica.applyAll(noisy);
      replica.applyAll(noisy);

      expect(replica.text).toBe(author.text);
      expect(replica.pendingCount).toBe(0);
    });
  });

  describe('causal delivery', () => {
    it('buffers an operation whose anchor has not arrived yet', () => {
      const author = new RGAText('author');
      const [first, second] = author.insert(0, 'ab') as [Operation, Operation];

      const replica = new RGAText('replica');
      const outcome = replica.apply(second);
      expect(outcome).toEqual({ applied: false, buffered: true });
      expect(replica.text).toBe('');
      expect(replica.pendingCount).toBe(1);

      replica.apply(first);
      expect(replica.text).toBe('ab');
      expect(replica.pendingCount).toBe(0);
    });

    it('releases a chain of dependants when the missing anchor arrives', () => {
      const author = new RGAText('author');
      const operations = author.insert(0, 'abcdef');

      const replica = new RGAText('replica');
      replica.applyAll(operations.slice(1).reverse());
      expect(replica.text).toBe('');
      expect(replica.pendingCount).toBe(5);

      replica.apply(operations[0]!);
      expect(replica.text).toBe('abcdef');
      expect(replica.pendingCount).toBe(0);
    });

    it('buffers a delete that arrives before its target', () => {
      const author = new RGAText('author');
      const insert = author.insert(0, 'z');
      const remove = author.delete(0, 1);

      const replica = new RGAText('replica');
      expect(replica.apply(remove[0]!).buffered).toBe(true);
      replica.applyAll(insert);
      expect(replica.text).toBe('');
    });

    it('does not buffer the same operation twice', () => {
      const author = new RGAText('author');
      const [, second] = author.insert(0, 'ab') as [Operation, Operation];
      const replica = new RGAText('replica');
      replica.apply(second);
      replica.apply(second);
      expect(replica.pendingCount).toBe(1);
    });
  });

  describe('randomised multi-replica editing', () => {
    it.each([3, 4, 5])('converges across %i replicas', (count) => {
      for (let seed = 1; seed <= 40; seed += 1) {
        const random = rng(seed * 31 + count);
        const replicas = Array.from({ length: count }, (_, i) => new RGAText(`r${i}`));

        for (let round = 0; round < 12; round += 1) {
          const produced: Operation[] = [];
          for (const replica of replicas) produced.push(...randomEdit(replica, random));

          // Deliver out of order, and sometimes twice.
          for (const replica of replicas) {
            const batch = shuffle(produced, random);
            replica.applyAll(random() < 0.3 ? [...batch, ...batch] : batch);
          }
        }

        syncAll(replicas, random);
        const results = texts(replicas);
        expect(allEqual(results), `seed ${seed}: ${JSON.stringify(results)}`).toBe(true);
        expect(replicas.every((replica) => replica.pendingCount === 0)).toBe(true);
      }
    });

    it('converges after a network partition heals', () => {
      for (let seed = 1; seed <= 25; seed += 1) {
        const random = rng(seed * 17);
        const replicas = Array.from({ length: 6 }, (_, i) => new RGAText(`p${i}`));
        const groups = [replicas.slice(0, 3), replicas.slice(3)];

        // Both halves edit in isolation, unaware of the other.
        for (let round = 0; round < 10; round += 1) {
          for (const group of groups) {
            const produced: Operation[] = [];
            for (const replica of group) produced.push(...randomEdit(replica, random));
            for (const replica of group) replica.applyAll(shuffle(produced, random));
          }
        }

        const beforeHeal = texts(groups[0]!);
        expect(allEqual(beforeHeal)).toBe(true);
        expect(groups[0]![0]!.text).not.toBe(groups[1]![0]!.text);

        syncAll(replicas, random);
        expect(allEqual(texts(replicas)), `seed ${seed}`).toBe(true);
      }
    });
  });

  describe('intention preservation', () => {
    it('keeps concurrent edits from six replicas on one sentence', () => {
      const replicas = Array.from({ length: 6 }, (_, i) => new RGAText(`u${i}`));
      replicas[0]!.insert(0, 'hello world');
      for (const replica of replicas.slice(1)) replica.applyAll(replicas[0]!.history());

      const concurrent = [
        replicas[1]!.insert(5, ','),
        replicas[2]!.insert(11, '!'),
        replicas[3]!.delete(0, 1),
        replicas[4]!.insert(0, 'H'),
      ].flat();

      for (const replica of replicas) replica.applyAll(concurrent);

      expect(allEqual(texts(replicas))).toBe(true);
      expect(replicas[0]!.text).toBe('Hello, world!');
    });

    it('does not interleave characters of a concurrent multi-character insert', () => {
      const a = new RGAText('a');
      a.insert(0, 'start ');
      const b = RGAText.fromSnapshot('b', a.snapshot());

      const fromA = a.insert(6, 'AAAA');
      const fromB = b.insert(6, 'BBBB');
      a.applyAll(fromB);
      b.applyAll(fromA);

      expect(a.text).toBe(b.text);
      // Each insert must survive as one contiguous run.
      expect(a.text).toMatch(/start (AAAABBBB|BBBBAAAA)/);
    });
  });
});
