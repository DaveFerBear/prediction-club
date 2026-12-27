FROM node:22-bookworm-slim
WORKDIR /app

COPY package.json yarn.lock tsconfig.json ./
COPY apps/predictor/package.json apps/predictor/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN corepack enable && yarn install --frozen-lockfile --production=false && yarn cache clean

COPY packages/shared/tsconfig.json packages/shared/
COPY packages/shared/src packages/shared/src
RUN yarn workspace @prediction-club/shared build

COPY apps/predictor/tsconfig.json apps/predictor/
COPY apps/predictor/src apps/predictor/src
# Keep source root-owned even when the checkout has restrictive permissions.
RUN chmod a+r package.json tsconfig.json apps/predictor/*.json packages/shared/*.json \
    && chmod -R a+rX apps/predictor/src packages/shared/dist \
    && install -d -o node -g node -m 0700 /var/lib/predictor

WORKDIR /app/apps/predictor
USER node
HEALTHCHECK --interval=60s --timeout=5s --start-period=90s --retries=1 \
  CMD ["node", "-e", "const age = Date.now() - require('node:fs').statSync('/var/lib/predictor/heartbeat').mtimeMs; process.exit(age < 900000 ? 0 : 1)"]
CMD ["node", "--import", "tsx", "src/index.ts"]
