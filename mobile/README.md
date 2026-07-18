# Light Engine Capture

This directory contains the thin Flutter UI and the stable C ABI used by the
shared C++ capture core. The app is intentionally useful before a camera or
worker exists: its preview, network state, capture guidance, and resumable spool
can all be driven by the simulator.

The current Flutter screen does not acquire camera pixels or invoke an ML
person detector. Those remain production platform-adapter work; simulated
people in the editor do not imply that a mobile image-to-person path exists.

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

On Windows, Chocolatey runs through the standard administrator-permission
prompt when the current console is not elevated, and its download progress is
left visible. Lumen accepts only a protected, machine-scoped Chocolatey
executable for elevation rather than trusting the first same-named program on
`PATH`. A failure returns to the dashboard with the access, lock, package, or
network reason, exit code, and Chocolatey log location rather than only a
generic failed status.

After installing Flutter or its package manager on Windows, Lumen reloads the
machine and user `PATH`, preserves the paths already available to its process,
and rescans known manager locations. It then continues the pending mobile check
in the same console session. An external parent terminal keeps its old process
environment until that shell refreshes it, but there is no need to restart
Codex.

After confirming **Prepare mobile packages**, the dashboard immediately
switches to a live `flutter pub get` activity card. It shows an animated
heartbeat, elapsed time, overall check position, the latest useful Flutter
output, and `Ctrl+C` cancellation guidance. A successful preparation flows
directly into a separately labeled Flutter test state. Launch failures,
nonzero exits, cancellations, and missing output each produce a distinct
plain-language result with a suggested next action.

Full-quality frames remain in the on-device spool until acknowledged. Preview
loss never stops capture, and a newer world revision replaces stale preview
chunks atomically.
