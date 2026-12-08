import { z } from 'zod';

const schema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.coerce.number().int().min(0).max(65_535).default(8787),
  maxMembersPerRoom: z.coerce.number().int().min(1).max(1024).default(64),
  /** Operations a peer may send per second, sustained. */
  rateLimitPerSecond: z.coerce.number().int().min(1).default(200),
  /** Burst allowance, so a paste is not rejected. */
  rateLimitBurst: z.coerce.number().int().min(1).default(2_000),
  /** Close a socket that has not answered a ping within this window. */
  heartbeatIntervalMs: z.coerce.number().int().min(1_000).default(30_000),
  /**
   * How long an empty room is kept in memory.
   *
   * Without persistence the room *is* the document, so dropping it the moment
   * the last editor leaves would lose their work; keeping it forever would
   * leak. A TTL bounds both.
   */
  roomIdleTtlMs: z.coerce.number().int().min(0).default(300_000),
  /** Directory for room snapshots; empty disables persistence. */
  dataDir: z.string().default(''),
  snapshotDebounceMs: z.coerce.number().int().min(0).default(2_000),
});

export type ServerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = schema.safeParse({
    host: env.HOST,
    port: env.PORT,
    maxMembersPerRoom: env.MAX_MEMBERS_PER_ROOM,
    rateLimitPerSecond: env.RATE_LIMIT_PER_SECOND,
    rateLimitBurst: env.RATE_LIMIT_BURST,
    heartbeatIntervalMs: env.HEARTBEAT_INTERVAL_MS,
    roomIdleTtlMs: env.ROOM_IDLE_TTL_MS,
    dataDir: env.DATA_DIR,
    snapshotDebounceMs: env.SNAPSHOT_DEBOUNCE_MS,
  });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n  ${issues.join('\n  ')}`);
  }
  return parsed.data;
}
