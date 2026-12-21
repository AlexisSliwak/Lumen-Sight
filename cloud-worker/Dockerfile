# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS build
WORKDIR /src/cloud-worker
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
COPY packaging/patches/ /src/packaging/patches/
COPY cloud-worker/package.json cloud-worker/pnpm-lock.yaml cloud-worker/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY cloud-worker/ ./
RUN pnpm run build && pnpm prune --prod

FROM node:24-bookworm-slim
RUN groupadd --system --gid 1200 lumen \
    && useradd --system --uid 1200 --gid lumen --home-dir /nonexistent lumen
WORKDIR /opt/lumensight
COPY --from=build --chown=lumen:lumen /src/cloud-worker/dist ./dist
COPY --from=build --chown=lumen:lumen /src/cloud-worker/node_modules ./node_modules
COPY --from=build --chown=lumen:lumen /src/cloud-worker/package.json ./package.json
ENV NODE_ENV=production \
    LUMEN_RTMO_MODEL_PATH=/opt/lumensight/models/rtmo-s-body7-640.onnx \
    LUMEN_WORKER_HOST=0.0.0.0
EXPOSE 8080
USER lumen
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/health/live').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
