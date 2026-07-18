# Changelog

## 0.2.5

- Replaced depth-only grid clipping with deterministic clipping against all six
  camera-frustum planes before integer screen projection.
- Anchored camera-following grid windows to overlapping 16 m world chunks so
  movement no longer recreates line segments every meter.
- Added boundary tolerances and full-frustum line/polygon regression tests.

## 0.2.4

- Corrected vertical middle-mouse camera rotation to follow the drag direction.
- Replaced timer-driven movement with a fixed 120 Hz input simulation and
  compositor-synchronized presentation.
- Stabilized camera-following grid endpoints on world coordinates to remove
  sliding and line churn while moving.
- Added near/far polygon clipping and a translucent contact treatment for
  surfaces intersecting the camera.

## 0.2.3

- Replaced discrete Windows key-repeat movement with a 60 Hz held-key input
  loop supporting simultaneous, normalized camera-relative movement.
- Added camera-near/far clipping for grid segments so crossing lines are
  clipped instead of disappearing wholesale.
- Added camera-following XY, XZ, and YZ grid planes with colored world axes.

## 0.2.2

- Replaced the fixed isometric demo projection with a camera-relative
  perspective viewport, so camera movement and FOV edits visibly affect the
  scene.
- Added middle-mouse view rotation, active-tool cursor previews, highlighted
  tool selection, viewport picking, voxel/material editing, component and zone
  placement, and interactive door toggling.
- Added camera-basis and camera-relative movement regression coverage.

## 0.2.1

- Statically link the GCC, C++, and threading runtimes in MinGW executables by
  default. This prevents Git for Windows or another MinGW installation from
  supplying incompatible runtime DLLs at process startup.
- Added verification that MinGW test executables have no dynamic MinGW runtime
  dependency.

## 0.2.0

- Added continuous sparse world coordinates with 5/2.5/1.25 cm precision.
- Added zero-thickness polygonal surfaces and parameterized spatial entities.
- Added immutable world snapshots, transactions, undo/redo, atomic project
  persistence, schema metadata, and checksums.
- Added versioned protocol types and a Protobuf reconstruction service contract.
- Added reconstruction patch evidence policy, clutter filtering, synthetic
  RGB/depth rendering, and a simulated worker.
- Added native Windows and portable creative editor applications.
- Added mobile capture guidance, resumable spool, revisioned preview cache,
  Flutter UI, native C ABI, and mobile CI.
- Added idempotent/shadow output mocks and a local mock Home Assistant server.
- Extended scenario events with reconstruction patches and undo.
- Added continuous-space and patch-policy executable scenarios.
- Replaced the guide server scaffold with a backend-free static walkthrough.
- Added cross-platform CI, sanitizer CI, Git hygiene, and one-command
  verification.
