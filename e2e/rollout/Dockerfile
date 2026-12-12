FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY cli ./cli
COPY server/security.ts ./server/security.ts
COPY shared ./shared
COPY edge/generated ./edge/generated
COPY e2e/rollout ./e2e/rollout
RUN pnpm exec tsc -p e2e/rollout/tsconfig.json \
    && pnpm prune --prod

FROM node:24-bookworm-slim
ENV NODE_ENV=test
WORKDIR /app
RUN useradd --system --uid 10002 --create-home rollout
COPY --from=build --chown=rollout:rollout /src/package.json ./
COPY --from=build --chown=rollout:rollout /src/node_modules ./node_modules
COPY --from=build --chown=rollout:rollout /src/e2e-dist ./dist
USER rollout
ENTRYPOINT ["node", "/app/dist/e2e/rollout/runner.js"]
