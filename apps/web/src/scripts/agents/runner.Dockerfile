# Build from the repository root using runner.Dockerfile.dockerignore.
FROM node:22-bookworm-slim AS manifests
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

COPY package.json yarn.lock tsconfig.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
COPY apps/chainworker/package.json ./chainworker.json

# Keep dependency versions in the workspace manifests and lockfile. Omit Next,
# React, the browser wallet stack and the web workspace's other CLI commands.
RUN node <<'NODE'
const fs = require('node:fs');
const web = require('./apps/web/package.json');
const { dotenv } = require('./chainworker.json').dependencies;
const dependencies = { dotenv, tsx: web.devDependencies.tsx };
for (const name of [
  '@prediction-club/db', '@prediction-club/shared',
  '@polymarket/builder-relayer-client', '@polymarket/builder-signing-sdk',
  '@polymarket/clob-client-v2', 'ethers', 'viem', 'jose', 'zod',
  'ai', '@ai-sdk/anthropic', '@ai-sdk/google', '@ai-sdk/openai',
]) {
  if (!web.dependencies[name]) throw new Error('Missing runner dependency ' + name);
  dependencies[name] = web.dependencies[name];
}
fs.writeFileSync('apps/web/package.json', JSON.stringify({
  name: web.name, version: web.version, private: true, dependencies,
}));
NODE

FROM manifests AS build
RUN yarn install --frozen-lockfile --production=false
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma/schema.prisma packages/db/prisma/
RUN DATABASE_URL=postgresql://localhost/unused yarn workspace @prediction-club/db generate
COPY packages/shared/tsconfig.json packages/shared/
COPY packages/shared/src packages/shared/src
RUN yarn workspace @prediction-club/shared build

FROM manifests
ENV NODE_ENV=production
RUN yarn install --frozen-lockfile --production=true --ignore-scripts && yarn cache clean
COPY --from=build /app/node_modules/.prisma/client node_modules/.prisma/client
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY packages/db/src/index.ts packages/db/src/
COPY apps/web/tsconfig.json apps/web/
COPY apps/web/src apps/web/src
COPY apps/chainworker/src/controllers/order-eligibility.ts apps/chainworker/src/controllers/
# Checkouts can have a restrictive umask. Keep all source root-owned.
RUN chmod a+r package.json tsconfig.json apps/web/*.json packages/*/package.json \
    && chmod -R a+rX apps/web/src apps/chainworker/src packages/db/src packages/shared/dist

WORKDIR /app/apps/web
USER node
RUN --network=none node --import tsx -e "\
  require('./src/controllers'); \
  require('./src/scripts/agents/shared.ts'); \
  require('./src/scripts/agents/agent-schedule.ts'); \
  require('../chainworker/src/controllers/order-eligibility.ts'); \
  require.resolve('./src/scripts/agents/scheduled-agents.ts');"
CMD ["node", "--import", "tsx", "src/scripts/agents/scheduled-agents.ts"]
