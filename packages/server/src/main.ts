import { loadConfig } from './config.js';
import { SyncServer } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const server = new SyncServer({ config });
  const port = await server.listen();

  process.stdout.write(
    JSON.stringify({
      message: 'collabkit sync server listening',
      host: config.host,
      port,
      persistence: config.dataDir || 'disabled',
    }) + '\n',
  );

  const shutdown = async (signal: string): Promise<void> => {
    process.stdout.write(JSON.stringify({ message: 'shutting down', signal }) + '\n');
    await server.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void shutdown(signal));
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
