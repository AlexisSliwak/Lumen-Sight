FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY cli ./cli
COPY server/security.ts ./server/security.ts
COPY shared ./shared
COPY e2e/rollout ./e2e/rollout
RUN npx tsc -p e2e/rollout/tsconfig.json \
    && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=test
WORKDIR /app
RUN useradd --system --uid 10002 --create-home rollout
COPY --from=build --chown=rollout:rollout /src/package.json ./
COPY --from=build --chown=rollout:rollout /src/node_modules ./node_modules
COPY --from=build --chown=rollout:rollout /src/e2e-dist ./dist
USER rollout
ENTRYPOINT ["node", "/app/dist/e2e/rollout/runner.js"]
