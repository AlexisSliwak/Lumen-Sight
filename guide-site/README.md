# LumenSight static operator guide

This directory contains the backend-free guide packaged with LumenSight 0.9.0.
It is part of the root repository; do not create a nested Git repository.

For guide development:

```powershell
pnpm test
pnpm run dev
```

`pnpm test` builds the reviewed HTML, CSS, JavaScript, and image into `dist/`,
then validates content, accessibility hooks, local-only assets, private
loopback serving, and automatic fallback from an occupied port. The build uses
Node.js built-ins and makes no network request.

Operators do not run these pnpm commands. The installed CLI action **Guide**
serves the packaged `dist/` directory on `127.0.0.1`, opens the browser, and
returns to the dashboard. The dashboard shows the active loopback address;
**Stop Guide** ends the owned process. CLI shutdown stops only children it
owns.

The 0.9 guide covers:

- a ten-gate ordered local source runbook for prerequisites, pnpm restore, the
  control-plane backend, CLI, Linux edge, native editor, Flutter app, device
  commissioning, per-step environment values and success criteria, health
  checks, verification, and clean shutdown;
- focused, keyboard-accessible Layout, Path, and Live State editor views that
  demonstrate one coherent 3D workflow at a time using a locally bundled
  Three.js WebGL model with orbit and zoom controls;
- Three.js world and elevation diagrams that replace every perspective-styled
  3D mockup in the guide with geometry rendered in a shared coordinate system;
- multi-home account, CLI, edge, mobile, and editor operation;
- stdin-only, property-local Home Assistant setup, explicit candidate
  selection, and actual-versus-desired state;
- ONVIF/RTSP fixed cameras and phone-assisted calibration;
- blind indoor occupancy, property/backyard exits, and outside-light opt-in;
- schema-v3 property boundaries, sections, portals, cameras, zones, and
  fixtures, including the managed-schema inspector and copy-preserving legacy
  import;
- deterministic empty managed-home seeds and edge-authoritative, offline-safe
  world revisions;
- local Ed25519 mobile pairing and encrypted resumable mapping;
- shadow-mode review and safe activation;
- the established spatial editor, graphics, path, and scenario workflows; and
- Railway/local Compose deployment and privacy boundaries.

The guide remains static: it contains no account backend, tracking pixel, or
remote JavaScript. It never receives camera frames, credentials, or runtime
state.

LumenSight desktop installers include the private Node 24 runtime, compiled
Commander/Ink CLI, native tools, runtime libraries, and this prebuilt guide.
They do not include compilers, CMake, vcpkg, source trees, or development
dependencies.

The repository's desktop update feed is still a local unsigned emulator.
Before installer handoff, the CLI rechecks its schema-versioned manifest,
takes a single-update lock, stages into the OS-standard user cache, and
verifies declared size and SHA-256. Public updates require signed manifests
and signed/notarized packages.
