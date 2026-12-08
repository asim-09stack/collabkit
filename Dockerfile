# syntax=docker/dockerfile:1

# ---------------------------------------------------------------- builder
FROM node:20-bookworm-slim AS builder
WORKDIR /app

# pnpm declines some operations without a TTY unless it knows the run is
# unattended.
ENV CI=true
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/crdt/package.json     packages/crdt/
COPY packages/protocol/package.json packages/protocol/
COPY packages/client/package.json   packages/client/
COPY packages/server/package.json   packages/server/
COPY apps/web/package.json          apps/web/

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY packages ./packages

RUN pnpm --filter "@collabkit/crdt" --filter "@collabkit/protocol" \
         --filter "@collabkit/client" --filter "@collabkit/server" run build

# `deploy` writes a self-contained directory: workspace packages become real
# directories and third-party ones are hard-linked out of the store, so the
# runtime stage never depends on pnpm's symlink layout surviving a COPY.
RUN pnpm --filter @collabkit/server --prod --legacy deploy /app/bundle

# ---------------------------------------------------------------- runtime
FROM node:20-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/app/data

COPY --from=builder /app/bundle ./

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
