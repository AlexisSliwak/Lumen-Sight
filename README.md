# Light Engine

Light Engine is a local-first continuous spatial twin and deterministic
visibility simulator for self-hosted lighting. Lumen 0.8.0 combines a
Commander/Ink operator CLI with packaged C++ native tools. Modeling,
reconstruction, simulation, visibility, and home visualization stay on the
operator's machine; there is no hosted service or required background daemon.

The repository provides a hardware-free vertical slice:

- sparse 5 cm voxels with 2.5 and 1.25 cm localized precision;
- signed 64-bit chunk coordinates and camera-relative rendering;
- zero-thickness polygonal surfaces for thin dividers;
- immutable world snapshots, transactional edits, undo/redo, and project saves;
- dynamic components, deterministic people paths, gaze, posture, and timeline;
- input filtering before camera fusion, mirror filtering, and hysteresis;
- quality-gated reconstruction and synthetic RGB/depth simulation;
- an SDL3/Dear ImGui graphical editor with Vulkan and portable renderers;
- mobile capture guidance, offline spool, and preview revision recovery;
- transport-neutral C++ interfaces and Protobuf wire contracts;
- mock light output and a local mock Home Assistant adapter; and
- the prebuilt static operator guide in `guide-site/`.

External camera, ML, and physical-light integrations remain adapters. The
portable deterministic core does not read wall time, open network connections,
or use device APIs.

## Install and run Lumen

Lumen is distributed as a system package with a private Node 24 LTS runtime, the
compiled TypeScript CLI, native executables and runtime libraries, the prebuilt
guide, models/resources, and examples. Operators do not need Node, npm, CMake,
vcpkg, Git, or a compiler.

Choose the package that matches the host:

| Platform | x64 and ARM64 package | Installed application |
| --- | --- | --- |
| Windows | MSI | `C:\Program Files\LumenSight\Lumen` plus a system `lumen` launcher |
| macOS | PKG | `/Applications/LumenSight Editor.app`, shared runtime under `/Library/Application Support/LumenSight/Lumen`, and `/usr/local/bin/lumen` |
| Linux | DEB or RPM | `/opt/lumensight` and `/usr/bin/lumen` |

The current repository does not host public releases. Its installers and update
manifest are generated under `outputs/` and published into an app-managed local
directory to emulate the future release service. These local-emulation packages
are intentionally unsigned; use them only on machines where you control the
feed. A public update source must require a signed manifest and signed or
notarized platform packages.

After installing:

```text
lumen
```

The compact dashboard uses arrow keys and Enter and keeps a stable,
screen-reader-friendly layout:

1. **Open Home Model** launches the packaged native editor.
2. **Guide** starts or reopens the packaged walkthrough on `127.0.0.1`.
3. **Stop Guide** appears while the guide is running and stops its local site.
4. **Diagnostics** checks the installed payload and local update source.
5. **Update** is enabled only for a compatible newer release.
6. **Exit** stops owned children and restores the terminal.

While the site is active, a persistent green `● Guide running · <address>`
indicator appears at the top of the dashboard. Windows development and packaged
builds place the editor's matching runtime DLLs beside the executable, so editor
startup does not depend on an unrelated DLL found through `PATH`.

`NO_COLOR` disables styling without removing focus markers. In a non-interactive
terminal, `lumen` prints one plain status summary and command guidance.

### Commands

```text
lumen status [--json]
lumen doctor [--json]
lumen update [--yes]
lumen editor
lumen guide [--no-open]
lumen --help
lumen --version
```

The old `--status`, `--doctor`, `--build`, and `--verify` forms are removed.
The installed application never invokes a source build, test compilation,
dependency restore, or package-manager setup. Successful/current/no-update
commands exit `0`, operational failures exit `1`, and invalid usage exits `2`.

## Local update emulator

The dashboard checks immediately and every 60 seconds. Checks never overlap,
polling pauses during staging/installation, and unchanged state does not repaint
the terminal. A current installation shows a disabled grey **Update** action
with:

```text
Already at the latest version · v0.8.0
```

A compatible newer stable version adds a banner and enables
`Update to vX.Y.Z`. An absent or invalid feed is reported as
`Update status unavailable`; it is never described as current.

The fixed emulator feed directories are:

- Windows: `%ProgramData%\LumenSight\UpdateFeed`
- macOS: `/Library/Application Support/LumenSight/UpdateFeed`
- Linux: `/var/lib/lumensight/update-feed`

`manifest.json` is schema-versioned and lists SemVer releases plus each
artifact's platform, architecture, kind, relative path, byte size, and SHA-256.
Lumen selects only the highest newer stable release for the current OS and CPU.
It rejects malformed or oversized metadata, traversal outside the feed,
symlinks, missing files, and size/hash mismatches.

On update, Lumen rechecks the manifest, obtains a single-update lock, copies the
artifact into the OS-standard per-user cache, verifies it again, and asks for
confirmation unless `--yes` was supplied. It then stops its guide, restores the
terminal, and hands off with argument arrays:

- Windows: `msiexec /i … /passive /norestart`
- macOS: open the PKG in Installer
- Linux: invoke the matching DEB or RPM package manager with visible privilege
  prompts

Lumen exits after successful handoff. It does not replace or relaunch itself in
process, and rollback remains the platform package manager's responsibility.
Developers can assemble and atomically publish the emulated feed with:

```text
npm run publish:local-feed
```

`LUMEN_UPDATE_SOURCE` is a test/development override only.

## Graphical editor

The editor opens an editable home with floor, ceiling, walls, a hinged door,
camera, detected person, light zone, and fixed-step timeline. It supports
Add/Erase/Component/Zone/Select/Knife/Path tools; vertex-derived component
selection where edges require both endpoints and faces require every boundary
vertex; move/rotate/scale gizmos; constrained vertex snapping; primitive
boxes, walls, slabs, spheres, cylinders, and cones; nested collections; and
checksummed `*.lumenworld` layout folders. Its versioned default workspace uses
a Blender-inspired central 3D viewport, a split Object Explorer/Inspector
column, and a bottom Timeline. Light zones use explicit `LIGHT ON`/`LIGHT OFF`
labels, warm active-volume fills, and bright active outlines. Selected person
paths show exact keyframe markers plus fixed-time density marks: closely spaced,
warmer marks identify slower motion. Graphics Options stays out of the
workspace until requested, and View > Reset Workspace restores the default
arrangement.

Vulkan 1.1 is preferred through SDL3, volk, VMA, and Dear ImGui. The portable
SDL/software renderer remains available when Vulkan cannot present. The
renderer uses camera-relative floats, depth-tested batches, bounded frames in
flight, retained batch capacity, GPU frustum clipping, bounded portable
rasterization, and configurable render scale/MSAA. Opaque geometry, sorted
translucent references, and depth-tested lines use explicit depth policies.
Graphics preferences are per-user and never mutate a project.

Advanced developer diagnostics:

```text
lumen_editor_native --graphics-info
lumen_editor_native --smoke-test --renderer=portable|vulkan
```

The Vulkan smoke path also samples the generated ImGui geometry and fails when
an opaque UI layer covers the 3D viewport, guarding the compositor ordering
that presentation-only checks cannot observe.

The command-line editor remains a deterministic low-level voxel and transaction
shell. Its `step` command advances virtual time and never reads a wall clock.

## Deterministic behavior

`lumen_core` preserves these product invariants:

- observations are filtered before camera fusion;
- mirror ghosts never participate in confidence election;
- ties resolve deterministically;
- mirrors allow at most one bounce and never recursively reflect;
- carving is frame-local and affects only `dynamic=true` obstacles;
- one clear camera path is enough for logical-union visibility; and
- visibility at an off deadline cancels the off transition.

Scenario files in `scenarios/` are executable product requirements. Scenario 11
also fixes the adapter boundary: update polling, local feed I/O, filesystem
staging, installer handoff, guide/editor process ownership, terminal access, and
wall-clock use stay outside deterministic core state.

## Build from source

Source builds are for contributors, not operators. The helpers may download
developer dependencies and run CMake, vcpkg, npm, and tests:

```powershell
# Windows
./scripts/activate.ps1

# macOS or Linux
bash ./scripts/activate.sh
```

Activation prepares the managed native build and root Commander/Ink package,
then launches the development CLI with paths to those source-tree payloads.
It does not represent installed application behavior. `bootstrap.ps1` and
`run-demo.ps1` are compatibility helpers for this developer workflow.

Before handing off a core change:

```powershell
./scripts/verify.ps1
```

Verification builds and runs native/CTest scenario coverage, typechecks/tests/
builds the CLI, and runs `npm test` in `guide-site/`. The installed CLI has no
command that invokes this script.

## Architecture and repository

| Target or directory | Responsibility |
| --- | --- |
| `lumen_core` | deterministic filtering, fusion, visibility, mirrors, hysteresis |
| `lumen_world` | sparse precision, surfaces, entities, queries, persistence |
| `lumen_protocol` | versioned packet types and serialization |
| `lumen_reconstruction` | evidence policy, clutter filtering, synthetic RGB-D |
| `lumen_adapters` | frame sources, output mocks, pairing, mobile spool |
| `lumen_editor_model` | tools, camera/FOV, timeline, transactional editing |
| `lumen_editor_graphics` | graphics preferences and capability normalization |
| `lumen_editor_app` | platform-neutral editor controller and batching |
| `lumen_sim_support` | scenario parsing, virtual time, assertions, traces |
| `cli/` | Commander commands, Ink dashboard, updates, installers, processes |
| `guide-site/` | backend-free packaged operator walkthrough |
| `mobile/` | Flutter capture UI |
| `packaging/` | platform launcher/package inputs |

The version in the root `package.json` is authoritative. Native build metadata,
editor titles, guide metadata, packaging, and release manifests must match it.
Generated release artifacts stay under `outputs/releases/<version>/` and
`outputs/update-feed/`; only small fake feeds belong in test fixtures.

See [docs/architecture.md](docs/architecture.md) for component and update-flow
details and [CHANGELOG.md](CHANGELOG.md) for version history.

## Honest boundary

The repository implements deterministic modeling, simulated reconstruction,
editor workflows, mobile capture contracts, and mock outputs. It does not ship
a production person detector, depth model, cryptographic pairing authority, or
physical Home Assistant/Matter/Zigbee control. Those integrations must remain
adapters and preserve the deterministic contracts above.
