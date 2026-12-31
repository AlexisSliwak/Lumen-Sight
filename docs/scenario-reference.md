# Scenario DSL reference

Scenario files are UTF-8, line-oriented, and deterministic. Blank lines and
comments beginning with `#` are ignored. Declarations must precede events.
Vectors are `x,y,z` in meters. Times accept integer milliseconds, `ms`, or `s`.
Durations must be finite and non-negative; fractional suffixed values round to
the nearest millisecond. Malformed suffixes and overflowing absolute or relative
times are rejected. Scenarios with person paths must also fit the nanosecond
timeline range.
They are executable product requirements: a behavior change must add or update
a `.sim` case.

## Declarations

```text
world min=0,0,0 max=10,3,10

config dedup_m=0.4 carve_m=0.35 min_depth_m=0.2 max_view_m=20 \
       walking_fov=50 standing_fov=60 sitting_fov=120 lying_fov=140 \
       association_m=1.5 association_gap=1s portal_window=2s \
       uncertain_after=2s sight_hold=6s

camera id=hall pos=1,2.5,4

zone id=kitchen min=5,0,3 max=7,2.5,6 \
     category=task on_ms=0 off_ms=5s

obstacle id=door min=4,0,3 max=4.2,2.5,4 \
         material=solid dynamic=true active=true

surface id=floor normal=0,1,0 polygon=0,0,0;10,0,0;10,0,10;0,0,10

person_path id=alex anchor=2,0,5 size=0.6,1.8,0.6 \
            confidence=0.95 posture=standing loop=false
waypoint person=alex time=0 position=2,0,5 gaze=1,0,0
waypoint person=alex time=2s position=6,0,5 gaze=0,0,1
```

Zone categories are `transit`, `task`, and `rest`. Materials are `solid` and
`mirror`. A `person_path` owns one Person entity. `anchor` is its initial
world-space bottom center, `size` defaults to `0.6,1.8,0.6`, and `confidence`
defaults to `1`. Each path requires at least two `waypoint` declarations with
strictly increasing times, beginning at zero. Waypoint positions are
world-space bottom centers; gaze vectors are normalized by the parser.
Non-looping paths hold their final pose, while `loop=true` paths wrap
independently.

A `surface` is a planar outline with at least three vertices and a nonzero
normal. Either winding and concave openings work. It accepts the same
`material`, `dynamic` and `active` options as a box obstacle. A ground point
can touch a static horizontal solid from above, including the top of a
slab. A point inside a wall, against a mirror or under the slab fails
observation filtering before camera fusion.

### Managed property declarations

Schema-v3 occupancy behavior can be expressed directly:

```text
property polygon=0,0,0;12,0,0;12,0,8;0,0,8 \
         min_y=0 max_y=3 buffer_m=2 confirmed=true

section id=hall name=Hall \
        polygon=0,0,0;5,0,0;5,0,4;0,0,4 \
        min_y=0 max_y=3 kind=indoor coverage=covered \
        occupancy=direct_visibility_only confirmed=true

section id=backyard name=Backyard \
        polygon=5,0,0;12,0,0;12,0,8;5,0,8 \
        min_y=0 max_y=3 kind=outdoor_property coverage=blind \
        occupancy=infer_from_portals outdoor_expiry=600s confirmed=true

portal id=yard-door from=hall to=backyard \
       min=4.9,0,1 max=5.1,2.2,2 cameras=hall-camera confirmed=true

portal id=property-exit from=backyard \
       min=11.9,0,3 max=12.1,2.2,4 cameras=yard-camera confirmed=true

zone id=yard-zone min=7,0,2 max=10,2.5,6 \
     category=transit on_ms=0 off_ms=3s section=backyard \
     fixtures=yard-light confirmed=true

fixture id=yard-light name="Yard light" entity=light.yard \
        location=outdoor zones=yard-zone inferred_occupancy=false \
        managed=true mode=auto
```

`property.polygon` and `section.polygon` are semicolon-separated world points.
The horizontal polygon combines with `min_y`/`max_y` to form a prism.
`kind` is `indoor` or `outdoor_property`; `coverage` is `covered`, `partial`,
or `blind`; `occupancy` is `direct_visibility_only` or
`infer_from_portals`. A portal with no `to` section exits the confirmed
property into its observable buffer.

Outdoor expiry defaults to `600s`. A fixture `location` is `indoor` or
`outdoor`. `inferred_occupancy` defaults to `false`, which is especially
important for outdoor fixtures. Fixture `mode` accepts `auto`, `forced_on`,
`forced_off`, or `external_override`.

Managed references are validated: sections and portals must be confirmed and
geometrically valid, zone/fixture links must agree, expected cameras must
exist, and inferred occupancy cannot silently drive an ineligible fixture.

## Events

An absolute timestamp:

```text
at 250ms observe camera=hall actor=alex pos=3,1.7,4 gaze=1,0,0 \
                 confidence=0.93 posture=walking
```

Multiple observations at the same timestamp form one camera-fusion window.
`actor` is diagnostic only. Supported postures are `walking`, `standing`,
`sitting`, and `lying`.

### Eye visibility

The previous example uses the default simulator policy `sight=legacy`. It
tests visibility from `pos` with a required gaze vector, posture-dependent
field of view, range limit, volume samples and optional mirror paths.
For eye evidence, keep the ground contact in `pos` and supply `eye` in
the same world coordinates. Changing the policy below changes whether
facing away from a zone rules out a clear path.

```text
at 250ms observe camera=hall pos=2,0,2 gaze=-1,0,0 \
                 sight=reachable eye=2,1.6,2 error_m=0.05
at 300ms observe camera=hall pos=2,0,2 gaze=-1,0,0 \
                 sight=in_view eye=2,1.6,2 error_m=0.05
at 350ms observe camera=hall pos=2,0,2 sight=unknown
```

| Policy | Evidence and direct demand |
| --- | --- |
| `reachable` | A clear segment from the eye to any part of the zone suffices. Gaze and posture do not limit that segment. |
| `in_view` | The eye also needs a nonzero direction. The segment must stay within the posture field and `max_view_m`. A head field estimates the direction a person faces. |
| `unknown` | The ground observation can still participate in portal counting. It cannot establish direct visibility, even with a supplied gaze. |

The first two policies require both `eye` and `error_m`. The eye must be
0.10–2.50 m above the contact and within 2 m horizontally. Error is an
absolute bound of 0–0.25 m applied conservatively to each axis. Use zero
only for exact synthetic coordinates. These policies never use reflections.
The highest-confidence body supplies the track. Compatible camera evidence
with the smallest eye error supplies the ray. Conflicting eye estimates
leave the track available but make sight uncertain.

For clearance, the same endpoint must remain reachable across the error
bounds. For blockage, a convex obstacle must cover the entire zone from
the possible eyes. The engine also searches bounded gaps between projected
obstacle edges on the near faces of a zone. Exhausting that search without
a witness or a coverage proof returns `uncertain`. The reported blocker
is the first obstruction on the displayed test segment. Other geometry
farther along that path may establish full coverage. A camera can carve
a current-frame corridor through a dynamic solid. For eye observations
the entire crossing, including the eye error, must fit that corridor.
Entering the solid inside the corridor is insufficient if the ray leaves
through an unobserved part of its far face.

### Empty frames and sensor loss

Use `frame` for an empty scene confirmed by all calibrated cameras in the
property. Mark incomplete coverage with `missing=true`. A simultaneous
clear observation from another camera can still establish demand.

```text
at 400ms frame
at 500ms frame missing=true
```

A missing frame or uncertain eye cannot request a new light. Loss at or
before a pending turn-on deadline cancels the transition. Earlier deadlines
settle in order. A light already on from direct visibility enters
`pending_off` for the longer of the ordinary off delay and `sight_hold`
(default six seconds). Repeated losses never restart that timer. A confirmed
empty frame removes the extra hold. Clear evidence at the exact off
deadline cancels the transition. Set `sight_hold=0` to keep only the
ordinary off delay.

Use the last frame with a clear sightline to set the ordinary delay for
each zone. Transit uses `off_ms`. Task multiplies it by 1.5 for sitting
and 2 for lying down. Rest multiplies it by 10 for either posture. Walking
and standing use the base delay. With several clear observers, use the
longest applicable delay. Someone behind a wall, looking away in `in_view`
mode or missing a reliable eye estimate cannot extend another person's delay.

### Other events

An obstacle change:

```text
at 400ms obstacle id=door active=false
```

Report a physical fixture state without treating desired state as actual:

```text
at 450ms fixture_state id=yard-light reported=on caused_by_lumen=true
```

`reported` is `on`, `off`, `unknown`, or `unavailable`.
`caused_by_lumen=false` creates an `external_override`.

Set a persistent manual mode:

```text
at 500ms fixture_mode id=yard-light mode=forced_off
at 750ms fixture_mode id=yard-light mode=auto
```

Clear an uncertain section after operator review:

```text
at 1s clear_occupancy section=backyard
```

Or replace its token count exactly:

```text
at 1s reconcile_occupancy section=backyard count=2
```

`count` must be non-negative. Reconciliation replaces the section's tokens
deterministically at that timestamp, clears uncertainty, and immediately
reevaluates blind-occupancy fixture demand.

`at 1s restore_occupancy` checkpoints and restores occupancy at that timestamp.
Optional `elapsed=2s` applies two seconds of downtime. The default is zero.
Restored tokens become uncertain and lose transient track associations.
The engine preserves entry order across a changed clock origin, accounts
for downtime in outdoor expiry and reports zero evidence time for a
sighting before this boot.

An event time can be relative to the previous event:

```text
at +50ms frame
```

A note appears in non-quiet output:

```text
at 1s note text="The user looks away"
```

Control the deterministic global path timeline:

```text
at 0 playback action=play
at 500ms playback action=pause
at 1s playback action=resume
at 1250ms playback action=rate rate=2x
at 1500ms playback action=seek time=750ms
at 2s playback action=step
at 3s playback action=reset
```

Playback starts paused at zero. Rates are `0.25x`, `0.5x`, `1x`, `2x`, and
`4x`; the word forms `quarter`, `half`, `normal`, `double`, and `quadruple`
are also accepted. `step` advances one deterministic 120 Hz transport step.
A seek rebuilds derived visibility state by replaying fixed steps from zero,
so backward seeks cannot preserve future hysteresis state. While playing,
path poses pass through normal observation filtering, camera fusion, carving,
visibility, and light-state processing.

A reconstruction proposal supplies virtual evidence:

```text
at 1s patch id=strong confidence=0.97 frames=30 span=3s \
    viewpoints=2 metric_depth=false pose_stable=true edits=1
```

The patch uses the current simulated world revision as its base. It is
`committed` only when it meets the configured high-confidence policy; otherwise
it remains `pending` or is `rejected`.

`frames` and `viewpoints` accept nonnegative integers up to 2147483647.
Zero represents insufficient evidence; negative or out-of-range counts are
scenario errors.

To verify the protected reconstruction allowlist, set `edit_kind` to `camera`,
`section`, `portal`, `zone`, `fixture`, `entity`, or `label`; each must reject
the complete patch. `edit_kind=voxel` represents an allowed reconstructed
voxel patch.

`edit_kind=surface polygon=0,0,0;3,0,0;3,3,0;0,3,0 normal=0,0,1`
proposes a reconstructed structural surface named after the patch ID. Outlines
must be finite, planar, and have nonzero area; concave polygons and either
winding are supported. Degenerate outlines reject the entire patch.

Use `undo_patch` when the current world snapshot was committed by reconstruction.
An ordinary editor undo or redo can return to that snapshot. A manual edit
at the same revision stays protected.

```text
at 2s undo_patch
```

Graphics-policy scenarios provide deterministic adapter capabilities without
opening SDL, Vulkan, or a device:

```text
at 0 editor_graphics_adapter uuid=discrete-gpu name="Discrete GPU" \
     type=discrete vram_mb=24576 presentation=vsync,low-latency \
     msaa=1,2,4,8 max_frames=3 loader=true
```

`type` accepts `discrete`, `integrated`, `virtual`, `cpu`, or `other`.
`vulkan`, `present`, `portability`, and `loader` are optional booleans;
`presentation` accepts `vsync`, `low-latency`, and `uncapped`; `msaa` is a
comma-separated sample-count list; and `max_frames` is the maximum supported
frames in flight. Multiple adapter events build one capability set.

Stage and normalize an editor presentation policy:

```text
at 1 editor_graphics backend=vulkan gpu=discrete-gpu \
     presentation=low-latency frames=2 render_scale=125 msaa=4 \
     ui_scale=100
```

`backend` accepts `auto`, `vulkan`, or `portable`; `gpu=auto` and `gpu=-`
clear an explicit UUID. `preset` accepts `custom`, `performance`, `balanced`,
or `quality`; the last three select 75%/Off, 100%/2x, or 125%/4x
render-scale/MSAA pairs before explicit fields override them.
`force_portable=true` simulates the software-renderer environment override.
Graphics events mutate only adapter presentation state and never the editor
world, undo stack, dirty state, or project contents.

Editor scenarios use the same virtual timeline and world store as the native
editor. Add a typed entity with explicit bounds:

```text
at 0 editor_entity id=workbench kind=furniture \
     min=1,0,1 max=2.5,0.9,1.7 locked=false
```

`editor_entity` accepts `expect_rejected=true` to assert invalid persisted
entity values are rejected without publishing a revision.


`kind` accepts `hinged_door`, `sliding_panel`, `window`, `camera`,
`light_zone`, `mirror`, `furniture`, `articulated`, or `person`. Setting `locked=true`
makes deletion
and topology edits deterministic no-ops.

Seed the native editor's first-class managed schema from an empty project:

```text
at 0 editor_managed_seed section=house portal=front-exit \
     camera=front-camera zone=entry-zone fixture=entry-light
at 10ms editor_managed_remove kind=camera id=front-camera
```

`editor_managed_seed` authors a property boundary, section, directed
off-property portal, camera definition, light fixture, and light zone, then
atomically establishes the two-sided zone/fixture mapping.
`editor_managed_remove` accepts `property`, `section`, `portal`, `camera`,
`zone`, or `fixture`. Deletion clears dependent references in the same
transaction so the remaining schema stays valid.
`editor_camera_edit id=front-camera principal_x=nan expect_rejected=true`
checks that invalid camera intrinsics are rejected without publishing an edit;
finite principal-point edits use the same command without `expect_rejected`.

Select a whole entity for a later delete:

```text
at 10ms editor_select id=workbench
```

Select an editable element and resolve it to canonical vertex references:

```text
at 12ms editor_select_element id=workbench mode=vertex index=0
at 13ms editor_select_element id=workbench mode=edge index=2 additive=true
```

`mode` is `object`, `vertex`, `edge`, or `face`. `index` defaults to `0`;
`additive` defaults to `false`. Vertex mode implies one vertex, edge mode its
two endpoints, face mode every polygon vertex, and object mode every editable
vertex. With `additive=false`, selecting the same sole logical item a second
time clears the edit selection. With `additive=true`, the implied references
are added when absent and removed when already selected; references may span
multiple entities. Derived highlighting follows the canonical vertex set: an
edge is selected only when both endpoints are selected, and a face is selected
only when every boundary vertex is selected.

Apply one transaction to every selected vertex reference:

```text
at 14ms editor_transform delta=0.25,0.5,-0.25
at 15ms editor_rotate axis=0,1,0 radians=1.5707963267948966 pivot=1,1,1
at 16ms editor_scale factors=2,0.5,1 pivot=1,1,1
at 17ms editor_knife id=workbench edge=0 amount=0.5
at 18ms editor_hide id=workbench hidden=true
```

`delta`, `axis`, `pivot`, and `factors` are three-component vectors. `radians`
is a finite scalar angle. Each transform accepts optional
`expect_rejected=true`; use it when locked geometry, an empty selection, an
invalid axis, or invalid scale factors must reject the event without mutation.
`editor_knife` splits the named edge at a normalized interior amount, inserts a
new vertex, and threads it into adjacent faces. `editor_hide` revisions the
viewport visibility metadata used by the native editor.

Freeze the current selection and snap it by an arbitrary vertex-to-vertex
offset:

```text
at 17ms editor_snap_store
at 17ms editor_snap_axes axes=xz
at 18ms editor_snap from_id=workbench from_vertex=0 \
    to_id=wall to_vertex=3
```

`editor_snap_store` copies the selected vertex references. `editor_snap`
translates that frozen set by the TO vertex position minus the FROM vertex
position, then consumes the stored set on success. FROM and TO may belong to
any editable entities and do not have to be in the stored set. It also accepts
optional `expect_rejected=true`; a rejected snap preserves the stored set.
`editor_snap_axes` accepts any non-empty subset of `x`, `y`, and `z`; omitted
axes preserve their original coordinates. The default is `xyz`, and at least
one axis must remain enabled.
Cancel it explicitly with:

```text
at 19ms editor_snap_cancel
```

Extrude an explicitly numbered entity face by a signed distance in meters:

```text
at 20ms editor_extrude id=workbench face=3 distance=0.5
```

Exact voxel editing, object deletion, and history are also injectable:

Voxel positions must be finite and fit the signed 64-bit voxel-coordinate
range at the selected precision. `editor_voxel` accepts `expect_rejected=true`
to verify invalid coordinates leave the world and revision unchanged.

```text
at 40ms editor_voxel op=add pos=0,0,0 semantic=structure
at 50ms editor_voxel op=paint pos=0,0,0 semantic=furniture
at 60ms editor_voxel op=erase pos=0,0,0
at 70ms editor_delete
at 80ms editor_undo
at 90ms editor_redo
at 100ms editor_accept_save
```

Voxel positions are world-space points addressed at base precision. `op`
accepts `add`, `paint`, or `erase`; `semantic` is optional for add and required
for paint. Supported semantics are `unknown`, `structure`, `door`, `window`,
`fixture`, `furniture`, and `clutter`.

`editor_accept_save` acknowledges the current immutable snapshot as a successful
managed save without filesystem or network I/O. Use `editor_dirty` to check
save/undo/redo/branch behavior on the same deterministic timeline.

## Assertions

Assertions run after every other event at the same timestamp:

```text
at 0 expect light=kitchen:on
at 0 expect visible=kitchen tracks=1 source=hall
at 0 expect corridors=1 rejected=0 command=kitchen:on
```

Supported keys:

| Key | Value |
| --- | --- |
| `light` | `zone:off`, `zone:pending_on`, `zone:on`, or `zone:pending_off` |
| `visible` | comma-separated exact set of zones, or `-` for none |
| `sight` | `zone:clear`, `zone:blocked`, `zone:uncertain`, `zone:out_of_view` or `zone:empty` |
| `blocker` | first obstacle on the representative segment as `zone:obstacle`, or `zone:-` |
| `eye_source` | source of the selected sight evidence as `zone:camera`, or `zone:-` |
| `evidence_at` | latest section observation time as `section:time`, or zero if unavailable |
| `occupied` | comma-separated exact set of zones demanded by blind occupancy, or `-` |
| `tracks` | fused target count |
| `source` | at least one winning camera ID |
| `corridors` | frame-local carve corridor count |
| `rejected` | rejected observation count in this frame |
| `command` | `zone:on` or `zone:off` emitted at this timestamp |
| `reason` | `zone:direct_visibility`, `zone:blind_occupancy`, `zone:manual_override`, or `zone:none` |
| `occupancy` | exact section token count, `section:count` |
| `uncertain` | exact uncertain-token count, `section:count` |
| `occupancy_uncertain` | section reconciliation flag, `section:true|false` |
| `fixture_desired` | `fixture:on|off` |
| `fixture_reported` | `fixture:on|off|unknown|unavailable` |
| `fixture_mode` | `fixture:auto|forced_on|forced_off|external_override` |
| `playback` | `paused`, `playing`, or `completed` |
| `playhead` | Exact timeline position, such as `750ms` or `2s` |
| `playback_rate` | `0.25x`, `0.5x`, `1x`, `2x`, or `4x` |
| `person_position` | Exact sampled world-space bottom center: `person:x,y,z` |
| `person_gaze` | Exact sampled normalized gaze: `person:x,y,z` |
| `path_keyframes` | Exact keyframe count exposed by the editor plot: `person:count` |
| `path_density_samples` | Fixed-time density sample count exposed by the editor plot: `person:count` |
| `patch` | `pending`, `committed`, `rejected`, `undone`, or `nothing_to_undo` |
| `revision` | Current reconstruction-world revision |
| `graphics_backend` | Effective backend: `vulkan` or `portable` |
| `graphics_gpu` | Effective adapter UUID, or `-` for the portable backend |
| `graphics_presentation` | Effective `vsync`, `low-latency`, or `uncapped` mode |
| `graphics_frames` | Effective frames in flight |
| `graphics_msaa` | Effective sample count: `1`, `2`, `4`, or `8` |
| `graphics_render_scale` | Effective render-scale percentage |
| `graphics_fallback` | Whether any requested graphics field was normalized or fell back: `true` or `false` |
| `editor_revision` | Current editor world revision |
| `editor_dirty` | Whether the current snapshot differs from the accepted save: `true` or `false` |
| `editor_entities` | Exact entity count |
| `editor_managed_records` | Exact `property,sections,portals,cameras,zones,fixtures` counts |
| `editor_light_mapping` | Whether both sides of a mapping agree: `zone:fixture:true|false` |
| `editor_portal_cameras` | Exact expected-camera count: `portal:count` |
| `editor_zone_fixtures` | Exact mapped-fixture count: `zone:count` |
| `editor_voxels` | Exact occupied voxel count |
| `editor_entity` | Whether an entity exists: `id:present` or `id:absent` |
| `editor_voxel` | Semantic at a point: `x,y,z:semantic` or `x,y,z:absent` |
| `editor_vertices` | Exact mesh vertex count: `id:count` |
| `editor_edges` | Exact mesh edge count: `id:count` |
| `editor_faces` | Exact mesh face count: `id:count` |
| `editor_extent` | Exact mesh bounds extent: `id:x,y,z` |
| `editor_selected_vertices` | Sorted local indices for the current entity, such as `0,2,4,6`, or `-` |
| `editor_selected_edges` | Sorted edge indices whose two endpoints are selected, or `-` |
| `editor_selected_faces` | Sorted face indices whose complete boundary is selected, or `-` |
| `editor_selected_refs` | Sorted cross-entity references, such as `box:0,wall:3`, or `-` |
| `editor_snap_stored` | Whether a frozen snap selection exists: `true` or `false` |
| `editor_snap_axes` | Enabled snap axes in canonical order, such as `xz` or `xyz` |
| `editor_vertex` | Exact vertex position: `id:index:x,y,z` |
| `editor_action` | Last transform decision: `transformed`, `rotated`, `scaled`, `snapped`, `cancelled`, or `rejected` |
| `zone_visual` | Simulation zone display state `zone:off`, `zone:pending_on`, `zone:on` or `zone:pending_off` |
| `editor_zone_visual` | The same state names for a zone in the authored editor frame, for example `desk:on` |

Use separate `expect` lines to assert two lights at the same timestamp.

To inspect the same per-zone decisions as the native edge process, run
`lumen_sim scenarios/20_sight_apertures.sim --trace /tmp/apertures.jsonl`.
Each JSON record contains a `sight` object keyed by zone ID. It includes
the policy, state, track and camera IDs. A measured eye origin includes its
per-axis `error_m` bound, including an explicit zero. Legacy points, empty
frames and observations without an eye omit this field. Available geometry
includes `origin`, `target`, `blocker_id` and a `reflection` point for legacy
mirror paths. The track position remains the contact for eye observations.
A synthetic scenario never dispatches a hardware command.

## Useful recipes

- Blink/dropout: emit `frame`, then look back before the off deadline.
- Multiple people: emit observations far enough apart to exceed `dedup_m`.
- Duplicate cameras: emit close positions at one timestamp with different
  confidence values.
- Blind-room crossing: declare covered and blind sections plus paired directed
  portals, then emit fused samples on opposite sides within `portal_window`.
- Outdoor property: use `kind=outdoor_property`, a portal without `to` for the
  property exit, and opt in only the intended fixtures.
- Indoor uncertainty: allow a blind indoor token to pass
  `uncertain_after`, assert that it remains counted, then
  `clear_occupancy` or `reconcile_occupancy`.
- Restart/expiry behavior: scenario 13 uses `restore_occupancy` to verify
  uncertainty and subsequent exits; scenario 14 exercises outdoor expiry,
  including a zero-duration token at time zero and mixed indoor/outdoor fixtures.
- Stale door map: keep a dynamic door active and observe through it.
- Confirmed open door: set the obstacle inactive.
- Mirror ghost: report a person whose camera-to-person segment crosses a mirror.
- Rest activity: use `posture=sitting` with a `category=rest` zone.
- Use `surface` for zero-thickness planar structures, including concave
  outlines and slanted walls.
- Reconstruction evidence: submit weak and strong `patch` events, then
  `undo_patch`.
- Editor topology: create an entity, select a face, extrude it, then assert the
  vertex/edge/face counts and changed extent.
- Editor selection: combine vertex, edge, face, or object implied references,
  then assert `editor_selected_vertices` or cross-entity
  `editor_selected_refs`.
- Editor gizmo transaction: select elements, inject `editor_transform`,
  `editor_rotate`, or `editor_scale`, then assert revision and exact
  `editor_vertex` positions.
- Editor snap: store a selection, snap arbitrary FROM and TO vertices, then
  assert the exact vertex position and `editor_snap_stored=false`. Use
  `editor_snap_axes` to verify one-, two-, or three-axis constraints.
- Editor lock policy: create a locked entity, select it, issue `editor_delete`,
  and assert that it still exists.
- `scenarios/08_person_zone_visibility.sim` checks legacy volume samples
  and multi-person union. `scenarios/19_eye_visibility.sim` compares ground
  and eye origins, posture fields, uncertainty and conflicting cameras.
- `scenarios/20_sight_apertures.sim` tests a concave wall, a 50 mm slot and
  an adjustable 64-edge screen that blocks and restores the sightline.
  The authored editor checks cover sight through a closed window and the
  blocking effect of an overlapping solid wall.
  `scenarios/21_sight_uncertainty.sim` checks sensor loss, recovery and
  exact off deadlines. `scenarios/22_zone_posture.sim` checks the timers
  for several people with clear, blocked and uncertain sightlines.
- Path transport: combine `person_path` and `waypoint` declarations with
  playback controls and exact pose assertions. The ninth scenario also steps
  past the route endpoint and scrubs back to the starting pose.
- Path visibility: `scenarios/10_person_path_visibility.sim` demonstrates
  camera election, mirror rejection, frame-local carving, deadline
  cancellation, independently looping person paths, and restoration of a
  pending off delay when seeking backward.
- Desktop controls. `scenarios/11_desktop_control_contract.sim` keeps the
  off-deadline contract independent of live views, update checks and installer handoff.
  The desktop integration tests exercise the corresponding service boundary.
- Graphics policy: `scenarios/12_editor_graphics_preferences.sim` uses mocked
  integrated and discrete adapters to verify deterministic ranking, stale UUID
  fallback, presentation/MSAA/frame normalization, the Performance preset, and
  preservation of editor history across a display reset.
- Blind occupancy: `scenarios/13_blind_occupancy.sim` covers two people,
  duplicate multi-camera evidence, one and final exit, uncertainty,
  reconciliation, exact-deadline cancellation, mirror rejection,
  reacquisition, and underflow protection.
- Property outdoor behavior: `scenarios/14_outdoor_property.sim` covers
  house-to-backyard transitions, per-fixture outdoor opt-in, missed-exit
  expiry, normal off-delay, and confirmed property exit.
- Reconstruction protection:
  `scenarios/15_reconstruction_protection.sim` proves that protected camera,
  zone, fixture, section, portal, device-binding/entity, and policy/label edits
  reject atomically, RGB-only evidence still requires multiple viewpoints and
  stable pose after the edge scale gates, and reconstructed voxels remain
  allowed.
- Managed editor authoring:
  `scenarios/16_managed_editor_authoring.sim` proves that an empty v3 project
  can author every managed record, maintain two-sided light mappings, cascade
  camera/fixture/section references, and undo the result deterministically.
- Fixture mapping union: `scenarios/18_fixture_mapping_union.sim` preserves
  portable-engine compatibility for mappings declared from either side, OR
  demand, reason changes without a command, and recovery at the off deadline.
  Managed activation continues to require reciprocal confirmed assignments.
