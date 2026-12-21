# LumenSight

LumenSight 0.9.0 is a local-first, multi-property camera and lighting system.
Each property runs one Linux edge agent for camera decoding, pose inference,
occupancy, and Home Assistant control. A TypeScript control plane synchronizes
accounts, households, home catalogs, world revisions, commands, and live state
for the CLI, native editor, and Android/iOS app.

The edge continues deterministic lighting operation when its internet
connection is unavailable. Raw fixed-camera video stays on the property by
default. An Owner may enable application-encrypted, memory-only cloud inference
for an individual camera; it is never the default.

[Compare the guide, editor, phone app, and terminal](docs/interfaces.md)
and try the sample walk without connecting any hardware.

## What 0.9.0 includes

- A Node 24/Fastify control plane backed by PostgreSQL, Redis, and
  S3-compatible snapshot storage, with local Docker Compose and Railway
  deployment files.
- One Linux x64 or ARM64 Docker edge per property, with ONVIF Profile T
  discovery, Profile S fallback, manual RTSP, FFmpeg decoding, pinned RTMO-s
  inference, SQLite recovery, and Home Assistant WebSocket control.
- A home-scoped CLI and dashboard that show edge/camera health, section
  occupancy, a property-local Home Assistant candidate picker, and every
  light's desired and reported state.
- Android and iOS Flutter clients for account/TOTP login, home selection,
  camera and light status, overrides, outside-light classification, occupancy
  reconciliation, and guided mapping.
- A managed editor mode with immutable runtime overlays for tracks, camera
  frustums, sections, occupancy, zones, and fixtures.
- Checksummed `.lumenworld` schema v3 projects and protocol v2 contracts.
- Deterministic blind-section occupancy, including multi-person counting,
  uncertain indoor tokens, bounded outdoor expiry, property-exit portals, and
  an explicit outdoor-fixture opt-in.

LumenSight does not perform facial recognition or permanent phone-camera
monitoring. Cameras and reconstruction never create lights or light zones.

## System shape

```text
CLI / mobile / editor
          |
          | home-scoped HTTPS + resumable WebSocket state
          v
control plane ---- PostgreSQL / Redis / private snapshot bucket
          |
          | one active lease and one world writer per property
          v
Linux edge ---- ONVIF/RTSP cameras
     |     \---- Home Assistant
     \---------- deterministic native core + SQLite cache/outbox
```

The deterministic C++ core accepts explicit observations and adapter-supplied
monotonic time. It does not open sockets, read wall time, decode cameras, or
contact devices. FFmpeg, ONNX Runtime, ONVIF, Home Assistant, SQLite, and cloud
links live in the edge adapter.

See [Run locally](docs/running-locally.md), [Architecture](docs/architecture.md),
[Protocol v2](docs/protocol.md), [Mobile](docs/mobile.md), and
[Deployment](docs/deployment.md).

## Operator quick start

The examples in this section use the installed-package form, `lumen`. From a
source checkout, replace that prefix with `pnpm dev --`; for example,
`pnpm dev -- homes list`. Bare `pnpm dev` opens the blocking dashboard and
should be started in a separate terminal only after login and home creation.

### 1. Start the control plane

For a local deployment:

```text
docker compose -f server/docker-compose.yml up --build
```

This starts the control plane on `http://localhost:8787` with PostgreSQL,
Redis, MinIO, migrations, liveness at `/healthz`, and readiness at `/readyz`.
The bundled values are development-only. Production deployment requires unique
secrets, TLS, persistent services, and a private bucket; see
[Deployment](docs/deployment.md).

For a source checkout, set `LUMEN_CONTROL_URL` and run the interactive
`pnpm run owner:setup` helper. It creates the first Owner through the
registration API, displays the TOTP enrollment and recovery codes once, and
verifies the current TOTP without putting secrets in argv. Save the recovery
codes offline.

### 2. Sign in and select a home

Point the CLI at the control plane, then use browser-based device authorization:

```text
lumen login
lumen whoami
lumen homes list
lumen homes create --name "Main property" --json
lumen home status --home <home-id>
```

`lumen login` puts no password on the command line. `homes create` already
selects the new home and returns its first short-lived edge pairing code; do
not immediately run `homes select` or `edge pair`. Home selection is only a
local convenience, and every server request still carries an explicit
`home_id`. Use strict `--home <id>` and stable `--json` in scripts.

Home creation never accepts fixtures. It creates an empty draft so no
unverified entity ID can be smuggled into a property:

```text
lumen homes create --name "Main property"
```

The create command also returns a short-lived edge pairing code. After the edge
claims it, bind the local HTTPS endpoint and explicitly review the initial Home
Assistant candidates. A home cannot enter active automation merely because it
was created.

The control plane gives every new home the same deterministic, checksummed
schema-v3 snapshot at `world_revision=0`. Its voxel, surface, entity, path,
managed-record, and capture collections are empty: there are no sample
cameras, people, light zones, or fixtures. The furnished sample home remains
available only to local demos and scenarios; it is never a managed-home seed.

Pair and locally bind the edge before selecting the initial lights below. Each
selection must carry the edge's short-lived signature over the current Home
Assistant entity and reported state. Selected fixtures remain unassigned and
unmanaged until their section and zones are confirmed. There is no import-all
operation, and cameras cannot propose fixtures.

### 3. Pair the property edge

Use the short-lived claim printed by `homes create`. Only mint a replacement
when that code expired or was lost:

**Recovery only (expired or lost initial code):**

```text
lumen edge pair --home <home-id>
```

Configure the Linux edge with the returned code through its protected
environment file, together with `LUMEN_CONTROL_PLANE_URL`,
`LUMEN_EDGE_SECRET_KEY`, `LUMEN_EDGE_LOCAL_TOKEN`, the pinned RTMO model path,
and local TLS paths. Then start:

```text
cp edge/.env.example edge/.env
chmod 600 edge/.env
docker compose --env-file edge/.env -f edge/compose.yaml up --build -d --wait
lumen edge status --home <home-id>
```

The production edge requires a reachable HTTPS/WSS control plane and rejects
the bundled HTTP-only local server Compose stack. `connect-local` also requires
a trusted HTTPS edge endpoint even on loopback. Use Railway or an equivalent
trusted TLS deployment for a real property.

The edge creates an Ed25519 identity, proves possession while claiming the
code, and stores the resulting cloud credential in its encrypted local secret
store. Remove the pairing code from the environment after a successful claim.
The normal Compose path does not assume a seeded
`/var/lib/lumensight/world`; after pairing, the edge obtains the new home's
schema-v3 snapshot through its cloud synchronization link and keeps
content-addressed copies in the persistent edge data volume. Set both
`LUMEN_EDGE_HOME_ID` and `LUMEN_WORLD_PATH` only when deliberately starting
from an operator-supplied seed, such as a standalone development deployment.
Never put camera URLs, camera passwords, Home Assistant tokens, edge
credentials, or device private keys in a `.lumenworld` project or CLI
argument.

Replacing an edge is deliberately fenced. Run `lumen edge release --home
<home-id>` while the old edge is reachable; it first persists
`active_lease=false` locally, obtains a signed release attestation, and only
then revokes the cloud credential. A new pairing is rejected until that
release succeeds.

For RGB-only guided mapping, the optional Depth Anything V2 Small adapter is
enabled only by installing the exact `depth_anything_v2_vits.onnx` artifact
pinned in `models/manifest.json` and setting
`LUMEN_DEPTH_ANYTHING_MODEL_PATH`. The edge verifies its exact byte size and
SHA-256 and never downloads it. Relative model output reaches reconstruction
only after real pose/intrinsics, translated multi-view, photometric, and metric
scale gates pass.

Bind this CLI installation to the edge's trusted local HTTPS API. Pipe the
local token from its protected file or secret manager. PowerShell:

```powershell
$homeId = "PASTE_HOME_ID"
$edgeEndpoint = "https://CHANGE_ME_EDGE_HOST:7341"
Get-Content C:\secure\edge-admin-token.txt -Raw | lumen edge connect-local --token-stdin --home $homeId --endpoint $edgeEndpoint
```

macOS/Linux:

```sh
lumen edge connect-local --token-stdin --home "$HOME_ID" --endpoint "$EDGE_ENDPOINT" < /secure/edge-admin-token
```

There is deliberately no token argument. The CLI verifies that the edge owns
the requested home and stores the per-home binding in its permission-restricted
session; `--json` never returns the token.

Configure Home Assistant only after the Owner's CLI is bound to the local
edge. Pipe one JSON object from a secret manager; neither the URL nor token has
an argv option:

```powershell
Get-Content C:\secure\ha.json -Raw | lumen edge home-assistant --config-stdin --home $homeId
```

```sh
lumen edge home-assistant --config-stdin --home "$HOME_ID" < /secure/ha.json
```

The protected file contains exactly a JSON object with `base_url` and
`access_token`. The edge validates the
WebSocket authentication and state API before replacing its working
credential, then encrypts it in the permission-restricted edge secret store.
Transport loss reconnects with bounded exponential backoff; rejected
credentials remain `auth_error` until an Owner supplies a replacement. The
control plane and command result receive only redacted connection status. For
unattended bootstrap, the edge also accepts the paired
`LUMEN_HOME_ASSISTANT_URL` and `LUMEN_HOME_ASSISTANT_TOKEN_FILE` settings; the
token file must be mounted read-only and never placed in an environment value.

Select each initial Home Assistant light now so its generated light ID and
entity binding are available while authoring the world. Selection preserves
reported state but remains unassigned and unmanaged:

```text
lumen lights candidates --home <home-id>
lumen lights add --home <home-id> --entity light.hall --name "Hall sconces" --json
```

### 4. Author the initial managed world

Open the managed editor before commissioning a camera:

```text
lumen editor --home <home-id>
```

Create and confirm records in dependency order: property boundary, indoor and
bounded outdoor-property sections, directed portals (including property
exits), camera definitions and expected portal coverage, fixtures using the
selected Home Assistant IDs/entities, then zones with matching two-way fixture
mappings. Save and confirm `world_revision` advances. The edge is the
authoritative writer; camera credentials never enter the project.

### 5. Connect and calibrate fixed cameras

Author the camera pose and source kind in the editor first, then discover and
bind the physical source:

```powershell
lumen cameras discover --home $homeId
lumen cameras list --home $homeId
Get-Content C:\secure\camera.json -Raw | lumen cameras connect front-camera --home $homeId --name "Back patio" --profile T --source-stdin
lumen cameras calibrate front-camera --home $homeId --point 120,430,0,0 --point 510,425,4,0 --point 505,180,4,5 --point 125,182,0,5 --floor-y 0 --forward 0,-0.15,1
lumen cameras cloud-inference front-camera on --home $homeId
```

Discovery happens on the property and reports sanitized device information.
Profile T is preferred; Profile S and a manual RTSP source are fallbacks.
The permission-restricted camera file contains one JSON object with
`source_address` and optional `username`, `password`, and `profile_token`.
The CLI accepts the object only through piped stdin and sends it directly to
the bound edge; neither the command line, control plane, nor JSON result
contains the source or credentials. If the authored world camera ID is not yet
in the cloud catalog, this command registers its ID, display name, inferred
source kind, and T/S/manual profile first; only that sanitized metadata reaches
the control plane. Later binding retries preserve the existing catalog record
and cloud-inference consent.

Calibration needs at least four phone-assisted image/floor correspondences.
Confirm reprojection error, frustum, and coverage in the editor. The edge
samples the low-resolution stream at 5 fps and reports `degraded` rather than
inventing observations when inference is unavailable.

`cloud-inference on|off` is an Owner-only, per-camera consent change. It uses
the current `config_revision`; the CLI refreshes that revision and supplies the
idempotency key automatically. Enabling it does not store fallback frames.

### 6. Classify and assign the selected lights

After authoring matching fixture and zone records, classify and assign only
the explicitly selected Home Assistant lights:

```text
lumen lights classify <light-id> indoor --home <home-id>
lumen lights assign <light-id> --zone hall-zone --home <home-id>
lumen lights list --home <home-id>
```

Assignments are checked against the active checksummed schema-v3 project. The
named zone must be a confirmed authored `LightZone`, and the `LightFixture`
and zone must contain the same bidirectional mapping; an invented nonempty
zone ID is rejected.

For a bounded in-property outdoor section such as a backyard, classification
and inferred-occupancy permission are separate:

```text
lumen lights classify <light-id> outdoor_property --inferred-occupancy --home <home-id>
```

Without `--inferred-occupancy`, a blind outdoor section never turns that
fixture on. This prevents an outdoor light from remaining demanded merely
because someone left the building or property.

Classification and its inferred-occupancy eligibility are one optimistic
configuration mutation. The CLI/mobile client supplies
`expected_config_revision`; stale edits fail with a conflict.

Manual control persists until Resume Auto:

```text
lumen lights set <light-id> on --home <home-id>
lumen lights set <light-id> off --home <home-id>
lumen lights resume-auto <light-id> --home <home-id>
```

The CLI and app always distinguish `desired_on` from the Home Assistant
`reported_state`. An unacknowledged command is not shown as actual state. A
physical or third-party Home Assistant change becomes `external_override`
instead of starting a control fight.

### 7. Review the world and enable automation

Reopen the managed home for final review:

```text
lumen editor --home <home-id>
```

The CLI passes only the home ID and credential-free endpoint. The editor reads
the account credential and this home's `connect-local` binding from
platform-secure storage. Confirm the property boundary, indoor and
outdoor-property sections, directed portals, fixed-camera coverage, and
fixture/zone assignments. The editor uses the protected per-home local-edge
binding for its authoritative read and every save. A cloud snapshot is only a
read-only fallback when that edge cannot be reached.

For a new empty home, open **Inspector → Managed Home Schema**. Its add and
edit controls create first-class `PropertyBoundary`, `Section`, `Portal`,
`CameraDefinition`, `LightFixture`, and `LightZone` records. Fixture mappings
update both the zone and fixture atomically; relationship-aware deletes clear
dependent references in the same undoable transaction. Camera URLs and
credentials are rejected, and the editor never discovers or creates lights
from camera observations.

On save, the editor sends the staged bundle, its expected world revision, and
an idempotency key to the local edge. The edge first verifies its active lease
and the optimistic revision, validates and activates the bundle, records the
next revision with a durable offline outbox entry, and then commits through the
edge-scoped control-plane endpoint. The receipt distinguishes
`cloud_sync=complete` from `cloud_sync=queued`; a queued revision remains
active locally and is retried after reconnection. An authorized user or editor
write attempt against the cloud home-world endpoint is rejected with
`409 active_edge_required`, so it cannot create a second writer.

New homes begin in `draft`, then run in `shadow`. Physical automation may enter
`active` only after an Owner review. Readiness is derived from the active
checksummed world and current edge catalog—not request flags—and requires that
all managed fixtures are assigned, every inferred-occupancy section has
camera-observed portals, and all required cameras are calibrated. Returning
to `shadow` cancels pending edge command retries immediately; an edge-side
activation rejection also rolls the cloud lifecycle back to shadow and queues
a full safety sync.

```text
lumen home shadow --home <home-id>
lumen home activate --home <home-id>
lumen home shadow --home <home-id>
```

Both lifecycle changes carry the current `config_revision`; a stale client
receives a conflict instead of overwriting newer configuration. Activation is
Owner-only and readiness-gated. `shadow` is the immediate rollback.

Without the bound active local edge, a managed home is read-only even if a
cloud snapshot can still be viewed. Transient tracks and runtime state appear
as overlays and do not dirty or save the project on every frame.

Opening a schema-v1 or schema-v2 local layout in either editor automatically
creates an available `-v3.lumenworld` sibling, switches editing to that copy,
and leaves the original untouched.

## Blind-section behavior

The runtime order is fixed:

```text
decode/infer -> transform -> validate/reject -> fuse -> associate
-> portal crossing -> occupancy demand -> direct visibility -> hysteresis
```

Mirror ghosts, static-occluded detections, late frames, and malformed
observations are rejected before fusion and can never increment occupancy.
A valid fused crossing into a confirmed blind section creates one anonymous
token per person. Two people produce two tokens; duplicate multi-camera
evidence does not.

Indoor tokens become uncertain after two seconds without compatible evidence
but remain counted until a valid exit or operator reconciliation:

```text
lumen occupancy list --home <home-id>
lumen occupancy clear <section-id> --home <home-id>
```

A confirmed property-exit crossing clears an outdoor token immediately. A
missed outdoor exit expires after ten minutes by default, after which the
zone's normal off-delay applies. Demand arriving exactly at an off deadline
cancels the pending-off transition.

## Mobile app

Build or install the Flutter app, set its control-plane URL at build time, log
in with the same account/TOTP, and choose a home. The app exposes the complete
camera, light, and occupancy state for that home and supports forced on/off,
Resume Auto, outside-light classification, and reconciliation.

Guided mapping is local-only. Pair the phone with that property's HTTPS edge
endpoint so the endpoint and bearer token are stored in Android
Keystore-backed or iOS Keychain-backed storage:

```text
lumen edge mobile-pair --home <home-id>
```

In **Map -> Pair Local Edge**, enter the returned endpoint and one-time code,
then compare the displayed SHA-256 edge fingerprint before accepting. The app
encrypts its durable frame spool, resumes after restart, and deletes a frame
only after the edge acknowledges its exact capture ID, frame ID, sequence, and
ordered chunk hashes. Phone cameras are for mapping passes, not ongoing
occupancy.

The capture-only local session expires 30 days after it is claimed. A local
administrator can inventory or revoke phone access immediately without
exposing tokens:

```text
GET    /api/v2/homes/{home_id}/mobile-sessions
DELETE /api/v2/homes/{home_id}/mobile-sessions/{session_id}
```

These are local-edge HTTPS routes authenticated with the administrator bearer
token. The list returns session ID, device-key fingerprint, created/expiry
times, optional revocation time, and `active`; it never returns a bearer token
or device public key.

See [Mobile](docs/mobile.md) for platform requirements and the precise capture
flow.

## CLI command map

```text
lumen login|logout|whoami
lumen homes list|create|select
lumen home status|activate|shadow [--home <id>] [--json]
lumen edge pair|release|status [--home <id>] [--json]
lumen edge connect-local --home <id> --endpoint <https-origin> [--token-stdin]
lumen edge home-assistant --config-stdin --home <id> [--json]
lumen edge mobile-pair --home <id> [--json]
lumen cameras list|discover|connect|calibrate|remove|cloud-inference
lumen lights candidates|list|add|assign|classify|set|resume-auto
lumen occupancy list|clear
lumen editor [--home <id>]
lumen status [--json]
lumen doctor [--json]
lumen update [--yes]
lumen guide [--no-open]
```

Managed subcommands accept `--home`; list/status mutations also expose
`--json` where shown by `lumen <command> --help`. Success/current/no-update
returns `0`, operational failure returns `1`, and invalid usage returns `2`.
`NO_COLOR` preserves plain focus markers. A non-TTY invocation of bare `lumen`
prints a plain status summary.

In the dashboard, choose a home with the arrow keys and Enter. The dashboard
lists flagged cameras, uncertain counts, and light mismatches first in each
group. Press `F` to show only those rows. Use ↑/↓, Page Up/Down, or Home/End
to scroll. `T` opens Tools for the guide, diagnostics, and updates. Press
Escape to return to the live view.

- `C` discovers cameras and `L` reviews Home Assistant candidates.
- `O` reviews an uncertain occupied section. Use ←/→ to choose the section,
  then Y or Enter to clear its count, or Escape to cancel.
- Owners can use `M` to pair a phone. `A` enters shadow mode or, from shadow,
  asks for confirmation to activate physical automation.
- `E` opens the live editor, `R` refreshes the snapshot, `S` switches homes,
  and `Q` exits. The server enforces roles and activation readiness.

## Explore the demo home

Run `lumen editor` without a home ID to open the local demo. In **Timeline**,
choose **Add sample walk** and press **Play**. The person looks away from the
light, stays away through its off delay, then returns. Drag the playhead to
the 12-second diamond to inspect the off state. One undo removes the route.

**Cutaway** reveals the interior of a single-floor model. It affects the
view and picking only. Click a label in Object mode or search for an ID in
**Object Explorer** to inspect an object. Selecting a cutaway wall reveals
it for editing. Saved and managed projects open with the full shell.

For setup steps and the interactive editor tour, run `lumen guide`. Press
`/` to search the guide or share the address of a specific step.

## Projects and protocol

Schema v3 adds checksummed structured records for:

- `PropertyBoundary`
- `Section`
- `Portal`
- `CameraDefinition`
- `LightZone`
- `LightFixture`

Credentials, live tracks, actual light telemetry, occupancy tokens, pairing
material, and raw frames never enter the project. A zone can drive multiple
fixtures and a fixture can belong to multiple zones; Auto demand is the logical
OR of all mapped active zones. Schema-v1/v2 projects are loaded into a new v3
copy so the source remains unchanged.

Protocol v2 uses home-scoped JSON/OpenAPI over HTTPS for authentication, CRUD,
and commands. Generated Protobuf `LiveEnvelope` and `EdgeEnvelope` messages
carry snapshots, runtime events, edge synchronization, preview batches, and
capture acknowledgements over authenticated binary WebSockets. JSON framing is
compatibility-only; managed clients negotiate a protocol-v2 subprotocol.
Connections rotate after 12 minutes with sequence resumption. Independent
`world_revision`, `config_revision`, and `event_sequence` values prevent one
kind of change from impersonating another. CLI, mobile, and editor streams
resume from the last fully validated sequence; authentication expiry triggers
secure refresh and reconnect. A sequence gap, inconsistent revision, explicit
resync request, or malformed non-snapshot event stops incremental application,
fetches a full home runtime snapshot, and resumes from that snapshot.

## Build and verify

Source builds are for contributors:

```powershell
# Windows
./scripts/activate.ps1

# macOS or Linux
bash ./scripts/activate.sh
```

Before handing off core behavior:

```powershell
./scripts/verify.ps1
```

That verification builds and tests the native libraries and executable
scenarios, typechecks and tests the control plane, CLI, edge, and cloud worker,
tests the static guide, validates all Compose definitions, runs Flutter analysis and
tests, and builds Android. On macOS it also performs an unsigned iOS build;
the same iOS build is mandatory in macOS CI.

The individual service checks are:

```text
pnpm --dir edge test
pnpm --dir cloud-worker test
pnpm --dir guide-site test
pnpm test
pnpm run test:e2e:rollout
```

Run `flutter analyze`, `flutter test`, and `flutter build apk --debug` from
`mobile/` when iterating on the app alone.

## Repository map

| Path | Responsibility |
| --- | --- |
| `include/lumen`, `src/` | deterministic core, world, reconstruction, editor, native edge oracle |
| `scenarios/` | executable product requirements |
| `protocol/` | protocol v1 compatibility and protocol v2 contracts |
| `shared/` | TypeScript client/server runtime contracts |
| `server/` | Fastify control plane, migrations, Compose, Railway config |
| `edge/` | Linux property edge and physical integrations |
| `cloud-worker/` | opt-in memory-only encrypted inference worker |
| `e2e/rollout/` | durable Docker rollout, interruption, and cross-client parity test |
| `cli/` | Commander/Ink multi-home operator client |
| `mobile/` | Android/iOS Flutter app and capture bridges |
| `guide-site/` | packaged backend-free operator guide |
| `models/` | pinned hashes, provenance, and third-party notices |
| `packaging/` | desktop installer inputs |

## Supported and excluded boundaries

In scope for 0.9.0: ONVIF Profile T/S IP cameras, RTSP, guided phone mapping,
Home Assistant lights, Android/iOS management, one Linux Docker edge per
property, multi-user households, Railway-compatible control plane deployment,
live 3D editor overlays, and per-camera opt-in cloud inference.

Out of scope: USB cameras, vendor-cloud camera APIs, direct Matter/Zigbee
commissioning, facial recognition, permanent phone-camera monitoring, raw
video recording, and automatically discovered or camera-created lights.

The package/update feed in this repository remains a local unsigned emulator.
Do not treat it as a public production trust channel; public distribution
requires signed manifests and signed/notarized platform packages.
