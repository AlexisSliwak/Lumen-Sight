#!/usr/bin/env bash
# Verify the effective port bindings, including optional profiles and YAML aliases.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
for manifest in desktop/src/compose.yaml server/docker-compose.yml; do
  docker compose -f "$manifest" --profile '*' config --format json --no-interpolate |
    node -e '
      const {services} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      for (const [name, service] of Object.entries(services)) {
        for (const port of service.ports ?? []) {
          if (port.host_ip !== "127.0.0.1" && port.host_ip !== "::1") {
            throw new Error(process.argv[1] + " publishes " + name + " outside loopback");
          }
        }
      }
    ' "$manifest"
done
docker compose -f server/docker-compose.yml config --quiet
docker compose -f edge/compose.yaml config --quiet --no-interpolate
docker compose -f e2e/rollout/compose.yml config --quiet
