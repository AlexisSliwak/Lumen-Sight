FROM node:24-bookworm-slim AS dependencies
WORKDIR /src
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

# The rollout runner and server share this cache, including the offline runtime graph.
FROM dependencies AS production
WORKDIR /production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --network=none pnpm install --prod --offline --frozen-lockfile

FROM dependencies AS build
COPY cli ./cli
COPY server ./server
COPY shared ./shared
COPY edge/generated ./edge/generated
COPY edge/managed-records.ts edge/calibration-options.ts ./edge/
COPY edge/services/world-bindings.ts edge/services/activation-issues.ts ./edge/services/
# Root compilation includes the CLI regression tests and their socket helper.
COPY e2e/rollout/socket-lifecycle.ts ./e2e/rollout/socket-lifecycle.ts
COPY scripts/copy-server-assets.mjs ./scripts/copy-server-assets.mjs
RUN pnpm run build && rm -r dist/cli dist/e2e dist/server/tests

FROM debian:bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/LICENSE /usr/share/doc/node/LICENSE
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends libstdc++6 libatomic1 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && node --version \
    && useradd --system --uid 10001 --create-home lumen
COPY --from=build --chown=lumen:lumen /src/package.json /src/pnpm-lock.yaml ./
COPY --from=production --chown=lumen:lumen /production/node_modules ./node_modules
COPY --from=build --chown=lumen:lumen /src/dist ./dist
USER lumen
EXPOSE 8787
CMD ["node", "dist/server/entrypoint.js"]
