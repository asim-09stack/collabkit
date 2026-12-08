import { CollabClient, type SocketLike } from '@collabkit/client';
import WebSocket from 'ws';

import { loadConfig, SyncServer, type ServerConfig } from '../src/index.js';

/** Adapt the `ws` client to the browser-shaped interface CollabClient expects. */
export function nodeSocketFactory(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike;
}

export async function startServer(overrides: Partial<ServerConfig> = {}): Promise<{
  server: SyncServer;
  url: string;
  close: () => Promise<void>;
}> {
  const config = { ...loadConfig({}), port: 0, host: '127.0.0.1', ...overrides };
  const server = new SyncServer({ config });
  const port = await server.listen();
  return {
    server,
    url: `ws://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

let replicaCounter = 0;

export function makeClient(
  url: string,
  room: string,
  name: string,
  options: { autoReconnect?: boolean } = {},
): CollabClient {
  replicaCounter += 1;
  return new CollabClient({
    url,
    room,
    replica: `${name}-${replicaCounter}`,
    name,
    colour: '#4f8cff',
    socketFactory: nodeSocketFactory,
    autoReconnect: options.autoReconnect ?? false,
  });
}

/** Resolve once `predicate` holds, or reject after `timeoutMs`. */
export async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export function connected(client: CollabClient): Promise<void> {
  return new Promise((resolve) => {
    if (client.connection === 'online') {
      resolve();
      return;
    }
    const off = client.on('status', (status) => {
      if (status === 'online') {
        off();
        resolve();
      }
    });
    client.connect();
  });
}
