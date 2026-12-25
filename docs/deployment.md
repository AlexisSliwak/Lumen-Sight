# Deployment

LumenSight 0.9.0 deploys as three independent services:

1. one shared control plane;
2. one Linux edge per property; and
3. an optional cloud inference worker.

The control plane may run on Railway or any Node/Docker platform. The edge must
run on the property's trusted network so it can reach ONVIF/RTSP cameras and
Home Assistant.

Run the Bash examples from the repository root on the named host. Use the
same **Home controls** screens in the Windows, macOS or Linux desktop editor.
For an isolated development system, see [Running locally](running-locally.md).

## Control plane configuration

The production image is built by `server/Dockerfile` and starts
`dist/server/entrypoint.js`. When `DATABASE_URL` is set, the entrypoint runs the
SQL migrations before starting Fastify.

Required production values:

| Variable | Purpose |
| --- | --- |
| `PUBLIC_URL` | externally reachable HTTPS origin used by device login |
| `LUMEN_SIGNING_SECRET` | high-entropy token/TOTP secret-sealing key |
| `DATABASE_URL` | PostgreSQL connection |
| `REDIS_URL` | shared event fan-out and rate limiting |
| `S3_BUCKET` | private snapshot bucket |
| `S3_ACCESS_KEY_ID` | bucket access key |
| `S3_SECRET_ACCESS_KEY` | bucket secret |

Optional or provider-specific values:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | listen address |
| `PORT` | `8787` | listen port |
| `S3_ENDPOINT` | provider default | S3-compatible endpoint |
| `S3_REGION` | `auto` | bucket region |
| `S3_FORCE_PATH_STYLE` | `true` | set `false` when the provider requires virtual-host addressing |
| `LUMEN_INFERENCE_WORKER_SECRET` | unset | shared worker authorization secret |

Generate secrets directly into the platform secret manager or a
permission-restricted environment file. Do not paste them into shell history,
source control, image layers, logs, or support reports.

The server fails startup when PostgreSQL, Redis, or the complete S3 credential
set is missing. An intentionally ephemeral local development or test process
may opt in to the in-memory implementations with
`LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES=true`. The flag is rejected when
`NODE_ENV=production`; `/readyz` reports the active dependency mode and never
marks a production in-memory configuration ready.

### Local Docker Compose

From the repository root:

```text
docker compose -f server/docker-compose.yml up --build
```

The Compose project starts:

- PostgreSQL 17;
- Redis 8;
- MinIO plus bucket creation; and
- the control plane on port 8787.

Check:

```text
http://localhost:8787/healthz
http://localhost:8787/readyz
http://localhost:8787/api/v2/openapi.json
```

All credentials in `server/docker-compose.yml` are development-only. Do not
expose that stack directly to the internet.

### Rollout integration test

The release-level Docker test has a separate Compose project and one command:

```text
pnpm run test:e2e:rollout
```

It builds the real control plane with durable PostgreSQL, Redis and Silo,
then runs a simulated property adapter through bootstrap, control-plane
interruption, encrypted offline outbox persistence, edge-process restart, and
recovery. The test creates two isolated homes, explicitly selects an
edge-attested Home Assistant fixture, binds and calibrates a camera, publishes
a portal crossing and blind-occupancy lighting state, and verifies identical
state through the production desktop client and binary protobuf mobile/editor
clients. It also covers WebSocket sequence resumption and owner opt-in cloud
inference authorization plus degraded-state reporting.

The test needs Docker Compose but no devices or model weights. Its generated
state and credentials are encrypted under `e2e/rollout/.runtime/` and removed
after the run. See `e2e/rollout/README.md` for the exact coverage and debugging
boundary.

The optional inference worker profile also needs the pinned model and X25519
key variables:

```text
docker compose -f server/docker-compose.yml \
  --profile cloud-inference up --build
```

### Railway

`server/railway.json` selects `server/Dockerfile`, `/readyz`, and bounded
restart behavior.

Provision:

- a PostgreSQL service;
- a Redis service;
- a private Railway storage bucket or other S3-compatible bucket; and
- the control-plane service.

Map their connection variables to the names above. Set `PUBLIC_URL` to the
final HTTPS domain before using browser device authorization. Keep the bucket
private; snapshot access must pass through the control-plane authorization
route.

Use at least two control-plane replicas only when every replica shares the
same PostgreSQL, Redis, signing secret, and bucket. Redis carries event fan-out
and rate limits between replicas.

WebSocket clients reconnect before the 12-minute server rotation with sequence
resumption; mobile schedules its reconnect at 11:45. Do not disable that
rotation: it is intentionally below Railway's current 15-minute connection
limit. A sequence gap, inconsistent revision, explicit resync request, or
invalid event payload forces an authenticated HTTPS runtime snapshot before
incremental events resume. Expired access authentication is refreshed from
secure storage; revoked access is surfaced and does not continue with stale
state.

## First account

The first registration uses:

```text
POST /api/v2/auth/register
POST /api/v2/auth/totp/verify
```

In **LumenSight Editor → Home controls → Account → Change server**, enter
the trusted HTTPS control origin. Choose **Create owner account**, supply
the household name, email and password and add the displayed setup key to
your authenticator. Store the eight recovery codes offline and complete
**Verify enrollment**. If interrupted after saving the key, use **Finish
authenticator enrollment** with a fresh code.

For later sessions, sign in directly or choose **Use browser** and approve
only the displayed device code. Return to **Finish sign-in**. The desktop
protects credentials with Windows DPAPI, macOS Keychain or Linux Secret
Service. On Linux install the distribution package providing
`secret-tool` and unlock the keyring before signing in.

Choose **Properties → Create property**, or select an existing property.
Check the household role, property name, configuration and world revision.
The optional desktop environment variable `LUMEN_CONTROL_URL` sets the
initial control origin.

## Property edge

### Host requirements

- Linux x64 or ARM64 with Docker;
- direct network access to cameras and Home Assistant;
- a writable persistent volume for `/var/lib/lumensight`;
- FFmpeg support included by the image;
- a reviewed RTMO-s ONNX artifact;
- optionally, the reviewed Depth Anything V2 Small ONNX artifact for guided
  RGB-only mapping; and
- a device-trusted certificate for the local edge name. Both **Bind local
  edge** and phone mapping require HTTPS.

`edge/Dockerfile` runs as UID/GID 1200 and includes the native deterministic
oracle. It verifies the model before starting.

Download the upstream RTMO archive named in `models/manifest.json`, extract its
`end2end.onnx` as `rtmo-s-body7-640.onnx`, and verify:

```text
d0703d40d19f3921da51ae725402d5fdae4d2478c7442072d3101bd396f370d8
```

The edge refuses any other hash. Review `models/THIRD_PARTY_NOTICES.md` and the
training-dataset terms before deployment.

RGB-only guided mapping is disabled unless the operator explicitly installs
the `depth_anything_v2_vits.onnx` asset from the v2.0.0 release recorded in
`models/manifest.json`. Verify that it is exactly `99,373,606` bytes with:

```text
d2b11a11c1d4a12b47608fa65a17ee9a4c605b55ee1730c8e3b526304f2562be
```

The edge performs the same checks before loading it and does not download
weights. For Compose, set `LUMEN_DEPTH_ANYTHING_MODEL_HOST_PATH` to the host
file and `LUMEN_DEPTH_ANYTHING_MODEL_PATH` to its container target, normally
`/opt/lumensight/models/depth_anything_v2_vits.onnx`. Leave both unset to keep
the fallback disabled.

### Edge variables

| Variable | Required | Purpose |
| --- | ---: | --- |
| `LUMEN_EDGE_SECRET_KEY` | yes | base64-encoded 32-byte local secret-store key |
| `LUMEN_EDGE_LOCAL_TOKEN` | yes | administrator token for the local API |
| `LUMEN_CONTROL_PLANE_URL` | managed edge | HTTPS cloud origin |
| `LUMEN_EDGE_PAIRING_CODE` | first claim only | initial code from `homes create`, or a renewed code from `edge pair` |
| `LUMEN_EDGE_HOME_ID` | explicit seed only | home ID paired with an operator-supplied `LUMEN_WORLD_PATH`; normally restored by claim/sync |
| `LUMEN_WORLD_PATH` | no | explicit schema-v3 seed directory for standalone/development startup; unset in the normal managed Compose flow |
| `LUMEN_RTMO_MODEL_PATH` | yes | host ONNX artifact path; Compose defaults to `models/rtmo-s-body7-640.onnx` |
| `LUMEN_HOME_ASSISTANT_URL` | unattended HA bootstrap only | local HA origin; configure together with the token file |
| `LUMEN_HOME_ASSISTANT_TOKEN_FILE` | unattended HA bootstrap only | read-only file containing the long-lived HA token |

Optional:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LUMEN_EDGE_HOST` | image: `127.0.0.1` | local API bind; non-loopback binds require edge TLS |
| `LUMEN_EDGE_PORT` | `7341` | local API port |
| `LUMEN_EDGE_TLS_CERT_PATH` | unset | local API certificate |
| `LUMEN_EDGE_TLS_KEY_PATH` | unset | local API private key |
| `LUMEN_EDGE_ACTIVE_LEASE` | unset | emergency `false` fence; `true` is accepted only in explicit simulation because production leases come from the control plane |
| `LUMEN_CLOUD_EDGE_URL` | derived | explicit `wss://.../api/v2/events` |
| `LUMEN_EDGE_ID` / `LUMEN_EDGE_SESSION_TOKEN` | restored claim | explicit credential pair |
| `LUMEN_CLOUD_INFERENCE_URL` | unset | worker `/api/v2/infer` endpoint |
| `LUMEN_CLOUD_INFERENCE_PUBLIC_KEY` | unset | X25519 worker public key PEM |
| `LUMEN_DEPTH_ANYTHING_MODEL_PATH` | unset | optional, hash-pinned Depth Anything V2 Small artifact inside the edge container |
| `LUMEN_DEPTH_ANYTHING_MODEL_HOST_PATH` | unset | Compose-only host path mounted read-only at the preceding container path |
| `LUMEN_FFMPEG_PATH` | `ffmpeg` | alternate executable |
| `LUMEN_EDGE_ORACLE_PATH` | `lumen_edge_oracle` | alternate native oracle |
| `LUMEN_RECONSTRUCT_PATH` | `lumen_reconstruct` | alternate native reconstruction executable |
| `LUMEN_EDGE_SIMULATION` | `false` | test-only model bypass |
| `LUMEN_CAPTURE_MAX_BYTES` | `4294967296` | maximum indexed payload bytes in one mapping capture |
| `LUMEN_CAPTURE_TOTAL_MAX_BYTES` | `17179869184` | maximum indexed payload bytes across the capture spool |
| `LUMEN_CAPTURE_MAX_SESSIONS` | `64` | maximum retained capture sessions |
| `LUMEN_CAPTURE_RETENTION_SECONDS` | `604800` | lifetime of inactive captures and completed pass receipts, in seconds |
| `LUMEN_WORLD_MAX_ENTRIES` | `10000` | maximum filesystem entries in a downloaded world bundle |
| `LUMEN_WORLD_MAX_EXPANDED_BYTES` | `536870912` | maximum uncompressed bytes in a downloaded world bundle |

TLS certificate and key must be configured together. The key and all `.env`
files should be readable only by the edge administrator/container. Start from
the tracked `edge/.env.example`; the production image rejects an HTTP control
plane, and a loopback control-plane URL on a separate Linux host points to the
edge itself.

The Compose file forwards the variables shown in `edge/.env.example` and its
own declared environment list. Advanced runtime-only overrides such as
unattended HA bootstrap, custom binary paths, data/model-manifest paths, or
simulation require an explicit Compose override; setting an undeclared host
variable alone does not inject it into the container.

The normal Compose flow leaves both Home Assistant bootstrap variables unset.
Once bound as Owner, choose **Property edge → Connect Home Assistant**.
The form sends only `base_url` and `access_token` to the local edge. It
validates authentication and state access before encrypting the replacement in
its mode-0600 secret store. A failed validation leaves the previous credential
and connection intact. The local API returns only `configured`, `connected`,
connection `state`, and reconnect attempt count.

Capture byte and session limits are enforced before accepting a new chunk or
session. Cancelling a capture removes its indexed frame payloads immediately.
After processing, only the home ID, pass ID, final sequence and completion
time remain in the capture receipt. Receipts do not occupy active capture
slots. The edge prunes expired sessions and receipts at startup, every 15
minutes, and when a capture starts or receives a chunk.
World bundles are inspected both before and after
extraction, and archives containing symbolic links, hard links, unsafe paths,
unsupported filesystem entries, or values above the configured limits are
rejected without replacing the active world.

### Claim and start

On a **new** Linux edge host, prepare a private environment file. Skip
this copy if the host already has a configuration.

```bash
test -e edge/.env || (umask 077 && set -C && cat edge/.env.example > edge/.env)
chmod 600 edge/.env
```

Replace the placeholders, configure trusted HTTPS and check model mounts.
In the editor, select the property, then choose **Property edge → Generate
edge code**. Store the expiring code as `LUMEN_EDGE_PAIRING_CODE` immediately
before starting the new edge. An Owner can request a new code if it expires.

```bash
docker compose --env-file edge/.env -f edge/compose.yaml up --build -d --wait
docker compose --env-file edge/.env -f edge/compose.yaml logs --tail 50 edge
```

Check the **Property edge** heartbeat and the property name in the editor.

The production edge requires a reachable HTTPS/WSS control plane. The bundled
server Compose stack is HTTP-only and is therefore suitable for desktop
development, not direct production-edge claiming.

The edge generates an Ed25519 identity, signs the one-time claim, and encrypts
the returned credential locally. Remove `LUMEN_EDGE_PAIRING_CODE` after the
claim succeeds. Preserve the edge data volume during upgrades; it contains the
identity, claim, SQLite cache, command ledger, occupancy checkpoints, and
outbox.

The Compose service deliberately passes no default world path. In particular,
it does not assume `/var/lib/lumensight/world` exists. A normal managed edge
receives the new home's deterministic empty schema-v3 revision-zero snapshot
through cloud synchronization and stores it in the content-addressed cache
under the persistent edge data volume. Only set `LUMEN_WORLD_PATH` together
with `LUMEN_EDGE_HOME_ID` when explicitly seeding a standalone/development
edge with an operator-provided project.

Managed editor saves use the protected per-home local binding. The edge
validates and activates the staged project, advances the expected revision,
persists its offline-outbox archive, and then calls
`PUT /api/v2/edges/{edge_id}/homes/{home_id}/world`. If the control plane is
offline the local receipt says `cloud_sync=queued`; the revision stays active
and retries after reconnect. Sending the same authored PUT to the user-scoped
cloud home endpoint with valid household authorization returns
`409 active_edge_required`.

Before replacing or removing an edge, keep it reachable. The Owner opens
**Property edge → Release edge** and confirms the operation. The editor
makes the old edge persist its inactive lease first, relays the
edge-signed release attestation to the control plane with an optimistic
revision, and removes the local binding only after cloud revocation succeeds.
The control plane refuses a replacement pairing while the old lease remains
claimed, preventing two property agents from acting as the writer.

The Compose file uses host networking because ONVIF multicast discovery does
not work reliably through an ordinary Docker bridge. Restrict the host
firewall to the trusted property LAN.

### Local HTTPS and mobile pairing

The mobile app accepts only HTTPS and verifies that a pairing response keeps
the same host and port. Use either:

- `LUMEN_EDGE_TLS_CERT_PATH` plus `LUMEN_EDGE_TLS_KEY_PATH`; or
- a property-LAN TLS reverse proxy in front of port 7341.

The certificate must contain the DNS name or IP used by the phone and be
trusted by Android/iOS. Never disable certificate verification in the app.

Choose **Property edge → Bind local edge** as the property Owner. Enter
the trusted local HTTPS origin, including its port, and the administrator
token from the edge’s protected `LUMEN_EDGE_LOCAL_TOKEN` configuration.
The desktop verifies the cloud role and checks that the local edge actually
serves this property before saving the protected binding.

Select **Pair a phone** to see the advertised endpoint, one-time code, expiry and edge
fingerprint. The operator enters the endpoint and code in **Map -> Pair Local
Edge** and compares the fingerprint. The phone proves Ed25519 key possession
and receives a capture-only token for that home.

The pairing request uses `POST /api/v2/homes/{home_id}/mobile-pairings`.
The capture-only session expires after 30 days. Under **Property edge →
Phone access**, verify the device fingerprint and revoke lost or retired
phones. This stops future uploads to the edge. Account sessions are
managed separately. The local administrator API provides the same controls.

```text
GET    /api/v2/homes/{home_id}/mobile-sessions
DELETE /api/v2/homes/{home_id}/mobile-sessions/{session_id}
```

These routes require the local administrator bearer token. Their responses are
limited to session ID, device-key fingerprint, created/expiry times, optional
revocation time, and active status; token and public-key material are never
returned.

### Local camera binding

In **Cameras**, select **Discover cameras**. Discovery uses the bound edge
when available and otherwise reports the control-plane discovery state.
Author the camera in the property model. In **Bind authored camera**, use
the same ID, a display name, a source address and the credentials required
by that source. Automatic discovery prefers Profile T and falls back to
Profile S. Manual sources can use RTSP or RTSPS. ONVIF uses HTTP or HTTPS
on the property network with a username and password.

Only the local authenticated edge receives the source address, credentials
and optional profile token. A missing cloud record is registered first with
the camera ID, name, source kind and profile. The local binding does not
create another configuration revision. Select **Calibrate**, supply at least
four real image/floor correspondences and review the frustum and coverage
before activation. **Remove binding** disconnects the source after confirmation.

### Camera and Home Assistant network policy

Allow the edge to reach:

- UDP 3702 multicast/local ONVIF discovery;
- each chosen ONVIF control endpoint;
- each chosen RTSP stream;
- Home Assistant HTTP(S) and WebSocket API;
- control-plane HTTPS/WSS; and
- the optional inference worker HTTPS endpoint.

Do not expose camera, RTSP, Home Assistant, SQLite, or the native oracle ports
to the internet. The cloud receives sanitized device/runtime records only.

Use a dedicated Home Assistant token with the minimum service/state access
needed for selected `light.*` entities. The adapter reconnects transport loss
with bounded exponential backoff; authentication rejection stops retries until
the Owner replaces the local credential. A Home Assistant disconnect leaves
reported state unknown/unavailable and triggers bounded reconnect/reconcile.

Open **Lights → Choose Home Assistant lights**. Inspect the entity ID,
name, reported state and connectivity. The list is read-only. Select
**Add fixture** explicitly for each light. The desktop passes a short-lived
edge signature to the control plane. Fabricated or stale selections are
rejected.

Use **Manage fixture → Assign zones** after confirming the world. Select
the relevant zones and choose whether to enable management. Compare the
reported state with the desired state. **Resume auto** clears a forced
override.

### Owner review and optimistic policy changes

Keep automation in Shadow while confirming calibration, portal coverage
and assignments. An Owner reviews the property and selects **Overview →
Activate automation**. **Use shadow mode** stops physical automation.
**Cameras → Enable cloud inference** applies to the selected camera only.
In **Lights → Manage fixture → Classify fixture**, the Owner must separately
allow inferred outdoor occupancy for an eligible outdoor fixture.

The lifecycle, per-camera consent, and classification operations carry
`expected_config_revision` from the current home snapshot plus an idempotency
key. A stale revision is rejected. Activation is readiness-gated; `shadow`
immediately disables physical automation. Cloud inference and outdoor inferred
occupancy remain Owner-only opt-ins and are disabled by default.

## Optional cloud inference worker

The worker is not required for local operation and no camera opts in by
default.

Required variables:

| Variable | Purpose |
| --- | --- |
| `LUMEN_RTMO_MODEL_PATH` | same pinned ONNX artifact |
| `LUMEN_WORKER_X25519_PRIVATE_KEY` | X25519 private key PEM |
| `LUMEN_CONTROL_PLANE_AUTHORIZE_URL` | full HTTPS `/api/v2/internal/inference/authorize` URL |
| `LUMEN_INFERENCE_WORKER_SECRET` | same internal secret as control plane |

Optional:

| Variable | Default |
| --- | --- |
| `PORT` / `LUMEN_WORKER_PORT` | `8080` |
| `LUMEN_WORKER_HOST` | `0.0.0.0` |
| `LUMEN_WORKER_MAX_BODY_BYTES` | 20 MiB |
| `LUMEN_WORKER_MAX_CONCURRENT` | `2` |
| `LUMEN_WORKER_MAX_REQUESTS_PER_EDGE_MINUTE` | `600` |
| `LUMEN_WORKER_AUTHORIZATION_TIMEOUT_MS` | `5000` |
| `LUMEN_WORKER_REQUEST_TIMEOUT_MS` | `20000` |
| `LUMEN_WORKER_HEADERS_TIMEOUT_MS` | `10000` |

Generate an X25519 key pair in a secure environment. Inject the private PEM
only into the worker and the public PEM only into opted-in edges. In production
the authorization URL must use HTTPS.

The worker verifies model SHA-256 before listening. It accepts only normalized
640x640 RTMO frames, authorizes the active edge/camera before decrypting every
request, bounds concurrency and authorized per-edge request rate, decrypts
only in memory, zeroes plaintext/key/cipher buffers after use, and returns pose
detections. Do not add request-body logging, tracing, queues, or raw-frame
persistence in front of it.

## Backup, update, and recovery

Back up:

- PostgreSQL;
- the private snapshot bucket;
- each edge's `/var/lib/lumensight` volume; and
- TLS/secret-manager material through the organization's secure backup system.

Redis is coordination state; persistent PostgreSQL and edge outboxes remain
the recovery sources. Test restoration without reusing one edge identity for
two concurrently active machines.

Tagged builds run `.github/workflows/edge-images.yml`, which:

- smoke-tests linux/amd64 and linux/arm64 images;
- emits SPDX SBOMs;
- fails on configured high/critical vulnerability findings; and
- publishes a multi-architecture GHCR image with provenance and SBOM.

Before promotion, run native scenarios, desktop, server, edge, worker,
guide and Flutter tests plus real Android and iOS builds.

### Desktop, mobile and browser delivery

The [installer workflow](../.github/workflows/release-installers.yml) accepts
Stable or Nightly. Package jobs produce MSI, PKG, DEB and RPM installers
for x64 and ARM64, plus one portable browser guide. Publication requires
the publish input and the repository’s default branch. Verify package
signatures and platform trust separately from content digests. Test local
packages and their removal in disposable profiles.

- **Desktop.** Under **Settings → Updates and alerts**, choose a channel.
  Checks use GitHub Releases or a local directory with `manifest.json`
  selected by `LUMEN_UPDATE_SOURCE` or the system feed path. Background
  downloads are a separate permission. The editor verifies the proposed
  version, platform, data compatibility, byte count and SHA-256. It checks
  the cached package again on handoff. The system installer owns upgrades,
  restarts and removal. Reopen the editor to verify the running build.
  Removing the package leaves per-user settings, secure sessions and projects.
  On macOS the editor, runtime and guide travel together in **LumenSight
  Editor.app**. Quit the editor before moving the app to the Trash. When
  upgrading a previous installation, the PKG retires only the two matching
  launchers. It leaves unrelated commands and the old support directory
  untouched. Windows and Linux use the operating system's package manager.
  The Windows package uses WiX 3 and replaces the bundled runtime even
  when switching to an older build. Windows CI installs an isolated copy,
  checks the runtime and Home controls across a downgrade, a same-version
  replacement and an upgrade, then uninstalls it.
- **Phone.** Build with the matching `LUMEN_RELEASE_VERSION` Dart define.
  Supply `mobile_stores` only for a confirmed listing or test track. Its
  JSON contains `version` and at least one validated `android` or `ios`
  URL. The workflow validates these links and adds them to release notes.
  It does not publish a store build. Store eligibility, rollout and removal
  remain under platform control.
- **Guide.** Each release includes a version-matched standalone HTML file.
  Use **Guide settings → Export progress** before moving to a new origin.
  Open the new copy and import the file. The original stays readable.

Checks start only after consent or a manual request. Publication of a
version with incompatible local data requires a migration and matching
release metadata first. Keep an existing build if verification fails.

## Production checklist

- HTTPS on the control plane, worker, and phone-facing local edge.
- Unique high-entropy secrets in a secret manager.
- PostgreSQL, Redis, and private bucket configured; `/readyz` healthy.
- Owner TOTP verified and recovery codes stored offline.
- One active edge identity/lease per property.
- RTMO hash and notices verified.
- Camera and Home Assistant secrets present only on the edge.
- Explicit fixture selection; no import-all.
- Outdoor inferred occupancy disabled unless deliberately enabled per fixture.
- Home held in shadow until assignments, portals, and calibration pass review.
- Logs/traces/crash reports tested for redaction.
- Backup and restore tested.
