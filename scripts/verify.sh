#!/usr/bin/env bash
# Complete source gate. The installed desktop never invokes the build system.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
configuration=${LUMEN_CONFIGURATION:-Debug}
activation=(--build-only)
while (($#)); do
  case "$1" in
    --configuration) configuration=${2:?Expected Debug or Release}; shift 2 ;;
    --accept-downloads) activation+=(--accept-downloads); shift ;;
    *) printf 'Unexpected option %s\n' "$1" >&2; exit 2 ;;
  esac
done
case "$configuration" in
  Debug) build=build/managed/debug ;;
  Release) build=build/managed/release ;;
  *) echo 'Choose Debug or Release.' >&2; exit 2 ;;
esac
bash scripts/ci/check-shell.sh
node --test scripts/tests/*.test.mjs
if [[ $(uname -s) == Linux ]]; then bash scripts/ci/test-releases.sh; fi
bash scripts/activate.sh --configuration "$configuration" "${activation[@]}"
cmake --build "$build" --config "$configuration" --target lumen_checks \
  --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-4}"
ctest --test-dir "$build" -C "$configuration" --output-on-failure

for component in . edge cloud-worker desktop; do
  if [[ $component == edge || $component == cloud-worker ]]; then
    pnpm --dir "$component" install --frozen-lockfile
  fi
  pnpm --dir "$component" run typecheck
  if [[ $component == desktop ]]; then
    bash scripts/ci/test-electron.sh
  elif [[ $component == . ]] && command -v docker >/dev/null; then
    bash scripts/ci/test-control-plane.sh
  else
    pnpm --dir "$component" test
  fi
done
pnpm --dir guide-site test

if command -v docker >/dev/null; then
  docker compose -f desktop/src/compose.yaml --profile '*' config --quiet --no-interpolate
  docker compose -f server/docker-compose.yml config --quiet
  docker compose -f edge/compose.yaml config --quiet --no-interpolate
  docker compose -f e2e/rollout/compose.yml config --quiet
else
  echo 'Docker CLI unavailable. Compose validation was skipped.' >&2
fi

pnpm --dir mobile install --frozen-lockfile
pnpm --dir mobile run typecheck
pnpm --dir mobile run lint
pnpm --dir mobile test
pnpm --dir mobile run build:android
pnpm --dir mobile run test:android
if [[ $(uname -s) == Darwin ]]; then
  (cd mobile && bundle install && cd ios && bundle exec pod install)
  pnpm --dir mobile run build:ios
else
  echo 'Unsigned iOS builds run on macOS in the mobile CI gate.'
fi
