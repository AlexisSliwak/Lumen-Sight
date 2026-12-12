#!/usr/bin/env bash
# Run only in the disposable Docker build stage. The installed dependency is
# platform-independent, but each image needs exactly one native CPU binding.
set -euo pipefail
[[ $PWD == /src/edge || $PWD == /src/cloud-worker ]] || {
  echo 'This helper is for the inference image build stages only.' >&2
  exit 2
}
case "$(node -p 'process.platform + "/" + process.arch')" in
  linux/x64) arch=x64; other=arm64 ;;
  linux/arm64) arch=arm64; other=x64 ;;
  *) echo 'Unsupported inference target.' >&2; exit 2 ;;
esac
native=node_modules/onnxruntime-node/bin/napi-v3
binding="$native/linux/$arch"
test -f "$binding/onnxruntime_binding.node"
test -f dist/main.js
rm -r -- "$native/darwin" "$native/win32" "$native/linux/$other" dist/tests

# The pinned package ships a second full copy of the SONAME library. Preserve
# both filenames, but only share storage when the bytes actually match.
for library in "$binding"/libonnxruntime.so.1.*; do
  if [[ -f $library ]] && cmp -s "$library" "$binding/libonnxruntime.so.1"; then
    ln -sf -- "${library##*/}" "$binding/libonnxruntime.so.1"
    break
  fi
done
node --input-type=module -e "
  import {Tensor} from 'onnxruntime-node';
  const sample = new Tensor('float32', Float32Array.of(1), [1]);
  if (sample.data[0] !== 1) throw new Error('Inference runtime failed to load.');
"
