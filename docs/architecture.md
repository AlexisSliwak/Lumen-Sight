# Architecture

## Data flow

```text
synthetic scenario / future edge cameras
                  |
                  v
       observation validation
   (depth, bounds, wall/mirror ray)
                  |
                  v
  spatial deduplication + camera election
                  |
                  v
 frame-local dynamic-obstacle corridors
                  |
                  v
 direct + one-bounce zone visibility
                  |
                  v
 deterministic per-zone state machines
                  |
                  v
 JSONL trace / future Home Assistant sink
```

`SpatialEngine` owns geometry and frame processing. `StateController` owns no
geometry and consumes only a set of visible zone IDs plus policy multipliers.
`runScenario` owns parsing, virtual-time progression, assertions, and trace I/O.
This keeps camera, network, geometry, and IoT concerns from leaking into each
other.

## Frame contract

Each observation contains:

- calibrated world-space person position;
- normalized or normalizable world-space gaze;
- source camera ID;
- face confidence;
- posture;
- an optional actor hint used only for readable traces.

Observations at the same timestamp form one fusion window. Positions within
`dedup_m` belong to one target group. The highest-confidence camera wins; gaze
vectors are not averaged. This avoids the cross-eye failure where a strong front
view and weak rear view average into a physically meaningless direction.

Before fusion, observations are rejected if they are non-finite, too close to
the camera, outside the world, inside a solid, or occluded from the camera by a
static wall or mirror. Filtering before deduplication prevents a high-confidence
mirror ghost from winning an election.

## Dynamic geometry

A configured dynamic obstacle is treated differently from a structural wall.
If a real camera reports a person through a dynamic obstacle that the map still
marks active, the observation is accepted as sensor proof and creates a
frame-local capsule from camera to person. Gaze rays may ignore a dynamic
obstacle only where they overlap that capsule.

This is intentionally narrower than subtracting an unrestricted cone from the
entire voxel map:

- the proof expires on the next frame;
- only obstacles tagged `dynamic=true` can be carved;
- structural walls and mirrors are never removed;
- the carve has a configurable physical radius.

Those constraints prevent a noisy detection from punching holes through the
house model.

## Mirrors

Camera rays that hit mirrors before reaching a reported person are rejected as
reflection ghosts. For user visibility, a zone may also be visible through one
specular bounce. The current engine models a mirror as a plane along the thinnest
axis of its AABB, reflects the zone into a virtual target, and validates both
segments around the hit point.

The one-bounce cap is a deliberate safety and performance bound. A mesh-backed
implementation can use Embree hit normals with the same rule.

## State controller

Every zone is one of:

```text
OFF -> PENDING_ON -> ON -> PENDING_OFF -> OFF
 ^         |          ^         |
 +---------+          +---------+
 hidden before Ton    visible before Toff
```

On and off delays are asymmetric. A visible zone can turn on at the current
virtual timestamp, while a hidden zone remains on until its exact deadline.
Visibility returning exactly at that deadline wins and cancels the off action.
No thread sleeps, timers, Redis locks, or Temporal server are needed to test
this behavior.

The last trusted visible posture is remembered for the pending-off policy:

- transit: `1x`;
- task: sitting `1.5x`, lying `2x`;
- rest: sitting or lying `10x`.

Temporal may still be useful for distributed audit/retry workflows, but a local
real-time light loop should not require a networked workflow engine to make a
50 ms decision.

## Production seams

Keep the following adapters outside `lumen_core`:

1. Edge vision: DepthAI/OpenCV/MediaPipe or YOLO pose to `Observation`.
2. Calibration: camera intrinsics plus `solvePnP` extrinsics to world space.
3. Geometry: scanned mesh/OpenVDB/Embree behind visibility queries.
4. Transport: protobuf/gRPC ingestion batching into a frame.
5. Output: `LightCommand` to Home Assistant, Matter, Zigbee, or shadow logging.

The scenario suite remains the acceptance oracle as each adapter is introduced.

