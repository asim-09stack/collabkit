import { CollabClient } from '@collabkit/client';
import type { ConnectionStatus } from '@collabkit/client';
import type { Peer } from '@collabkit/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { loadIdentity, roomFromLocation, serverUrl } from './identity';

export interface Collab {
  text: string;
  status: ConnectionStatus;
  peers: Peer[];
  room: string;
  identity: ReturnType<typeof loadIdentity>;
  error: string | null;
  setText(next: string): void;
  setCursor(anchor: number, head?: number): void;
  /** Where a peer's anchored cursor sits in the text as rendered right now. */
  cursorIndex(peer: Peer): { anchor: number; head: number } | null;
  goOffline(): void;
  goOnline(): void;
}

/**
 * Binds a CollabClient to React state.
 *
 * The client is the source of truth; React only mirrors it. Every mutation
 * goes through the client so that local echo and remote updates travel the
 * same path, which is what keeps the rendered text and the CRDT in step.
 */
export function useCollab(): Collab {
  const identity = useMemo(() => loadIdentity(), []);
  const room = useMemo(() => roomFromLocation(), []);
  const clientRef = useRef<CollabClient | null>(null);

  if (clientRef.current === null) {
    clientRef.current = new CollabClient({
      url: serverUrl(),
      room,
      replica: identity.replica,
      name: identity.name,
      colour: identity.colour,
    });
  }
  const client = clientRef.current;

  const [text, setTextState] = useState(client.text);
  const [status, setStatus] = useState<ConnectionStatus>(client.connection);
  const [peers, setPeers] = useState<Peer[]>(client.peers);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const unsubscribers = [
      client.on('change', (change) => setTextState(change.text)),
      client.on('status', (next) => {
        setStatus(next);
        if (next === 'online') setError(null);
      }),
      client.on('peers', setPeers),
      client.on('error', (failure) => setError(`${failure.code}: ${failure.message}`)),
    ];
    client.connect();
    return () => {
      for (const off of unsubscribers) off();
      client.destroy();
    };
  }, [client]);

  const setText = useCallback(
    (next: string) => {
      client.setText(next);
      setTextState(client.text);
    },
    [client],
  );

  const setCursor = useCallback(
    (anchor: number, head?: number) => client.setCursor(anchor, head ?? anchor),
    [client],
  );

  const cursorIndex = useCallback(
    (peer: Peer) => {
      if (!peer.cursor) return null;
      return {
        anchor: client.indexOfCursor(peer.cursor.anchor),
        head: client.indexOfCursor(peer.cursor.head),
      };
    },
    [client],
  );

  return {
    text,
    status,
    peers,
    room,
    identity,
    error,
    setText,
    setCursor,
    cursorIndex,
    goOffline: () => client.disconnect(),
    goOnline: () => client.connect(),
  };
}
