# Architecture

CollabKit is four packages with narrow seams between them:

```
  @collabkit/crdt       the convergence guarantee — no I/O, no network
       ▲       ▲
       │       │
  @collabkit/client ◀── @collabkit/protocol ──▶ @collabkit/server
       ▲                   (shared schemas)          ▲
       │                                             │
   apps/web ────────────── WebSocket ────────────────┘
```

The CRDT knows nothing about sockets. The client and the server both depend on
the same protocol package, so a message that one can produce the other can
always parse. The server is a relay with a replica attached, not an authority.

## Why a CRDT rather than operational transform

Operational transform makes concurrent edits converge by rewriting one
operation against another: if you insert at index 3 while I delete index 1,
your index has to be transformed to 2. Correctness depends on a transform
function satisfying algebraic properties that are notoriously hard to get right
for more than two peers, and almost every production OT system ends up
routing everything through a server that imposes a single order.

A CRDT removes the index from the problem. Operations refer to _characters_,
not positions:

```
insert(id: alice:4, after: alice:3, value: 'x')
delete(id: bob:7,   target: alice:3)
```

"Insert after the character alice:3" stays true regardless of what else
happened concurrently, so operations commute by construction and no transform
is needed. The cost is memory: deleted characters remain as tombstones, because
a late-arriving operation may still name one as its anchor.

## The RGA

A Replicated Growable Array keeps the document as a sequence of elements, each
carrying the id of the element it was inserted after.

Integrating an insert is a short scan:

```
position = index(anchor) + 1
while element at position has a greater id:
    position += 1
insert here
```

Everything skipped is necessarily a concurrent insert at the same anchor, or an
element inserted after one. Ordering those by id descending gives every replica
the same arrangement, because the id order is total and computed identically
everywhere.

### Three properties, three guarantees

| Property       | Why it matters                         | Where it is enforced               |
| -------------- | -------------------------------------- | ---------------------------------- |
| Commutative    | Operations may arrive in any order     | id comparison is a total order     |
| Idempotent     | Networks duplicate; clients retransmit | a set of applied ids               |
| Causally ready | "insert after X" needs X to exist      | pending buffer keyed by dependency |

Causality is handled by buffering rather than by requiring ordered delivery. An
operation whose anchor has not arrived is parked under that anchor's id and
replayed the moment it appears — which can cascade, since the released
operation may unblock others.

## Two numbers, two jobs

Each operation id carries a replica, a **sequence number** and a **Lamport
timestamp**. Collapsing those into one field is the subtle bug this design
avoids.

- The **sequence** is gap-free per replica: 1, 2, 3, … It is what a version
  vector counts. "I have everything from Alice up to 12" is only meaningful if
  Alice's numbering has no holes.
- The **Lamport timestamp** jumps past anything observed, so that
  happens-before implies a lower timestamp. It is what orders concurrent
  inserts.

A Lamport clock _must_ skip values — that is how it encodes causality. If the
id's only number were the Lamport timestamp, a replica whose first operation
happened to be numbered 7 would never establish a contiguous prefix, its
version vector entry would stay at zero forever, and catch-up would silently
resend its entire history on every reconnect. Keeping the two roles separate
costs one integer per operation.

## Cursors that survive editing

A cursor stored as an integer drifts the moment anyone types earlier in the
document. Stored as a character id it does not:

```ts
const anchor = document.anchorAt(6); // the character under the caret
document.indexOfAnchor(anchor); // 6
// ...someone else inserts four characters at the start...
document.indexOfAnchor(anchor); // 10 — still the same character
```

Presence messages therefore carry ids, and each client resolves them to indices
in its own current text. No transformation of remote cursor positions is
needed, and a cursor is never left pointing at the wrong word.

## Synchronisation

### Joining

```
client ──▶ hello { room, replica, version: { alice: 12, bob: 4 } }
server ──▶ welcome { operations: [...the difference...], version, peers }
client ──▶ ops { ...whatever the server's version did not cover... }
```

Catch-up is a difference, not a replay. A client reconnecting after a dropped
packet receives a handful of operations; one returning after an hour offline
receives an hour of them; and in the same exchange the server learns what the
client did while it was away.

The client needs no outbox for this. Its operation log already records
everything, and `operationsSince(serverVersion)` extracts exactly the part the
server is missing — including edits made with no connection at all.

### Relaying

The server applies incoming operations to its own replica and broadcasts only
the ones it had not already seen. That single check is what stops a client
retransmitting after a reconnect from causing an echo storm.

### Liveness and takeover

Two failure modes get explicit handling because both are routine on real
networks:

- **A socket that is open but dead.** TCP will happily keep a connection that
  has no peer behind it, leaving a ghost member with a cursor on everyone's
  screen. A ping/pong heartbeat closes sockets that stop answering.
- **A reconnect that outruns the close.** A client that drops and reconnects
  within a second may arrive before the server has noticed the old socket died.
  Its replica id is already in the room, and refusing the new connection would
  lock the client out of its own document. The newest connection therefore
  evicts the older one, and the old connection's eventual close is
  identity-guarded so it cannot remove the membership that replaced it.

## Persistence

The operation log _is_ the document, so a snapshot is the log written to disk.
Writes are debounced — a burst of typing is hundreds of operations a second —
and land via a temporary file plus rename, because a snapshot truncated by a
crash is worse than no snapshot.

An empty room is kept in memory for an idle period rather than dropped
immediately: without persistence the room holds the only copy, and a client
that drops and returns a second later must find the text still there.

## What is deliberately not here

- **No operation compaction.** Tombstones and history grow without bound. A
  production system garbage-collects operations once every peer has
  acknowledged them, which needs a stable peer set this does not model.
- **No rich text.** Formatting as a CRDT raises its own ordering questions
  (what happens when two people bold overlapping ranges) that are a separate
  problem from sequence convergence.
- **No authentication.** Rooms are open by name. Access control belongs at the
  transport layer and would obscure the synchronisation logic here.
- **O(n) integration.** Finding an anchor scans the element array. Production
  CRDTs use block or tree structures to make this logarithmic; the simple array
  keeps the algorithm legible, and the cost is visible rather than hidden.
