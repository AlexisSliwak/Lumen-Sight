# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS node-build
WORKDIR /src/edge
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
COPY packaging/patches/onnxruntime-node-1.21.1.patch /src/packaging/patches/onnxruntime-node-1.21.1.patch
COPY edge/package.json edge/pnpm-lock.yaml edge/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY edge/ ./
COPY scripts/stage-inference-runtime.sh /src/
RUN pnpm run build && pnpm prune --prod && bash /src/stage-inference-runtime.sh

FROM debian:bookworm-slim AS native-build
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake g++ ninja-build \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY CMakeLists.txt package.json ./
COPY guide-site/package.json ./guide-site/package.json
COPY include ./include
COPY src ./src
RUN cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -DLUMEN_BUILD_GRAPHICAL_EDITOR=OFF \
      -DBUILD_TESTING=OFF \
    && cmake --build build --target lumen_edge_oracle lumen_reconstruct --parallel 2

FROM debian:bookworm-slim AS runtime
COPY --from=node-build /usr/local/bin/node /usr/local/bin/node
COPY --from=node-build /usr/local/LICENSE /usr/share/doc/node/LICENSE
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends libstdc++6 libatomic1 ffmpeg ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/* \
    && node --version \
    && groupadd --system --gid 1200 lumen \
    && useradd --system --uid 1200 --gid lumen --home-dir /var/lib/lumensight lumen \
    && mkdir -p /opt/lumensight/edge /opt/lumensight/models /var/lib/lumensight \
    && chown -R lumen:lumen /var/lib/lumensight
WORKDIR /opt/lumensight
COPY --from=node-build --chown=lumen:lumen /src/edge/dist ./edge/dist
COPY --from=node-build --chown=lumen:lumen /src/edge/node_modules ./edge/node_modules
COPY --from=node-build --chown=lumen:lumen /src/edge/package.json ./edge/package.json
COPY --from=native-build --chown=lumen:lumen /src/build/lumen_edge_oracle /usr/local/bin/lumen_edge_oracle
COPY --from=native-build --chown=lumen:lumen /src/build/lumen_reconstruct /usr/local/bin/lumen_reconstruct
COPY --chown=lumen:lumen models/manifest.json models/THIRD_PARTY_NOTICES.md ./models/
ENV NODE_ENV=production \
    LUMEN_EDGE_DATA_DIR=/var/lib/lumensight \
    LUMEN_EDGE_HOST=127.0.0.1 \
    LUMEN_EDGE_PORT=7341 \
    LUMEN_MODEL_MANIFEST=/opt/lumensight/models/manifest.json \
    LUMEN_RTMO_MODEL_PATH=/opt/lumensight/models/rtmo-s-body7-640.onnx
EXPOSE 7341
USER lumen
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "edge/dist/health.js"]
CMD ["node", "edge/dist/main.js"]
