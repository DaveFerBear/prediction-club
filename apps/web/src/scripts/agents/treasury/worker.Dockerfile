# Build from the repository root with the adjacent worker.Dockerfile.dockerignore.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS manifests
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

COPY package.json yarn.lock tsconfig.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
COPY apps/chainworker/package.json ./chainworker.json

# Use only the funding CLI's dependency graph at the workspace lockfile versions.
RUN node <<'NODE'
const fs = require('node:fs');
const root = require('./package.json');
const web = require('./apps/web/package.json');
const { dotenv } = require('./chainworker.json').dependencies;
const dependencies = { dotenv, tsx: web.devDependencies.tsx };
for (const name of [
  '@prediction-club/db', '@prediction-club/shared',
  '@polymarket/builder-relayer-client', '@polymarket/builder-signing-sdk',
  '@polymarket/clob-client-v2', 'ethers', 'viem', 'jose', 'zod',
]) {
  if (!web.dependencies[name]) throw new Error('Missing treasury dependency ' + name);
  dependencies[name] = web.dependencies[name];
}
fs.writeFileSync('apps/web/package.json', JSON.stringify({
  name: web.name, version: web.version, private: true, dependencies,
}));
fs.writeFileSync('package.json', JSON.stringify({
  name: root.name, version: root.version, private: true, workspaces: root.workspaces,
  resolutions: root.resolutions, packageManager: root.packageManager,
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
COPY apps/chainworker/src/controllers/predictor-policy.ts apps/chainworker/src/controllers/
RUN chmod a+r package.json tsconfig.json apps/web/*.json packages/*/package.json \
    && chmod -R a+rX apps/web/src apps/chainworker/src packages/db/src packages/shared/dist
WORKDIR /app/apps/web
USER node
RUN --network=none node --import tsx -e "require('./src/controllers/ClubWalletController.ts'); require('./src/scripts/agents/first-match-wallet.ts'); require('./src/scripts/agents/first-match-plan.ts')"
# Verify the actual entry point with an empty, transient allowlist and no credentials.
RUN --network=none --mount=type=tmpfs,target=/tmp \
    echo '{"trustedCreatorIds":[],"clubs":[]}' > /tmp/origins.json && \
    echo '{"enabled":true,"sender":"0x2222222222222222222222222222222222222222","approvals":[]}' > /tmp/policy.json && \
    DATABASE_URL=postgresql://localhost/unused POLYGON_RPC_URL=https://rpc.invalid \
    AGENT_FUNDING_ORIGINS_FILE=/tmp/origins.json AGENT_FUNDING_POLICY_FILE=/tmp/policy.json \
    node --import tsx src/scripts/agents/fund-agent-wallets.ts --auto --dry-run

ENTRYPOINT ["node", "--import", "tsx", "src/scripts/agents/fund-agent-wallets.ts"]
CMD ["--auto", "--dry-run"]
