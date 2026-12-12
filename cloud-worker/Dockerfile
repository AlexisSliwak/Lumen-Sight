# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS build
WORKDIR /src/cloud-worker
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
COPY packaging/patches/onnxruntime-node-1.21.1.patch /src/packaging/patches/onnxruntime-node-1.21.1.patch
COPY cloud-worker/package.json cloud-worker/pnpm-lock.yaml cloud-worker/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY cloud-worker/ ./
COPY scripts/stage-inference-runtime.sh /src/
RUN pnpm run build && pnpm prune --prod && bash /src/stage-inference-runtime.sh

FROM debian:bookworm-slim
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/LICENSE /usr/share/doc/node/LICENSE
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends libstdc++6 libatomic1 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && node --version \
    && groupadd --system --gid 1200 lumen \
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
  CMD ["node", "dist/healthcheck.js"]
CMD ["node", "dist/main.js"]
