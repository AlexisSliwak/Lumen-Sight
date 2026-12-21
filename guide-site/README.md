# LumenSight static operator guide

This directory contains the backend-free guide packaged with LumenSight 0.9.0.
Keep it in the root repository.

From the repository root, use Node.js 24+ and pnpm 11.5.1.

```bash
cd guide-site
pnpm install --frozen-lockfile
pnpm test
pnpm run dev
```

Both commands build `dist/` from local files. Restart `pnpm run dev` after edits.
Tests cover setup routes, separate lifecycle commands, accessibility hooks,
bundled assets, worker responses, and loopback port fallback. The build needs
no network access. Manrope ships under the SIL Open Font License in
[public/manrope-LICENSE.txt](public/manrope-LICENSE.txt).

Operators do not run these pnpm commands. The installed CLI action **Guide**
serves the packaged `dist/` directory on `127.0.0.1`, opens the browser, and
returns to the dashboard. The dashboard shows the active loopback address;
**Stop Guide** ends the owned process. CLI shutdown stops only children it
owns.

Use **Start setup** for a hardware-free test, a local desktop, a standalone
editor, or a full property. Check off steps as you go. Progress stays in the
current browser for each route and origin. A new port or device starts fresh.
Use `/` or **Ctrl/Command + K** to find a chapter, step, or command. Share the
address of a step to open it directly. The guide also covers

- a ten-step full-property runbook for prerequisites, pnpm restore, the
  control-plane backend, CLI, Linux edge, native editor, Flutter app, device
  commissioning, per-step environment values and success criteria, health
  checks, verification, and clean shutdown;
- focused, keyboard-accessible Layout, Path, and Live State editor views that
  demonstrate one coherent 3D workflow at a time using a locally bundled
  Three.js WebGL model with orbit and zoom controls;
- a sample home illustration with links to related topics, plus optional
  Three.js geometry and elevation diagrams loaded on demand;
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
