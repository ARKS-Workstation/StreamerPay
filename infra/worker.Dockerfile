# The worker's image (plan 3.1): Node 22 and the PostgreSQL 16 client tools, which the weekly dump
# and the restore drill run (pg_dump, pg_restore; plan 3.9). Debian's own repository has only 15,
# so the client comes from the PostgreSQL project's apt repository (PGDG).
# A mirror of the same image can be given with --build-arg NODE_IMAGE=... (Docker Hub rate limits).
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
      https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-16 \
 && apt-get purge -y curl \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @sp/worker build

ENV NODE_ENV=production
ENV PG_BIN_DIR=/usr/lib/postgresql/16/bin
USER node
CMD ["node", "apps/worker/dist/main.js"]
