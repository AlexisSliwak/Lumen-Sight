# Light Engine

Light Engine is a C++20 continuous spatial twin and deterministic simulator for
visibility-driven lighting. It can model, edit, reconstruct, and test a building
without assigning geometry to numbered floors and without requiring a camera,
GPU model, mobile device, light, or Home Assistant instance.

The repository currently delivers a complete hardware-free vertical slice:

- sparse 5 cm voxels with 2.5 and 1.25 cm localized precision;
- signed 64-bit chunk coordinates and camera-relative render coordinates;
- zero-thickness polygonal surfaces for large thin dividers;
- immutable world snapshots, transactional edits, undo/redo, and project saves;
- doors and other parameterized dynamic entities;
- programmable person paths with deterministic timeline playback;
- deterministic gaze, posture, camera fusion, mirror filtering, and hysteresis;
- quality-gated reconstruction patches and small-clutter suppression;
- synthetic RGB/depth rendering and a simulated reconstruction worker;
- a cross-platform SDL3/ImGui graphical editor and a command-line editor;
- mobile capture guidance, offline spool, preview revision recovery, and Flutter UI;
- Protobuf wire contracts plus transport-neutral C++ interfaces;
- idempotent mock light output and a local mock Home Assistant server;
- a static visual walkthrough in `guide-site/`.

External ML SDKs remain optional adapters. The deterministic libraries and
command-line tools still build without a graphics runtime; the graphical editor
uses the dependencies declared in `vcpkg.json`.

MinGW executables statically link `libgcc`, `libstdc++`, and `winpthread` by
default. This is intentional: Git for Windows ships a different MinGW runtime
that may otherwise be selected from `PATH` and fail before a test reaches
`main()`. Set
`-DLUMEN_STATIC_MINGW_RUNTIME=OFF` only when packaging matching runtime DLLs
beside every executable.

### Managed graphical build

The graphical editor is available on Windows, Linux, and macOS without a
manual vcpkg installation or CMake toolchain configuration. Activation checks
the foundational tools, offers one guided package-manager setup when something
is missing, and owns a pinned vcpkg checkout under ignored `build/deps/`.
It installs SDL3, Dear ImGui, Vulkan headers/loader support, volk, and Vulkan
Memory Allocator from `vcpkg.json`, then builds the project CLI once as part of
the complete managed build. The four reviewed Vulkan shaders ship as embedded
SPIR-V, so a multi-minute shader compiler toolchain is not rebuilt on every
clean workstation.

Network downloads, administrator access, and machine-level package changes
always require informed consent. Ordinary compilation does not: CMake checks
its dependency graph and compiles only missing or stale work. Existing manual
build trees and global vcpkg installations are never changed.

Dependency archives are restored from vcpkg's standard machine cache and the
repository cache before anything is compiled. An existing
`VCPKG_BINARY_SOURCES` setting is preserved, so team and CI feeds continue to
work. On MinGW, the managed triplet builds the one dependency variant needed by
the editor instead of compiling both Debug and Release copies. Activation then
builds only the runnable project targets; compiled test programs are prepared
in parallel when their checks are first selected. `--verify` still prepares
every test target before running the complete suite.

A Vulkan 1.1-capable loader and driver are required for GPU rendering. macOS
can use an installed MoltenVK runtime over Metal. If Vulkan cannot present at
runtime, the same native editor retains its portable SDL/software renderer.

## Start here

```powershell
# Windows
./scripts/activate.ps1

# macOS or Linux
bash ./scripts/activate.sh
```

Activation is the normal build and run command. It checks whether the managed
runtime is current, automatically compiles stale work, and then opens a
keyboard-friendly project command center. Test-only executables remain lazy
until a check needs them. Use the arrow keys and Enter, or the visible number
shortcuts:

1. **Open Editor** starts the complete graphical editor.
2. **Quick Check** runs the fast C++ checks.
3. **Run Everything** checks all 22 CTest cases, the operator guide, and the
   Flutter mobile app.
4. **Scenario Tests** exercises the executable product requirements.
5. **Choose Tests** selects categories or individual checks.
6. **Guide** starts or manages the illustrated browser walkthrough.
7. **Build & Update** synchronizes missing or stale runnable project work.
8. **Diagnostics** explains the managed build, tools, editor, and guide state.
9. **Exit** stops owned background services and restores the terminal.

For automation, the built CLI also supports `--status`, `--build`, `--verify`,
and `--doctor`. `scripts/verify.ps1` remains as a compatibility wrapper over
activation and the CLI verification command.

In an interactive terminal, the focused choice is rendered as a compact
high-contrast selection card with a warm accent, a persistent `>` marker, and
its plain-language explanation in a fixed detail row. Numbered choices remain
visible, and **Choose Tests** distinguishes keyboard focus (`>`) from checks
included in the run (`[x]`). Long lists stay inside the available terminal
height and show the visible range, so moving focus does not scroll or shift the
screen. Rich pages are composed before they are painted and never erase to a
blank screen between activity updates. Set `NO_COLOR` or `CLICOLOR=0` for a
monochrome version that keeps the same focus markers. Set `LUMEN_PLAIN=1` for
the fully line-oriented numbered interface used by screen readers, basic
terminals, and automation.

The dashboard shows progress and summarizes results as “Everything looks
good,” “checks need attention,” or “incomplete,” with technical details hidden
until requested. A run can be cancelled with `Ctrl+C`; failed checks
can be rerun, and a troubleshooting report can be saved under `work/`.

**Run Everything** uses CTest for the C++ and scenario checks, `npm test` for
the guide, and `flutter test` for the mobile app. If Node.js/npm or Flutter is
missing, the dashboard lists the package managers relevant to that dependency
and clearly marks each one as installed or not installed. It can install the
dependency with a manager you choose. If that manager is missing, it first asks
whether to set up the manager; installing the dependency always requires a
second confirmation. Every prompt shows the fixed command, software source,
and possible administrator requirement before changing the computer. Manual
official setup remains available. The dashboard likewise asks before running
`flutter pub get`, because that setup step may use the network.

On Windows, an install that needs administrator access checks the current
process first. If permission is not already active, the console opens the
standard User Account Control prompt and waits for the elevated installer.
Only Chocolatey from its protected machine installation is elevated; an
arbitrary same-named program earlier on `PATH` is never trusted. WinGet stays at
normal integrity and lets the selected package installer request UAC itself.
Download progress remains visible in that administrator window. Chocolatey
progress is not suppressed. If an install fails, the dashboard immediately
shows a plain-language cause, relevant error lines, the exit code, and the full
Chocolatey log path when available.

The supported routes are WinGet, Chocolatey, and Scoop on Windows; Homebrew on
macOS; and the installed native manager, Snap, or Homebrew where applicable on
Linux. The inventory remains honest about gaps—for example, WinGet is shown on
Windows but is not offered as a direct Flutter SDK source. Package-manager
installers run visibly so native password, license, and progress prompts are
not hidden. After an install, Lumen reloads the Windows machine and user `PATH`,
preserves paths already inherited by the current process, and rescans known
package-manager locations. It then finds the new tool and continues the pending
check in the same console session. Commands launched later from an external
parent terminal retain that terminal's old process environment until the shell
refreshes it; this no longer interrupts Lumen, and a full Codex restart is not
required.

Long operations never leave the dashboard on a static confirmation screen.
Compiled checks, `npm test`, `flutter pub get`, and `flutter test` transition to
a live activity card showing the current phase, animated heartbeat, elapsed
time, overall step number, latest useful output line, and how to cancel. Rich
activity frames update at a calm bounded cadence without full-screen
erase-before-paint flashes.
Installers, browser setup, and the editor use an explicit **Waiting for you**
state when attention may be required. Successes, cancellations, invalid input,
launch failures, nonzero exits, and report errors use the same plain-language
status vocabulary and always include a next action.

On Windows, Linux, and macOS, **Open Editor** launches the graphical creative
editor. If the graphical executable is unavailable or fails to start, the
dashboard offers the command-line editor instead. Advanced users can launch the
graphical editor directly:

```powershell
# Windows
./build/managed/debug/lumen_editor_native.exe

# Linux or macOS
./build/managed/debug/lumen_editor_native
```

The same executable accepts `--graphics-info` to print the effective renderer,
GPU, driver, and negotiated settings, and
`--smoke-test --renderer=portable|vulkan` to render three startup frames with a
specific backend.

**Guide** builds the latest static walkthrough, starts a private local preview,
opens it in the default browser, and immediately returns to the project command
center. A persistent status strip shows that the guide is running and keeps
its exact URL visible while every other menu remains available. Choose Guide
again to reopen the browser, refresh the reviewed files, stop the preview, or
return. If the usual port is busy, Lumen selects a free one automatically. The
preview listens only on `127.0.0.1`, redraws the terminal only when its visible
state changes, and is stopped automatically when the CLI exits. Missing
Node.js/npm uses the same guided package-manager setup as complete verification.

The native viewport opens on an editable rectangular home with a floor,
ceiling, four wall assemblies, a teal hinged door, tracking camera, detected
person, and live light zone. Hold the middle mouse button and drag to
rotate the view, hold any combination of `WASD` plus `Q/E` for smooth diagonal
movement, and scroll to change FOV. Vertical middle-mouse motion follows the
drag direction. Look and movement are consumed together by the fixed
1/120-second input step, eliminating mixed-input camera jitter. Native key
state is reconciled every step, so clicking a toolbar or menu while flying
cannot leave movement latched after the key is released.
The camera-relative input loop normalizes combined directions and presents
through SDL on every supported desktop.
Choose tools with `1`–`8`. Add, Component, and Zone use drag-sized previews;
Erase removes exact ray-hit voxels; Select exposes object, vertex, edge, and
face modes. In Select, LMB toggles the element in the current mode. `Ctrl+LMB`
adds or removes its implied vertices from the selection: one vertex, both edge
ends, every face corner, or every object vertex. Locked sheets are selected
normally, while `Alt+LMB` cycles to geometry behind them.
Press `K` or `7` for the Knife tool, then drag a line across the selected
object. Every crossed edge receives a new vertex, and adjacent edge/face
topology is updated as one undoable edit. `G` and `R` select familiar move and
rotate gizmos; `F` frames the current selection.

Select a detected person and press `8` for PATH. The viewport seeds a waypoint
at the person's current pose; each click appends another one-second waypoint
and commits that path edit transactionally. The PATH options edit the last
waypoint's exact time, world position, and gaze, remove it, clear the route, or
switch between HOLD and LOOP. Authoring automatically pauses playback.

The bottom timeline drives every authored person path together. It provides
play, pause, resume, reset, previous/next keyframe, fixed-step advance, and
scrubbing, plus 0.25x, 0.5x, 1x, 2x, and 4x rates. `P` toggles play/pause.
Newly created and opened projects begin paused at time zero. Playback samples at
fixed 120 Hz virtual steps, so changing speed never skips visibility frames and
never adds a world revision or undo entry.

The Select sidebar offers color- and label-coded X/Y/Z gizmos in MOVE, ROTATE,
and SCALE modes. Drag an axis to preview the transform; hold `Shift` during that
drag for fine control at 0.1 sensitivity. `SNAP` freezes the selected
vertices, then asks for arbitrary FROM and TO vertices and translates the frozen
set by `TO - FROM`. While snapping, toggle X, Y, and Z independently to constrain
the translation to one, two, or all three axes; XYZ is the default, and camera
flight remains available throughout FROM/TO selection. RMB cancels an active
transform or snap before opening the
context menu; `Shift+F10` provides the same action from the keyboard.

The right inspector has Tools, Object Explorer, and Options tabs. The
Blender-inspired Object Explorer lists the complete authored scene, pins hidden
objects at the top with their full collection paths, keeps them in their
original hierarchy, provides per-object viewport visibility and Show All, and
supports reliably clickable nested collections, grouping, renaming, scrolling,
and contextual right-click actions. Hidden objects stay visible as translucent
references but are ignored by viewport picking. Graphics Options controls the
Auto/Vulkan/Portable backend, GPU, VSync/Low Latency/Uncapped presentation,
display/fixed/custom/unlimited frame cap, one to three frames in flight,
50–200% render scale, Off/2x/4x/8x MSAA, automatic or 75–200% UI scale, and
FPS placement. Performance, Balanced, and Quality presets select useful
render-scale/MSAA pairs. Apply/Revert stages changes safely, while live
telemetry reports the effective backend and GPU, fallback reason, CPU/GPU frame
time, FPS, allocations, uploads, vertices, and draw count. These per-user
settings are atomically stored in versioned `editor-preferences.ini` under the
directory returned by `SDL_GetPrefPath`; they never modify a `.lumenworld`
project. Presentation and quality settings apply live; backend, GPU, and UI
scale changes are saved transactionally and clearly marked for the next
restart. The panel also reports live people and visible zones. The Add palette
includes Box, Wall, Slab, Sphere, Cylinder, and Cone.

The native File menu creates the default home, opens or atomically saves
`*.lumenworld` layout folders, supports Save As, and protects dirty layouts on
close. Edit, View, Object, and Help menus expose familiar editor actions.

The inspector and key legend stay contextual. `Delete` is offered only in
Object mode with an unlocked deletable selection, while Extrude appears only
for a selected Face. A committed transform or snap is one undoable transaction.
Double-click a hinged or sliding door to toggle it open or closed.
Camera-following XY, XZ, and YZ grids keep all three world axes readable.
Surfaces intersecting the camera are near-plane clipped and fade to a
low-opacity contact overlay instead of abruptly disappearing.
All other entity faces are filled and opaque, with translucent treatment
reserved for hidden references. Vulkan 1.1 is the preferred viewport backend
on every desktop. SDL3 creates the native window and Vulkan surface, volk loads
entry points, VMA owns GPU allocations, and Dear ImGui supplies the editor
interface. The renderer converts double-precision world positions to
camera-relative floats, grows per-frame staging and device-local vertex buffers
geometrically, and submits the grid plus opaque faces and edges as depth-tested
batches instead of per-primitive draws. Two frames are in flight by default.
Stable batch versions avoid redundant uploads, while offscreen render-scale and
MSAA targets keep the 3D workload adjustable without reducing ImGui DPI.
Swap-chain resize, minimize/restore, surface loss, and device loss are handled
without stalling the steady frame loop.

`Auto` selects the highest-ranked presentation-capable GPU and falls back to
the portable SDL renderer when the Vulkan loader, driver, or selected device is
unavailable. That fallback keeps the software RGBA, inverse-depth, and
ownership rasterizer and presents it as one SDL texture; the UI uses ImGui's
SDLRenderer3 backend. Set `LUMEN_FORCE_SOFTWARE_RENDERER=1` before launch to
force this path for compatibility or testing. On macOS, Vulkan runs through
MoltenVK over Metal when that runtime is installed.
Meshes are clipped from their actual faces rather than their centers, so
partial objects remain stable at difficult camera angles. Horizontal FOV is
aspect-ratio invariant: a wider viewport shows less vertically without
stretching the world.

The portable viewport reuses its color, inverse-depth, ownership, and SDL
texture buffers across frames. It rejects fully off-frustum meshes, skips
hidden back faces on closed solids, and advances triangle coverage and depth by
scanline. Large objects can therefore fill the view without recreating render
targets or repeating full bounding-box depth calculations, while frontmost
ownership and selection overlays remain depth-correct.

Grid primitives are clipped against all six camera-frustum planes before
screen projection. The visible grid window is anchored to 16 m world chunks,
so ordinary camera movement never changes line identity or feeds enormous
off-screen coordinates into either renderer.

Detected-person entities use simple editable head, torso, arm, and leg geometry
and publish head positions and gaze vectors through every authored camera. Gold
lines connect each person only to zones with direct, unobstructed line of sight.
The editor converts its current spatial snapshot into the same
deterministic visibility engine used by scenarios: static structure occludes,
doors remain dynamic, sensor-proven corridors carve only dynamic obstructions
for one frame, mirror visibility terminates after one bounce, and observers are
combined by logical union. A zone glows gold whenever any sampled part of its
volume is inside a person's field of view with an unobstructed line of sight.

The portable editor is a deterministic, low-level voxel and transaction shell.
It is useful in scripts and terminals, but the graphical primitive, component,
and topology tools live in `lumen_editor_native`:

```powershell
./build/managed/debug/lumen_editor.exe
```

Inside it, use commands such as:

```text
status
key 2
add 0 0 0
door 1
fov 82
path begin person_1
path keyframe 0 0 0 0 1 0 0
path keyframe 1000 2 0 0 0 0 1
path commit
play
rate 2
seek 500
pause
step
reset
save work/studio.lumenworld
quit
```

`resume` continues from a paused playhead and `path clear <person-id>` removes
an authored route. All transport commands are deterministic; `step` advances
one fixed virtual frame rather than consulting a wall clock.

Run individual hardware-free services:

```powershell
./build/managed/debug/lumen_reconstruct.exe 30
./build/managed/debug/lumen_mobile_sim.exe
./build/managed/debug/lumen_sim.exe scenarios/06_patch_policy.sim
./build/managed/debug/lumen_sim.exe scenarios/07_editor_mesh_tools.sim
node tools/mock-home-assistant.mjs
```

## Build targets

| Target | Responsibility |
| --- | --- |
| `lumen_core` | Deterministic observation filtering, camera fusion, visibility, mirrors, hysteresis |
| `lumen_world` | Sparse precision, surfaces, entities, queries, revisions, persistence |
| `lumen_protocol` | Versioned packet types and serialization |
| `lumen_reconstruction` | Patch policy, clutter filtering, synthetic RGB-D, worker simulation |
| `lumen_adapters` | Frame sources, inference/output mocks, pairing, mobile spool |
| `lumen_editor_model` | Tools, camera/FOV state, key map, transactional editing |
| `lumen_editor_graphics` | Portable graphics preferences, normalization, adapter ranking, and persistence |
| `lumen_editor_app` | Platform-neutral graphical-editor controller, picking, batching, and overlays |
| `lumen_sim_support` | Scenario parsing, virtual time, assertions, traces |
| `lumen` | Friendly interactive dashboard for tests, reports, setup help, and editor launch |
| `lumen_editor_native` | SDL3/ImGui Vulkan editor with a portable SDL/software fallback |
| `lumen_editor` | Portable interactive editor shell |
| `lumen_reconstruct` | Hardware-free reconstruction worker demonstration |
| `lumen_mobile_sim` | Offline/resumable mobile capture demonstration |
| `lumen_sim` | Deterministic scenario runner |

`lumen_core` never reads wall time, opens a network connection, contacts a
device, or links an ML/vision/graphics dependency. Scenarios remain the
behavioral oracle for every adapter.

## Continuous world model

The coordinate system is right-handed, Y-up, and measured in meters. A base
chunk contains `32³` 5 cm cells, or 1.6 m on each side. Refinement levels use
2.5 cm and 1.25 cm cells. CPU positions are doubles; renderers should send
camera-relative floats to the GPU.

Large thin geometry is not forced into cells. `SurfacePrimitive` stores a
finite planar polygon with material, semantics, confidence, provenance, and
dynamic state. A large sheet at `Y=1.5 m` is ordinary geometry; the engine does
not ask which floor owns it.

`*.lumenworld` projects contain:

```text
manifest.json
chunks/voxels.lvx
surfaces.lvs
entities.lve
paths.lvp
history/
captures/
scenarios/
cache/meshes/
```

Saves use temporary files and atomic replacement. Captures and generated caches
are ignored by Git. New saves use project schema v2 and checksum `paths.lvp`;
schema-v1 projects still load and simply contain no person paths.

## Reconstruction policy

The executable reconstruction path is simulated by default. It exercises the
same `FramePacket`, `PreviewChunk`, `WorldPatchPacket`, `IReconstructionWorker`,
and `ReconstructionCoordinator` contracts intended for OpenCV, COLMAP,
Open3D/OpenVDB, Embree, and ONNX Runtime adapters.

This does not currently run a production ML person detector. The built-in
inference fake checks frame metadata and emits a deterministic fixture without
opening the RGB path, and its `PersonObservationPacket` output is not yet wired
into an executable image-to-light pipeline. The native editor's people are
authored simulation entities. A production adapter must decode and rectify an
image, locate body/head keypoints, recover metric camera-space position, apply
the calibrated camera-to-world transform to position and gaze, validate
confidence and timestamps, and only then submit an `Observation` to the
existing filter/fuse/visibility oracle. `models/README.md` tracks this boundary
explicitly.

A live patch commits only when it has:

- confidence at least `0.95`;
- finite confidence within the protocol range `[0, 1]`;
- at least 30 qualified frames;
- at least three seconds of evidence;
- stable pose;
- at least two viewpoints or metric depth;
- a matching base world revision.

Anything weaker remains a pending overlay. An authoritative commit is one
undoable transaction. Small incidental objects are suppressed unless
persistent, structural, or user-locked.

Model files are never downloaded silently. See `models/manifest.json` and
`models/README.md`.

## Simulation

Scenario files are readable executable requirements:

```text
world min=-10,-10,-10 max=10,10,10
camera id=below pos=0,0.5,0
zone id=above min=-1,2,-1 max=1,3,1 on_ms=75ms
obstacle id=thin_sheet min=-3,1.5,-3 max=3,1.5,3

at 0 observe camera=below actor=test pos=0,1,0 \
    gaze=0,1,0 confidence=0.99 posture=standing
at 0 expect visible=-

at 100ms obstacle id=thin_sheet active=false
at 100ms expect visible=above light=above:pending_on
at 175ms expect light=above:on command=above:on
```

The suite covers hysteresis, stale doors, multi-camera election, mirrors,
posture policies, continuous vertical geometry, reconstruction evidence,
automatic-patch undo, deterministic path transport, animated-person
visibility, and graphics-preference normalization. Scenario 12 supplies mocked
GPU capabilities and proves graphics policy cannot change the world revision.
A failed inline expectation makes CTest fail.

See [scenario-reference.md](docs/scenario-reference.md) for the complete DSL.

## Mobile capture

`mobile/` contains the Flutter UI, C++ ABI, tests, and CI workflow for Android
and iOS. It demonstrates:

- capture quality guidance;
- live coarse spatial preview;
- explicit paired/offline state;
- full-quality local spooling;
- acknowledgment-based upload removal;
- stale preview rejection.

Flutter platform shells are generated in CI so large generated Android/iOS
projects do not obscure the shared application logic.

## Static guide

The complete visual walkthrough is self-contained:

```powershell
cd guide-site
npm test
npm run dev
```

Open `http://127.0.0.1:4173`. The site uses only HTML, CSS, JavaScript, and
Node.js built-ins. It has no backend, database, authentication layer, external
asset request, or nested Git repository.

## Repository map

```text
include/lumen/       Public C++ API
src/                 Core libraries and runnable applications
protocol/            Protobuf v1 service contract
scenarios/           End-to-end virtual-time requirements
tests/               Unit, persistence, editor, pipeline, and adapter tests
mobile/              Flutter UI and shared C++ mobile ABI
models/              License-aware model registry (weights ignored)
tools/               Local integration mocks
guide-site/          Static visual operator guide
docs/                Architecture and scenario references
scripts/             Bootstrap, verification, and demo entry points
.github/workflows/   Native, sanitizer, guide, Android, and iOS CI
```

## Honest boundary

The repository includes functional reconstruction, a cross-platform
SDL3/ImGui/Vulkan editor, mobile, protocol, and output simulations. Production
Open3D/OpenVDB/Embree/ONNX adapters, actual RTSP decoding, TLS gRPC transport,
ARKit and ARCore platform bindings, and physical Home Assistant control remain
explicit adapter work. Their interfaces and tests exist so adding them does
not alter the deterministic behavior.

That boundary is deliberate: the project is useful and testable now, while
heavy platform integrations can be introduced one at a time with executable
acceptance cases.
