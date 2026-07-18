# Architecture

## Dependency rule

The deterministic libraries are the source of truth. They accept explicit data
and virtual timestamps and produce explicit snapshots, visibility results, and
commands. They do not acquire images, read wall time, perform network I/O, or
contact devices.

```text
IFrameSource -> IInferenceBackend -> IReconstructionWorker
                                         |
                                         v
                           WorldPatchPacket / PreviewChunk
                                         |
                                         v
                           IWorldStore -> WorldSnapshot
                                         |
                                         v
 observations -> filter -> fuse -> spatial query -> hysteresis
                                         |
                                         v
                                  IOutputAdapter
```

Every arrow can be replaced by a deterministic fake.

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

Queries evaluate all three layers. A zero-thickness surface can occlude a ray
without becoming a thick voxel slab. A door can move without rewriting the
reconstructed static field.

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
- typed component placement and door state changes;
- locked-geometry protection and transactional deletion;
- keyboard-driven undo and redo;
- camera/FOV view state;
- voxel/smooth presentation mode.
- viewport-only object visibility and nested scene collections;
- detected-person head positions and gaze directions.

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

The native editor presents a conventional File/Edit/View/Object/Help menu.
File operations load and atomically save complete `*.lumenworld` projects.
The Object Explorer derives a complete hierarchy from revisioned world labels:
collections can be nested, renamed, collapsed, and assigned from either the
sidebar or context menu. Hidden objects are pinned to the top and omitted from
viewport drawing and picking without changing visibility physics or saved
geometry.

Middle-mouse look deltas and simultaneous keyboard movement are accumulated
and consumed in one fixed 120 Hz camera step. One coherent camera state is then
rendered, avoiding alternating position-only and orientation-only frames.

## Project persistence

`WorldProjectStore` writes an inspectable `*.lumenworld` directory. Data files
are first written beside the destination and atomically renamed. The manifest
records schema, coordinates, revision, base precision, and content checksums.

The v1 loader rejects an unknown schema. Future migrations should read the old
schema into current types and write a new revision; they must never rewrite the
only copy in place.

## Reconstruction

The built-in path is a deterministic simulator:

1. `FramePacket` describes a source frame, calibration, optional depth and pose.
2. `SimulatedReconstructionWorker` emits progressive preview chunks.
3. At 30 frames it proposes a sparse world edit.
4. `assessPatch` evaluates confidence, frames, evidence duration, pose, and
   viewpoint/metric-depth support.
5. `ReconstructionCoordinator` stores a pending patch or publishes one world
   transaction.

`SyntheticRenderer` casts pixels through `ISpatialQuery` and produces repeatable
RGB/depth buffers. This lets future OpenCV/ONNX adapters compare their results
against known geometry.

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

The editor uses this same pipeline rather than a display-only approximation.
Authored camera entities observe detected-person entities at their head
positions and preserve each person's gaze vector and confidence. The current
spatial snapshot supplies static surfaces, dynamic doors, mirrors, and zones.
The resulting union drives the live gold/off zone presentation and the Options
diagnostics.

## Mobile capture

`CaptureSpool` retains full `FramePacket` values until each capture ID is
acknowledged. It returns bounded pending batches for resumable upload.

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
