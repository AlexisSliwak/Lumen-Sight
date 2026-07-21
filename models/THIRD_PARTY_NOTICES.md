# Model third-party notices

LumenSight does not redistribute third-party model weights in this repository or
its default images. Operators install a reviewed artifact explicitly, and every
edge or inference worker verifies the recorded SHA-256 before loading it.

## RTMO-s Body7 640×640

- Upstream: OpenMMLab MMPose v1.3.0, RTMO project.
- Artifact: `rtmo-s_8xb32-600e_body7-640x640-dac2bf74_20231211.zip`.
- Archive SHA-256:
  `3da7ad88b209f9da8be87ba5c325610639af04de3b5c8a96649b98cd9e2848a2`.
- Extracted `end2end.onnx` SHA-256:
  `d0703d40d19f3921da51ae725402d5fdae4d2478c7442072d3101bd396f370d8`.
- MMPose code and published project materials are provided under Apache License
  2.0, Copyright 2018–2020 OpenMMLab.
- The Body7 checkpoint was trained using AI Challenger, COCO, CrowdPose, Halpe,
  MPII, PoseTrack18, and sub-JHMDB. Those datasets retain their respective terms.
  This project does not redistribute the training datasets. Deployers remain
  responsible for confirming that their intended use complies with applicable
  dataset and local privacy requirements.
- No facial identity embedding or recognition is performed. Pose tracks are
  transient and anonymous.

Upstream model page:
<https://mmpose.readthedocs.io/en/dev-1.x/model_zoo_papers/algorithms.html#rtmo>

Apache License 2.0:
<https://github.com/open-mmlab/mmpose/blob/dev-1.x/LICENSE>

## Depth Anything V2 Small ONNX

- Upstream model: Depth Anything V2 Small, 24.8M parameters, by Lihe Yang,
  Bingyi Kang, Zilong Huang, Zhen Zhao, Xiaogang Xu, Jiashi Feng, and
  Hengshuang Zhao.
- ONNX exporter/release: `fabio-sim/Depth-Anything-ONNX` v2.0.0.
- Artifact: `depth_anything_v2_vits.onnx`, static
  `1x3x518x518 -> 1x518x518` signature.
- Artifact byte size: `99,373,606`.
- Artifact SHA-256:
  `d2b11a11c1d4a12b47608fa65a17ee9a4c605b55ee1730c8e3b526304f2562be`.
- Depth Anything V2 Small weights and upstream project are Apache License 2.0.
  The Base, Large, and Giant variants use different, non-commercial terms and
  are not selected by LumenSight.
- The ONNX implementation/exporter is Apache License 2.0. LumenSight does not
  redistribute the artifact and never downloads it implicitly.
- This is a relative-depth model. Its output is not represented as metric depth
  unless the edge independently recovers a quality-gated scale from real
  multi-view phone poses.

Upstream model and license:
<https://github.com/DepthAnything/Depth-Anything-V2>

Reviewed ONNX release:
<https://github.com/fabio-sim/Depth-Anything-ONNX/releases/tag/v2.0.0>
