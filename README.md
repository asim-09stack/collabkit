# CollabKit

**Real-time collaborative editing built on a text CRDT written from scratch —
convergence under concurrency, offline editing, and cursors that survive other
people's keystrokes.**

[![CI](https://github.com/asim-09stack/collabkit/actions/workflows/ci.yml/badge.svg)](https://github.com/asim-09stack/collabkit/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6)
![Node](https://img.shields.io/badge/Node-%E2%89%A520.10-5fa04e)
![Tests](https://img.shields.io/badge/tests-142%20passing-37d399)
![Coverage](https://img.shields.io/badge/coverage-95%25-37d399)
![License](https://img.shields.io/badge/license-MIT-blue)

Several people type in the same document at the same time, some of them on a
flaky connection, one of them in a tunnel with no connection at all. When
everyone is back, every replica shows exactly the same text — with no locking,
no central arbiter deciding a winner, and nobody's paragraph quietly replaced
by someone else's.

![Four people editing one document, with live remote cursors](docs/screenshots/live-collaboration.png)

---

## Contents

- [The problem](#the-problem)
- [What is built here](#what-is-built-here)
- [Quick start](#quick-start)
- [How convergence works](#how-convergence-works)
- [Offline editing](#offline-editing)
- [Using the pieces](#using-the-pieces)
- [Project layout](#project-layout)
- [Testing](#testing)
- [Documentation](#documentation)

---

## The problem

Two people edit `hello world`. One inserts a comma after `hello`; the other
appends `!`. Both edits were made against the same original text, neither saw
the other, and both must survive.

Index-based thinking fails immediately: after the comma lands, the `!` belongs
at index 12, not 11. Operational transform solves this by rewriting one
operation against the other — a function that is famously hard to get right
for more than two peers, and which in practice drives everyone back to a
central server that imposes a single order.

A CRDT removes the index from the problem. Operations name _characters_:

```
insert(id: alice:4, after: alice:3, value: ',')
insert(id: bob:5,   after: alice:11, value: '!')
```

"Insert after the character `alice:3`" stays true no matter what else happened
concurrently. Operations commute by construction, so they can arrive in any
order, twice, or an hour late, and every replica still lands on
`Hello, world!`. That exact scenario is a test:

```ts
it('keeps concurrent edits from six replicas on one sentence', () => {
  // ...four concurrent edits, delivered to everyone...
  expect(allEqual(texts(replicas))).toBe(true);
  expect(replicas[0].text).toBe('Hello, world!');
});
```

---

## What is built here

| Package                   | Contents                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **`@collabkit/crdt`**     | RGA text CRDT: insert/delete with character identity, tombstones, causal buffering, version vectors, cursor anchoring |
| **`@collabkit/protocol`** | Message schemas and validation shared by both ends of the socket                                                      |
| **`@collabkit/server`**   | WebSocket rooms, presence, catch-up, heartbeats, token-bucket rate limiting, debounced snapshots                      |
| **`@collabkit/client`**   | Local-first editing, reconnection with jittered backoff, offline buffering, text diffing                              |
| **`apps/web`**            | React editor with remote cursors, presence and an offline toggle                                                      |

No Yjs, no Automerge, no ShareDB. Those are the right choice in production;
writing one is the point of this project.

---

## Quick start

```bash
git clone https://github.com/asim-09stack/collabkit.git
cd collabkit
pnpm install
pnpm test          # 142 tests, about a second
```

Run it:

```bash
pnpm dev:server    # sync server on :8787
pnpm dev:web       # editor on :5174
```

Open <http://localhost:5174> in two tabs and type in both.

To see it with more participants than you have hands, run simulated editors
against the same room — over the real protocol, with no privileged path:

```bash
pnpm simulate --room welcome --peers 3
pnpm simulate --room welcome --peers 5 --chaos   # insert at random offsets
```

---

## How convergence works

### Characters have identity

Every character ever inserted carries an id that is unique system-wide and
never reused. Deleted characters stay as tombstones, because an operation that
arrives later may still name one as its anchor.

### Concurrent inserts are ordered by a rule everyone computes identically

When an insert's anchor already has other characters after it, the new one is
placed by scanning forward past every element with a greater id. Everything
skipped is necessarily a concurrent insert at the same anchor; ordering them by
id gives every replica the same arrangement without anyone coordinating.

### Three properties carry the guarantee

| Property           | Why it matters                                                                 |
| ------------------ | ------------------------------------------------------------------------------ |
| **Commutative**    | Operations arrive in any order the network chooses                             |
| **Idempotent**     | Networks duplicate and clients retransmit                                      |
| **Causally ready** | "insert after X" is buffered until X exists, then replayed — which can cascade |

### Two numbers, two jobs

Each operation id holds a replica, a **sequence number** and a **Lamport
timestamp**. Collapsing them into one field is a subtle bug worth naming:

- the **sequence** is gap-free per replica, which is what makes a version
  vector meaningful — "I have everything from Alice up to 12" only means
  something if Alice's numbering has no holes;
- the **Lamport timestamp** jumps past anything observed, which is what orders
  concurrent inserts.

A Lamport clock _must_ skip values — that is how it encodes causality. With one
shared field, a replica whose first operation happened to be numbered 7 would
never form a contiguous prefix, its version vector entry would stay at zero,
and catch-up would silently resend its whole history on every reconnect. The
fix costs one integer per operation.

### Cursors are anchored, not numbered

A cursor stored as an integer drifts whenever anyone types earlier in the
document. Stored as a character id it does not:

```ts
const anchor = document.anchorAt(6); // the character under the caret
document.indexOfAnchor(anchor); // 6
// ...a peer inserts four characters at the start...
document.indexOfAnchor(anchor); // 10 — still the same character
```

---

## Offline editing

Disconnect and keep typing. The client applies edits locally and keeps them in
its operation log; there is no separate outbox to keep consistent.

![Editing while disconnected](docs/screenshots/offline-editing.png)

On reconnect the client sends its version vector, the server replies with
whatever the client is missing, and the client replies with whatever the server
is missing — in the same exchange:

```
client ──▶ hello    { version: { alice: 12, bob: 4 } }
server ──▶ welcome  { operations: [ ...the difference... ], version, peers }
client ──▶ ops      { ...what the server's version did not cover... }
```

Both sides merge. Neither loses a keystroke. This is an integration test over a
real socket, not a diagram:

```ts
it('merges edits made while disconnected on reconnect', async () => {
  bob.disconnect();
  bob.insert(6, ' from bob'); // offline
  alice.insert(0, 'ALICE '); // online, same document
  await connected(bob);
  await waitFor(() => alice.text === bob.text && alice.text.includes('from bob'));
});
```

---

## Using the pieces

The CRDT has no I/O and stands alone:

```ts
import { RGAText } from '@collabkit/crdt';

const alice = new RGAText('alice');
const bob = new RGAText('bob');

alice.insert(0, 'hello world');
bob.applyAll(alice.history()); // bob catches up

const fromAlice = alice.insert(5, ','); // concurrent...
const fromBob = bob.insert(11, '!'); // ...neither has seen the other

bob.applyAll(fromAlice);
alice.applyAll(fromBob);

alice.text === bob.text; // 'hello, world!'
```

The client wraps it with a connection:

```ts
import { CollabClient } from '@collabkit/client';

const client = new CollabClient({
  url: 'ws://localhost:8787',
  room: 'design-doc',
  replica: 'web-9f2a',
  name: 'Kestrel',
  colour: '#f87171',
});

client.on('change', ({ text }) => render(text));
client.on('peers', (peers) => renderCursors(peers));
client.connect();

client.insert(0, 'typed immediately, sent afterwards');
client.setText(textarea.value); // diffs to a minimal edit
```

Embedding the server takes four lines:

```ts
import { SyncServer, loadConfig } from '@collabkit/server';

const server = new SyncServer({ config: { ...loadConfig(), port: 8787 } });
await server.listen();
```

---

## Project layout

```
collabkit/
├── packages/
│   ├── crdt/              no I/O, no network — just the convergence guarantee
│   │   ├── src/
│   │   │   ├── id.ts            identity, total order, Lamport clock
│   │   │   ├── version.ts       version vectors
│   │   │   ├── operation.ts     insert/delete and their dependencies
│   │   │   └── rga.ts           the replicated sequence
│   │   └── tests/               36 tests, incl. randomised convergence
│   ├── protocol/          schemas shared by both ends of the socket
│   ├── server/            rooms, presence, catch-up, snapshots
│   │   └── tests/               17 integration tests over real sockets
│   └── client/            local-first editing and reconnection
├── apps/web/              React editor with remote cursors
├── scripts/simulate.ts    drive a room with simulated editors
└── docs/                  architecture and protocol write-ups
```

---

## Testing

```bash
pnpm test          # 142 tests
pnpm coverage      # 95%, thresholds enforced in CI
pnpm typecheck
pnpm lint
```

The suite is built around the one bug that really matters — two people seeing
different text — so most of it asserts properties rather than examples.

**Randomised convergence.** Three to five replicas edit concurrently for twelve
rounds, with operations delivered out of order and sometimes twice, across
forty seeded runs per replica count. Every replica must end on the same string
with nothing left buffered. A separate case partitions six replicas into two
halves, lets them diverge for ten rounds, then heals the split.

**Causality.** Delivering an insert before its anchor must buffer it; supplying
the anchor must release the whole chain, including operations that were
themselves blocked on the released one.

**Integration over real sockets.** A server on an ephemeral port, real clients,
real WebSocket frames: concurrent edits converge, a late joiner receives the
document, a client that already has history receives only the difference, and a
disconnected client's edits merge on reconnect.

Three bugs were found by these tests during development, each of which would
have been invisible in a demo:

| Bug                                                                 | Consequence                                                                                       | Caught by                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------ |
| Version vector used as the duplicate check                          | An out-of-order operation from the same replica was dropped as a duplicate — permanent divergence | Randomised convergence         |
| Async handshake overtaken by the operations after it                | Operations sent immediately after `hello` were rejected as `NOT_JOINED`                           | Late-joiner integration test   |
| A closed socket's `close` event firing after its replacement opened | Fast reconnect orphaned the live socket; the client never resynchronised                          | Offline-merge integration test |

---

## Documentation

- [Architecture](docs/architecture.md) — the RGA, why not OT, cursors, liveness and takeover
- [Protocol](docs/protocol.md) — message shapes, error codes, limits, configuration

---

## License

MIT — see [LICENSE](LICENSE).
