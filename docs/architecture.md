# LumenSight 0.9 architecture

LumenSight uses a hybrid cloud-and-edge design. The cloud coordinates people,
properties, revisions, and clients. Each property's edge owns camera and light
secrets, real-time inference, deterministic occupancy, and Home Assistant
commands.

## Components

```text
                       PostgreSQL
                    /  Redis
Desktop -------\    |  private S3-compatible bucket
mobile --------+--> control plane
editor --------/          |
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
- `server/docker-compose.yml` provides PostgreSQL, Redis, Silo object storage, migrations,
  and the control plane for local development.
- `server/Dockerfile` and `server/railway.json` provide the Railway service
  boundary.

The control plane never receives camera passwords, RTSP URLs, Home Assistant
tokens, device private keys, or ordinary raw camera frames. Every home has one
active edge lease and one world writer. Creating a home stores a deterministic
empty schema-v3 snapshot at world revision zero; its authored camera, person,
light-zone, and fixture collections are all empty.

Mutation receipts retain their event alongside the result. An idempotent retry
republishes the same event sequence after persistence, recovering from an
earlier fan-out failure. Consumers ignore already-applied sequences. Claiming
an occupied home requires local release even if another pairing code predates
the first claim. While a controller is unpaired, its pending status and
code deadline come from the remaining unused, unexpired offers. Clients
age that deadline locally even without a new event sequence.

A cold start reads the installation once. Migration 002 stores ordered records
and revisioned event slots scoped to each property. Normal writes compare the
records they read, retain exact command payload order and update only changed
records. A shared commit counter still serializes publication. A refresh merges
committed changes and evictions under that counter. A changed property catalog
can still require a full catalog write. For upgrades and reversal see
[Deployment](deployment.md#coordinator-upgrades).

Account and home reads check the current session and household role against
immutable repository records. A property selector receives only its requested
home in the homes collection and must authorize access inside the selector.
The repository detaches only the selected response. Home listings use a
per-request table of the user's roles and return summaries and lease state.
World downloads select the snapshot digest after checking household access
or the edge's credential, home binding and lease. Detail reads omit unrelated
accounts, discovery results, retained history and authored worlds.
Legacy replay copies only events newer than the supplied cursor.
The server converts response objects before JSON serialization. OpenAPI keeps
its schema spelling and binary responses pass through unchanged. The edge
and coordinator use the same JSON key converter. Within each message it
remembers at most 256 field names while preserving output key order and
collision behavior.

### Property edge

`edge/` is a Linux x64/ARM64 Node 24 adapter image. It owns all physical I/O:

- ONVIF WS-Discovery with Profile T preference and Profile S fallback,
  retaining the selected profile's media endpoint for stream requests;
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

The world cache publishes a validated directory and its source archive
with separate atomic renames. On Windows, the cache and active-world swap
retry short sharing conflicts. Persistent locks still fail the operation.
A retry can reuse an intact directory and finish storing its archive.

The edge starts `lumen_edge_oracle`, a line-oriented native adapter around the
deterministic core. Adapter-supplied monotonic and elapsed time makes checkpoint
restore deterministic. Network loss does not stop the current local world,
camera pipeline, occupancy engine, or Home Assistant reconciliation.
Failed startup closes acquired API, retry, process and store resources before
exiting with failure, including TLS configuration and listener-binding failures.

The cloud claim and local administration session are separate. An Owner claims
the edge to a home with a one-time cloud code. The desktop app then binds to
the edge's trusted HTTPS origin with **Bind local edge**; its
administrator token is supplied in a masked input and saved in a protected per-home session. Camera source JSON
travels from the desktop directly to the edge, never through the control plane.
Home Assistant `{base_url, access_token}` fields follow the same private
local path through **Connect Home Assistant**; validation must succeed before
the encrypted stored credential is replaced, and only redacted adapter status
is returned.
**Pair a phone** turns the local administrator session into a
single-use, home-scoped phone challenge without exposing the administrator
token to the app.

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
is frame-local and can affect only `dynamic=true` obstacles. Demand arriving
at an exact off deadline cancels the pending-off transition.

The edge estimates posture from projected joints. A seated pose requires
a bent leg with a reliable hip, knee and ankle on the same side. A second
complete, straight leg takes precedence. This estimate affects the In view
field of view and the zone timer. It cannot establish a clear ray by itself.
Each zone remembers the longest posture delay among people with clear
sightlines in the most recent frame that showed it. The first such ray stays
on the display. The [scenario rules](scenario-reference.md) give the factors.

Input time and delays use non-negative monotonic milliseconds. Deadlines that
would overflow saturate at the signed 64-bit maximum. A restored token may carry
a negative `entered_at_ms` offset in the new boot epoch to preserve its previous
age. Restored `last_observed_at_ms` clamps at zero. A restart neither refreshes
an observation nor restarts an outdoor expiry timer.
The reconstruction CLI also rejects negative capture timestamps before computing
the evidence span or modifying the world.

### Clients

All clients use the same home-scoped authorization and runtime model:

- `desktop/` is the Electron studio. Its sandboxed renderer loads bundled assets
  from an allowlist, and a narrow preload API calls private services in the
  main process. A second isolated window runs the light study without an
  administration bridge. The selected home's live stream coalesces redraws
  over 75 ms and is discarded when leaving that property. Live status and
  Overview share one connection. [Issue filtering](../shared/live-status.ts)
  runs against the last received snapshot. An absent eye-height result,
  including an omitted legacy field, stays unconfirmed. The editor owns
  its subscription only while its Live status page is open. Studio, the
  terminal and the phone resolve pinned readings from the selected property.
  A light pin follows both the fixture ID and the Home Assistant entity.
  A missing binding cannot supply readings or controls from a replacement.
  Studio Overview keeps 12 updates in memory with up to 50 individual fixture
  changes per update, including changes when the total reporting on stays
  constant. Service status checks can run once per
  provider concurrently. Connection changes and service actions remain exclusive.
- `cli/` serves both the Electron workspace and the native editor. The latter
  uses a bounded private process pipe. The [terminal dashboard](running-locally.md#find-a-light-or-sensor)
  is source-only. It rechecks the current property before sending a reviewed
  activation or occupancy correction.
  Stable and nightly sessions, service credentials, caches and editor recovery
  directories are separate. Window placement and panel layout use the
  running channel's profile. The controller remains the only live world writer.
  Studio channels share nonsecret preferences. Standalone editor update
  choices use their own `editor/preferences.json` across channels. Startup
  moves an older editor preferences file there before Studio reads its
  own settings. Both use a lock when saving. Imports keep local consent
  for automatic checks and downloads. Notifications are independent.
  A staged update belongs to the running profile and selected channel.
  Both desktop clients reject offers without a matching
  [saved-data family](../shared/releases.ts).
- The Services view uses Docker Compose with a fixed manifest or a project
  token restricted to one Railway environment. A local confirmation names
  the action and target. The app inspects the service again before acting.
  Stopping the coordinator stack leaves the property controller independent.
  Signing out or forgetting Railway retires its in-memory connection and
  pending requests. An uncertain change requires a new inspection before a
  subsequent operation. Last-known service status stays visible on failure.
  A pinned check compares observations within the same provider and
  environment. Removed services remain visible for comparison without
  controls. A change of environment invalidates the comparison.
- `mobile/` provides React Native Android/iOS account, home, camera, light,
  occupancy, and guided mapping flows. Strict TypeScript handles UI and client
  coordination; Codegen TurboModules retain native capture and secure storage
  under the New Architecture. Count edits live only in the selected property
  session. Saved pass filters do not change upload scope. Survey coordinates
  belong to a single capture and world revision.
- `lumen_editor_native --home <id> --endpoint <url>` shows the world plus
  immutable runtime overlays.

Both clients use [the public account contract](../shared/account.ts).
Session lists, revocation and personal export are scoped to the authenticated
user. The coordinator computes household impact from the current directory.
Deletion must verify fresh proof and the reviewed impact in a serialized
operation. [Protocol v2](protocol.md#account-management) describes the checks.
Local phone grants are independent of coordinator sessions. A bound Owner
can identify and revoke each paired grant by comparing its device fingerprint
with the phone. Local removal preserves encrypted passes. Rejected property
access clears the affected view and stops capture. Transport failures retain
last-known state until the next authorized read or event.

The native model editor remembers local file paths and normal window bounds
in the device profile. Its single background writer checkpoints immutable
edits after three quiet seconds or thirty seconds of continuous changes.
A clean save, undo back to the saved world or confirmed discard retires
the current automatic copy. The user can reopen an interrupted session as an
unsaved local layout. This never writes to the installed world, publishes a
revision or restores a server session. A local save compares the originally
loaded manifest under the same project lock that commits the replacement.
A missing project or a concurrent save leaves the conflicting changes dirty.
An explicit Save As to a different project remains available.

Cutaway uses a single authored floor to identify the near facade and
ceiling. It excludes those surfaces from rendering, picking and snapping
while keeping selected objects visible. Lighting still uses the full world.
Seeking backward reconstructs the recent fixed-step observations within
the longest editor off delay. Adding a walk to the untouched local demo
uses the same undoable transaction as an authored path.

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

The edge accepts only a matching home, camera and frame sequence, at most 256
poses and a 512 KiB JSON reply. Each pose needs a finite bounding box, a score
and 17 validated keypoints. Redirects, malformed replies, stale camera runs or
revoked consent cannot supply observations. The controller reports degraded
health after inference failure.

On shutdown, the worker drains HTTP requests and waits for model calls even
when a client has disconnected. Only then does it release the ONNX session.
See [worker operations](deployment.md#optional-cloud-inference-worker).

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
- every required fixed camera passes calibration validation. A home with light
  zones needs an eye-height fit. The controller revalidates source credentials,
  source generation, lease, local calibration and the installed model. The local
  readiness check, promotion and active world replacement read the encrypted
  source again in the same catalog check. Missing or unusable credentials
  block the change with `camera_credentials_unavailable`. The check never
  contacts the camera. Pausing remains available even after credential loss.

The Owner can compare the coordinator and controller readiness responses at
`GET /api/v2/homes/{home_id}/readiness`. Both use the same catalog binding
and section coverage checks. They attach [bounded examples](protocol.md#local-edge-administration-and-phone-claim)
to blocker codes. A bound camera needing a fit appears once under its catalog ID.
Studio can open a matching camera or light and discards the verdict when
the property, revisions or relevant device evidence changes. Managers and
Owners can request the coordinator's checks from the phone and the native
editor. A readiness preview never authorizes a change.

Activation checks use the checksummed active schema-v3 records and current
edge catalog. Fixture assignment requires the authored fixture and confirmed
zone to reference each other. A caller cannot bypass those checks by sending
an arbitrary zone ID or a readiness flag. When a client supplies the world
revision it reviewed for activation or occupancy correction, the coordinator
compares it before queueing the command in the same transaction. It also
checks the reviewed section count and controller ID on corrections, so a
delayed submission cannot follow a controller handoff. The edge checks
its local world and readings again before first application,
serialized with world replacement. A full sync cannot promote a newer
local world to Active while its upload is pending. Replaying an accepted
request returns its original receipt even after newer readings arrive.

Only a current applied receipt proves
the controller changed mode. Keep `lifecycle` (requested), `applied_lifecycle`,
`applied_config_revision`, `lifecycle_status` and `lifecycle_error` distinct.
A locally acknowledged emergency pause fences stale activations and requires
a new authorized revision. Studio checks the bound controller’s property ID,
Shadow mode and next configuration revision before showing **Local Shadow**.
This session receipt stays separate from the coordinator snapshot. A queued
edit or a live connection cannot clear it. The same applied Shadow revision
or a later applied mode supersedes it. Replacement, sign-out and account
changes discard the old binding’s receipt.
On a transport failure during startup, Studio can review a local pause
without inventing a live property. The protected proof binds a login,
property, household and controller to a verified Owner. The local review
checks a live lease and expires after two minutes. Access denial, replacement
and release invalidate it. If protected writes are unavailable at a known
denial, `session.json.pause-denials` retains only digests of the revoked
binding generations until the next protected write. An outage cannot prove
that a previously unknown remote revocation has or has not occurred.

The explicit emergency setting `LUMEN_EDGE_ACTIVE_LEASE=false` prevents
reactivation for the life of the process. Releasing a writer persists its
loss of authority. A running controller can keep capturing locally until
the service is stopped.
A replacement starts in Shadow with no inherited camera consent or sensor fits.

Publishing an inspected world removes readings for deleted zones and
sections at both the controller and coordinator. Delayed telemetry cannot
reintroduce those IDs into the published model. Retained fixture assignments,
overrides and device feedback stay separate. Restored zones need a new
reading before a client can report their state. After the latest world
upload, the edge sends a fresh snapshot so readings initially filtered
against an older world can appear without waiting for another change.

Applying `shadow` on the edge immediately cancels pending physical-command
retries. Cloud lifecycle receipts acknowledge queued requests; disconnected
edges keep their last applied lifecycle until delivery resumes.
If edge-side validation rejects activation, the control plane automatically
advances a safety revision, returns to `shadow`, and queues a full shadow
sync. Lifecycle changes and all configuration mutations are audited.

Cloud world uploads and downloads have a 30-second deadline covering both
headers and response bodies. A stalled transfer releases local world operations;
committed uploads remain in the durable outbox for retry.
Downloads admit at most 64 MiB and upload receipts at most 64 KiB; HTTP errors
and oversized responses cancel the remaining response body.

The desktop service and native model editor coordinate protected session reads and updates with
the same per-session filesystem lock. Contention fails after ten seconds.
Recovery removes a marker only after verifying its owner has exited. The desktop
service checks for a live owner before attempting an atomic rename, which is
still the only way to acquire the lock. It retries Windows sharing conflicts
during acquisition and retries cleanup up to three times without replaying
the session update.
Authentication generations and conditional token updates prevent
delayed sign-in, refresh, or binding replies from overwriting newer account
choices. Both clients must be upgraded together to participate in this protocol.
Each Keychain/Secret Service save uses a fresh credential reference and publishes
the session envelope last, then removes the previous reference. A helper that
outlives its parent cannot overwrite the current credential; an interrupted
publication may leave an unreferenced credential in the provider.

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
   with a durable offline-outbox item. The same transaction removes runtime
   telemetry for zones and sections absent from the replacement world; a
   failed transaction preserves the prior world and telemetry.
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

Server and edge validation preserve the native FNV-1a 64-bit checksums using
two exact 32-bit words, avoiding per-byte large-integer allocation on large records.

Quoted text fields preserve embedded newlines, quotes, and backslashes when
saved and reopened. Camera pose, intrinsics, and frustum coordinates must be
finite even before calibration; invalid edits are rejected before publication.
Spatial edits enforce the same finite coordinates, confidence/occupancy ranges,
voxel address limits, and mesh index bounds as the loader. Invalid transactions
publish no partial edits; saving an invalid snapshot preserves the committed project.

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
API. The desktop service accepts source fields only through its private input pipe and returns no
source fields. The authored cloud camera ID, pose, source kind, and
cloud-inference consent remain authoritative.
Camera replacement validates the source before staging a fresh encrypted secret.
Catalog publication and its command receipt commit together under the home's
world-mutation queue. Failure preserves the previous binding; retired-secret
cleanup cannot turn a committed replacement into a reported failure. Abrupt
termination before publication may leave an unreferenced encrypted secret.

In Cameras, mark at least four surveyed floor correspondences in the
normalized 640 × 640 RTMO image. Include floor elevation and camera forward.
For eye height, add at least three measured raised points at distinct positions.
An adapter supplying original image dimensions must apply the same centered
letterbox transform. A floor-only fit can locate a person for tracking. Only
a vertical solve with credible facial and foot evidence establishes an eye
origin. Camera replacement invalidates calibration and cloud consent.
Calibration requests and results preserve the camera's connection state and last
frame time. Solving supplied correspondences does not establish that an offline
camera has connected or delivered a new frame.

The decoder assembles each RGB frame without repeatedly copying the received
prefix. It wakes a waiting consumer on complete frames or stream termination.
Under overload it reuses buffers only from dropped, unconsumed frames;
frames already delivered to inference retain their bytes. Decoder input-pipe
failures reject the camera stream instead of terminating the edge process.
The default camera pipeline samples a low-resolution stream at up to 5 fps.
Sampling starts at the first decoded timestamp. A slower camera contributes
only its actual frames. The sampler never duplicates one to fill a gap. Both
FFmpeg input layers use a 300 ms analysis window and a two-frame rate probe.
Single-threaded decoding avoids buffering a host-dependent number of frames
before the first observation. The controller retries a silent 5 fps feed after
three seconds. These settings do not change the freshness of a decoded frame.
Frames are normalized into 200 ms fusion epochs. The supervisor rejects late
epochs before inference and checks again after asynchronous processing. Each
epoch retains the latest complete frame from each camera, including empty
frames, so buffered arrivals cannot count the same camera twice. The first
contribution opens a separate collection window for that home and epoch.
Later frames in the same epoch keep its deadline. A newer epoch flushes
older ones for the same home in timestamp order.

On both the controller and the optional worker, each RTMO session uses up to
four CPU threads for individual operations, capped by the parallelism available
to Node. This keeps a large host from allocating a full set of model threads
inside a small service container. Local inference owns one input array per
in-flight call. It zeroes the array on success or failure and keeps at most
two idle arrays per session (9.375 MiB total), with a 30-second sweep. The
cloud worker keeps its separate admission and memory handling rules.
RTMO keypoints supply anonymous body pose.
Ankle contact anchors tracking and portal crossings. The live oracle uses
`OBS2` with an independently measured
eye point and a per-axis error bound of at most 0.25 m, or explicit unknown
sight. Reachable checks a direct path to the zone regardless of head bearing.
In view also checks range and the observed head-direction cone. This is an
estimate of visibility, without pupil tracking or personal identification.
Neither live policy activates through a mirror. The oracle and scenario
traces include `error_m` only when an eye origin and its bound were supplied.
The inspector checks the origin and policy before displaying precision,
including when older controllers return a placeholder zero.
Buffered observations are checked against the current camera run again before
core submission. Stopping, removing, or replacing a source discards its stale
contributions while preserving other cameras and empty clock-advancing epochs.
Source replacement starts a new decoder even while the old inference settles.
Local and cloud RTMO decoders retain input-image pixel coordinates, including
fractional values near image borders; they never infer normalized units from
individual coordinate values.
They filter detection scores before materializing keypoints and read tensor
elements directly, avoiding whole-output copies into boxed number arrays.
Camera health remains connecting until a fresh local epoch succeeds in the
native core. Later successful local processing can restore degraded health,
but acknowledgements from stopped runs or preceding a newer failure cannot.
Unchanged successful health does not produce per-frame durable events.
The supervisor classifies failures with [shared camera codes](../shared/camera-health.ts).
An authentication failure stays visible through the no-frame timeout.
Repeated failures still invalidate older successes when the health report
is rate limited. Fresh successful processing clears the issue. Authorization
for cloud inference remains separate from the observed processing path.
Unprojectable detections, including floor contacts on the perspective horizon,
are discarded individually so valid observations and later frames continue.

After one second without sensor input, the supervisor advances the clock with
explicit missing epochs. The calibrated inventory survives decoder failures.
An empty epoch confirms absence only when every calibrated camera in that
home contributed and every detection could be localized. An incomplete epoch
with no usable observations sends `FRAME_UNKNOWN`. With usable observations
it sends `FRAME_PARTIAL` to a native oracle advertising `partial_frames`.
Clear sight from a working camera still wins. Otherwise a missing camera,
staggered sampling or a failed projection leaves sight uncertain.

On each startup the edge checks the oracle's `PING` reply for
`compact_frames: true`. With that capability it appends `COMPACT` after the
observation count on `FRAME`, `FRAME_PARTIAL` and `FRAME_UNKNOWN`. The reply
keeps the timestamp, occupancy, zones with sight, and checkpoint. The engine
still processes every transition. Requests without the option also receive
tracks, rejected observations, fixture states and commands.

Unknown sight cannot start a lamp. A zone previously lit by sight waits for
the longer of its off delay and a six-second uncertainty hold measured from
the first loss. Repeated losses cannot extend that hold. A confirmed empty
epoch removes the extra hold. The supervisor flushes mature epochs first
and keeps time generation outside the core. Native processing admits one
active epoch and at most three pending epochs; overload drops older pending
work and reports degraded state instead of accumulating camera observations.
Decoded frames retain their arrival timestamp while queued. After an unexpected
native-process failure, new demand retries startup with bounded backoff and the
persisted occupancy checkpoint. Explicit shutdown does not restart the process.
Unchanged occupancy checkpoints do not append duplicate durable events; new
evidence and occupancy transitions remain observable.
The edge commits native frame changes inside a SQLite transaction in WAL mode
with `synchronous=NORMAL` and a five-second `busy_timeout`.
Occupancy, zone and light changes, outbox events and the restart checkpoint
commit together before physical dispatch. Commits survive process crashes
without waiting on a disk sync on every 200 ms tick; authority handoffs,
pairings, mobile sessions, command receipts, queued world commits, and
world-cache pruning run an explicit full-sync durability fence
(`PRAGMA synchronous=FULL`) so critical state reaches disk before returning.
Sudden power loss can still roll back the newest unsynced runtime frames or
events since the last checkpoint or fence. Repeated fresh or missing-input
frames with unchanged occupancy and demand can reuse an empty checkpoint.
With no tokens, restore has no timestamps to rebase. The edge skips the
write lock only within the same session, source and authority, with monotonic
time and no intervening writes on any connection. On missing input it can
also verify the saved row, home revisions and event sequence under the lock.
New evidence, changed demand, source transitions, reconciliation, tokens and
unknown checkpoint fields still persist. Live sight and vacancy checks keep
running. A failed write rolls back the frame before actuation.
A Home Assistant report and its outbox event commit together. The edge
settles pending command attribution only after that commit succeeds.
A failed send schedules a retry before recording the unavailable status.
If demand reversed, a late report of the earlier command still belongs to
the controller, even when that status transaction failed. Returning to
the previous target after a refused reversal restores any outstanding
request for that target, even if the resend fails. A reconnect snapshot
matching a refused command cannot cancel the retry while an earlier
command may still arrive. Once the last outstanding report arrives,
reconcile against the observed state and let the next manual change
establish an external override.
During long cloud outages, replaceable runtime telemetry retains the latest
4,096 event-sequence window per home. Older telemetry recovers through current
persisted snapshots; configuration events and world commits retain their journals.
Cloud replay tracks a bounded window of outstanding event IDs per connection
(up to 32 protobuf messages, or 128 events in a JSON batch by default).
Events appended in one synchronous burst wake delivery once, after the
transaction settles. Each event keeps its own sequence and acknowledgement.
Routine notifications and acknowledgements send only new
rows in that window. Unacknowledged rows retry after five seconds. Reconnection
and an accepted recovery snapshot allow retained rows to replay, and only exact
event acknowledgements remove them from the durable outbox. The edge groups
receipts for sent IDs arriving in the same event-loop turn into SQLite
transactions of at most 128 IDs. Disconnect and shutdown commit any receipts
already received; rows from a failed transaction remain available for replay.
Native frames read occupancy for the included sections in one home-scoped
query and preserve the order of repeated changes to a section or zone.
The edge reuses prepared statements on each SQLite connection. When only
occupancy evidence advances, the edge can persist it and its events without
reloading unchanged zones and fixtures. Reuse requires a committed frame,
matching demand, home, source, session, authority and dispatch gates.
Under the write lock the edge checks the database version and connection
write count, accounting only for direct occupancy, event, acknowledgement
and pruning writes. Trigger effects remain visible. A changed lighting row
invalidates reuse even during occupancy staging. Nested transactions disable reuse.
Sight and restart checkpoints follow their own rules on every frame.
Camera processing reuses a verified home-scoped camera row only during
synchronous work. It rechecks source and calibration after asynchronous work
before accepting an observation.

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
restores them as uncertain, without track associations. A new sighting cannot
claim a recovered token solely by reusing a pre-restart track ID.

An Owner or Manager can request a corrected count from 0 to 10,000 for
a confirmed blind section using portal inference. The coordinator checks
the published section and reported policy. A queue receipt never replaces
a reading. The controller checks its current world and applies the change
through the occupancy engine. The coordinator retains up to 32 outcomes
in acceptance order for the current writer. Correlation uses a public
correction ID scoped to the property, writer and request. A controller
reply updates that outcome and publishes an event, independently of any
later change in the observed count. Pending corrections cannot be evicted.

An outdoor-property token:

- may activate only outdoor fixtures whose
  `inferred_occupancy_eligible` flag is explicitly enabled;
- clears immediately at a confirmed property-exit crossing; and
- expires after the section's configured duration when an exit is missed
  (ten minutes by default).

The expiry releases demand and then uses the zone's normal off-delay.
Zero-duration outdoor occupancy expires immediately, including at time zero.
Adapter-supplied elapsed time restores only unexpired outdoor tokens after
restart.

## Lighting semantics

Camera discovery and reconstruction cannot create `LightFixture` or
`LightZone` records. Initial and later lights come only from an explicit Home
Assistant entity selection. The local edge exposes authenticated candidate
telemetry through **Choose Home Assistant lights**. Listing candidates does not
add anything. Studio and the editor keep the original signed selection in the
desktop service until confirmation and bind it to the reviewed controller and
configuration. Already selected entities lead to their fixture controls.
The managed editor uses the selected Home Assistant entity to bind a model
record. A binding change clears its management flag and preserves the
reciprocal mappings for review.

Only the Owner may retire an unmanaged, unassigned selection in Auto.
The writer must be online, caught up and confirmed in Shadow. The server
checks the writer, revisions, entity, pending commands, model fixture IDs,
entity references and zone mappings together. The change queues a full
catalog sync and leaves the physical device in Home Assistant.

Outdoor inferred demand retains its section provenance through the native
oracle and edge. Sharing a zone with an eligible outdoor fixture cannot opt an
indoor fixture into outdoor occupancy; direct visibility and manual modes
continue to apply independently.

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

A successful Home Assistant catalog read marks absent entities unavailable.
Catalog application is fenced against newer connections and reconciliation
passes; live observations received during a pass take precedence over its rows
and missing-entity results.
During a failed read, cached telemetry is retained only for the same entity;
rebinding a fixture cannot transfer the previous entity's reported state.
If one device returns from unavailable or unknown while the connection
stays open, a conflicting forced setting is reconciled through the usual
lease and lifecycle checks. Auto waits for fresh demand. Returning from
an outage cannot by itself prove someone moved a wall switch.

Permanent On or Off settings follow the fixture. A rebind clears temporary
holds and wall-switch overrides and waits for fresh demand on the new device.

Activation reasons are `direct_visibility`, `blind_occupancy`, and
`manual_override`. Manual modes are `auto`, `forced_on`, `forced_off`, and
`external_override`. Overrides persist until Resume Auto by default. In Auto, a
managed light enters `external_override` when it changes between known on
and off states against demand and no pending request explains the change.
The per-fixture wall-switch setting applies to future external changes.
Each new hold gets its own identity, even if the mode is unchanged. The
coordinator compares the reviewed identity, mode and configuration inside
the write transaction. Resume all checks the complete property set and the
controller rechecks individual identities before releasing them.

The coordinator assigns timed forces an absolute deadline at acceptance.
The edge timestamps external holds locally. The edge stores the deadline with
the override, restores timers on restart and can release a hold offline.
An expired delivery cannot send a forced value. An empty-room hold requires
a committed fresh frame with confirmed zero occupancy in every assigned
section and an inactive reading for every assigned zone. A pending-off
zone, missing evidence, uncertain coverage or a count correction alone
cannot end the hold. The next fresh evaluation after release supplies Auto
demand. Shadow, ownership and lease gates still apply.

A command request does not confirm a physical change. The adapter waits for a
matching observation and uses a shared state read before retrying with bounded
backoff. During a reversal a delayed report matching the older request cannot
cancel the newer intent.

The adapter receives state reports without a command ID. Suppose Home
Assistant accepts an on request without reporting it, refuses the next off
request and still reports off on reconnect. If someone switches the lamp on
now, the controller can mistake that change for the delayed on report and
retry the off request. Force On and Force Off set explicit overrides.

A pending-off hold may sustain an already-on lamp. Only fresh eligible demand
can initiate automatic output on a previously off lamp after promotion, lease
replacement, world replacement or Resume Auto.
Home Assistant observations look up the current light through a home/entity
index, avoiding a full catalog parse for every light during reconnection.
Reconnect applies observations in order before sending up to 16 independent
commands at a time. Dispatch uses the lease held after the catalog read and
stops claiming work on a connection or lease change. A service receipt still
requires physical confirmation.
Credential replacements serialize validation, encrypted persistence, and
transport installation so the live connection agrees with the saved credential.
If the validated connection drops during credential persistence, installation
reports degraded state and reconnects using the newly saved credential.
The property-edge API and runtime validate lifecycle and manual-mode values
before persistence, command receipts, or device work. External overrides remain
observations, not an operator-selectable manual mode.

The portable engine compiles fixture-zone relationships once for its immutable
world, preserving deterministic zone order and OR demand. Runtime evaluation
visits only each fixture's mapped zones. The first evaluation initializes all
fixtures. A later individual report or mode change updates that fixture alone.
Each frame evaluates every zone before settling deadlines at that timestamp.
A transition or change of reason recomputes fixture demand, including shared
zones. An unchanged active set and reasons need no fixture pass.
The edge builds section, portal and zone lookups for each readiness check.
The server indexes shared fixture assignments for the duration of a multi-light
check. The desktop editor also checks zone membership once per assignment batch.
Managed activation still requires confirmed reciprocal assignments at the
server and edge boundaries.

Physical acknowledgements run independently of camera-frame processing. A
completion updates only the command it still owns, and actuation rereads the
latest fixture configuration. Explicit light batches validate every candidate,
recheck the revision after discovery, and commit in one transaction.

Edge command replay checks the home, operation, arguments and any expected revision
before returning either an in-flight or durable receipt. Reusing a key for a
different request returns a conflict and cannot report another operation's success.
The coordinator keeps completed command identities for retries. When reserving
or settling a single pending command, it copies the immutable list once and
persists only the changed position. A withdrawal or reordering that touches
other records uses the full property queue. Other properties retain their order.
Camera calibration, removal, cloud consent and light configuration commit their
catalog changes, revision, outbox event and replay receipt in one transaction.

## Reconstruction and mobile capture

Mobile cameras are guided mapping sources only. For each additional pass the
operator registers the rear lens using three surveyed positions. The controller
checks the alignment, final acknowledged sequence and base revision before
offering a sampled preview. Approval names the exact review digest. A cancelled
pass, expired upload, changed catalog or stale review cannot publish a partial
world. [Mobile mapping](mobile.md#guided-mapping-pass) covers the field procedure.

Android uses CameraX with
ARCore capability detection; iOS uses ARKit scene depth when available and
AVFoundation RGB fallback. RGB-only input is accepted only through explicit
quality/pose gates. The optional edge-side Depth Anything V2 Small adapter uses
the exact v2.0.0 `depth_anything_v2_vits.onnx` artifact recorded in the model
manifest. Startup verifies both its 99,373,606-byte size and SHA-256 before
creating ONNX Runtime. FFmpeg performs bounded JPEG decoding outside the
portable core.

Depth Anything preprocessing uses a direct lookup table for native 518×518
frames and a cached separable two-pass cubic resize for other sizes, falling
back to the reviewed 4×4 accumulation order whenever a value sits near a
Float32 rounding boundary so normalized tensor values stay bit-identical. Both
RTMO and Depth Anything reuse bounded, zeroed input pools and select the
fastest available platform ONNX execution provider (`directml`/`dml`, `cuda`,
`coreml`, `cpu`, overridable via `LUMEN_ONNX_EXECUTION_PROVIDERS`), warming up
GPU sessions before serving frames and falling back automatically to CPU when
hardware providers are absent or fail repeatedly.

Depth Anything produces relative inverse depth, never meters. The adapter
accepts only frames carrying real phone pose and intrinsics with confidence at
least 0.8. At least two views must have 15 cm to 3 m of translation, textured
overlap, bidirectional photometric consistency, and a well-separated
deterministic reprojection-scale solution. Photometric scale fitting
precomputes relative view transforms and source samples once per frame pair
before sweeping candidate scales. A failed pose, baseline,
photometric, or scale gate returns an explicit pending reason. Only the
post-gate scaled `float32_meters` map can enter sparse TSDF fusion.
When no selected pair of camera positions meets the translation requirement,
the edge stops decoding and running depth inference after two usable frames
establish the baseline failure. If fewer than two frames can be prepared, it
retains the pose or inference failure reason.
Each prepared frame computes its texture statistic only when needed and caches
it across pair comparisons, preserving Float32 values and accumulation order.
Only decoded dimensions remain after preparation; unused RGB buffers are released.
The adapter checks the sample count against the scaled depth dimensions
before writing the exact Float32 range in little-endian order. On little-endian
hosts it writes a view into the inference result, including any byte offset.

The phone writes each frame to an encrypted durable spool before upload.
`capture_id` identifies the pass, while every frame has a unique `frame_id` and
strict sequence. Frames are chunked, individually hashed, and deleted only
after an explicit accepted acknowledgement of home, capture, frame, sequence,
and ordered chunk hashes. The edge capture spool runs SQLite in WAL mode with
`synchronous=NORMAL`, commits each frame acknowledgement atomically, throttles
periodic expiry scans during rapid uploads while still enforcing retention and
quotas, and runs a full-sync durability fence when sealing or cleaning up a
capture (sudden power loss before sealing can roll back recent unsealed frames).
Journal mutations and capture start/finish/cancel are
serialized, including startup frames and in-flight upload completion.
The edge rejects empty chunks and freezes frame metadata at its first accepted
completion. Exact retries remain valid, including after restart; changing
metadata or adding chunks to an acknowledged frame requires a new frame.
Legacy spool migration freezes frames whose recorded chunk count is complete,
preserving their existing metadata. A legacy frame still awaiting metadata
must be captured again under a new frame ID.
Chunk admission and frame completion read a small capture-session summary for
ownership and state checks. Routine start and retry acknowledgements are compact. Full ordered frame and
chunk lists are reserved for explicit resume requests. The mobile journal
retains exact hashes until the matching acknowledgement.
Quota accounting uses transactionally maintained per-session byte totals;
admission sums the bounded session catalog rather than all chunk records.
Cancelled captures expose no frame acknowledgements. Cancellation, purge, and
retention cleanup checkpoint that state before deleting payloads, reserve the
capture ID during cleanup, and keep its bytes charged until deletion succeeds.
Reopening completes interrupted cleanup. Failed cleanup can be retried without
restoring cancelled acknowledgements. Unambiguous legacy staging directories
with indexed payloads are restored on reopening; ambiguous directories are
preserved and stop startup for repair.
During reconstruction, the edge verifies each chunk's recorded size and SHA-256
as it assembles the frame in one buffer. A damaged chunk stops reconstruction.
The edge runtime retains a capture while reconstruction is queued or consuming
its frames. Automatic expiry skips that capture until the operation finishes or
fails; explicit cancellation remains available. The hold reserves the capture ID
against reuse and is released on every exit. It belongs to the single spool-owning
edge process and does not extend across a restart or coordinate other processes.
Before accepting uploads after restart, the edge reconciles controlled chunk
files in live capture directories under the database write lock. It removes
unindexed chunks left by an interrupted write, preserves acknowledged payloads
and unrelated files, and does not follow symlinks. This adds a startup scan rather
than work on every chunk admission.
Capture and frame IDs retain their exact spelling but cannot differ only by
ASCII case, preventing distinct database identities from sharing a directory on
case-insensitive filesystems. Existing identifier syntax remains unchanged.
Startup checks legacy identities before recovery or cleanup and stops if
they conflict; existing payload paths are not renamed or merged automatically.

Home changes and logout finish the active pass and fence late callbacks; only
the selected home's encrypted journal uploads. Native producers reserve one
frame before encoding and wait for its exact JavaScript receipt acknowledgement;
up to eight received frames can wait for encryption. Upload deadlines limit
stalled network work. Terminal camera failures finish the matching interrupted
pass while preserving committed frames. A spool failure interrupts capture
without advancing the durable sequence past the failed frame.
Malformed journals stop recovery before cleanup, preserving encrypted frames for
repair. Successful recovery removes abandoned native atomic-write staging files
after validating all journal references and committed ciphertext. On the phone,
Android and iOS hash each nonempty sealed chunk locally in 64 KiB blocks and
return only the digest to JavaScript. Recovery writes the manifest only to
initialize or migrate it, restore a backup, or mark an active pass interrupted.
Upload still verifies the sealed and decrypted bytes before transmission.
Mobile HTTP operations have a 30-second deadline covering headers and
body, so stalled pairing or control requests cannot hold a lifecycle indefinitely.

The edge retains a home-scoped completion receipt after removing a finished
pass's payload. A retry returns the original decision, revision, and preview,
including after a restart or lost response; cloud synchronization may advance
from queued to complete. A committed receipt is stored with its world revision and
outbox transaction, so notification failure cannot fuse the same pass twice.
If upload completion precedes a reconstruction failure and no receipt exists,
starting the retained pass again resumes its immutable completed upload. Mobile
can then retry finish after recovery; this does not reopen chunk admission or
extend the existing payload retention policy.

Only frames contributing valid sampled depth count toward reconstruction's
minimum frame count, evidence duration, and viewpoints. Empty depth does not
invalidate an otherwise stable pose, but cannot supply missing depth evidence.
Capture transforms must be finite rigid poses; scaled, reflected, sheared, or
projective matrices are rejected before fusion, with tolerance for sensor rounding.

Phone depth samples are axial distances. The capture adapter applies calibrated
depth-to-RGB crop intrinsics, then converts them to ray ranges in the native
camera basis before fusion. Unsupported crop transforms are rejected. The
native reader consumes all rows and padding in blocks of at most 64 KiB.
It converts only the mirrored pixel coordinates on the fusion sampling grid.
Projection still uses the original image dimensions and intrinsics. A short
row, trailing bytes or an incomplete manifest stops the import. The portable
reconstruction API and synthetic renderer retain their range convention.

Native readers and writers hold an OS-owned project lock through recovery and
access. A save compares the actual file bytes under this lock. It backs up and
atomically replaces changed records, publishing the manifest last. Unchanged
records belong to both generations. Recovery verifies them before restoring
any changed files. If an expected unchanged file is missing or corrupt,
recovery preserves the journal and refuses to publish a partial world.
The editor reads both the original recovery journal and version 2, which
marks unchanged records. The project schema remains v3. Recover interrupted
saves with the current editor before downgrading. Process death releases the
lock. Read-only loading adds no project files.
Capture files are preserved. Each project remains a single-writer workspace;
packaging and edge/cloud readers reject unfinished
save journals. The voxel grid uses a fixed 0.05 m base cell size; incompatible
manifest scales are rejected instead of silently reinterpreting geometry.
Planar surfaces require finite, nonzero-area outlines. Spatial queries support
concave polygons and either winding. For large outlines, bounds on consecutive
edges exclude groups outside the sightline or its uncertainty envelope.
When a chain lies wholly to the right of the projected sample, its endpoints
determine whether it contributes an odd number of crossings.
Compiled spatial queries retain voxel keys and format object IDs only for
competitive ray hits. Hits carry the original voxel key back to editor picking,
avoiding a second voxel scan while preserving ignored-object and equal-hit order.
The world library and its consumers round cell bounds consistently. Fusing a
multiply and add in just one path can move a face by one representable value,
so the native build disables that contraction for inline geometry as well.
A hierarchy of occupied voxel ranges spans chunk boundaries, allowing ray
queries to skip whole groups of chunks. Large sets of stationary objects
use the same traversal, partitioned by position because object IDs need not
reflect proximity. The editor and synthetic depth renderer reuse these bounds
for the lifetime of an immutable snapshot. Index storage grows linearly
with cell and object counts. The voxel index builds in linear time. Splitting
a set of n objects by position takes O(n log n) time on average and can add
work to the first pick after an edit. Small object sets use a direct scan.
Queries visit the nearer range first and use the original map order to
break ties. Large exclusion lists are indexed only for repeated lookups
within a query. People are evaluated separately so editor picks follow the
playhead. Hidden people are excluded before sampling.
Edge authored edits, reconstruction, and cloud world updates
share a per-home mutation queue, and validate a staged native candidate before
committing the active revision, digest, and offline outbox. Serving switches
after the database transaction commits. Failed preparation, readiness, or
database writes roll back staged files and the uncommitted catalog transaction;
cloud-sync readiness checks evaluate the candidate's configuration. Cloud sync
prepares downloads, native readiness and Home Assistant observations before
publishing the catalog. It rejects changes to local configuration, world revision,
lifecycle or edge authority during preparation, preserving acknowledged local
commands and their receipts instead of restoring an older catalog over them.
On restart the controller opens the cached world named by the committed SQLite
digest. Before accepting commands it removes abandoned directory swaps and
unqueued upload files for that property. It checks the current and rollback
bundles first and leaves recovery copies in place if a checksum cannot be
verified. An explicit external world path bypasses this cleanup.
The edge compares incoming configuration and world revisions independently.
A newer world can arrive with an older catalog, and a catalog update can arrive
after the edge has already advanced the world. An in-flight authored save or
reconstruction loses authority if its lease is released and granted again.
World uploads use one sender and keep draining revisions committed during an
earlier upload. Failure preserves the failed revision and later revisions for retry.

The edge performs sparse TSDF/depth fusion and emits revisioned preview
batches. Private voxel accumulation stores active cells in flat chunk bricks
with a cached camera-space ray table; multi-frame reconstruction CLI passes
fuse fixed frame blocks in parallel and merge them in ascending block order.
At most 32 workers reuse one accumulator and calibration cache each. Each waits
for its previous block to merge before reading the next one. This bounds
intermediate grids by worker count and preserves voxel values and key order.
The metric-depth adapter sorts accumulated cells into a compact sorted grid,
releases the accumulators and merges the sorted result into the private
candidate. It uses the same evidence
thresholds and protected-cell checks as generic patches. It validates the
merged candidate before publication. Published voxels, previews and edits
retain key order. Automatic patches are atomic and allow only reconstructed voxels and
structural surfaces. Any camera, section, portal, zone, fixture, binding,
policy, label, or protected authored-entity edit rejects the entire patch.
Fixed-camera tracks remain transient overlays.
The metric-depth reconstruction CLI does not count distinct camera viewpoints;
that policy check applies only to nonmetric patches in the generic core.
The editor can include occupied reconstructed voxels in a preview. The editor
and oracle checksum and parse saved voxel records in bounded chunks. The editor
builds grid pages as it reads. Legacy files with unordered records or unusual
spelling use a full, independently checksummed compatibility read. The live
oracle validates the records without retaining the grid. It uses the reviewed
world geometry, including exact concave and oblique surface outlines and box obstacles. Raw reconstruction voxels alone do not
establish a physical occluder. A static supporting face may meet ground contact
without hiding the person. Eye tests use the full eye error envelope, with a
clear witness or a proof of blockage. An inconclusive aperture search returns
uncertain. The obstacle index splits each range in half, so a bounded stack
can visit the nearer child first while retaining stable tie ordering. The
engine evaluates zones, sight records and timers in the same immutable ID
order, avoiding two tree searches per zone on every frame.

The cache retains the installed world, one rollback generation and all unsent
edits. A new commit stops before installation at 32 queued versions or 256 MiB
of queued compressed data. The controller checks the bytes, hash and next
revision before accepting an upload receipt. Restoration republishes the
previous digest as a new checked revision while automation is paused.

## Live state and editor consistency

Editor path-density plots validate the authored path once and interpolate only
positions for their bounded samples. A preview seek validates each active
person's path once and evaluates pose and gaze at every required fixed tick.
Standalone pose queries validate their input independently. Until a preview
contains both an active person and a light zone, zones stay off and the editor
skips voxel occluder construction and lighting replay.

Runtime WebSocket clients resume after an `event_sequence`. The server closes
connections at 12 minutes to enforce the same reconnect policy on all hosts. A gap or stale resume point forces a complete runtime snapshot.
Reconnect timers belong to their sockets and are cancelled when a connection
closes, including connections lost during authentication or subscription setup.
Per-socket work admits at most 64 pending operations. Adjacent queued Protobuf
camera, light, zone and occupancy readings for one controller and property
can share a commit. Every message counts toward the limit until the commit
finishes. The first reading starts without a batching delay. A slow consumer or an
outbound buffer exceeding 16 MiB closes with code 1013; clients reconnect and
resume or fetch a snapshot. Command notifications coalesce by property while a
repository refresh is in flight. Only a property's ready controller checks its
queue. Heartbeats can renew its lease. Routine snapshots skip dispatch, and a
Redis subscriber reconnect checks all local controllers for missed commands.
During a handshake the server records the latest notification for that
property. After sending the ready response it refreshes the queue if a newer
event or a subscriber outage intervened while publishing the online event.
When a replacement writer connects, the server retires the former writer's
socket, including a handshake still waiting for publication on another replica.
A local pause can supersede a command and queue a safety sync, so the reporting
connection checks its own queue after committing that pause.
Mobile malformed frames and regressing
revisions also trigger a fresh snapshot before reconnecting.
Command dispatch takes one repository-owned projection of the requested edges'
lease data and matching pending commands. It preserves command order and checks
the current lease before sending, without cloning unrelated property histories.
An already dispatched command holds its place until receipt without another
copy of its payload. For immutable journals and private loads from the
current store, dispatch remembers pending commands as it scans. An idle
edge can then skip previously scanned history. Other adapters may retain
mutable references and require a fresh scan. The current home, connection
and lease are checked each time. Partial telemetry updates share unchanged
immutable catalogs. Explicit empty inventories still reconcile missing devices.
The in-memory store can retain verified immutable commits and skips
unchanged loads by version. Commands and replica refreshes reuse verified
rows across history and catalog updates: command drafts defer collection
copies until accessed, borrow frozen unmutated collections for read-only
lookups, record append/eviction lineage for `audit`, `idempotency`, and
`edgeCommands` journals so persistence diffs skip unchanged prefixes, and
carry idempotency and edge-command indexes forward across commits. A writer
first adopts any newer confirmed replica state, so even a rejected local
operation retains those updates and their indexes. Read-only
projections share frozen snapshots without cloning, and event bus listeners
subscribe by `home_id`. At startup the built-in PostgreSQL
reader freezes its private snapshot by collection and by home. Later
refreshes parse and freeze only changed JSON records before sharing them.
Public loads remain independent writable copies. Session and
authenticator replacement deadlines are rechecked before an unchanged
authorization list can be reused.
General repository reads retain their isolated snapshot contract.
Each notification refreshes persisted state and rechecks authorization before
sending. An authorized duplicate Protobuf event can be dropped without
constructing a new runtime snapshot. A lease that expired at the client's
cursor still requires an updated snapshot. The server checks each viewer's
access and cursor independently. Protobuf omits viewer-specific home metadata,
so authorized viewers of one event and immutable home can share an encoding
when revisions, lease and camera freshness agree. Full replacement snapshots
and ordinary events use separate encodings. Each socket receives detached
bytes. JSON snapshots retain the original light aliases.
Concurrent refresh requests waiting on the same local write share a database
query until it starts. Requests arriving after that point issue a new query so
they can observe later remote commits.
Studio and phone clients retain the last validated snapshot while recovering.
After repeated failures the retry interval doubles from one second on desktop
or two seconds on mobile, up to 30 seconds. Progress, a stable connection or
planned rotation restores the initial interval. Recovery HTTP responses cannot
overwrite newer live state.

The native editor validates `--home` and `--endpoint`, rejects endpoint
userinfo/query credentials, and refuses credential flags. The account
credential and selected home's local-edge binding are read through the
platform secure credential provider. Runtime fan-out remains on the
authenticated cloud Protobuf WebSocket. The editor handles all HTTP requests
in process with libcurl, including world transfers and session renewal. It
honors `CURL_CA_BUNDLE` and rejects redirects and partial responses. A
successful result requires HTTP 200. Runtime, refresh and receipt bodies
stop at 8 MiB, sight at 1 MiB and writer HEAD responses at 64 KiB. The
archive and its response headers have separate limits of 64 MiB and 1 MiB.
The writer receives the reviewed archive in one JSON request with a stable
idempotency key. There is no temporary upload file. A conflict uses the
edge's structured HTTP 409 error code. An uncertain receipt requires
review before another save.

A cloud runtime or world read can renew the session once on HTTP 401.
Network outages, forbidden responses and server errors cannot trigger
renewal. Background reads, publication requests and WebSocket connection
attempts honor shutdown cancellation. An already-started token refresh
finishes and persists its rotated credentials before exit. The editor verifies
the digest against the downloaded bytes and extracts them directly into a
private working directory. Opening or reviewing the project validates its
records. A directory from an earlier session cannot replace a download.
On replacement or normal close, the editor removes its own temporary copy.
A crash or file lock may leave private files behind. Drafts and exports live
outside these directories. Both channels protect each other's private paths.
The protected per-home edge binding is the authoritative world read/write path.
A cloud GET is a read-only fallback;
there is no cloud fallback for authored saves. The edge validates and activates
the staged bundle, advances the optimistic world revision with a durable
outbox record, and then completes or queues its edge-scoped cloud commit.
Cloud edge telemetry does not grant authoring access: the editor independently
checks the authenticated local writer. The portable console starts managed
homes empty and reports that it has no authenticated local-writer adapter.

The CLI and editor compare canonical control-plane endpoints before using a
stored account session or its local bindings. Switching endpoints cannot send
the old session's access or refresh tokens to the new service.
CLI REST and live WebSocket routes preserve the same configured endpoint path
prefix when a reverse proxy hosts the control plane below an origin's root.
Public CLI authentication requests do not reopen the protected credential store.
CLI HTTP requests reject redirects, keeping secret request bodies and headers
on the configured control-plane or bound local-edge endpoint.
Device-login publication and token refresh retain their session-identity checks.
An authenticated request keeps its originating account identity through token
refresh and retry. A concurrent sign-in or sign-out cancels that retry; ordinary
token rotation within the same session still succeeds.

The hosted runtime includes health, anonymous section counts, uncertainty,
camera status, zone reasons and desired and reported light states. It never
transports live person identities or trajectories. An Owner can opt in to
**Live Home → Show local sight lines** in the native editor. The foreground
client reads anonymous zone evidence directly from the bound controller.
Sight expires within five seconds and must match the displayed model.
Overlay refreshes leave the project revision and dirty flag unchanged.
Offline views retain last-known readings with their provenance. A camera
alias resolves only to the corresponding authored camera. A scan grid
can affect an editor preview. The live oracle uses reviewed geometry.
Windows transmit sight in both paths, including when closed. An overlapping
solid wall still blocks the ray.
A paused editor wakes on input and managed updates. A burst queues one wake
event and redraws respect the configured frame cap. The wait also ends when a
lease, a camera observation or local sight expires, even on a quiet stream.

One publication worker serializes an immutable snapshot, checks the local
HEAD digest and revision immediately before PUT and validates the receipt.
The UI stays responsive. Only the acknowledged snapshot becomes clean.
Later edits remain in the draft. A pending close waits for a confirmed save
and leaves the editor open if further edits remain. A stale base or missing
commit receipt requires review of the active layout before publishing again.
Review compares the original, the draft and the latest world. Resolve
overlapping edits or export the draft. The coordinator validates a new
archive after rejecting wrong leases, retries and stale revisions. Retries
with a committed receipt return the recorded result. Missing writer proof
makes the managed model read-only. A failed renderer reconfiguration
preserves the current draft for portable recovery. The editor checkpoints
dirty snapshots after three quiet seconds or after 30 seconds of continuous
editing, with at most one write in flight. Recovery opens a separate unsaved
local copy and never publishes it. Undo and redo stay in the running editor.

Dirty state and rendering caches compare immutable world snapshots because
revision numbers can recur after undo and branching. Metadata edits preserve
preview history only when voxel storage, entities and surfaces are unchanged.
Playback retains validated paths with their immutable source. Backward seeks
discard prior observations and deadlines, reuse the unchanged visibility
geometry and obstacle index, and replay the required ticks. A saved snapshot
becomes clean again when restored. Zone output is active only in On or
Pending Off; Pending On can carry a reason without an active output.
Selection-mode changes also invalidate scene geometry, so inspector controls
update selected-face highlighting without requiring camera movement.
While the immutable world is unchanged, static concave faces reuse triangle
indices across camera moves. Positions, shading and selection are evaluated
for the current view. Animated people use their current geometry.
Undo history shares sorted, immutable voxel pages between snapshots. An edit
detaches the page directory and only the pages it changes. A label-only edit
shares the entire grid. Local saves, automatic drafts and managed publication
reuse one serialized voxel record per open layout while the grid is identical.
The storage lock protects the encoding and each save checks the destination
on disk. Switching layouts releases the buffer once any in-flight save finishes.
Voxel geometry shares the editable cube topology and a fixed palette of
face and edge colors. An empty component selection skips mesh traversal.
Read-only selection and snapping borrow authored topology or use implicit
box corners. Transforms still edit independent geometry.
Live zone matching merges sorted ID views with the authored map while
preserving the order of the live labels. The simulation advances in fixed
steps independently of presentation. A hidden editor still processes events,
checkpoints and playback while avoiding continuous rendering.
Showing all hidden objects removes their visibility labels in one transaction,
so one undo restores the hidden set and only one world snapshot is retained.
Selection pivot calculation evaluates only requested vertices, once per
entity pose, preserving preview overrides and the vertex summation order.
Each picking or overlay pass computes its camera basis and focal length
once for the current viewport.

Scene picking evaluates animated entities at the current playback time while
reusing a cached spatial index for immutable voxel and surface queries,
including during paused seeks.
Selection validation reads vertex counts directly, and transforms materialize
editable topology once per affected entity, avoiding full-mesh copies per
selected vertex.
The current-space vertex solver reuses a positions buffer and scalar transform
while correcting the bounds-derived pivot. Residual evaluations do not copy
mesh topology or entity metadata; arithmetic, convergence checks, and final
target verification remain unchanged.
The portable rasterizer lets SDL select the presentation driver. Setting
`LUMEN_FORCE_SOFTWARE_RENDERER=1` bypasses Vulkan and requests the SDL
software driver explicitly. It leaves the saved renderer choice unchanged.

Both renderer backends consume camera-relative scene geometry. Edited simple
concave mesh faces are triangulated within their authored contour, and shared
triangle edges contribute opacity once in the portable rasterizer. The
rasterizer tests depth before shading, reuses flat colors and writes opaque
pixels directly. Picking and ground placement use the same camera-space
near/far planes as rendering, including oblique rays. Clip-plane changes
invalidate the scene cache.
Vulkan draws solid voxels and outlines from anchor-relative cell origins, sizes
and packed colors per cell, with one shared index table and the camera view
transform in push constants so camera rotation and movement within 256 m of the
voxel anchor reuse the uploaded GPU voxel buffer. Transparent faces stay
in the globally sorted draw. An entirely transparent grid uses the ordinary
vertex path. Each frame slot can retain the immutable voxel data while
uploading changed overlays. A new allocation, a new map or a zero batch
version forces a full upload. The renderer publishes reuse state only after
successful submission. Upload counters include the actual transferred bytes.
Each swap-chain image can reuse its completed world while the interface
continues to draw. A changed projection, background, batch or target size
invalidates the image. Vulkan composites it only after its writes are visible
to sampling. A fatal frame error retires that renderer state and drains
submitted queue work before fallback. Only actual device loss skips that
drain. The portable path regenerates ordinary triangles and lines.

## Authorization and secrets

Roles are hierarchical:

| Capability | Owner | Manager | Viewer |
| --- | ---: | ---: | ---: |
| Read home/runtime state | yes | yes | yes |
| Configure cameras/lights and control lights | yes | yes | no |
| Reconcile occupancy | yes | yes | no |
| Manage members/invitations | yes | no | no |
| Retire a selected light | yes | no | no |
| Pair/revoke edges | yes | no | no |
| Enable cloud camera inference | yes | no | no |
| Activate automation | yes | no | no |

Passwords use asynchronous Argon2id derivation so password work does not block
the server event loop. A separate per-app queue runs one password job at a time
outside repository mutations, so derivation does not hold the shared writer.
Final serialized mutations recheck the account identity, password hash and live
account state before consuming a second factor or issuing a session; registration
rechecks email uniqueness at commit. Credential lookups hash each supplied value once before scanning
stored records, so retained sessions do not multiply input hashing work.
Owner registration requires verified TOTP. Recovery
codes are single-use and stored only as hashes. Access tokens are short-lived;
refresh tokens rotate and are stored hashed server-side. Desktop browser
approval binds the challenge to the saved account and server at the start of
sign-in. Desktop delivery confirmation keeps one inactive session record on
the expiring approval until the client proves receipt of its refresh token.
A lost delivery can be replaced without leaving an active session. Confirming
twice never creates a second session. A provisional access token can cancel
only its own delivery. Confirmation and cancellation serialize so a late
receipt cannot restore access. The source command harness also uses browser
approval with its single exchange. After a successful sign-out,
revocation, authenticator replacement or deletion transaction, the coordinator
closes local sockets for retired sessions. Other replicas recheck the session
and property membership before delivering events. Android tokens are protected by Keystore-backed encryption and
iOS tokens by Keychain.

Edge claim and local device pairing use one-time challenges plus Ed25519 device
keys. Invitations are single-use and expiring; no mail provider is required.
Revocation blocks new sessions.

The shared redaction rule excludes camera URLs/passwords, Home Assistant
tokens, raw frames, model secrets, device private keys, and access credentials
from projects, command lines, logs, traces, diagnostic bundles, and crash
reports.

## Deployment and availability

The control plane is horizontally replicable when configured with shared
PostgreSQL, Redis, and snapshot storage. An edge is deliberately
property-scoped and active/standby is controlled by its lease.
Home creation and world publication prepare immutable snapshot blobs outside
the repository writer queue. Storage stalls leave unrelated property operations
available; the final commit rechecks authorization, lease, revision, and replay
identity before publishing the prepared digest.
Completed user mutation retries reauthorize against refreshed state and return
their stored receipt without another state write. New and concurrent requests
still recheck authority and request identity inside the writer.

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

Studio, the standalone editor and the phone use [one release contract](../shared/releases.ts).
New profiles select Stable and ask once on launch for automatic GitHub
checks. A saved preference, including a decline, skips the prompt. Neither
client starts automatic checks without a saved opt-in. They check on launch
and daily while open. The phone defers interrupted checks until it returns
to the foreground. In-app notices show the channel and available version
outside Settings. Studio and phone dismissals last for the session. The standalone editor remembers the dismissed version.
The selected channel, running version and notification categories are
independent. A locally verified receipt makes a postponed update visible
offline. It cannot authorize installation. A manually chosen Studio folder
gets an offline integrity check only.

[Desktop restart preparation](../cli/services/managed-update.ts) fetches the
reviewed release and the exact running release for recovery. It checks both
against the platform, architecture, format, size and digest. For GitHub
packages it also matches the tag and commit in `build.json` and verifies
the published checksums before accepting either package. After explicit
approval and a clean-workspace check, a [separate process](../cli/services/package-runner.ts)
waits for the app to exit and checks the active installation again. Studio
starts the bundled Node executable directly with an IPC channel. Electron’s
fork helper would set `ELECTRON_RUN_AS_NODE` in the worker and cause Studio
to run as a command-line process during startup checks and relaunch.
On normal close, Studio cancels unfinished transfers and allows up to
five seconds for their cleanup and service shutdown. Before approval, only
the current attempt can discard its temporary files. After handoff, the
worker owns the recovery copy.

The OS package manager replaces the installed version at the existing shortcut.
[Portable Studio](../cli/services/portable-update.ts) compares the whole app
directory with the published archive before swapping directories. Unexpected
files block replacement. The worker frees its temporary reference before
unpacking the replacement. It tests startup in a disposable profile without
requiring the operator's keyring. Full diagnostics still test credentials.
A partial change within the reviewed pair of releases triggers recovery.
Unknown or incompatible builds block further replacement. On Debian the
package must also be configured at the expected version. After a successful
start, the worker retires the matching verified download from the old profile.
It records the outcome for the next launch. The editor bundled in Studio
follows Studio’s version.

On direct Android builds the phone downloads to private storage. A native
check verifies the package name, version, signer, digest and saved-data
format before Android requests user approval. Restoring a postponed transfer
checks the cached file against the saved digest. Backgrounding cancels work
only until handoff. Android reports the final result. Store builds use their own
track. Source builds link to the exact tagged sources. See
[Release operations](releases.md) for distribution limits and recovery.

A Studio-launched editor delegates updates to Studio. The standalone
editor checks GitHub Releases unless `LUMEN_UPDATE_SOURCE` is set or
a machine-wide feed manifest is present. This unsigned feed supports
Stable and Nightly editor installers. Restrict write access to trusted
administrators. Diagnostics display the last check without contacting
a release service.
Availability polling retains one successfully verified artifact while its manifest
identity, canonical path and file metadata remain unchanged. Path checks still run
on every poll. During staging the update service hashes the source as it copies it, then
rereads the temporary file to verify its size and digest before replacing the
previous installer. Staging invalidates the polling cache, including results from
polls already in flight when verification fails.
