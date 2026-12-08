/**
 * Drive a room with simulated editors.
 *
 * Useful for three things: watching convergence in a browser while other
 * "people" type, exercising the server under concurrent load, and producing a
 * populated document for screenshots. Everything goes over the real WebSocket
 * protocol — there is no privileged path for simulated peers.
 *
 * Usage:
 *   pnpm simulate [--url ws://localhost:8787] [--room welcome]
 *                 [--peers 2] [--seed-text "..."] [--interval 900]
 *                 [--hold] [--chaos]
 */
import { CollabClient, type SocketLike } from '@collabkit/client';
import WebSocket from 'ws';

interface Options {
  url: string;
  room: string;
  peers: number;
  seedText: string;
  intervalMs: number;
  hold: boolean;
  /** Insert at random offsets instead of appending; stresses interleaving. */
  chaos: boolean;
}

const NAMES = ['Basil', 'Cedar', 'Juniper', 'Kestrel', 'Larch', 'Hazel'];
const COLOURS = ['#37d399', '#f5b945', '#c084fc', '#22d3ee', '#fb923c', '#a3e635'];

const SENTENCES = [
  'Operations carry identity, not position.',
  'Concurrent edits converge without a central arbiter.',
  'The log is the document; state is its fold.',
  'A cursor anchored to a character survives edits before it.',
];

function parseArgs(argv: string[]): Options {
  const flag = (name: string, fallback: string): string => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
  };
  return {
    url: flag('url', process.env.COLLAB_URL ?? 'ws://localhost:8787'),
    room: flag('room', 'welcome'),
    peers: Math.max(1, Number(flag('peers', '2'))),
    seedText: flag('seed-text', ''),
    intervalMs: Math.max(50, Number(flag('interval', '900'))),
    hold: argv.includes('--hold'),
    chaos: argv.includes('--chaos'),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function connect(options: Options, index: number): CollabClient {
  return new CollabClient({
    url: options.url,
    room: options.room,
    replica: `sim-${index}-${Math.random().toString(36).slice(2, 7)}`,
    name: NAMES[index % NAMES.length]!,
    colour: COLOURS[index % COLOURS.length]!,
    socketFactory: (url) => new WebSocket(url) as unknown as SocketLike,
  });
}

function online(client: CollabClient): Promise<void> {
  return new Promise((resolve) => {
    const off = client.on('status', (status) => {
      if (status === 'online') {
        off();
        resolve();
      }
    });
    client.connect();
  });
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const clients = Array.from({ length: options.peers }, (_, index) => connect(options, index));

  await Promise.all(clients.map(online));
  // Give the server time to deliver each welcome before anyone types.
  await sleep(200);

  const [first] = clients;
  if (options.seedText && first && first.text.length === 0) {
    first.insert(0, options.seedText);
    await sleep(200);
  }

  let round = 0;
  const tick = async (): Promise<void> => {
    const client = clients[round % clients.length]!;
    const sentence = SENTENCES[round % SENTENCES.length]!;
    // Appending reads like real typing. `--chaos` inserts at arbitrary offsets
    // instead, which is how concurrent interleaving is exercised by hand.
    const at = options.chaos
      ? Math.floor(Math.random() * (client.text.length + 1))
      : client.text.length;
    client.insert(at, `${sentence}\n`);
    client.setCursor(at + sentence.length);
    round += 1;
    process.stdout.write(
      `${client.text.length.toString().padStart(5)} chars  peers=${client.peers.length}\n`,
    );
  };

  if (options.hold) {
    // Keep cursors visible without changing the text further.
    for (const [index, client] of clients.entries()) {
      client.setCursor(Math.min(client.text.length, 12 + index * 40));
    }
    process.stdout.write('holding connections; press Ctrl+C to stop\n');
    await new Promise(() => undefined);
  }

  const timer = setInterval(() => void tick(), options.intervalMs);
  const stop = (): void => {
    clearInterval(timer);
    for (const client of clients) client.destroy();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
