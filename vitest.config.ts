import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**'],
      exclude: ['**/index.ts', '**/types.ts', '**/main.ts'],
      thresholds: { lines: 85, functions: 85, branches: 80, statements: 85 },
    },
  },
  resolve: {
    alias: {
      '@collabkit/crdt': new URL('./packages/crdt/src/index.ts', import.meta.url).pathname,
      '@collabkit/protocol': new URL('./packages/protocol/src/index.ts', import.meta.url).pathname,
      '@collabkit/client': new URL('./packages/client/src/index.ts', import.meta.url).pathname,
      '@collabkit/server': new URL('./packages/server/src/index.ts', import.meta.url).pathname,
    },
  },
});
