import { z } from 'zod';

/**
 * The wire protocol.
 *
 * Validation lives here rather than in the server, because the client parses
 * the same messages travelling the other way. A peer that sends something
 * malformed is rejected at the edge, so neither side ever hands unvalidated
 * input to the CRDT.
 */

export const PROTOCOL_VERSION = 1;

const opIdSchema = z
  .object({
    replica: z.string().min(1).max(64),
    /** Gap-free per-replica sequence; what version vectors count. */
    counter: z.number().int().positive(),
    /** Lamport timestamp; what orders concurrent operations. */
    lamport: z.number().int().positive(),
  })
  .strict();

const insertSchema = z
  .object({
    type: z.literal('insert'),
    id: opIdSchema,
    after: opIdSchema.nullable(),
    // Exactly one character: the CRDT addresses every character individually.
    value: z.string().length(1),
  })
  .strict();

const deleteSchema = z
  .object({
    type: z.literal('delete'),
    id: opIdSchema,
    target: opIdSchema,
  })
  .strict();

export const operationSchema = z.discriminatedUnion('type', [insertSchema, deleteSchema]);

export const versionVectorSchema = z.record(z.string().min(1), z.number().int().nonnegative());

export const cursorSchema = z
  .object({
    /** Character the cursor is anchored to; null means the document end. */
    anchor: opIdSchema.nullable(),
    /** Other end of the selection, equal to `anchor` for a caret. */
    head: opIdSchema.nullable(),
  })
  .strict();

export const peerSchema = z
  .object({
    replica: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    colour: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    cursor: cursorSchema.nullable(),
  })
  .strict();

/** Caps that bound what a single peer can make the server do. */
export const LIMITS = {
  maxOperationsPerMessage: 2_000,
  maxMessageBytes: 512 * 1024,
  maxRoomNameLength: 64,
} as const;

// ------------------------------------------------------------ client -> server

export const clientMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('hello'),
      // Any integer parses: a peer speaking another version must be
      // understood well enough to be told *why* it is being rejected.
      protocol: z.number().int().positive(),
      room: z.string().min(1).max(LIMITS.maxRoomNameLength),
      replica: z.string().min(1).max(64),
      name: z.string().min(1).max(64),
      colour: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      /** What the client already has, so the server sends only the difference. */
      version: versionVectorSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('ops'),
      operations: z.array(operationSchema).min(1).max(LIMITS.maxOperationsPerMessage),
    })
    .strict(),
  z.object({ type: z.literal('presence'), cursor: cursorSchema.nullable() }).strict(),
  z.object({ type: z.literal('ping') }).strict(),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ------------------------------------------------------------ server -> client

export const serverMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('welcome'),
      protocol: z.literal(PROTOCOL_VERSION),
      room: z.string(),
      /** Operations the client was missing, oldest first. */
      operations: z.array(operationSchema),
      version: versionVectorSchema,
      peers: z.array(peerSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal('ops'),
      from: z.string(),
      operations: z.array(operationSchema).min(1),
    })
    .strict(),
  z.object({ type: z.literal('presence'), peer: peerSchema }).strict(),
  z.object({ type: z.literal('left'), replica: z.string() }).strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.enum([
        'PROTOCOL_MISMATCH',
        'MALFORMED_MESSAGE',
        'NOT_JOINED',
        'ALREADY_JOINED',
        'ROOM_FULL',
        'MESSAGE_TOO_LARGE',
        'RATE_LIMITED',
      ]),
      message: z.string(),
    })
    .strict(),
  z.object({ type: z.literal('pong') }).strict(),
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ErrorCode = Extract<ServerMessage, { type: 'error' }>['code'];
export type Peer = z.infer<typeof peerSchema>;
export type Cursor = z.infer<typeof cursorSchema>;
