# Light Engine Capture

This directory contains the thin Flutter UI and the stable C ABI used by the
shared C++ capture core. The app is intentionally useful before a camera or
worker exists: its preview, network state, capture guidance, and resumable spool
can all be driven by the simulator.

The production platform shells should bind:

- Android CameraX, ARCore depth/poses, and the native C++ library;
- iOS AVFoundation, ARKit depth/poses, and the native C++ library;
- the `ReconstructionWorker` service in `protocol/lumen.proto`;
- progressive `PreviewChunk` data to a bgfx-backed texture.

Run with a Flutter SDK:

```text
flutter pub get
flutter test
flutter run
```

Full-quality frames remain in the on-device spool until acknowledged. Preview
loss never stops capture, and a newer world revision replaces stale preview
chunks atomically.
