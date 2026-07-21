FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY cli ./cli
COPY server ./server
COPY shared ./shared
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd --system --uid 10001 --create-home lumen
COPY --from=build --chown=lumen:lumen /app/package.json /app/package-lock.json ./
COPY --from=build --chown=lumen:lumen /app/node_modules ./node_modules
COPY --from=build --chown=lumen:lumen /app/dist ./dist
COPY --from=build --chown=lumen:lumen /app/server/migrations ./dist/server/migrations
USER lumen
EXPOSE 8787
CMD ["node", "dist/server/entrypoint.js"]
