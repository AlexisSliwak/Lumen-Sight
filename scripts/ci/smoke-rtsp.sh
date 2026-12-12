#!/usr/bin/env bash
# A live low-frame-rate H.264 feed must beat the controller's no-frame timeout.
set -euo pipefail
image=${1:?Provide the local edge image}
relay_image=bluenviron/mediamtx@sha256:4fcf0f6f8f0dc65133c7b2751259024952a8bde27a20cf864b6c2457cae4e4fa
network="lumen-rtsp-$(openssl rand -hex 10)"
docker network create --internal "$network" >/dev/null
relay=''
cleanup() {
  if [[ -n $relay ]]; then docker rm --force "$relay" >/dev/null; fi
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
relay=$(docker run --detach --network "$network" --network-alias camera \
  --env MTX_RTSPTRANSPORTS=tcp --env MTX_HLS=no --env MTX_WEBRTC=no --env MTX_RTMP=no "$relay_image")

docker run --rm --interactive --pull never --network "$network" --entrypoint bash "$image" -euo pipefail -s <<'CHECK'
for ((attempt=0; attempt<50; attempt++)); do
  if (: >/dev/tcp/camera/8554) 2>/dev/null; then break; fi
  sleep 0.1
done
ffmpeg -nostdin -hide_banner -loglevel error -re -f lavfi -i testsrc2=size=640x640:rate=5 \
  -an -c:v libx264 -threads 1 -preset ultrafast -tune zerolatency -g 5 -t 30 \
  -progress /tmp/publisher -f rtsp -rtsp_transport tcp rtsp://camera:8554/room &
publisher=$!
trap 'kill "$publisher" 2>/dev/null || true' EXIT
for ((attempt=0; attempt<50; attempt++)); do
  if grep -q '^frame=[1-9]' /tmp/publisher 2>/dev/null; then break; fi
  kill -0 "$publisher"
  sleep 0.1
done
grep -q '^frame=[1-9]' /tmp/publisher

timeout -k 2 22 node --input-type=module <<'TEST'
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {FfmpegDecoder} from './edge/dist/services/rtsp.js';
// The moving pattern changes every frame. Even when a camera is slower
// than its configured sampling rate, no frame may become two observations.
for (const fps of [5, 10]) {
  const decoder = new FfmpegDecoder('fixture', 'rtsp://camera:8554/room', {fps});
  const start = performance.now();
  const frames = new Set();
  for await (const frame of decoder.frames(AbortSignal.timeout(8000))) {
    if (!frames.size) {
      const elapsed = Math.round(performance.now() - start);
      console.log('First complete frame in', elapsed, 'ms at a sampling limit of', fps, 'fps.');
      assert.ok(elapsed < 3000, 'The camera would be marked offline before its first frame.');
    }
    assert.equal(frame.rgb.length, 640 * 640 * 3);
    assert.equal(frame.sequence, frames.size);
    const hash = createHash('sha256').update(frame.rgb).digest('hex');
    assert.ok(!frames.has(hash), 'The sampler repeated a frame of the moving pattern.');
    frames.add(hash);
    if (frames.size === 8) break;
  }
  assert.equal(frames.size, 8);
  console.log('Eight distinct observations from a live 5 fps camera.');
}
TEST
CHECK
