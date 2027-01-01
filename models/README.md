# Model registry

LumenSight never stores third-party model weights in Git and never downloads
them implicitly. Operators install reviewed artifacts, and the edge and cloud
worker verify the recorded SHA-256 before starting.

## Fixed-camera pose model

LumenSight 0.9.1 uses the pinned official MMPose RTMO-s Body7 640x640 ONNX SDK
artifact for anonymous multi-person pose:

| Value | Expected |
| --- | --- |
| Model ID | `rtmo-s-body7-640` |
| Installed filename | `rtmo-s-body7-640.onnx` |
| Upstream archive SHA-256 | `3da7ad88b209f9da8be87ba5c325610639af04de3b5c8a96649b98cd9e2848a2` |
| Extracted `end2end.onnx` SHA-256 | `d0703d40d19f3921da51ae725402d5fdae4d2478c7442072d3101bd396f370d8` |

The upstream URL is recorded in `manifest.json`. Rename the verified extracted
file to the installed filename and mount it read-only at the path configured by
`LUMEN_RTMO_MODEL_PATH`.

The edge decodes low-resolution fixed-camera streams and runs this artifact
through ONNX Runtime. Both the edge and the cloud worker select the fastest
available platform execution provider in `manifest.json` order
(`directml`/`dml`, `cuda`, `coreml`, `cpu`, overridable via
`LUMEN_ONNX_EXECUTION_PROVIDERS`), warm up GPU sessions before serving frames,
and fall back automatically to CPU when hardware providers are absent or fail
repeatedly. The default Linux container builds stage CPU bindings and skip the
optional CUDA download.
Calibration converts validated floor-contact keypoints to
world observations before they enter the deterministic filter/fusion engine.
There is no facial identity model or recognition.

The adapter follows the reviewed SDK pipeline exactly: FFmpeg RGB24 is
converted to planar BGR floats in the original 0–255 range (`mean=0`, `std=1`,
`to_rgb=false`), and detections below the recorded 0.05 score threshold are
discarded before calibration. Release CI downloads the pinned archive
explicitly, verifies both hashes, and checks the output against the
repository-owned fictional-person golden in `edge/tests/fixtures/`.

Bounding boxes and keypoints are in input-image pixels. Both decoders preserve
fractional coordinates, including values between zero and one; those values are
not normalized fractions of the image dimensions.

The optional cloud worker loads the same hash-pinned artifact. It is used only
after per-camera Owner consent and receives application-encrypted frames that
are decrypted in worker memory and never stored.

Read `THIRD_PARTY_NOTICES.md` before deployment. The model code/artifact and
the datasets used to train the published checkpoint have separate provenance
and terms.

## Mapping depth

The deterministic synthetic depth entry is a test fixture and requires no
weight.

Depth Anything V2 **Small** is the only listed monocular-depth fallback for
RGB-only guided mapping. The reviewed, optional artifact is pinned exactly:

| Value | Expected |
| --- | --- |
| Model ID | `depth-anything-v2-small` |
| Upstream release | `fabio-sim/Depth-Anything-ONNX` v2.0.0 |
| Installed filename | `depth_anything_v2_vits.onnx` |
| Byte size | `99,373,606` |
| SHA-256 | `d2b11a11c1d4a12b47608fa65a17ee9a4c605b55ee1730c8e3b526304f2562be` |
| Static signature | `1x3x518x518 -> 1x518x518` |

The edge never downloads this file. It is enabled only when
`LUMEN_DEPTH_ANYTHING_MODEL_PATH` points to the operator-installed artifact;
startup rejects any size or hash mismatch. Its output is relative inverse
depth, not meters. The mapping adapter requires real phone pose/intrinsics,
adequate translation, textured overlapping views, bidirectional photometric
consistency, and a well-separated deterministic metric-scale solution before
writing a `float32_meters` depth frame. Failed gates remain pending and never
feed raw relative values into TSDF fusion.

Do not substitute the larger non-commercial variants.

The Mask2Former entry is also an optional placeholder. It is not enabled until
an operator reviews the exact export/license and records its hash. SegFormer
weights are intentionally excluded because their official release is
non-commercial.

## Adding or changing an artifact

Before enabling a different model:

1. review code, weight, training-data, and intended-use terms;
2. export or obtain the exact artifact;
3. calculate SHA-256;
4. record its upstream URL, license, filename, and exact hash in
   `manifest.json`;
5. update `THIRD_PARTY_NOTICES.md`;
6. add licensed golden fixtures and bounded output-decoding tests; and
7. verify both edge and worker refuse a mismatched artifact.

Model output must be bounded and converted into validated world-space
observations before core filtering. Changing a model must not bypass the
filter-before-fusion invariant or add ONNX Runtime to the portable core.
