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

For a guided project-wide check, run `build/lumen` (`build/lumen.exe` on
Windows) with no arguments from the repository root and choose **Run
Everything**. The dashboard runs the CTest suite, guide tests, and
`flutter test`. If Flutter is missing, it marks the run incomplete, explains
what Flutter enables, and lists the relevant package managers with an explicit
installed or not-installed status. You can choose an installed manager, set up
a missing supported manager, or open Flutter's official manual instructions.
Manager setup and Flutter installation have separate confirmations, and the
exact fixed command and source are shown before either action. The dashboard
also asks before running `flutter pub get`, which may access the network and
create generated package state.

Full-quality frames remain in the on-device spool until acknowledged. Preview
loss never stops capture, and a newer world revision replaces stale preview
chunks atomically.
