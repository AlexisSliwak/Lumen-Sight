# Light Engine static guide

This directory is a self-contained, backend-free walkthrough for the Light
Engine spatial twin. It is part of the root Git repository.

```powershell
npm test
npm run dev
```

The packaged guide is part of Lumen 0.8.0. Operators install the matching x64
or ARM64 MSI, PKG, DEB, or RPM and then run `lumen`; they do not run this
directory's npm scripts. The installed payload includes the private Node 24
runtime, compiled Commander/Ink CLI, native tools, runtime libraries, and the
prebuilt `dist/` guide. It does not include compilers, CMake, vcpkg, source
trees, or development dependencies.

**Guide** serves the packaged files only on `127.0.0.1`, opens the default
browser, and returns to the dashboard. While it runs, a persistent green
indicator at the top shows its loopback address. Choosing **Guide** again
reopens it; the conditional **Stop Guide** action stops the owned session. An
occupied preferred port is replaced automatically, and CLI shutdown stops only
child processes Lumen owns.

The dashboard checks its app-managed local release feed immediately and every
60 seconds. A current installation shows a disabled grey **Update** action with
`Already at the latest version · v0.8.0`. A compatible newer stable release
adds a banner and enables `Update to vX.Y.Z`. The emulator reads:

- `%ProgramData%\LumenSight\UpdateFeed` on Windows;
- `/Library/Application Support/LumenSight/UpdateFeed` on macOS;
- `/var/lib/lumensight/update-feed` on Linux.

Before installer handoff, Lumen rechecks the schema-versioned manifest, takes a
single-update lock, stages into the OS-standard per-user cache, and verifies
the declared byte size and SHA-256. Wrong-platform, wrong-architecture, older,
missing, malformed, symlinked, path-traversing, or corrupt artifacts are never
installed. MSI, PKG, DEB, and RPM handoffs retain their native confirmation,
privilege, and error surfaces. The current local packages are intentionally
unsigned; a future public feed must require a signed manifest and
signed/notarized packages.

The dashboard uses a restrained warm accent, persistent `>` focus marker, and
stable layout. `NO_COLOR` keeps navigation legible without color. Non-TTY
invocation prints a plain status summary rather than attempting an interactive
Ink interface.

`npm run build` copies the reviewed static sources into `dist/`. The build uses
only Node.js built-ins and makes no network requests. The `.openai` project
identity is retained for provenance, but this guide is intentionally delivered
and tested locally. The build also includes the guide's Light Engine social
preview card for rich link unfurls and a deterministic Sites worker that serves
the same reviewed HTML, CSS, JavaScript, and image without adding a backend.

The v0.8 walkthrough covers the production application dashboard and update
emulator, the interactive mobile-capture guide, traditional
editor menu, a versioned Blender-inspired dock workspace and Object Explorer,
opaque filled geometry, eight editor tools including Knife and PATH, six
primitive shapes, multi-part people with programmable position and gaze routes,
the deterministic bottom timeline, direct zone sight lines, stable widescreen
projection, partial zone-volume sampling, constrained snap movement, and
Graphics Options. The same SDL3/Dear ImGui graphical editor runs on Windows,
Linux, and macOS. It prefers Vulkan 1.1 through volk and VMA, uses MoltenVK over
Metal on macOS, uploads camera-relative batches only when they change, and
retains a bounded portable SDL/software renderer when Vulkan cannot present.

Graphics Options includes Auto/Vulkan/Portable backend selection, explicit GPU,
presentation and frame caps, one to three frames in flight, render scale, MSAA,
UI scale, Performance/Balanced/Quality presets, Apply/Revert, and live
telemetry. Preferences are per-user rather than project data. Developers can
inspect negotiation with `lumen_editor_native --graphics-info` or validate
three frames with
`lumen_editor_native --smoke-test --renderer=portable|vulkan`; the Vulkan path
also rejects an opaque ImGui layer covering the viewport. The graphical
dependencies are installed from the root `vcpkg.json`; reviewed Vulkan 1.1
SPIR-V is embedded instead of requiring builders to compile glslang. macOS GPU
rendering also needs an installed MoltenVK runtime. The portable SDL/ImGui
editor can be built without the manifest's default Vulkan feature.

The capture/reconstruction section distinguishes the implemented simulator from
the production adapter contract. The built-in inference fixture does not read
camera pixels, no person/pose model is installed, and no image-to-light bridge
is presented as complete. The mobile section mirrors the current Flutter screen:
operators can try capture and offline state changes, then follow the documented
launch, pairing-state, walkthrough, and finish-pass workflow. It explicitly
labels camera pixels, production credentials, platform AR bindings, and person
detection as future adapter work.
