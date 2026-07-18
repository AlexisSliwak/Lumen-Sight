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
- deterministic gaze, posture, camera fusion, mirror filtering, and hysteresis;
- quality-gated reconstruction patches and small-clutter suppression;
- synthetic RGB/depth rendering and a simulated reconstruction worker;
- native Windows and portable command-line creative editors;
- mobile capture guidance, offline spool, preview revision recovery, and Flutter UI;
- Protobuf wire contracts plus transport-neutral C++ interfaces;
- idempotent mock light output and a local mock Home Assistant server;
- a static visual walkthrough in `guide-site/`.

External ML and graphics SDKs remain optional adapters. The default build has no
third-party runtime dependency and is therefore fast to verify everywhere.

MinGW executables statically link `libgcc`, `libstdc++`, and `winpthread` by
default. This is intentional: Git for Windows ships a different MinGW runtime
that may otherwise be selected from `PATH` and fail before a test reaches
`main()`. Set
`-DLUMEN_STATIC_MINGW_RUNTIME=OFF` only when packaging matching runtime DLLs
beside every executable.

## Start here

```powershell
./scripts/bootstrap.ps1 -WithGuide
./scripts/verify.ps1
./scripts/run-demo.ps1
```

On Windows, launch the graphical creative editor directly:

```powershell
./build/lumen_editor_native.exe
```

The native viewport opens on an editable rectangular home with a floor,
ceiling, four wall assemblies, a teal hinged door, tracking camera, detected
person, and live light zone. Hold the middle mouse button and drag to
rotate the view, hold any combination of `WASD` plus `Q/E` for smooth diagonal
movement, and scroll to change FOV. Vertical middle-mouse motion follows the
drag direction. Look and movement are consumed together by the fixed
1/120-second input step, eliminating mixed-input camera jitter.
The camera-relative input loop
normalizes combined directions, and presents through the Windows compositor.
Choose tools with `1`–`6`. Add, Component, and Zone use drag-sized previews;
Erase removes exact ray-hit voxels; Select exposes object, vertex, edge, and
face modes. In Select, LMB toggles the element in the current mode. `Ctrl+LMB`
adds or removes its implied vertices from the selection: one vertex, both edge
ends, every face corner, or every object vertex. Locked sheets are selected
normally, while `Alt+LMB` cycles to geometry behind them.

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
objects at the top, provides per-object viewport visibility, and supports
collapsible nested collections, grouping, renaming, scrolling, and contextual
right-click actions. Options can show measured framerate in any viewport
corner and reports live people and visible zones. The Add palette includes Box,
Wall, Slab, Sphere, Cylinder, and Cone.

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

Grid primitives are clipped against all six camera-frustum planes before
screen projection. The visible grid window is anchored to 16 m world chunks,
so ordinary camera movement never changes line identity or feeds enormous
off-screen coordinates into the Windows rasterizer.

Detected-person entities publish head positions and gaze vectors through every
authored camera. The editor converts its current spatial snapshot into the same
deterministic visibility engine used by scenarios: static structure occludes,
doors remain dynamic, sensor-proven corridors carve only dynamic obstructions
for one frame, mirror visibility terminates after one bounce, and observers are
combined by logical union. A zone glows gold whenever any sampled part of its
volume is inside a person's field of view with an unobstructed line of sight.

The portable editor is a deterministic, low-level voxel and transaction shell.
It is useful in scripts and terminals, but the graphical primitive, component,
and topology tools live in `lumen_editor_native`:

```powershell
./build/lumen_editor.exe
```

Inside it, use commands such as:

```text
status
key 2
add 0 0 0
door 1
fov 82
save work/studio.lumenworld
quit
```

Run individual hardware-free services:

```powershell
./build/lumen_reconstruct.exe 30
./build/lumen_mobile_sim.exe
./build/lumen_sim.exe scenarios/06_patch_policy.sim
./build/lumen_sim.exe scenarios/07_editor_mesh_tools.sim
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
| `lumen_sim_support` | Scenario parsing, virtual time, assertions, traces |
| `lumen_editor_native` | Native Windows creative-mode viewport |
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
history/
captures/
scenarios/
cache/meshes/
```

Saves use temporary files and atomic replacement. Captures and generated caches
are ignored by Git.

## Reconstruction policy

The executable reconstruction path is simulated by default. It exercises the
same `FramePacket`, `PreviewChunk`, `WorldPatchPacket`, `IReconstructionWorker`,
and `ReconstructionCoordinator` contracts intended for OpenCV, COLMAP,
Open3D/OpenVDB, Embree, and ONNX Runtime adapters.

A live patch commits only when it has:

- confidence at least `0.95`;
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
posture policies, continuous vertical geometry, reconstruction evidence, and
automatic-patch undo. A failed inline expectation makes CTest fail.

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

The repository includes functional reconstruction, editor, mobile, protocol,
and output simulations. Production Open3D/OpenVDB/Embree/ONNX adapters, an
SDL3/bgfx renderer backend, actual RTSP decoding, TLS gRPC transport, ARKit and
ARCore platform bindings, and physical Home Assistant control remain explicit
adapter work. Their interfaces and tests exist so adding them does not alter the
deterministic behavior.

That boundary is deliberate: the project is useful and testable now, while
heavy platform integrations can be introduced one at a time with executable
acceptance cases.
