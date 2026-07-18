# Scenario DSL reference

Scenario files are UTF-8, line-oriented, and deterministic. Blank lines and
comments beginning with `#` are ignored. Declarations must precede events.
Vectors are `x,y,z` in meters. Times accept integer milliseconds, `ms`, or `s`.

## Declarations

```text
world min=0,0,0 max=10,3,10

config dedup_m=0.4 carve_m=0.35 min_depth_m=0.2 max_view_m=20 \
       walking_fov=50 standing_fov=60 sitting_fov=120 lying_fov=140

camera id=hall pos=1,2.5,4

zone id=kitchen min=5,0,3 max=7,2.5,6 \
     category=task on_ms=0 off_ms=5s

obstacle id=door min=4,0,3 max=4.2,2.5,4 \
         material=solid dynamic=true active=true
```

Zone categories are `transit`, `task`, and `rest`. Materials are `solid` and
`mirror`.

## Events

An absolute timestamp:

```text
at 250ms observe camera=hall actor=alex pos=3,1.7,4 gaze=1,0,0 \
                 confidence=0.93 posture=walking
```

Multiple observations at the same timestamp form one camera-fusion window.
`actor` is diagnostic only. Supported postures are `walking`, `standing`,
`sitting`, and `lying`.

An empty camera frame:

```text
at 300ms frame
```

An obstacle change:

```text
at 400ms obstacle id=door active=false
```

An event time can be relative to the previous event:

```text
at +50ms frame
```

A note appears in non-quiet output:

```text
at 1s note text="The user looks away"
```

A reconstruction proposal supplies virtual evidence:

```text
at 1s patch id=strong confidence=0.97 frames=30 span=3s \
    viewpoints=2 metric_depth=false pose_stable=true edits=1
```

The patch uses the current simulated world revision as its base. It is
`committed` only when it meets the configured high-confidence policy; otherwise
it remains `pending` or is `rejected`.

Undo the last committed reconstruction transaction:

```text
at 2s undo_patch
```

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
| `tracks` | fused target count |
| `source` | at least one winning camera ID |
| `corridors` | frame-local carve corridor count |
| `rejected` | rejected observation count in this frame |
| `command` | `zone:on` or `zone:off` emitted at this timestamp |
| `patch` | `pending`, `committed`, `rejected`, `undone`, or `nothing_to_undo` |
| `revision` | Current reconstruction-world revision |

Use separate `expect` lines to assert two lights at the same timestamp.

## Useful recipes

- Blink/dropout: emit `frame`, then look back before the off deadline.
- Multiple people: emit observations far enough apart to exceed `dedup_m`.
- Duplicate cameras: emit close positions at one timestamp with different
  confidence values.
- Stale door map: keep a dynamic door active and observe through it.
- Confirmed open door: set the obstacle inactive.
- Mirror ghost: report a person whose camera-to-person segment crosses a mirror.
- Rest activity: use `posture=sitting` with a `category=rest` zone.
- Thin structure: use a zero-thickness obstacle for the legacy visibility
  engine; use `SurfacePrimitive` for arbitrary polygonal geometry in
  `lumen_world`.
- Reconstruction evidence: submit weak and strong `patch` events, then
  `undo_patch`.
