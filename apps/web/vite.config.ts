import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: { port: 5174 },
  build: { outDir: 'dist', sourcemap: true },
  resolve: {
    // Run against package sources so a change in the CRDT is visible on reload
    // without a rebuild step.
    alias: {
      '@collabkit/crdt': new URL('../../packages/crdt/src/index.ts', import.meta.url).pathname,
      '@collabkit/protocol': new URL('../../packages/protocol/src/index.ts', import.meta.url)
        .pathname,
      '@collabkit/client': new URL('../../packages/client/src/index.ts', import.meta.url).pathname,
    },
  },
});
