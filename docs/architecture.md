# LumenSight 0.9 architecture

LumenSight uses a hybrid cloud-and-edge design. The cloud coordinates people,
properties, revisions, and clients. Each property's edge owns camera and light
secrets, real-time inference, deterministic occupancy, and Home Assistant
commands.

## Components

```text
                       PostgreSQL
                    /  Redis
                    |  private S3-compatible bucket
mobile --------+--> control plane
desktop -------/          |
                           | active lease, commands, snapshots, events
                           v
                     property edge
                    /      |       \
          ONVIF / RTSP   native    Home Assistant
             cameras     core      WebSocket/REST
```

### Control plane

`server/` is a Node 24 TypeScript service built with Fastify.

- PostgreSQL persists users, password/TOTP material, recovery-code hashes,
  households, roles, invitations, homes, edges, devices, configuration
  revisions, audit events, and idempotency records.
- Redis supplies shared rate limiting and multi-replica event fan-out.
- Private S3-compatible storage holds content-addressed `.lumenworld`
  snapshot bundles.
- `/healthz` reports liveness and `/readyz` checks configured dependencies.
- `server/docker-compose.yml` provides PostgreSQL, Redis, MinIO, migrations,
  and the control plane for local development.
- `server/Dockerfile` and `server/railway.json` provide the Railway service
  boundary.

The control plane never receives camera passwords, RTSP URLs, Home Assistant
tokens, device private keys, or ordinary raw camera frames. Every home has one
active edge lease and one world writer. Creating a home stores a deterministic
empty schema-v3 snapshot at world revision zero; its authored camera, person,
light-zone, and fixture collections are all empty.

### Property edge

`edge/` is a Linux x64/ARM64 Node 24 adapter image. It owns all physical I/O:

- ONVIF WS-Discovery with Profile T preference and Profile S fallback;
- manual RTSP fallback;
- FFmpeg RGB decoding with bounded buffering;
- pinned RTMO-s 640x640 inference through ONNX Runtime;
- fixed-camera calibration and world transforms;
- Home Assistant WebSocket subscriptions and service calls, with REST
  bootstrap/fallback;
- local-only Home Assistant validation and encrypted credential replacement,
  with bounded reconnect backoff and authentication-error fencing;
- an encrypted file secret store for camera and Home Assistant credentials;
- SQLite catalogs, calibration, capture state, command ledger, occupancy
  checkpoints, and offline outbox;
- a content-addressed world cache that rejects traversal and symbolic links;
- a local authenticated API for device setup and mobile capture; and
- a reconnecting cloud link with sequence resumption and a 20-second
  authenticated heartbeat for the 60-second property lease.

The edge starts `lumen_edge_oracle`, a line-oriented native adapter around the
deterministic core. Adapter-supplied monotonic and elapsed time makes checkpoint
restore deterministic. Network loss does not stop the current local world,
camera pipeline, occupancy engine, or Home Assistant reconciliation.

The cloud claim and local administration session are separate. An Owner
claims the edge with a one-time code. In **Property edge → Bind local edge**,
the desktop editor verifies the home against the trusted local HTTPS origin
and protects the per-home binding with the operating-system credential store.
Camera source data and Home Assistant credentials travel from the editor
directly to that edge. Home Assistant validation must succeed before the edge
replaces the encrypted credential. The editor receives redacted adapter status.
**Pair a phone** creates a single-use challenge scoped to one home. The phone
never receives the administrator token.

### Deterministic portable core

`lumen_core`, `lumen_world`, and `lumen_reconstruction` do not read wall time,
sleep, open a network connection, decode camera streams, access device APIs, or
load physical integration libraries. They accept explicit frames,
observations, revisions, and timestamps and produce explicit state and
commands.

The processing order is a product invariant:

```text
decode/infer (adapter)
  -> transform (adapter)
  -> validate and reject input
  -> camera fusion
  -> deterministic temporal association
  -> directed portal crossing
  -> blind occupancy demand
  -> direct visibility demand
  -> zone hysteresis
  -> fixture Auto demand
```

Filtering precedes fusion, so a mirror ghost or static-occluded observation
cannot win confidence election or create an occupancy token. Dynamic carving
is frame-local and can affect only `dynamic=true` obstacles. Reevaluating
the world without a new camera frame clears the previous sight lines.
Demand arriving at an exact off deadline cancels the pending-off transition.

### Clients

All clients use the same home-scoped authorization and runtime model:

- The native editor shows the editable world and immutable runtime overlays.
  **Home controls** uses a bundled Node service in `desktop/`. Typed requests
  and results cross private pipes. Home, edge and session operations stay
  outside the deterministic core. The service has no separate launcher.
- `mobile/` provides Android and iOS account, home, camera, light, occupancy
  and guided mapping flows.

The operator guide stores its own progress and preferences in the browser.
It can run locally without signing into a home. Its interactive examples
cannot send commands to devices.

Home selection is local client state only. A request without an explicit
server-side `home_id` is never authorized by a selected-home shortcut.

### Optional cloud inference worker

`cloud-worker/` implements the Owner-opt-in fallback for an individual camera.
The edge creates an ephemeral X25519 agreement, encrypts a bounded RGB frame
with AES-GCM, and sends it only after local inference failure and control-plane
authorization. The worker:

1. verifies the pinned RTMO model SHA-256 before listening;
2. verifies the active edge credential and per-camera Owner consent;
3. decrypts a frame only in process memory;
4. runs ONNX Runtime inference;
5. clears the decrypted and normalized buffers; and
6. never stores or logs the raw frame.

A worker failure marks the camera `degraded`; it does not fabricate a pose.

## Home and configuration ownership

A home progresses through:

```text
draft -> shadow -> active
             \----> degraded
```

`draft` is incomplete configuration. `shadow` runs inference and decisions but
does not issue physical commands. An Owner can activate only after:

- every managed fixture is assigned to confirmed zones;
- every section using inferred occupancy has confirmed, camera-observed
  portals; and
- every required fixed camera passes calibration validation.

These checks are derived from the checksummed active schema-v3 records and
current edge catalog; caller-supplied readiness flags have no authority.
Fixture assignment requires the authored fixture and confirmed zone to
reference each other, so an arbitrary zone ID cannot satisfy activation.
Returning to `shadow` immediately cancels pending physical-command retries.
If edge-side validation rejects activation, the control plane automatically
advances a safety revision, returns to `shadow`, and queues a full shadow
sync. Lifecycle changes and all configuration mutations are audited.

Configuration uses optimistic concurrency. A mutation carries an idempotency
key and `expected_config_revision`; stale edits fail instead of silently
overwriting another writer. `world_revision`, `config_revision`, and
`event_sequence` advance independently.

World authorship has a stricter path:

1. The native editor obtains the selected home's protected local-edge binding
   from secure storage and reads the edge's current bundle and revision.
2. A save sends the staged bundle, `expected_world_revision`, and a fresh
   idempotency key to that local edge.
3. The edge verifies its active lease and expected revision, validates the
   archive, and activates it with the native oracle before changing durable
   revision metadata.
4. The edge records the next optimistic revision and content digest together
   with a durable offline-outbox item.
5. It commits through the edge-authenticated cloud endpoint immediately or
   returns `cloud_sync=queued` and retries after reconnect.

The household-authenticated cloud
`PUT /api/v2/homes/{home_id}/world` route is a fence, not a second write path:
an otherwise valid write attempt returns `409 active_edge_required`. The only
cloud commit route is
`PUT /api/v2/edges/{edge_id}/homes/{home_id}/world`, authenticated as the
currently leased edge.

## World schema v3

A `.lumenworld` project remains an inspectable checksummed directory. Schema v3
adds structured managed-home records alongside the sparse spatial world:

| Record | Purpose |
| --- | --- |
| `PropertyBoundary` | confirmed property polygon, vertical range, off-property buffer |
| `Section` | named indoor or bounded outdoor-property prism, coverage and occupancy policy |
| `Portal` | directed transition between sections or to off-property, with expected cameras |
| `CameraDefinition` | authored pose, intrinsics, source binding, calibration, frustum and coverage |
| `LightZone` | activation volume, section, delays, and fixture mappings |
| `LightFixture` | display name, Home Assistant binding, location, zones, eligibility and mode |

A zone may map to multiple fixtures, and a fixture may map to multiple zones.
In Auto mode, fixture demand is the logical OR of mapped active zones.

The following are runtime or secret state and never belong in the project:

- camera and Home Assistant credentials;
- edge, mobile, or user private keys and pairing material;
- access and refresh tokens;
- live tracks and occupancy tokens;
- reported light telemetry;
- raw mapping or camera frames; and
- cloud inference secrets.

The loader accepts schema v1 and v2 only for migration. `importAsV3` writes a
new v3 destination and leaves the source unchanged. Every newly created
managed home receives the same deterministic schema-v3 bundle at revision
zero. Its voxel, surface, entity, label, path, managed-record, and capture
collections are empty, so it contains no sample camera, person, light zone, or
fixture. The existing furnished sample is available only to local demos and
scenarios.

The native shell keeps its layout, camera, cutaway and search outside the
project. Cutaway uses a single authored floor to identify the near facade
and ceiling, and excludes those objects from rendering, picking and vertex
snapping. Selected objects stay visible. The editor evaluates lighting
against the complete world, including those walls. Backward seeks reconstruct
the recent fixed-step observations within the longest editor off delay. A
sample walk is available only on the original local demo snapshot and uses
the normal undoable path transaction.

The editor's **Managed Home Schema** inspector authors all six managed record
types directly through world transactions. Zone/fixture assignments are
two-sided atomic edits, and record deletion clears dependent references before
the candidate world is validated. Opening a v1/v2 layout allocates a sibling
`-v3` destination (with a numeric suffix on collision), imports it, and edits
only the new copy.

## Camera and occupancy pipeline

### Fixed cameras

The edge discovers ONVIF devices on the property network. A sanitized
discovery record may travel to the control plane, but credentials and stream
URLs do not. Binding credentials happens through the local authenticated edge
API. The editor clears credentials after submission and omits source fields
from results. The authored cloud camera ID, pose, source kind and
cloud-inference consent remain authoritative.

Mobile-assisted calibration supplies at least four image/floor
correspondences plus floor height and camera-forward direction. The edge solves
the projection, stores reprojection error, and derives the camera frustum and
coverage. Only calibrated cameras enter ongoing inference.

The default camera pipeline decodes a low-resolution stream at 5 fps. Frames
are normalized into 200 ms fusion epochs. Late epochs are rejected. RTMO
keypoints supply anonymous body pose; ankle/floor contact plus calibrated
projection yields world position. Gaze and posture are conservative derived
signals. There is no identity embedding or face recognition.

### Blind-section occupancy

A stable anonymous track is associated for at most one second by deterministic
distance and velocity matching. A portal crossing needs valid fused samples on
opposite sides within two seconds. Duplicate multi-camera evidence collapses
to one crossing.

Entering a confirmed blind section creates one token. Reacquisition at an
adjacent portal transfers or removes the compatible token. If an exit is
ambiguous, the oldest compatible token is consumed deterministically and the
section is marked uncertain. Counts never underflow.

Indoor tokens become uncertain after two seconds without evidence but remain
counted until a valid exit or explicit operator reconciliation. Edge restart
restores them as uncertain.

An outdoor-property token:

- may activate only outdoor fixtures whose
  `inferred_occupancy_eligible` flag is explicitly enabled;
- clears immediately at a confirmed property-exit crossing; and
- expires after the section's configured duration when an exit is missed
  (ten minutes by default).

The expiry releases demand and then uses the zone's normal off-delay.
Adapter-supplied elapsed time restores only unexpired outdoor tokens after
restart.

## Lighting semantics

Camera discovery and reconstruction cannot create `LightFixture` or
`LightZone` records. Initial and later lights come only from an explicit Home
Assistant entity selection. The local edge exposes authenticated candidate
telemetry in **Lights → Choose Home Assistant lights**. An operator selects
one entity at a time with **Add fixture**. Browsing has no side effects.

An added fixture is initialized from Home Assistant telemetry but remains
unmanaged until its classification and zone assignment are confirmed. A
runtime snapshot keeps separate fixture and zone values:

- fixture `desired_on`;
- each mapped zone's transition;
- `reported_state` (`on`, `off`, `unknown`, or `unavailable`);
- connectivity;
- automation/override mode;
- last activation reason; and
- observation timestamp.

Activation reasons are `direct_visibility`, `blind_occupancy`, and
`manual_override`. Manual modes are `auto`, `forced_on`, `forced_off`, and
`external_override`. Forced modes persist until Resume Auto. A Home Assistant
change not caused by LumenSight creates `external_override`, preventing a
control fight.

Commands are idempotent, recorded, and retried with bounded exponential
backoff. Reconnection reconciles desired against reported state without
replaying stale manual commands.

## Reconstruction and mobile capture

Mobile cameras are guided mapping sources only. Android uses CameraX with
ARCore capability detection; iOS uses ARKit scene depth when available and
AVFoundation RGB fallback. RGB-only input is accepted only through explicit
quality/pose gates. The optional edge-side Depth Anything V2 Small adapter uses
the exact v2.0.0 `depth_anything_v2_vits.onnx` artifact recorded in the model
manifest. Startup verifies both its 99,373,606-byte size and SHA-256 before
creating ONNX Runtime. FFmpeg performs bounded JPEG decoding outside the
portable core.

Depth Anything produces relative inverse depth, never meters. The adapter
accepts only frames carrying real phone pose and intrinsics with confidence at
least 0.8. At least two views must have 15 cm to 3 m of translation, textured
overlap, bidirectional photometric consistency, and a well-separated
deterministic reprojection-scale solution. A failed pose, baseline,
photometric, or scale gate returns an explicit pending reason. Only the
post-gate scaled `float32_meters` map can enter sparse TSDF fusion.

The phone writes each frame to an encrypted durable spool before upload.
`capture_id` identifies the pass, while every frame has a unique `frame_id` and
strict sequence. Frames are chunked, individually hashed, and deleted only
after an exact acknowledgement of capture, frame, sequence, and ordered chunk
hashes or a confirmed discard. If the final reply is lost, a property-scoped
receipt lets the phone confirm the pass after the edge has removed its
frames. A retry cannot rerun reconstruction for a retained receipt.

The edge performs sparse TSDF/depth fusion and emits revisioned preview
batches. Automatic patches are atomic and allow only reconstructed voxels and
structural surfaces. Any camera, section, portal, zone, fixture, binding,
policy, label, or protected authored-entity edit rejects the entire patch.
Fixed-camera tracks remain transient overlays.

## Live state and editor consistency

Runtime WebSocket clients resume after an `event_sequence`. The server closes
connections at 12 minutes so clients reconnect before Railway's 15-minute
limit. A gap or stale resume point forces a complete runtime snapshot.
After an edge restarts its connection, late messages, heartbeat replies
and close notifications from the old connection cannot affect the new one.

The native editor validates `--home` and `--endpoint`, rejects endpoint
userinfo/query credentials, and refuses credential flags. The account
credential and selected home's local-edge binding are read through the
platform secure credential provider. Runtime fan-out remains on the
authenticated cloud Protobuf WebSocket. The protected per-home edge binding is
the authoritative world read/write path. A cloud GET is a read-only fallback;
there is no cloud fallback for authored saves. The edge validates and activates
the staged bundle, advances the optimistic world revision with a durable
outbox record, and then completes or queues its edge-scoped cloud commit.

Live tracks, health, frustums, section counts, activation reasons, and fixture
desired/reported state are immutable overlays. They do not create a world
revision or dirty the project. Authored edits use optimistic world revisions
and route through the active edge. If the bound active edge is unavailable,
the managed home is read-only; a reachable cloud snapshot may still be viewed.

## Authorization and secrets

Roles are hierarchical:

| Capability | Owner | Manager | Viewer |
| --- | ---: | ---: | ---: |
| Read home/runtime state | yes | yes | yes |
| Configure cameras/lights and control lights | yes | yes | no |
| Reconcile occupancy | yes | yes | no |
| Manage members/invitations | yes | no | no |
| Pair/revoke edges | yes | no | no |
| Enable cloud camera inference | yes | no | no |
| Activate automation | yes | no | no |

Passwords use Argon2id. Owner registration requires verified TOTP. Recovery
codes are single-use and stored only as hashes. Access tokens are short-lived;
refresh tokens rotate and are stored hashed server-side. The desktop editor
supports direct login or browser authorization. Sign-out clears local
credentials first. The editor may renew an expired token solely to revoke
that session, without saving the renewal. Android tokens are protected
by Keystore-backed encryption and iOS tokens by Keychain.

Edge claim and local device pairing use one-time challenges plus Ed25519 device
keys. Invitations are single-use and expiring; no mail provider is required.
Revocation disconnects the corresponding live session and prevents refresh.
Account deletion requires a fresh proof and a review of current ownership.
Shared households keep another Owner, and a sole member must release any
paired edges before removing a private household. Personal exports use an
allowlist and exclude credentials and property payloads.

The shared redaction rule excludes camera URLs/passwords, Home Assistant
tokens, raw frames, model secrets, device private keys, and access credentials
from projects, command lines, logs, traces, diagnostic bundles, and crash
reports.

## Deployment and availability

The control plane is horizontally replicable when configured with shared
PostgreSQL, Redis, and snapshot storage. An edge is deliberately
property-scoped and active/standby is controlled by its lease.

The edge local API binds to `127.0.0.1:7341` by default. A phone requires a
property-LAN HTTPS reverse proxy and firewall rule; do not expose the raw edge
port to the internet. See [Deployment](deployment.md) for variables and startup
commands.

## Locked 0.9 boundaries

Supported:

- ONVIF Profile T/S IP cameras and manual RTSP;
- guided phone mapping;
- Home Assistant light entities;
- Android/iOS management;
- Linux x64/ARM64 Docker edges;
- multiple users, households, and homes;
- Railway-compatible control-plane deployment;
- live editor overlays; and
- Owner-opt-in encrypted cloud inference.

Not implemented in 0.9:

- USB cameras;
- vendor-cloud camera APIs;
- direct Matter or Zigbee commissioning;
- facial recognition;
- permanent phone-camera occupancy;
- raw-video recording; or
- camera/reconstruction-created lights.

The editor uses GitHub Releases or a configured local feed. Automatic
checks and background downloads have separate local permissions. Settings
writes are serialized across windows. The editor verifies package size,
format and digest before handoff. Local feed operators must trust the
publisher of the manifest.
