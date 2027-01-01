#!/usr/bin/env bash
# Complete source gate. The installed desktop never invokes the build system.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
configuration=${LUMEN_CONFIGURATION:-Debug}
# Package tests perform their own clean builds. Do not compile them in activation too.
activation=(--native-only)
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
case "$(uname -s)" in
  Linux|Darwin) bash scripts/ci/test-activation.sh ;;
esac
if [[ $(uname -s) == Linux ]]; then bash scripts/ci/test-releases.sh; fi
bash scripts/activate.sh --configuration "$configuration" "${activation[@]}"
pnpm install --frozen-lockfile
cmake --build "$build" --config "$configuration" --target lumen_checks \
  --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-4}"
ctest --test-dir "$build" -C "$configuration" --output-on-failure
if [[ $(uname -s) == Linux ]]; then bash scripts/ci/test-editor-writer.sh "$build"; fi

# Studio smoke uses the generated guide and the services built by root tests.
pnpm --dir guide-site install --frozen-lockfile
pnpm --dir guide-site test
LUMEN_NATIVE_ROOT="$PWD/$build" LUMEN_CONFIGURATION="$configuration" pnpm --dir guide-site run test:scenarios
for component in . edge cloud-worker desktop; do
  if [[ $component != . ]]; then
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

if command -v docker >/dev/null; then
  bash scripts/ci/check-compose.sh
else
  echo 'Docker CLI unavailable. Compose validation was skipped.' >&2
fi

pnpm --dir mobile install --frozen-lockfile
pnpm --dir mobile run typecheck
pnpm --dir mobile run lint
pnpm --dir mobile test
pnpm --dir mobile run test:account
pnpm --dir mobile run build:android
pnpm --dir mobile run test:android
if [[ $(uname -s) == Darwin ]]; then
  (cd mobile && bundle install && cd ios && bundle exec pod install)
  pnpm --dir mobile run build:ios
else
  echo 'Unsigned iOS builds run on macOS in the mobile CI gate.'
fi
