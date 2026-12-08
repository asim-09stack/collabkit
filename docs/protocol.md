# Wire protocol

JSON frames over a single WebSocket. Every message is validated against a Zod
schema in `@collabkit/protocol` before anything touches the CRDT — the same
schemas on both sides, so a message one end can produce the other can parse.

## Shared shapes

```ts
OpId = { replica: string, counter: number, lamport: number };
Insert = { type: 'insert', id: OpId, after: OpId | null, value: string /* 1 char */ };
Delete = { type: 'delete', id: OpId, target: OpId };
Cursor = { anchor: OpId | null, head: OpId | null };
Peer = { replica, name, colour, cursor: Cursor | null };
```

`counter` is a gap-free per-replica sequence; `lamport` orders concurrent
operations. See [architecture.md](architecture.md#two-numbers-two-jobs) for why
both are needed.

## Client → server

| Message    | Purpose                                                                      |
| ---------- | ---------------------------------------------------------------------------- |
| `hello`    | Join a room, declaring protocol version, identity and current version vector |
| `ops`      | Publish locally produced operations                                          |
| `presence` | Report this client's cursor                                                  |
| `ping`     | Liveness check                                                               |

```json
{
  "type": "hello",
  "protocol": 1,
  "room": "design-doc",
  "replica": "web-9f2a",
  "name": "Kestrel",
  "colour": "#f87171",
  "version": { "web-9f2a": 12, "web-3c71": 4 }
}
```

## Server → client

| Message    | Purpose                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------- |
| `welcome`  | Accepts the join; carries the operations the client lacks, the room version, and current peers |
| `ops`      | Relays operations from another peer                                                            |
| `presence` | A peer's cursor moved                                                                          |
| `left`     | A peer disconnected                                                                            |
| `error`    | Request rejected; see codes below                                                              |
| `pong`     | Reply to `ping`                                                                                |

## Error codes

| Code                | Meaning                                    | Connection |
| ------------------- | ------------------------------------------ | ---------- |
| `PROTOCOL_MISMATCH` | Client speaks a different protocol version | closed     |
| `MALFORMED_MESSAGE` | Failed schema validation                   | closed     |
| `NOT_JOINED`        | Sent before `hello`                        | closed     |
| `ALREADY_JOINED`    | This connection already joined a room      | closed     |
| `ROOM_FULL`         | Room is at capacity                        | closed     |
| `MESSAGE_TOO_LARGE` | Frame exceeded the size limit              | closed     |
| `RATE_LIMITED`      | Operation budget exceeded                  | kept open  |

A `hello` carrying an unknown protocol version is parsed rather than rejected
as malformed — a peer speaking a different version must be understood well
enough to be told _why_ it is being turned away.

## Limits

| Limit                  | Value             | Reason                                |
| ---------------------- | ----------------- | ------------------------------------- |
| Operations per message | 2,000             | Bounds the work one frame can request |
| Frame size             | 512 KB            | Checked before parsing                |
| Room name              | 64 characters     | Also encoded before use as a filename |
| Members per room       | 64 (configurable) | Broadcast is O(members)               |

Rate limiting is a token bucket rather than a fixed per-second cap, because
editing is bursty by nature: a paste is hundreds of operations in one tick, and
a flat cap would reject ordinary use. The cost of an `ops` message scales with
the number of operations it carries, so a single large frame cannot slip past a
per-message limit.

## Reconnection

A client reconnects with backoff and full jitter, then sends `hello` with its
current version vector. The `welcome` that follows carries the difference in
one direction; the client replies with the difference in the other. Nothing
else is required to resynchronise, and no state is kept on either side between
connections beyond the operation log itself.

## Configuration

| Variable                | Default   | Meaning                                        |
| ----------------------- | --------- | ---------------------------------------------- |
| `HOST`                  | `0.0.0.0` | Bind address                                   |
| `PORT`                  | `8787`    | Listen port                                    |
| `MAX_MEMBERS_PER_ROOM`  | `64`      | Capacity per room                              |
| `RATE_LIMIT_PER_SECOND` | `200`     | Sustained operation rate                       |
| `RATE_LIMIT_BURST`      | `2000`    | Bucket capacity                                |
| `HEARTBEAT_INTERVAL_MS` | `30000`   | Ping cadence                                   |
| `ROOM_IDLE_TTL_MS`      | `300000`  | How long an empty room is retained             |
| `DATA_DIR`              | _(empty)_ | Snapshot directory; empty disables persistence |
| `SNAPSHOT_DEBOUNCE_MS`  | `2000`    | Quiet period before a save                     |
