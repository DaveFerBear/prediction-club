FROM node:22-bookworm-slim
WORKDIR /app

# Prisma needs OpenSSL on the slim image.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

COPY package.json yarn.lock tsconfig.json ./
COPY apps/chainworker/package.json apps/chainworker/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN yarn install --frozen-lockfile --production=false && yarn cache clean

COPY packages/db/prisma.config.ts packages/db/tsconfig.json packages/db/
COPY packages/db/prisma/schema.prisma packages/db/prisma/schema.prisma
COPY packages/db/src/index.ts packages/db/src/index.ts
# prisma.config.ts requires a URL even for offline client generation.
RUN DATABASE_URL=postgresql://localhost/unused yarn workspace @prediction-club/db generate

COPY packages/shared/tsconfig.json packages/shared/
COPY packages/shared/src packages/shared/src
RUN yarn workspace @prediction-club/shared build

COPY apps/chainworker/tsconfig.json apps/chainworker/
COPY apps/chainworker/src apps/chainworker/src
# A local checkout can have a restrictive umask. Keep code root-owned, but
# readable by the runtime user regardless of the permissions on the host.
RUN chmod a+r package.json tsconfig.json apps/chainworker/*.json packages/db/*.json packages/shared/*.json \
    && chmod -R a+rX apps/chainworker/src packages/db/src packages/shared/dist
WORKDIR /app/apps/chainworker
USER node
RUN node --import tsx -e "require('./src/controllers/PolymarketController.ts'); require('./src/controllers/ChainWorkerDBController.ts')"
LABEL club.prediction.chainworker.modes="settlement-only,full"
ENV CHAINWORKER_MODE=settlement-only
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "const poll = Number(process.env.CHAINWORKER_POLL_INTERVAL_MS); const age = Date.now() - require('fs').statSync('/tmp/chainworker-heartbeat').mtimeMs; process.exit(age < Math.max(300000, Number.isFinite(poll) ? 3 * poll : 0) ? 0 : 1)"]
CMD ["node", "--import", "tsx", "src/index.ts"]
