FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY cli ./cli
COPY server ./server
COPY shared ./shared
RUN pnpm run build && pnpm prune --prod

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd --system --uid 10001 --create-home lumen
COPY --from=build --chown=lumen:lumen /app/package.json /app/pnpm-lock.yaml ./
COPY --from=build --chown=lumen:lumen /app/node_modules ./node_modules
COPY --from=build --chown=lumen:lumen /app/dist ./dist
COPY --from=build --chown=lumen:lumen /app/server/migrations ./dist/server/migrations
USER lumen
EXPOSE 8787
CMD ["node", "dist/server/entrypoint.js"]
