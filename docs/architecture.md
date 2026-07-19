# Architecture

## Dependency rule

The deterministic libraries are the source of truth. They accept explicit data
and virtual timestamps and produce explicit snapshots, visibility results, and
commands. They do not acquire images, read wall time, perform network I/O, or
contact devices.

```text
FramePacket -> IInferenceBackend mock -> InferenceResult (fixture only today)
           \-> IReconstructionWorker -> WorldPatchPacket / PreviewChunk
                                                |
                                                v
                                  IWorldStore -> WorldSnapshot
                                                |
                                                v
observations -> filter -> fuse -> spatial query -> hysteresis -> IOutputAdapter
```

Every arrow can be replaced by a deterministic fake.
There is not yet an executable consumer that converts inference people into
core observations; the first line describes a tested interface and mock, not a
production pixel-to-light path.

The graphics adapter remains outside this graph and outside `lumen_core`.
`LUMEN_BUILD_GRAPHICAL_EDITOR` controls the SDL3/ImGui executable. Its
manifest-mode vcpkg dependencies are SDL3, Dear ImGui, Vulkan headers, volk,
Vulkan Memory Allocator, and glslang for SPIR-V generation. A Vulkan loader is
dynamically discovered at runtime; macOS uses an installed MoltenVK runtime as
the Vulkan-over-Metal implementation. The manifest's default feature enables
the Vulkan backend, while a no-default-features manifest install still builds
the SDL/ImGui portable renderer. Turning the option off retains
dependency-light core, scenario, and command-line builds.

## Coordinates and precision

The authoritative coordinate system is right-handed, Y-up, and meter-based.
There is no floor or level index.

- CPU positions use double precision.
- Signed 64-bit chunk coordinates support negative and large worlds.
- Base cells are 5 cm; fine and detail cells are 2.5 and 1.25 cm.
- A chunk contains `32³` cells at one precision.
- Render backends receive coordinates relative to the active camera/origin.

`addressFor` uses mathematical floor division, including at negative chunk
boundaries. Tests cover this because truncating division is a subtle source of
world seams.

## Hybrid geometry

`SpatialWorld` combines:

1. Sparse `VoxelCell` data for TSDF, occupancy, confidence, semantics,
   material, revision, provenance, and locking.
2. `SurfacePrimitive` polygons for large geometry thinner than a cell.
3. `SpatialEntity` components with behavior parameters and current bounds.
4. Entity-owned `PersonPath` values containing timed position and gaze
   keyframes relative to a detected person's authored base anchor.

Queries evaluate all three layers. A zero-thickness surface can occlude a ray
without becoming a thick voxel slab. A door can move without rewriting the
reconstructed static field.

`SpatialQuery` compiles immutable per-snapshot ray data when it is constructed:
occupied voxel bounds and stable IDs, active surfaces in map order, and active
entity bounds/material flags. Each ray therefore avoids rebuilding IDs and
transformed bounds. Candidate traversal remains voxel, then surface, then
entity, with the original strict-nearer replacement rule, so ignored objects
and equal-distance ownership retain deterministic semantics.

## Revisions and editing

`InMemoryWorldStore` publishes immutable snapshots. Each `WorldTransaction`
contains a stable ID, source, explicit timestamp, and edits. Applying a
transaction copies the current spatial state, creates the next revision, and
invalidates the redo branch. Undo and redo select existing immutable snapshots.

`EditorSession` uses this API for:

- exact voxel add, paint, and erase;
- drag-sized box, wall, slab, sphere, cylinder, cone, and zone meshes;
- object, vertex, edge, and face selection resolved to explicit vertex sets;
- toggle selection and additive/removal selection without duplicate vertices;
- labeled X/Y/Z move, rotate, and scale gizmo transforms;
- topology-producing face extrusion and vertex-to-vertex snapping;
- line-driven edge splitting that inserts knife vertices into adjacent faces;
- typed component placement and door state changes;
- locked-geometry protection and transactional deletion;
- keyboard-driven undo and redo;
- camera/FOV view state;
- voxel/smooth presentation mode.
- viewport-only object visibility and nested scene collections;
- detected-person head positions and gaze directions.
- programmable person-path authoring and deterministic timeline transport.

Automatic reconstruction patches use the same transaction mechanism, so they
are not privileged or irreversible.

Selection is mode-aware but transforms operate on vertices. A vertex implies
one index, an edge its two endpoints, a face all of its corners, and an object
all of its mesh vertices. LMB toggles the current element; `Ctrl+LMB` unions or
subtracts its implied indices from the current set. The editor retains one
deduplicated set and reports its vertex count, so overlapping edge and face
selections cannot apply a transform twice.

The graphical editor keeps unfinished transforms outside the authoritative
snapshot. MOVE, ROTATE, and SCALE use color- and label-coded X/Y/Z gizmos.
Holding Shift during a gizmo drag reduces transform sensitivity to 0.1 for fine
control.
SNAP copies, or "freezes," the selected indices before it asks for arbitrary
FROM and TO vertices; the preview translates the frozen set by `TO - FROM`.
Changing the live selection during the prompts therefore cannot change which
vertices the pending snap will move.
An independent X/Y/Z mask constrains this translation to any non-empty one-,
two-, or three-axis set. XYZ is the default. Camera flight remains enabled
while the FROM and TO vertices are chosen.

RMB cancels an active transform or snap without producing a revision. With no
active operation it opens the contextual action menu; `Shift+F10` follows the
same path for keyboard access. Tool changes, Escape, history commands, and focus
loss also cancel previews before modifying history. Sidebar actions and the key
legend are derived from editor state: Delete is available only in Object mode
with an unlocked deletable selection, and Extrude only for a selected Face.
Each completed multi-vertex transform or snap is submitted as one transaction.

The portable editor executable remains a low-level deterministic
voxel/transaction shell; topology tools live in the native editor and share
their model behavior with headless scenario tests.

Person paths are authored data, while playback is transient derived state. A
path has at least two strictly time-ordered keyframes, begins at time zero, and
stores anchor-relative positions plus normalized nonzero gaze vectors. Position
sampling is linear. Gaze sampling follows the deterministic shortest spherical
arc, including a stable antipodal fallback. Editing or replacing a path is one
or more undoable `SetEntityEdit` transactions; advancing, seeking, pausing, or
changing rate never changes the world revision or dirty state.

`TimelineTransport` accepts explicit elapsed time and supports play, pause,
resume, seek, reset, fixed-step advance, looping, and rational rate presets from
0.25x through 4x. It never reads a wall clock. Evaluation occurs at 120 Hz
virtual steps regardless of rate, so faster playback processes more steps
instead of skipping visibility frames. Non-looping paths hold their final pose;
looping paths wrap independently. A backward seek previews the sampled pose,
then deterministically rebuilds derived lighting state by replaying from time
zero when the seek is committed.

Path duration and whether any path loops are derived together and cached by
immutable world revision. Transport-only steps reuse that metadata; edits,
undo/redo, and world reloads refresh it without adding wall-clock or mutable
simulation state to the world.

The native `8 / PATH` tool displays numbered position waypoints, connecting
segments, and gaze arrows for the selected detected person. Viewport clicks
append one-second waypoints transactionally; its inspector edits the last
waypoint's exact time, world position, gaze, and loop/hold settings.
The bottom timeline controls the shared transport and automatically pauses
while a path is being authored.

The native editor presents a conventional File/Edit/View/Object/Help menu.
File operations load and atomically save complete `*.lumenworld` projects.
The Object Explorer derives a complete hierarchy from revisioned world labels:
collections can be nested, renamed, collapsed, and assigned from either the
sidebar or context menu. A collection's complete row is its disclosure target.
Hidden objects remain at their original hierarchy position and are duplicated
in a pinned, path-labeled Hidden Objects section. They render as translucent
references, are omitted from viewport picking, and can be restored together
with Show All without changing visibility physics or saved geometry.

The graphical editor is split into portable application, presentation, and
renderer layers. `EditorApplication` owns controller state, projection,
clipping, picking, camera-relative batching, cache invalidation, and
backend-neutral overlay commands. SDL3 owns windows, logical-coordinate input,
framebuffer-pixel sizing, DPI, cursors, clipboard, message boxes, and
asynchronous folder/save dialogs. Dear ImGui renders the menus, panels,
timeline, overlays, and Graphics Options through its SDL3/Vulkan or
SDL3/SDLRenderer3 backends. Dialog callbacks only enqueue paths; world
transactions remain on the main thread.

Vulkan 1.1 is the preferred renderer on Windows, Linux, and macOS. SDL creates
the platform surface, volk loads Vulkan entry points, and Vulkan Memory
Allocator owns image and buffer memory. macOS uses the portability-enumeration
extensions and MoltenVK to execute Vulkan over Metal. World-space doubles are
converted to camera-relative floats before upload. Each frame-in-flight owns a
command pool and buffer, fence, presentation semaphores, persistently mapped
staging storage, and geometrically grown device-local vertex storage.
Per-swap-chain-image resources include color, resolve, depth, framebuffer,
descriptor, and in-flight tracking. Static batch versions avoid upload work
when only UI or telemetry changes, and the world remains batched instead of
issuing per-primitive draws.

The world first renders to a viewport-sized offscreen color/depth target at the
selected 50–200% render scale and Off/2x/4x/8x MSAA level. The planner respects
the device image limit and caps all swap-image targets to one eighth of
reported VRAM within a conservative 64–512 MiB envelope, reducing effective
scale with a visible warning when necessary. It resolves and composites only
the editor viewport into the swap chain before ImGui is recorded at native
display DPI. Live presentation and quality changes drain outstanding overlay
work, replace the Vulkan state serially, and attempt to restore the prior state
if initialization fails. Backend, GPU, and UI scale selections are persisted
for restart so window/backend ownership changes cannot partially apply. The
steady frame loop does not call `vkDeviceWaitIdle`. Minimized windows skip
rendering, and out-of-date/suboptimal swap chains, surface loss, and device loss
enter bounded recovery paths instead of retrying setup every frame.

`GraphicsCapabilities` describes Vulkan loader availability and eligible
adapters, stable UUIDs, type, dedicated memory, presentation modes, sample
counts, and maximum frames in flight. Adapter selection honors a saved UUID;
otherwise it deterministically ranks discrete, integrated, virtual, then CPU
devices, with memory and stable identity as tie-breakers. `GraphicsPreferences`
requests Auto/Vulkan/Portable, GPU UUID, VSync/Low Latency/Uncapped
presentation, display/fixed/custom/unlimited frame cap, one to three frames in
flight, render scale, MSAA, and automatic or 75–200% UI scale. Performance,
Balanced, and Quality presets map to 75%/Off, 100%/2x, and 125%/4x.

Graphics changes are staged and normalized against capabilities before Apply.
A failed live reconfiguration rolls back to the prior requested state when the
device remains available; otherwise the shell reports the failure and can use
the portable renderer. Revert restores the last applied values. Versioned
`editor-preferences.ini` is stored atomically under `SDL_GetPrefPath`, outside
`.lumenworld` persistence. Invalid fields default independently, unknown fields
are ignored for forward compatibility, and a missing saved GPU uses automatic
selection with a visible warning. `GraphicsStatus` exposes
requested/effective settings, fallback reason, API/driver, VRAM, render
dimensions, CPU/GPU frame time, FPS, allocations, uploads, vertices, and draw
counts.

`Auto` tries Vulkan and selects the portable backend when the loader, driver,
or presentation-capable adapter is unavailable. The fallback uses the software
RGBA, inverse-depth, and ownership rasterizer, uploads its complete result as
one SDL texture, and renders ImGui through SDLRenderer3. Equal-depth ownership
remains deterministic, so labels and selection overlays agree with the
frontmost solid rather than map order. `LUMEN_FORCE_SOFTWARE_RENDERER=1`
forces this path for compatibility and tests. In both backends, frustum
clipping is applied to actual edges and face polygons, never an entity-center
proxy, so a mesh remains visible whenever any geometry intersects the view.

Opened-entity translation and X/Y/Z Euler coefficients are derived once per
bounds or evaluated-mesh operation and then applied to every corner or vertex.
The pivot remains `closedBounds.min`, rotation order is unchanged, and person
path translation is still applied after the entity's open transform.

Projection constants are cached for one camera and viewport state. Fully
off-frustum meshes are rejected before face submission, and consistently wound
closed meshes omit camera-hidden faces unless the camera is inside their
bounds. In the fallback, triangle rasterization walks only covered scanline
spans and incrementally advances edge equations and inverse depth. Its color
target, depth/owner arrays, and SDL texture persist until resize instead of
being allocated for every paint. These presentation caches never enter
`lumen_core` or affect deterministic simulation state. Projection remains
defined by horizontal FOV. Pixel focal length scales with viewport width, and
vertical FOV is derived from aspect ratio, preventing widescreen stretching.

Middle-mouse look deltas and simultaneous keyboard movement are accumulated
and consumed in one fixed 120 Hz camera step. One coherent camera state is then
rendered, avoiding alternating position-only and orientation-only frames.
The SDL shell reconciles its movement cache with current key state each step
because menus or focus transitions may consume a key-up event.

## Project persistence

`WorldProjectStore` writes an inspectable `*.lumenworld` directory. Data files
are first written beside the destination and atomically renamed. The manifest
records schema, coordinates, revision, base precision, and content checksums.

Schema v2 adds checksummed `paths.lvp` storage. The loader continues to accept
schema-v1 projects as worlds without paths; every subsequent save writes v2.
Unknown newer schemas remain rejected. Migrations read old data into current
types and never rewrite the only copy in place.

## Reconstruction

The built-in path is a deterministic simulator:

1. `FramePacket` describes a source frame, calibration, optional depth and pose.
2. `SimulatedReconstructionWorker` emits progressive preview chunks.
3. At 30 frames it proposes a sparse world edit.
4. `assessPatch` evaluates confidence, frames, evidence duration, pose, and
   viewpoint/metric-depth support.
5. `ReconstructionCoordinator` stores a pending patch or publishes one world
   transaction.

Confidence outside `[0,1]`, including NaN and infinity, is malformed evidence
and is rejected before the pending/commit quality decision.

`SyntheticRenderer` casts pixels through `ISpatialQuery` and produces repeatable
RGB/depth buffers. Its camera Euler coefficients are computed once per frame
rather than once per pixel. This lets future OpenCV/ONNX adapters compare their
results against known geometry. The current ray mapping still models a centered
camera from vertical FOV; using the full principal point or changing depth from
Euclidean ray range would be a separate calibrated-rendering behavior change.

`SyntheticInferenceBackend` is only a metadata-driven fixture. It does not open
`rgbPath`, decode an image, execute an ML model, or feed its people into
`SpatialEngine`. The current model manifest contains depth and semantic
candidates but no installed person/pose detector. A real adapter must define
image orientation and rectification, RGB/depth alignment, the camera pose
convention, confidence mapping, and timestamp synchronization. For a rectified
head pixel `(u,v)` with metric optical depth `z`, the expected localization is
`p_camera=((u-cx)z/fx, (cy-v)z/fy, z)`, followed by the declared
camera-to-world rotation and translation; gaze is rotated and normalized
without translation. Only validated world position, gaze, posture, confidence,
and camera identity enter the deterministic observation filter.

Production stages belong outside the deterministic core:

- image/video/RTSP decoding and frame quality;
- camera calibration, PnP, and multi-view pose recovery;
- depth and semantic ONNX inference;
- sparse TSDF fusion and mesh extraction;
- local or TLS gRPC worker transport.

## Visibility

The legacy `SpatialEngine` remains the behavioral oracle.

1. Reject invalid depth, non-finite data, out-of-world positions, positions
   inside solids, and camera rays blocked by a wall or mirror.
2. Perform this rejection before fusion so a high-confidence mirror ghost can
   never win.
3. Group nearby observations and elect the highest-confidence camera. Do not
   average incompatible gaze vectors.
4. Create a frame-local visibility corridor only when a sensor sees through an
   obstacle explicitly marked dynamic.
5. Test direct gaze visibility and at most one mirror bounce. A zone is sampled
   at its nearest point, center, corners, and face centers so partial exposure
   of a volume counts even when its center is blocked.
6. OR observers together for each zone.
7. Apply the per-zone asymmetric state machine.

Visibility at the exact pending-off deadline cancels the off transition.

The hot path preserves the same deterministic ordering while avoiding
frame-local heap churn. Fusion candidates reference the input frame, proximity
uses squared distances and path-compressed union-find, and strict
higher-confidence election still leaves the first observation as the winner
of a tie. Each zone's closest point, center, corners, and face centers are
deduplicated in a fixed 16-element stack buffer. Per-posture gaze thresholds
are precomputed when the engine is constructed. None of these caches can admit
an observation before mirror/static input filtering or persist a carving
corridor across frames.

The editor uses this same pipeline rather than a display-only approximation.
Authored camera entities observe detected-person entities at their head
positions and preserve each person's gaze vector and confidence. The current
spatial snapshot supplies static surfaces, dynamic doors, mirrors, and zones.
The resulting union drives the live gold/off zone presentation and the Options
diagnostics.
At each playback step, sampled path poses replace the detected person's display
and observation pose before camera observations are built. They therefore pass
through the same input rejection, mirror-ghost filtering, confidence election,
frame-local dynamic carving, zone union, and hysteresis rules as a stationary
person. A path's swept bounds are included when deriving the visibility world,
but people never become obstacles.
For presentation, the engine also exposes the first unobstructed direct target
sample for each person/zone pair. Gold viewport lines use only these direct
targets and therefore never imply a mirror bounce or an unrelated union result.

## Mobile capture

`CaptureSpool` retains full `FramePacket` values until each capture ID is
acknowledged. It returns bounded pending batches for resumable upload, returns
an empty batch for a zero limit, and maintains its pending count as entries are
appended and acknowledged instead of rescanning the queue.

Preview chunks are revisioned. A newer world revision clears the old coarse
cache; a stale revision is ignored. Capture is independent of preview
connectivity.

`PairingAuthority` is a deterministic development pairing fake, not a
cryptographic token implementation. Production transport must replace it with
TLS and cryptographically secure one-time credentials behind the same boundary.

## Output

`MockOutputAdapter` supports injected failures, shadow mode, and idempotency.
`tools/mock-home-assistant.mjs` exposes the same ideas through a local HTTP
surface for manual adapter development.

Physical Home Assistant, Matter, Zigbee, and proprietary control remain outside
the core. A production adapter must preserve command idempotency and report
delivery failure rather than mutating deterministic state.

## Operator console

`lumen` is an adapter-layer console application. It reads a CMake-generated
catalog and runs each selected compiled check through CTest, while guide and
mobile checks remain separate Node and Flutter processes. Terminal input,
process control, browser setup links, report timestamps, and editor launching
are deliberately isolated in `lumen_console_support`; none of them link into
or change the deterministic core.

Missing Node.js/npm and Flutter prerequisites use a declarative,
platform-specific package-manager catalog. The console renders an installed
inventory before offering any action. Package-manager bootstrap and dependency
installation are separate, explicit decisions with fixed argument vectors;
user input never becomes shell text. Install processes temporarily leave the
alternate screen and inherit the real terminal so UAC, password, license, and
progress prompts remain visible. The console rescans both `PATH` and known
manager shim locations afterward. On Windows it rebuilds the effective search
path from the latest machine and user environment values plus paths inherited
by the current process. This lets the same console locate the new executable
and continue the pending check. An external parent terminal needs its own
environment refresh because a child cannot rewrite its parent's process
environment, but the Codex process does not need to restart.

On Windows, manager descriptors that require elevation are gated by
`TokenElevation`. A non-elevated console launches only the fixed, selected
installer command through `ShellExecuteExW` with the `runas` verb and waits on
the returned process handle; Windows owns the UAC consent dialog. Installer
resolution is not delegated to inherited `PATH`: Chocolatey must resolve from
its machine-scoped registry installation and its executable must be
non-writable to the current standard-integrity token. WinGet runs without
pre-elevation and lets its selected package installer own any UAC request.
Elevated batch execution, if introduced, is restricted to the system
`cmd.exe`. Output and download progress stay visible in the elevated window. For
Chocolatey, the console checkpoints the package-manager log before launch and
reads only the newly appended section after a non-success exit. A pure
summarizer prioritizes permission/access errors, then lock contention,
package-source errors, and network failures, while preserving the exit code and
full log path. It never removes a package lock automatically.

Captured child processes publish progress from the platform wait loop at a
bounded cadence. The adapter reads only a small tail of the active output file,
removes terminal control sequences, and renders the latest useful line together
with monotonic elapsed time. `ActivityView` is the pure presentation contract
for `RUNNING`, `WAITING FOR YOU`, `DONE`, `NEEDS ATTENTION`, and `CANCELLED`
states; rich terminals redraw an animated card, while line-oriented terminals
emit a start line, five-second heartbeats, and one terminal status. Process
launch failures map to incomplete setup, cancellations remain distinct, and a
launched nonzero process maps to failure with its exit code and a next action.

Menu rendering is a pure console-support operation shared by the dashboard,
confirmation prompts, result actions, package-manager choices, and the
multi-select test picker. Rich terminals use a warm accent and reverse-video
selection card plus a non-color `>` focus marker; the currently focused
description is kept beside that card. `NO_COLOR` and `CLICOLOR=0` disable
styling without removing keyboard navigation, while `LUMEN_PLAIN=1` selects the
numbered line interface. Selection state remains readable without ANSI or
color.

The console prefers `lumen_editor_native` on Windows, Linux, and macOS and
otherwise starts the command-line editor. It restores the terminal before
handing control to an editor, labels the handoff as waiting for the operator,
reports periodic open-state heartbeats, checks the editor exit code, and offers
or reports the fallback explicitly before returning to the dashboard. The
graphical executable also supports `--graphics-info` for negotiated backend and
device diagnostics and `--smoke-test --renderer=portable|vulkan` for a
three-frame startup validation.

The guide launcher is another console adapter. It verifies or offers guided
setup for Node.js/npm, rebuilds the reviewed static sources, then starts the
server directly with Node so package-manager script wrappers are not kept
alive. The server binds only to `127.0.0.1` and publishes a machine-readable
`LUMEN_GUIDE_READY` address. If the preferred port is occupied it retries once
with an operating-system-selected port. The console opens that exact address,
keeps it visible if browser launch fails, supports `O` to reopen and `Q` or
`Esc` to stop, and owns the child process until it exits. Startup retains its
bounded animation, but the ready screen is stable: unchanged server-monitor
callbacks do not clear or repaint the terminal. Only a visible reopen, stop, or
state transition redraws it. Returning to the dashboard therefore cannot
orphan a guide server.
