# syntax=docker/dockerfile:1
#
# Avisa backend: one image, two commands.
#   API (default):  docker run avisa-backend
#   Workers:        docker run avisa-backend node dist/worker.js
# Configuration comes from environment variables (.env.example); none is baked in.

ARG NODE_IMAGE=node:26-alpine

# Compile TypeScript to dist/.
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY tools/unitel-sim/package.json tools/unitel-sim/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src/ src/
RUN npm run build

# Migrations (T4.4): Prisma Migrate and prisma/migrations, run once per release as
# avisa_migrator (MIGRATION_DATABASE_URL), before the new API and workers start:
#   docker build --target migrator -t avisa-backend-migrator .
#   docker run --rm -e MIGRATION_DATABASE_URL=... avisa-backend-migrator
# Prisma's schema engine is fetched at build time (npm ci above skips install scripts),
# so the migration needs no internet access.
FROM build AS migrator
RUN npm rebuild prisma @prisma/engines
COPY prisma.config.ts ./
COPY prisma/ prisma/
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

# Runtime dependencies only (no dev tools, no simulator workspace).
FROM ${NODE_IMAGE} AS runtime-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY tools/unitel-sim/package.json tools/unitel-sim/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && rm -rf node_modules/@avisa \
  && npm cache clean --force

FROM ${NODE_IMAGE}
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="avisa-backend" \
      org.opencontainers.image.description="Avisa notification service: API and delivery workers" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=runtime-deps /app/node_modules node_modules
# package.json: the OpenAPI document reads its version from it.
COPY package.json ./
COPY --from=build /app/dist dist
USER node
# 4000: the API. 4001: the worker's health endpoints (WORKER_HEALTH_PORT).
EXPOSE 4000 4001
# Node handles SIGTERM itself (graceful shutdown in src/server.ts).
CMD ["node", "dist/server.js"]
