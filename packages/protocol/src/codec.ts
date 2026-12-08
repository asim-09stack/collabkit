import type { ZodSchema } from 'zod';

import {
  LIMITS,
  clientMessageSchema,
  serverMessageSchema,
  type ClientMessage,
  type ServerMessage,
} from './messages.js';

export type DecodeResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'MALFORMED_MESSAGE' | 'MESSAGE_TOO_LARGE'; reason: string };

/**
 * Decode a frame.
 *
 * Returns a result rather than throwing: a peer sending garbage is an expected
 * condition on a public socket, not an exception, and the caller needs to
 * answer with a protocol error instead of unwinding.
 */
function decode<T>(raw: string, schema: ZodSchema<T>): DecodeResult<T> {
  if (raw.length > LIMITS.maxMessageBytes) {
    return {
      ok: false,
      code: 'MESSAGE_TOO_LARGE',
      reason: `frame of ${raw.length} bytes exceeds the ${LIMITS.maxMessageBytes} byte limit`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, code: 'MALFORMED_MESSAGE', reason: (error as Error).message };
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    const [issue] = result.error.issues;
    const path = issue?.path.join('.') ?? '';
    return {
      ok: false,
      code: 'MALFORMED_MESSAGE',
      reason: path ? `${path}: ${issue?.message}` : (issue?.message ?? 'invalid message'),
    };
  }
  return { ok: true, value: result.data };
}

export function decodeClientMessage(raw: string): DecodeResult<ClientMessage> {
  return decode(raw, clientMessageSchema);
}

export function decodeServerMessage(raw: string): DecodeResult<ServerMessage> {
  return decode(raw, serverMessageSchema);
}

export function encode(message: ClientMessage | ServerMessage): string {
  return JSON.stringify(message);
}
