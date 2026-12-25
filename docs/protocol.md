# Protocol v2

LumenSight 0.9.0 introduces a home-scoped protocol shared by the control plane,
property edge, desktop editor and mobile app.

The authoritative interfaces are:

- `server/openapi.ts` for HTTPS routes;
- `shared/contracts.ts` for TypeScript runtime values;
- `protocol/lumen_v2.proto` for generated-message-compatible snapshot,
  event, preview, and capture records; and
- `include/lumen/protocol.hpp` for portable C++ packet types.

Protocol transport is an adapter concern. Protobuf, Fastify, WebSocket, Redis,
and network libraries are not dependencies of `lumen_core`.

After editing `protocol/lumen_v2.proto`, run `pnpm run protocol:generate`
from the repository root. The locked Buf and ts-proto packages generate the
same TypeScript bindings in `shared/generated` and `edge/generated`. CI
regenerates both and checks for drift. CMake generates the native bindings
separately.

## Versioning and home scope

All managed paths use `/api/v2`. Every request, event, command, capture frame,
and world notification identifies a `home_id`. Client-local home selection
never creates ambient server scope.

Three counters are independent:

| Counter | Changes when |
| --- | --- |
| `world_revision` | authoritative `.lumenworld` content changes |
| `config_revision` | home/device/policy configuration changes |
| `event_sequence` | a runtime or configuration event is emitted |

Configuration mutations supply `expected_config_revision`; world writes supply
the expected world revision. A mismatch returns conflict rather than applying
over stale state.

In particular, the three Owner/mobile configuration flows use:

```text
POST  /api/v2/homes/{home_id}/lifecycle
POST  /api/v2/homes/{home_id}/cameras/{camera_id}/cloud-inference
PATCH /api/v2/homes/{home_id}/lights/{light_id}/classification
```

Their JSON bodies include `expected_config_revision` alongside, respectively,
`lifecycle`, `enabled`, or `classification` plus
`inferred_occupancy_eligible`. Outdoor inferred-occupancy eligibility, camera
cloud consent, and activation require Owner access. Returning to `shadow` is
also an Owner lifecycle mutation. Desktop and mobile clients read the revision from
the current home snapshot; direct API clients must do the same.

For replayable home mutations, send a fresh random `Idempotency-Key`.
Reusing a key with the same request returns the recorded result. Reusing it
for different content is rejected. Account proof, session and deletion routes
have separate checks described below.

## HTTPS API

The JSON/OpenAPI surface covers:

- registration, password/TOTP/recovery login, refresh, logout, desktop device
  authorization, account review, data export, session revocation and deletion;
- household invitations and roles;
- home catalog, lifecycle, and runtime snapshots;
- edge pairing and lease status;
- fixed-camera discovery, binding metadata, calibration, removal, and
  per-camera cloud-inference consent;
- explicit light add, assignment, classification, manual mode, and Resume
  Auto;
- section occupancy listing and reconciliation;
- authorized world snapshot download and edge-scoped optimistic commit; and
- worker-only inference authorization.

Useful discovery endpoints are:

```text
GET /healthz
GET /readyz
GET /api/v2/openapi.json
```

Creating a home stores a deterministic, checksummed schema-v3 bundle at
`world_revision=0`. All authored voxel, surface, entity, label, path,
managed-record, and capture collections are empty. In particular, a new
managed home has no sample cameras, people, light zones, or fixtures.

World downloads return a private binary snapshot with an ETag equal to its
quoted content SHA-256. A household access token may read an authorized cloud
snapshot. The active leased edge may read only its own home using its edge
credential and `X-Lumen-Edge-Id`.

The native editor obtains the protected per-home local edge binding from
secure storage and uses it for the authoritative world read and every authored
save. It may fall back to a household-authorized cloud GET for read-only
loading, but never for mutation. The editor sends `content_base64`,
`expected_world_revision`, and `Idempotency-Key` to
`PUT /api/v2/homes/{home_id}/world` on the bound local edge.

The edge checks its active lease and optimistic revision, safely extracts and
validates the archive, activates it with the native oracle, advances the local
world revision, and persists the content-addressed bundle and offline-outbox
commit. It then calls the edge-authenticated
`PUT /api/v2/edges/{edge_id}/homes/{home_id}/world` cloud route. Its local
receipt contains the digest, new world revision, and
`cloud_sync: complete|queued`; queued commits remain active locally and retry
after reconnect. A released/inactive lease or stale revision fails before the
editor's staged snapshot becomes the new revision.

The household-authenticated
`PUT /api/v2/homes/{home_id}/world` cloud route is deliberately not a writer.
After authorization and idempotency validation it returns
`409 active_edge_required`. Only the currently leased edge credential plus
`X-Lumen-Edge-Id` can use the edge-scoped commit route, which independently
checks the expected cloud revision before storing the content-addressed
snapshot.

Cloud camera discovery is asynchronous. A Manager sends
`POST /api/v2/homes/{home_id}/cameras/discover` with an idempotency key and
`expected_config_revision`; the `202` response confirms only `requested` or
`queued` and deliberately contains no cached devices. The control plane sends
the home-scoped `camera.discover` command to the active edge. The edge performs
WS-Discovery locally, replaces device identities with SHA-256 fingerprints,
and returns only public labels, Profile T/S candidates, and an opaque device
hint. XAddrs, scopes, local IP addresses, source URLs, and credentials never
enter the cloud result. Clients read the eventual sanitized result with `GET`
on the same path or receive its `camera.changed` runtime event.

## Authentication

Access tokens are short-lived bearer tokens. Refresh tokens rotate; only their
hashes persist server-side. Logging out or revoking a session blocks later
refresh and live-stream authentication.

The editor supports direct sign-in and **Account → Use browser**. For
browser authorization, all routes below use the `/api/v2` prefix.

1. `POST /auth/device/start` returns an opaque device code, short user code,
   verification URI, expiry, and polling interval.
2. The browser signs in with password plus TOTP/recovery code and approves the
   user code.
3. The editor polls `POST /auth/device/token` until approval or expiry.
4. The editor saves its own protected session. Credentials stay out of process
   arguments and project files.

Owner setup requires TOTP verification. Recovery codes are single-use. Owner,
Manager, and Viewer authorization uses one matrix across HTTPS and WebSocket
operations.

### Personal data and sessions

- `GET /auth/account` returns the signed-in user's ID, email, creation date,
  active sessions, household roles, properties and deletion outcomes. `review`
  identifies the impact shown in the confirmation step.
- `GET /auth/export` returns `id`, `review`, up to 500 activity entries
  (`action`, `occurred_at`, `home_id`) and a `before` cursor. Send it as
  `?before=...` until the response has a null cursor. Restart if the ID or
  review changes, or the server returns `409 export_changed`. The clients
  combine these fields with the overview for the personal export. It omits
  credentials, unfiltered audit payloads and property contents.
- `POST /auth/sessions/revoke` takes `session_id` for a different session
  belonging to this account. Revocation blocks refresh and closes its live
  connections. Use logout for the current session. Local phone capture access
  is a separate edge grant.
- `POST /auth/account/delete` requires `email`, `password`, a fresh TOTP or
  recovery `code` and the current `review`. Refresh the impact on
  `409 account_changed`. An outcome of `leave` removes the membership,
  while `remove` deletes the sole member's household and its properties.
  A `release` or `transfer` blocks deletion. Release paired edges in private
  households or arrange another Owner in shared households. A successful
  deletion invalidates the account's sessions.

To arrange another Owner, send an invitation with `email` and `role: "owner"`
to `POST /households/{household_id}/invitations`. The recipient signs in and
posts `invitation_code` and `accept_ownership: true` to
`/invitations/accept`. A repeat invitation alone leaves an existing member's
role unchanged. Review the updated household before deleting an account.

## Edge claim

**Property edge → Generate edge code** creates a single-use, expiring code
for one home. The edge creates or loads an Ed25519 key pair and signs

```text
lumensight-edge-claim-v2\0<pairing-code>\0<version>\0<architecture>
```

`POST /api/v2/edges/claim` includes the public key, signature, version,
architecture, and an idempotency key derived from the device key and pairing
code. A successful response returns an edge ID, home ID, and edge credential.
The credential is encrypted in the edge-owned secret store; the private key
never leaves the property.

One edge lease is active for a home. Commands and inference authorization
require the active claimed edge. The edge renews its 60-second control-plane
lease every 20 seconds even when its event outbox is idle. Heartbeat and a new
WebSocket hello may renew an expired lease for the still-assigned credential;
world reads/writes, runtime publication, discovery publication, command
results, and inference authorization reject an expired lease. Replacing it is
a two-sided fence: the old
edge first persists `active_lease=false` through its local administrator API
and signs a short-lived `lumensight-edge-release-v2` attestation; the Owner
submits that attestation with the expected configuration revision to
`POST /homes/{home_id}/edge/release`. Only then does the control plane revoke
the credential, close its socket, and permit a new pairing.

## Local edge administration and phone claim

An Owner chooses **Property edge → Bind local edge** and supplies the
edge's trusted HTTPS origin and administrator token. The editor first
verifies cloud access for the selected `home_id`, then authenticates
`GET /api/v2/homes` on the edge and rejects a home mismatch. Only the
normalized origin and home-scoped token enter the protected local binding.
The operating-system credential provider unseals it for managed editing.
Private pipes keep credentials out of process arguments, URLs, projects and
diagnostics. A cloud token alone cannot access physical camera credentials
or mapping frames.

**Connect Home Assistant** sends `base_url` and `access_token` with an
idempotency key to `PUT /api/v2/homes/{home_id}/home-assistant` on that
edge. The edge validates authentication and the state API before atomically
replacing the encrypted secret. Both the response and `GET` on this route
return redacted status. The control plane receives neither credential.

**Lights → Choose Home Assistant lights** reads
`GET /api/v2/homes/{home_id}/lights/candidates` from the bound edge. It
returns sanitized entity ID, name, reported state, connectivity, and
observation time plus a five-minute Ed25519 selection attestation and never
creates a fixture. The editor keeps the attestation private and passes it
only for the entity chosen with **Add fixture**. The control plane
checks the signature against the active edge, home, entity, state, and expiry
before creating an unassigned, unmanaged fixture. Home creation rejects
non-empty `initial_lights`.

Zone assignment is not satisfied by a nonempty string. The control plane and
edge read the checksummed `managed.lmc` records from the active schema-v3
world, require a confirmed authored `LightZone`, and require the fixture and
zone records to reference each other. A missing, unconfirmed, or one-sided
mapping returns `invalid_light_topology`.

**Cameras → Bind authored camera** takes the authored world ID. If that ID
is missing from the home catalog, the editor registers it with a display name,
inferred ONVIF/RTSP kind,
and T/S/manual profile through the cloud configuration API. The control plane
sends a catalog sync, not a credential-bearing connect command. Binding the
private source on the edge does not independently advance
`config_revision`; the cloud catalog mutation owns that revision.

The editor builds a bounded object containing `source_address` and optional
`username`, `password`, and `profile_token`. It goes directly to
`POST /api/v2/homes/{home_id}/cameras/connect` on the bound edge. The result
contains sanitized camera metadata, edge origin, and connection state, never
the source object.

For a phone, **Property edge → Pair a phone** lets an Owner request an
expiring single-use code and displays the advertised edge endpoint and
fingerprint. The phone
generates or loads an Ed25519 key and requests a challenge with the code, home,
and public key. It signs:

```text
lumensight-mobile-pair-v2\0<pairing_id>\0<home_id>\0<challenge>
```

The claim succeeds only once and only for the bound key/home/endpoint. The
resulting bearer token authorizes local capture routes for that home; it does
not authorize runtime reads, light control, device configuration, or edge
administration.

The capture-only session expires 30 days after claim. Local administrators can
inventory and immediately revoke it without receiving token material:

```text
GET    /api/v2/homes/{home_id}/mobile-sessions
DELETE /api/v2/homes/{home_id}/mobile-sessions/{session_id}
```

The GET response contains `session_id`, the SHA-256
`device_fingerprint`, `created_at`, `expires_at`, optional `revoked_at`, and
`active`. Both routes require the local edge administrator bearer token.

## Live WebSockets

The 0.9 managed runtime uses generated Protobuf messages over authenticated
binary WebSockets. Client streams negotiate the
`lumen.v2.protobuf` subprotocol; edge synchronization negotiates
`lumen.v2.protobuf.edge`. Each WebSocket message contains exactly one
`LiveEnvelope` or `EdgeEnvelope` from `protocol/lumen_v2.proto`. Clients bound
reassembly to 8 MiB, preserve WebSocket message boundaries, reject text frames,
and validate every nested `home_id` before applying a value.

The old JSON stream is compatibility-only. It is not used by the native editor
or mobile app and must not be selected by new clients.

### Client event stream

Generated clients connect to:

```text
GET /api/v2/homes/{home_id}/events?after_sequence=42
Authorization: Bearer <secure-store token>
Sec-WebSocket-Protocol: lumen.v2.protobuf
```

The access token is supplied from protected storage as an in-memory request
header. It never enters the URL, argv, project, or diagnostics.

The server sends `StreamReady`, then either a complete `RuntimeSnapshot` or
strictly consecutive `RuntimeEvent` envelopes. Runtime events contain an
immutable replacement snapshot and matching sequence, world revision, and
configuration revision. Duplicate or stale frames are ignored. A sequence
gap, inconsistent revision, `ResyncRequired`, or non-snapshot event payload
causes the client to stop applying events and fetch a complete home-scoped
runtime snapshot over HTTPS before resuming from the replacement sequence.

Connections rotate after 12 minutes, before Railway's current 15-minute
long-lived connection limit. Managed clients reconnect before that deadline
and resume from the last fully validated sequence. Mobile reconnects at 11:45;
authentication closure invokes secure refresh before reconnect. Revocation or
failed refresh is surfaced as an authorization error rather than applying stale
events.

### Edge synchronization

The edge authenticates the socket with its bearer credential and
`X-Lumen-Edge-Id`, negotiates `lumen.v2.protobuf.edge`, then sends a binary
`EdgeHello` with protocol version, cached homes, and their
sequences/revisions.

Cloud-to-edge commands contain:

- `home_id`;
- action and payload;
- `idempotency_key`; and
- `expected_config_revision`.

The edge records command results and deduplicates retries. Runtime events enter
the SQLite outbox before transmission. Cloud acknowledgements name exact
outbox IDs; loss of connectivity therefore cannot discard an unacknowledged
event.

`resync_required` causes a catalog/world refresh. The edge downloads the
content-addressed world, verifies SHA-256, rejects unsafe archive entries, and
atomically installs it before changing the active native oracle.

## Runtime records

The common runtime snapshot exposes:

- `HomeSummary`;
- `EdgeStatus`;
- `CameraStatus`;
- `SectionOccupancy`;
- `ZoneRuntimeState`;
- `LightRuntimeState`; and
- the three independent revisions.

Camera connection values are:

```text
discovering | connecting | online | degraded | offline | auth_error
```

Home lifecycle values are:

```text
draft | shadow | active | degraded
```

Activation readiness is derived from the active world and current edge
catalog, never from request booleans. Activation requires a current edge
lease, an explicit prior `shadow` review, a confirmed property/section model,
valid fixture-zone topology, calibrated authored cameras, and confirmed
camera-observed portals for every inferred-occupancy section. If the edge
rejects an activation command, the control plane advances a safety revision,
returns the home to `shadow`, and queues a complete shadow `home.sync`.

Light state deliberately separates:

- `desired_on`;
- `reported_state`: `on | off | unknown | unavailable`;
- `connected`;
- `override_mode`: `auto | forced_on | forced_off | external_override`;
- `last_reason`: `direct_visibility | blind_occupancy | manual_override`;
- mapped zone IDs; and
- observation time.

Clients must never display desired state as actual state.

## Mobile capture protocol

Mapping frames upload directly to the local property edge. The phone uses a
per-home HTTPS endpoint and bearer token from device-secure storage.

### Session

`capture_id` identifies one pass. Start is explicit and idempotent:

```text
POST /api/v2/homes/{home_id}/captures/{capture_id}/start
```

The edge returns the pass state and acknowledged chunks. The phone resumes
from its journal after either process restarts. Starting an already completed
pass returns its completed state while the receipt is retained.

### Frame and chunk identity

Each real frame has:

- a unique `frame_id`;
- a strict frame sequence;
- device monotonic timestamp;
- intrinsics;
- optional world pose;
- explicit metric-depth flag;
- RGB/depth byte counts; and
- payload hashes.

A frame is divided into bounded chunks. Upload uses:

```text
PUT /api/v2/homes/{home_id}/captures/{capture_id}/frames/
    {frame_id}/chunks/{chunk_index}
```

The request carries `X-Lumen-Frame-Sequence` and
`X-Lumen-Chunk-Sha256`. A duplicate chunk with identical identity/content is
safe; identity/hash conflicts are rejected.

After all chunks:

```text
POST /api/v2/homes/{home_id}/captures/{capture_id}/frames/
     {frame_id}/complete
```

The body contains the frame sequence and ordered chunk-hash list. The edge
returns `CaptureFrameAck` with the exact home/capture/frame/sequence/hashes.
The phone deletes its encrypted local frame only when all values match.

Pass completion is explicit:

```text
POST .../{capture_id}/finish
POST .../{capture_id}/cancel
```

The phone sends `capture_id` and `final_sequence` (the next sequence after
the last frame). The edge checks that the sequences start at zero without
gaps and returns `home_id`, `capture_id`, `state: complete` and
`final_sequence`. For older edges the phone can verify the ordered
`acknowledged` list instead. After reconstruction, the edge atomically
replaces the pass and frames with a time-limited receipt. Repeating
`finish` for that property returns the receipt without rerunning
reconstruction. An expired or unknown pass cannot confirm completion.

Cancelling a pass requests edge cancellation. A confirmed local discard
from **Saved mapping passes** deletes only the phone's copy.

## Preview batches

Preview geometry is disposable and non-authoritative. A `PreviewBatch`
identifies its home, world revision, batch ID, begin/complete markers, and
chunks. Each chunk has a signed 64-bit spatial key, precision level, LOD,
vertices, and indices.

Preview revision is independent from world revision. Clients replace an older
complete batch atomically; preview loss never changes the authoritative world.

## Reconstruction writes

Automatic reconstruction proposals are optimistic and atomic. The allowlist
contains reconstructed voxels and structural surfaces only.

The complete patch is rejected if it includes:

- camera definitions or bindings;
- property boundaries, sections, or portals;
- light zones or fixtures;
- device bindings;
- policies or protected labels; or
- authored protected entities.

This policy is enforced before a world revision is published.

## Cloud inference envelope

Cloud inference is per-camera Owner consent, separate from edge pairing.
The edge authorizes only after local inference is unavailable and enforces a
bandwidth budget. The worker accepts only normalized 640x640 RTMO inputs,
bounds concurrent inference and authorized per-edge request rate, and times
out its authorization call.

An encrypted frame names `home_id`, `camera_id`, sequence, dimensions,
ephemeral X25519 public key, salt, AES-GCM nonce/tag, and ciphertext. The
worker independently calls the control plane with:

- its internal worker bearer secret;
- `X-Lumen-Edge-Id`; and
- `X-Lumen-Edge-Credential`.

Authorization succeeds only for the active lease and an opted-in camera. Raw
plaintext is memory-only and excluded from storage, logs, errors, and traces.

## Limits and redaction

All parsers bound bodies, dimensions, sequence values, and archive paths.
Non-loopback production traffic must use TLS. Endpoints reject embedded
userinfo and credential-bearing URLs.

The following must never be serialized to project, command line, audit detail,
trace, log, or crash report:

- camera URL or password;
- Home Assistant token;
- raw frame;
- access/refresh/edge credential;
- TOTP/recovery secret;
- model service secret; or
- device private key.

Protocol v1 remains for the desktop simulation and compatibility fixtures.
Managed homes, runtime events, and resumable local capture use protocol v2.
