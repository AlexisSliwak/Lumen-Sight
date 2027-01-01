#!/usr/bin/env bash
# Check the commands and bindings after Compose resolves profiles and YAML aliases.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
for manifest in desktop/src/compose.yaml server/docker-compose.yml e2e/rollout/compose.yml; do
  docker compose -f "$manifest" --profile '*' config --format json --no-interpolate |
    node scripts/ci/check-compose.mjs "$manifest"
done
docker compose -f server/docker-compose.yml config --quiet
docker compose -f edge/compose.yaml config --quiet --no-interpolate
docker compose -f e2e/rollout/compose.yml config --quiet
