# LumenSight static operator guide

This directory contains the backend-free guide packaged with LumenSight 0.9.0.
It is part of the root repository; do not create a nested Git repository.

For guide development, run these commands from `guide-site/`.

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm run dev
```

`pnpm run dev` rebuilds and serves `dist/`, including the local vendor modules.
Restart it after editing source files to rebuild the served guide.

`pnpm test` builds the reviewed HTML, CSS, JavaScript, and image into `dist/`,
then validates content, accessibility hooks, local-only assets, private
loopback serving, and automatic fallback from an occupied port. The build uses
Node.js built-ins and makes no network request.
The generated HTTP handler leaves image data undecoded for HEAD requests and
copies decoded image bytes directly for body responses, without a persistent
binary cache. The local development and packaged servers also answer HEAD
from file metadata without reading the asset body.

Open **Application → Open operator guide** in LumenSight. The workspace serves the packaged guide on loopback and opens it in the browser. **Stop guide** closes the local server.

The 0.9 guide covers:

- a ten-gate ordered local source runbook for prerequisites, pnpm restore, the
  control-plane backend, desktop workspace, Linux edge, native editor, React Native app, device
  commissioning, per-step environment values and success criteria, health
  checks, verification, and clean shutdown;
- focused, keyboard-accessible Layout, Path, and Live State editor views that
  demonstrate one coherent 3D workflow at a time using a locally bundled
  Three.js WebGL model with orbit and zoom controls;
- Three.js world and elevation diagrams that replace every perspective-styled
  3D mockup in the guide with geometry rendered in a shared coordinate system;
- the Electron workspace, private services, Railway deployments and property setup,
  including protected controller reconnection and local pause during outages;
- private, property-local Home Assistant setup, explicit candidate
  selection, and actual-versus-desired state;
- ONVIF/RTSP fixed cameras and phone-assisted calibration;
- blind indoor occupancy, property/backyard exits, and outside-light opt-in;
- schema-v3 property boundaries, sections, portals, cameras, zones, and
  fixtures, including the managed-schema inspector and copy-preserving legacy
  import;
- deterministic empty managed-home seeds and edge-authoritative, offline-safe
  world revisions;
- local Ed25519 mobile pairing, three-point survey, encrypted resumable mapping
  and explicit approval of a reviewed candidate;
- shadow-mode review and safe activation;
- the established spatial editor, graphics, path, and scenario workflows; and
- Railway/local Compose deployment and privacy boundaries.

The guide remains static: it contains no account backend, tracking pixel, or
remote JavaScript. It never receives camera frames, credentials, or runtime
state.

LumenSight desktop installers include the private Node 24 runtime, compiled
desktop services, native tools, runtime libraries, and this prebuilt guide.
They do not include compilers, CMake, vcpkg, source trees, or development
dependencies.

The [release workflow](../docs/releases.md) produces separate stable and
nightly Electron archives and a matching phone source archive. Studio and
the phone ask once at launch to check GitHub automatically. After opt-in,
they check at launch and daily while in use. **View update** opens release
details from the main screen. Manual checks remain available. Studio
verifies and unpacks a new copy after confirmation. For private or
offline downloads verify `SHA256SUMS` and `build.json` from the same
GitHub release. The separate native editor uses an unsigned local feed.
Before installer handoff, the app rechecks its schema-versioned manifest,
takes a single-update lock, stages into the OS-standard user cache, and
verifies declared size and SHA-256. Public unattended updates require signed manifests
and signed/notarized packages.
