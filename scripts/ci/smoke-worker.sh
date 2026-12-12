#!/usr/bin/env bash
# Run the real ONNX process as PID 1, with no access to cameras or services.
set -euo pipefail
image=${1:?Provide the local worker image}
model=${2:?Provide the pinned RTMO model path}
test -s "$model"
model=$(realpath -- "$model")
LUMEN_WORKER_X25519_PRIVATE_KEY=$(openssl genpkey -algorithm X25519)
LUMEN_INFERENCE_WORKER_SECRET=$(openssl rand -hex 32)
export LUMEN_WORKER_X25519_PRIVATE_KEY LUMEN_INFERENCE_WORKER_SECRET

worker=$(docker create --pull never --network none --read-only \
  --mount "type=bind,src=$model,dst=/opt/lumensight/models/rtmo-s-body7-640.onnx,readonly" \
  --env LUMEN_WORKER_X25519_PRIVATE_KEY --env LUMEN_INFERENCE_WORKER_SECRET \
  --env LUMEN_CONTROL_PLANE_AUTHORIZE_URL=https://127.0.0.1/authorize "$image")
trap 'docker rm --force "$worker" >/dev/null' EXIT
unset LUMEN_WORKER_X25519_PRIVATE_KEY LUMEN_INFERENCE_WORKER_SECRET

for signal in SIGTERM SIGINT; do
  docker start "$worker" >/dev/null
  for ((attempt=0; attempt<120; attempt++)); do
    state=$(docker inspect --format '{{.State.Status}}/{{.State.Health.Status}}' "$worker")
    [[ $state == running/starting ]] || break
    sleep 1
  done
  if [[ $state != running/healthy ]]; then
    echo "Worker did not become healthy ($state)." >&2
    exit 1
  fi
  docker stop --signal "$signal" --timeout 10 "$worker" >/dev/null
  result=$(docker inspect --format '{{.State.Status}}/{{.State.ExitCode}}' "$worker")
  if [[ $result != exited/0 ]]; then
    echo "Worker failed to shut down cleanly on $signal ($result)." >&2
    exit 1
  fi
  echo "Worker became healthy and shut down cleanly on $signal."
done
