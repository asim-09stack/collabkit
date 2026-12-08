import { describe, expect, it } from 'vitest';

import {
  LIMITS,
  PROTOCOL_VERSION,
  decodeClientMessage,
  decodeServerMessage,
  encode,
} from '../src/index.js';

const hello = {
  type: 'hello' as const,
  protocol: PROTOCOL_VERSION,
  room: 'design-doc',
  replica: 'alice-1',
  name: 'Alice',
  colour: '#4f8cff',
  version: { 'alice-1': 3 },
};

const insert = {
  type: 'insert' as const,
  id: { replica: 'alice-1', counter: 4, lamport: 4 },
  after: { replica: 'alice-1', counter: 3, lamport: 3 },
  value: 'x',
};

describe('client messages', () => {
  it('round-trips a hello', () => {
    const decoded = decodeClientMessage(encode(hello));
    expect(decoded).toEqual({ ok: true, value: hello });
  });

  it('round-trips an operation batch', () => {
    const message = { type: 'ops' as const, operations: [insert] };
    const decoded = decodeClientMessage(encode(message));
    expect(decoded.ok && decoded.value).toEqual(message);
  });

  it('accepts a null cursor for presence', () => {
    expect(decodeClientMessage(encode({ type: 'presence', cursor: null })).ok).toBe(true);
  });

  it('rejects malformed json with a readable reason', () => {
    const decoded = decodeClientMessage('{ not json');
    expect(decoded).toMatchObject({ ok: false, code: 'MALFORMED_MESSAGE' });
  });

  it('rejects an unknown message type', () => {
    expect(decodeClientMessage(JSON.stringify({ type: 'nope' })).ok).toBe(false);
  });

  it('rejects unknown fields rather than ignoring them', () => {
    const decoded = decodeClientMessage(JSON.stringify({ ...hello, admin: true }));
    expect(decoded.ok).toBe(false);
  });

  it('rejects a multi-character insert value', () => {
    const bad = { type: 'ops', operations: [{ ...insert, value: 'xy' }] };
    expect(decodeClientMessage(JSON.stringify(bad)).ok).toBe(false);
  });

  it('rejects a non-positive counter', () => {
    const bad = {
      type: 'ops',
      operations: [{ ...insert, id: { replica: 'a', counter: 0, lamport: 1 } }],
    };
    expect(decodeClientMessage(JSON.stringify(bad)).ok).toBe(false);
  });

  it('rejects a malformed colour', () => {
    expect(decodeClientMessage(JSON.stringify({ ...hello, colour: 'blue' })).ok).toBe(false);
  });

  it('rejects an empty operation batch', () => {
    expect(decodeClientMessage(JSON.stringify({ type: 'ops', operations: [] })).ok).toBe(false);
  });

  it('rejects a batch beyond the per-message cap', () => {
    const operations = Array.from({ length: LIMITS.maxOperationsPerMessage + 1 }, (_, i) => ({
      ...insert,
      id: { replica: 'a', counter: i + 1 },
    }));
    expect(decodeClientMessage(JSON.stringify({ type: 'ops', operations })).ok).toBe(false);
  });

  it('rejects an oversized frame before parsing it', () => {
    const decoded = decodeClientMessage('x'.repeat(LIMITS.maxMessageBytes + 1));
    expect(decoded).toMatchObject({ ok: false, code: 'MESSAGE_TOO_LARGE' });
  });

  it('names the offending field in the reason', () => {
    const decoded = decodeClientMessage(JSON.stringify({ ...hello, room: '' }));
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) expect(decoded.reason).toContain('room');
  });
});

describe('server messages', () => {
  it('round-trips a welcome', () => {
    const welcome = {
      type: 'welcome' as const,
      protocol: PROTOCOL_VERSION,
      room: 'design-doc',
      operations: [insert],
      version: { 'alice-1': 4 },
      peers: [
        {
          replica: 'bob-1',
          name: 'Bob',
          colour: '#37d399',
          cursor: { anchor: { replica: 'bob-1', counter: 2, lamport: 2 }, head: null },
        },
      ],
    };
    expect(decodeServerMessage(encode(welcome))).toEqual({ ok: true, value: welcome });
  });

  it('round-trips an error', () => {
    const error = { type: 'error' as const, code: 'ROOM_FULL' as const, message: 'full' };
    expect(decodeServerMessage(encode(error)).ok).toBe(true);
  });

  it('rejects an unknown error code', () => {
    const bad = { type: 'error', code: 'TEAPOT', message: 'x' };
    expect(decodeServerMessage(JSON.stringify(bad)).ok).toBe(false);
  });

  it('accepts a welcome with no history and no peers', () => {
    const empty = {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      room: 'r',
      operations: [],
      version: {},
      peers: [],
    };
    expect(decodeServerMessage(JSON.stringify(empty)).ok).toBe(true);
  });
});
