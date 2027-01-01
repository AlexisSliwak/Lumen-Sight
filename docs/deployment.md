# Deployment

LumenSight 0.9.1 deploys as three independent services:

1. one shared control plane;
2. one Linux edge per property; and
3. an optional cloud inference worker.

The control plane may run on Railway or any Node/Docker platform. The edge must
run on the property's trusted network so it can reach ONVIF/RTSP cameras and
Home Assistant.

Run the examples from the repository root in Bash. On Windows, use WSL
for Linux builds with its own Node, pnpm, compiler and Android tools.
Native Windows packaging runs on Windows CI using Bash and the Visual Studio
toolchain. See [Running locally](running-locally.md).

## Control plane configuration

The production image is built by `server/Dockerfile` and starts
`dist/server/entrypoint.js`. When `DATABASE_URL` is set, the entrypoint runs the
SQL migrations before starting Fastify.

Use the repository root as the build context for all three images. The
control plane and rollout runner share a cached dependency stage. Their
production installs run offline from that stage with the frozen lockfile.
The initial install still needs registry access. The Debian runtime stages install available package updates and copy the Node
executable and license from the build stage. Run pnpm maintenance commands
in a matching source checkout. The published images omit package managers
and tests. Each inference image retains and checks the CPU binding for its
own Linux architecture. Rebuild and scan both architectures after changing
ONNX Runtime or [the staging script](../scripts/stage-inference-runtime.sh).

Source builds replace the generated `dist/server/migrations` directory with the
current source migrations, so switching branches cannot leave obsolete SQL in
the next build. Docker consumes that same built output. Startup
replicas serialize migration discovery and execution in a PostgreSQL transaction;
a failed batch rolls back. Dependency initialization has a 15-second timeout and
cleans up failed or late connections. Connection errors are reflected in readiness
and logs without terminating the process through an unhandled error event.

Production PostgreSQL connections verify the server certificate by default.
For a provider-specific CA, mount its PEM file and use URL parameters such as
`?sslmode=verify-full&sslrootcert=%2Frun%2Fsecrets%2Fpostgres-ca.pem` in
`DATABASE_URL`. Explicit connection-string TLS settings remain authoritative:
`sslmode=no-verify` deliberately disables certificate verification for a
self-signed deployment, and `sslmode=disable` deliberately selects plaintext
for a trusted local connection. These are exceptions to choose explicitly;
production no longer silently disables verification.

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
| `LUMEN_TRUSTED_PROXIES` | unset | comma-separated trusted reverse-proxy IP addresses or CIDR ranges |
| `S3_ENDPOINT` | provider default | S3-compatible endpoint |
| `S3_REGION` | `auto` | bucket region |
| `S3_FORCE_PATH_STYLE` | `true` | set `false` when the provider requires virtual-host addressing |
| `LUMEN_INFERENCE_WORKER_SECRET` | unset | shared worker authorization secret |

Generate secrets directly into the platform secret manager or a
permission-restricted environment file. Do not paste them into shell history,
source control, image layers, logs, or support reports.

Behind Railway or another reverse proxy, configure `LUMEN_TRUSTED_PROXIES`
with the actual proxy addresses/ranges allowed to reach the server. For a
same-host proxy, for example, use `127.0.0.1,::1`. The proxy must replace or
correctly append `X-Forwarded-For`; restrict direct access to the application
port. Forwarded client addresses then receive separate authentication limits.
Without this setting, requests share the connecting proxy's limit. Direct
development access needs no setting, and forwarding headers from untrusted
peers are ignored. Local Compose passes this optional environment value through.

The server fails startup when PostgreSQL, Redis, or the complete S3 credential
set is missing. An intentionally ephemeral local development or test process
may opt in to the in-memory implementations with
`LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES=true`. The flag is rejected when
`NODE_ENV=production`; `/readyz` reports the active dependency mode and never
marks a production in-memory configuration ready.

### Private hosting from Electron

In **Services → This computer**, select **Start** for the private stack.
Docker Compose and a working OS keyring are required. Make sure the active
Docker context is local. For private packages, sign Docker in to GHCR with
read access. Alternatively, build the matching images from this source tree
before starting the services. For the stable build run

```bash
tag=v$(node -p 'require("./package.json").version')
registry=ghcr.io/alexissliwak
docker build -t "$registry/lumensight-server:$tag" -f server/Dockerfile .
docker build -t "$registry/lumensight-edge:$tag" -f edge/Dockerfile .
docker build -t "$registry/lumensight-worker:$tag" -f cloud-worker/Dockerfile .
```

Nightly installations require their exact release tag. **Update** pulls from the
registry. Keep the matching models and controller certificate files on the
host. The desktop encrypts service settings in `services.vault` with the
current OS account’s keyring. Preserve both the volume backups and the
corresponding keys. A Docker administrator can read container environment
variables, including the one-time claim code until the container is recreated.
Only grant Docker access to trusted operators.

The coordinator, PostgreSQL, Redis, Silo and gateway start together. A
one-shot job prepares the bucket. The desktop connects to
`http://127.0.0.1:8787`. PostgreSQL uses a shared Unix socket. Caddy serves
the local controller over HTTPS on loopback port 8789 and the optional
worker on 8790. Only the public gateway CA is shared with those services.
Starting the stack leaves inference and the controller stopped on a new
installation. Stopping it leaves the property controller independent.
The controller continues using its local data while synchronization is down.

In Studio **Services**, choose **Pin check** before maintenance. Afterward,
use **Refresh** or **Check again** and select **Changes only**. Compare
status, health and deployment changes. Search by name or ID, including
services no longer listed. A failed inspection leaves the last known
readings visible. **Clear pin** removes the comparison. A different Docker
context or Railway environment requires a new pin.

The private stack and development Compose file use the same pinned
[Silo image](https://github.com/pgsty/silo) and bundled bucket client.
Silo is a MinIO fork. The service name `minio`, bucket, credentials and
`/data` mount stay the same. Before upgrading an existing installation,
stop writes and back up the database, keys and object volume together.
Verify an existing world download and a new publication on a restored copy.
To roll back, restore that backup with the previous stack and saved images.
An external S3 bucket, including one used with Railway, needs no change.

Open **Controller → Set up this computer** from the intended property.
Docker must support Linux host networking. Supply an HTTPS address on port
7341, the pinned model and a trusted matching certificate and private key.
A LAN hostname binds all IPv4 interfaces. Restrict access to the property
network. The container user (UID and GID 1200) needs read access to the
mounted files. Use narrowly scoped file permissions. Never make a private
key world-readable. Reconnect the existing binding with **Reconnect this
computer** after signing back in. Keep a separate controller and data volume
for each active property.

A phone or separate host needs a trusted HTTPS reverse proxy to the coordinator
with WebSocket support. Keep internal ports private and preserve the API paths.
The phone also needs direct HTTPS access to its property controller.

### Local Docker Compose

The separate development stack uses fixed local credentials. Stop the desktop
stack before using port 8787 here.

From the repository root:

```text
docker compose -f server/docker-compose.yml up --build
```

Compose starts PostgreSQL 17, Redis 8, Silo object storage and the control
plane. It also creates the bucket. Check readiness on port 8787.

Studio and the development stack check the coordinator every five seconds.
Only a direct HTTP 200 from `/readyz` counts as ready. A redirect to
`/healthz` can confirm that a process is running without checking storage
or Redis. If readiness fails, inspect the dependencies listed by `/readyz`.

```text
http://127.0.0.1:8787/healthz
http://127.0.0.1:8787/readyz
http://127.0.0.1:8787/api/v2/openapi.json
```

All credentials in `server/docker-compose.yml` are development-only. Do not
expose that stack directly to the internet.

### Rollout integration test

The release-level Docker test has a separate Compose project and one command:

```text
pnpm run test:e2e:rollout
```

It builds the real control plane with durable PostgreSQL, Redis, and Silo,
then runs a simulated property adapter through bootstrap, control-plane
interruption, encrypted offline outbox persistence, edge-process restart, and
recovery. The test creates two isolated homes, explicitly selects an
edge-attested Home Assistant fixture, binds and calibrates a camera, publishes
a portal crossing and blind-occupancy lighting state, and verifies identical
state through the production CLI client and binary protobuf mobile/editor
clients. It also covers WebSocket sequence resumption and owner opt-in cloud
inference authorization plus degraded-state reporting.

The test needs Docker Compose but no devices or model weights. Its generated
state and credentials are encrypted under `e2e/rollout/.runtime/project-<name>/`.
Successful teardown removes that project's files. A failed teardown preserves
the files for recovery. Use a distinct `COMPOSE_PROJECT_NAME` for concurrent runs. See `e2e/rollout/README.md` for the exact coverage and debugging
boundary.

The optional inference worker profile also needs the pinned model and X25519
key variables:

```text
docker compose -f server/docker-compose.yml \
  --profile cloud-inference up --build
```

### Railway

Use the repository root as the build context. `server/railway.json` selects
`server/Dockerfile`, `/readyz`, and bounded restart behavior. The dependency
stage fills the pnpm store. The production stage uses that store with
`--offline --frozen-lockfile` because Railway rejects network flags on
Dockerfile build steps.

Provision:

- a PostgreSQL service;
- a Redis service;
- a private Railway storage bucket or other S3-compatible bucket; and
- the control-plane service.

In **Services → Railway**, connect with a project token scoped to the intended
environment. Check its name before stopping, restarting or redeploying a
service. The desktop keeps this token in memory until disconnect or quit.
Deployment permissions are independent of a LumenSight household role.
The app manages the provisioned environment. Create the project, domains,
storage and secrets in Railway.

Map their connection variables to the names above. Set `PUBLIC_URL` to the
final HTTPS domain before connecting the desktop app. Keep the bucket
private; snapshot access must pass through the control-plane authorization
route.

Use at least two control-plane replicas only when every replica shares the
same PostgreSQL, Redis, signing secret, and bucket. Redis carries event fan-out
and rate limits between replicas.

WebSocket clients reconnect before the 12-minute server rotation with sequence
resumption. Mobile schedules its reconnect at 11:45. Rotation is a LumenSight
policy that exercises credential refresh and bounded recovery on every host. A sequence gap, inconsistent revision, explicit resync request, or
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

In **LumenSight → Account → Change server**, enter the verified HTTPS address. Choose **Create owner account** and save the recovery codes offline. **Verify enrollment** confirms the authenticator code and signs in. If a setup
reply was lost before verification, use **Restart authenticator enrollment**
with the original password. It replaces the setup key and codes without
creating another household. Existing verified users choose **Sign in**.

### Sessions, ownership and deletion

Studio’s **Account → Account details** and the phone’s **Settings → Load
account details** show the signed-in user’s households. **Active sessions**
shows the current device first, then other sign-ins from newest to oldest.
Compare the sign-in time, expiry and client type before revoking a session.
The client reports its own type. Entry numbers distinguish rows within the
current review. **Export personal data** creates a sensitive JSON
copy. Store it outside shared or synchronized folders unless you intend
to share it. Use the model editor for a portable property layout.

To move to a new authenticator after enrollment, open **Replace authenticator**
in account details. Save the new codes offline. Within ten minutes, prove
your password, the current factor or an unused recovery code, and the new
authenticator code. A recovery code used to sign in cannot be reused here.
Keep the old credentials until you have confirmed the change. If the reply
is lost, check the status before retrying. Success ends the other coordinator
sessions and retires old recovery codes. Review local phone access separately.

Before removing the last Owner, use **Invite Owner** and have the recipient
choose **Accept invitation** with the matching account. Wait for acceptance
and refresh account details. An unshared household can instead release
all controllers and delete its coordinator properties. Review each listed
property before confirming permanent deletion.

Deletion ends the account’s sessions and removes invitations. Shared properties
remain with the other Owners. Deletion does not remotely erase client files,
phone passes, controller storage, retained object-store snapshots or backups.
Apply the operator’s retention policy to these copies. The same behavior
applies to local Docker, Railway and independently hosted coordinators.

## Property edge

### Host requirements

- Linux x64 or ARM64 with Docker;
- direct network access to cameras and Home Assistant;
- a writable persistent volume for `/var/lib/lumensight`;
- FFmpeg support included by the image;
- a reviewed RTMO-s ONNX artifact;
- optionally, the reviewed Depth Anything V2 Small ONNX artifact for guided
  RGB-only mapping; and
- a device-trusted TLS certificate for the local edge name. The desktop app
  `connect-local` command and phone mapping both require HTTPS.

`edge/Dockerfile` runs as UID/GID 1200 and includes the native deterministic
oracle and reconstruction tool. Its native build stage copies only the files
these two programs need. Update the Dockerfile inputs when adding a source
file or header to either program. The controller-only CMake configuration
requires tests, graphical targets and packaging to be disabled. Full builds
and CI verification keep their normal targets.

The controller verifies the model before starting. Both the controller and
the optional worker limit each RTMO operation to the smaller of four threads or
the CPU parallelism visible to Node. Test camera health and sight latency
with all planned streams running before activating a property.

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
| `LUMEN_EDGE_PAIRING_CODE` | first claim only | one-time code from **Generate edge code** |
| `LUMEN_EDGE_EXPECTED_HOME_ID` | recommended | binds both initial and restored claims to this property |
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
| `LUMEN_ONNX_EXECUTION_PROVIDERS` | platform default (`directml,cuda,coreml,cpu`) | comma-separated ONNX Runtime provider order (`directml`/`dml`, `cuda`, `coreml`, `cpu`); unsupported or failing providers fall back to CPU |
| `LUMEN_FFMPEG_PATH` | `ffmpeg` | alternate executable |
| `LUMEN_EDGE_ORACLE_PATH` | `lumen_edge_oracle` | alternate native oracle |
| `LUMEN_RECONSTRUCT_PATH` | `lumen_reconstruct` | alternate native reconstruction executable |
| `LUMEN_EDGE_SIMULATION` | `false` | test-only model bypass |
| `LUMEN_CAPTURE_MAX_BYTES` | `4294967296` | maximum indexed payload bytes in one mapping capture |
| `LUMEN_CAPTURE_TOTAL_MAX_BYTES` | `17179869184` | maximum indexed payload bytes across the capture spool |
| `LUMEN_CAPTURE_MAX_SESSIONS` | `64` | maximum retained capture sessions |
| `LUMEN_CAPTURE_RETENTION_SECONDS` | `604800` | idle session and payload retention after the last capture update; automatic expiry waits for queued or active reconstruction in the owning edge process |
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
In **Property edge → Connect Home Assistant**, enter the HA URL and access token. The edge validates authentication and state access before encrypting the replacement in
its mode-0600 secret store. A failed validation leaves the previous credential
and connection intact. The local API returns only `configured`, `connected`,
connection `state`, and reconnect attempt count.

Capture byte and session limits are enforced before accepting a new chunk or
session. Cancelling a capture removes its indexed frame payloads immediately;
the edge prunes other sessions at startup, every 15 minutes, and when a capture
starts or receives a chunk. World bundles are inspected both before and after
extraction, and archives containing symbolic links, hard links, unsafe paths,
unsupported filesystem entries, or values above the configured limits are
rejected without replacing the active world.

### Claim and start

Create or select a property in **Properties**. Use **Generate edge code** to obtain its expiring claim.

For a separate Linux controller, create the environment file once. Keep
existing settings when updating.

```bash
if [[ ! -e edge/.env ]]; then
  (umask 077; set -o noclobber; cat edge/.env.example > edge/.env)
fi
chmod 600 edge/.env
```

Edit the protected file. Replace all placeholders and check the paths as UID
1200. Enter the code and the selected property’s ID. Provide the HTTPS/WSS
coordinator URL as seen by the controller. The development Compose URL on
port 8787 requires a trusted TLS proxy for this route. Then start the edge.

```bash
docker compose --env-file edge/.env -f edge/compose.yaml up --build -d --wait
```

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

### Standalone seed and emergency pause

For a standalone test, use a separate Compose project with an empty data
volume and a free local port. Clear the pairing code, expected property
ID and cloud credentials. Set `LUMEN_EDGE_HOME_ID` to the project home
ID and `LUMEN_WORLD_PATH` to the path **inside** the container. Mount the
complete schema-v3 directory read-only. For example, set the container
path to `/seed/home.lumenworld` and add the following service volume
in a private Compose override.

```yaml
services:
  edge:
    volumes:
      - /srv/lumen/example.lumenworld:/seed/home.lumenworld:ro
```

Keep the base data, model and TLS mounts. Pass both files using the
usual `-f edge/compose.yaml -f /path/to/seed-override.yaml` options and
a distinct project name. The initial seed must validate before a local
Shadow home is created. Keep the seed available across restarts until
there is a saved local revision. A saved revision takes precedence.
A managed claim or a released identity needs a different data directory.

For emergency control, set `LUMEN_EDGE_ACTIVE_LEASE=false` and recreate
the edge service. The controller drops its persisted lease and refuses
new grants for the life of the process, including after reconnects.
Lights can stay on. This does not stop camera capture. To restore normal
operation, remove the setting, recreate the service and wait for a valid
coordinator lease. Verify applied mode and fixture reports before
activation. Leave the value empty for normal operation. Only explicit
simulation accepts `true`. Values are case-sensitive. A misspelling stops
startup so the controller cannot silently ignore an emergency stop.

### Managed publication and replacement

Managed editor saves use the protected per-home local binding. The edge
validates and activates the staged project, advances the expected revision,
persists its offline-outbox archive, and then calls
`PUT /api/v2/edges/{edge_id}/homes/{home_id}/world`. If the control plane is
offline the local receipt says `cloud_sync=queued`; the revision stays active
and retries after reconnect. Sending the same authored PUT to the user-scoped
cloud home endpoint with valid household authorization returns
`409 active_edge_required`.

Before replacing the edge, keep it reachable and choose **Controller → Release edge**.

The desktop service makes the old edge persist its inactive lease first, relays the
edge-signed release attestation to the control plane with an optimistic
revision, and removes the local binding only after cloud revocation succeeds.
The control plane refuses a replacement pairing while the old lease remains
claimed, preventing two property agents from acting as the writer.
If the coordinator did not confirm release, retry the same release with
the old controller reachable. A confirmed release ends lighting authority
and cloud publication. Local camera capture can continue. Stop the old
controller separately in **Services** or stop the specific edge Compose
service on its host, then verify it has stopped. Preserve the data volume.

The Compose file uses host networking because ONVIF multicast discovery does
not work reliably through an ordinary Docker bridge. Restrict the host
firewall to the trusted property LAN.

### Read container health failures

The edge and optional inference worker probe their own local
`/health/live` endpoint. The probes stay quiet on success. On failure,
inspect the container health log for the service's one-line diagnostic.
It distinguishes a configuration error, a failed connection, a timeout
or an unhealthy HTTP response. The edge also reports certificate and TLS
failures. The request deadline is 2.2 seconds. Check the configured host
and port, local certificate mounts and controller load before restarting.
Liveness alone cannot confirm that a property is ready to activate.

### Local HTTPS and mobile pairing

The mobile app accepts only HTTPS and verifies that a pairing response keeps
the same host and port. Use either:

- `LUMEN_EDGE_TLS_CERT_PATH` plus `LUMEN_EDGE_TLS_KEY_PATH`; or
- a property-LAN TLS reverse proxy in front of port 7341.

The certificate must contain the DNS name or IP used by the phone and be
trusted by Android/iOS. Never disable certificate verification in the app.

Use **Controller → Bind local edge**. Enter the trusted local HTTPS address
and administrator token. The desktop verifies authorization and the local
home before storing the binding in protected session storage. The desktop
default `https://127.0.0.1:7341`, localhost and wildcard addresses cannot
be used to pair a separate phone. Bind the exact origin reachable by
both devices, then choose **Pair a phone** for a fresh code.

The output includes the advertised endpoint, one-time code, expiry, and edge
fingerprint. The operator enters the endpoint and code in **Map → Local pairing → Pair local
edge** and compares the fingerprint. The phone proves Ed25519 key possession
and receives a capture-only token for that home.

The underlying authenticated route is
`POST /api/v2/homes/{home_id}/mobile-pairings`; ordinary operators should use
the desktop pairing form.

The resulting capture-only phone session expires after 30 days. In Studio,
use **Controller → Paired phones**. Active grants appear first. A single
fingerprint can have several grants. Match **Map → Local pairing → Device
fingerprint** on the phone and revoke every matching active session in
each property. This is separate from ending the phone’s coordinator sign-in.
**Forget local pairing** on the phone removes the selected local credential
and preserves pending passes.

The corresponding local edge routes are

```text
GET    /api/v2/homes/{home_id}/mobile-sessions
DELETE /api/v2/homes/{home_id}/mobile-sessions/{session_id}
```

These routes require the local administrator bearer token. Their responses are
limited to session ID, device-key fingerprint, created/expiry times, optional
revocation time, and active status; token and public-key material are never
returned.

### Local camera binding

**Cameras → Discover cameras** uses the bound edge when available. Author the camera in the model, then choose **Bind authored camera** and enter its private source fields.

The JSON object has `source_address` plus optional `username`, `password`, and
`profile_token`. ONVIF sources require a username and password. RTSP accepts
`rtsp://` or `rtsps://`; ONVIF control endpoints accept `http://` or
`https://`. The desktop app sends the object only to the authenticated edge and emits
only sanitized camera, edge endpoint, and connection state. If the authored
camera ID is absent from the cloud catalog, `connect` first adds its ID, name,
source kind, and profile without the source address or credentials. The edge
binding is local state and does not create an extra configuration revision.
The desktop waits for the controller to apply the catalog change. If the
revisions still differ, refresh the property and verify the camera ID before
retrying. The source stays on the desktop until the revisions match.
Adding another camera preserves previously confirmed local stream tokens.
If an existing controller already reports incomplete calibration, switch to
Shadow, confirm the bound source and repeat the survey for that camera.
A changed source always needs fresh calibration.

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

Use **Lights → Choose Home Assistant lights**. Review the entity, display
name and reported state, then choose **Add fixture** for each intended device.
The coordinator checks the original signed selection, controller and
configuration. If the five-minute selection expires or the controller changes,
reopen the list and review the device again. **Choose another light** requests
a fresh list. **Manage fixture** opens an existing fixture, including the one
just added.

### Owner review and optimistic policy changes

After camera calibration, portal coverage, fixture assignment, and the managed
world review are complete, use **Overview → Activate automation**. **Use shadow mode** requests rollback. The selected camera’s **Allow cloud inference** and the fixture’s **Classify fixture** controls manage the separate opt-ins.

The lifecycle, per-camera consent, and classification operations carry
`expected_config_revision` from the current home snapshot plus an idempotency
key. A stale revision is rejected. Activation is readiness-gated; `shadow`
disables physical automation when the edge applies the delivered change. A cloud
receipt alone does not confirm that application, especially while the edge is
disconnected. Cloud inference and outdoor inferred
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
| `PORT` / `LUMEN_WORKER_PORT` | `8080` (the listener and Docker health check both prefer `PORT`) |
| `LUMEN_WORKER_HOST` | `0.0.0.0` |
| `LUMEN_WORKER_MAX_BODY_BYTES` | 20 MiB |
| `LUMEN_WORKER_MAX_CONCURRENT` | `2` |
| `LUMEN_WORKER_MAX_IO_CONCURRENT` | `max(16, 8 * LUMEN_WORKER_MAX_CONCURRENT)` (separate upload/auth I/O admission before compute) |
| `LUMEN_WORKER_MAX_REQUESTS_PER_EDGE_MINUTE` | `600` |
| `LUMEN_WORKER_AUTHORIZATION_TIMEOUT_MS` | `5000` |
| `LUMEN_WORKER_REQUEST_TIMEOUT_MS` | `20000` |
| `LUMEN_WORKER_HEADERS_TIMEOUT_MS` | `10000` |
| `LUMEN_ONNX_EXECUTION_PROVIDERS` | platform default (`directml,cuda,coreml,cpu`) |

Generate an X25519 key pair in a secure environment. Inject the private PEM
only into the worker and the public PEM only into opted-in edges. In production
the authorization URL must use HTTPS.

The worker verifies model SHA-256 before listening. It accepts only
640x640 RGB frames, authorizes the active edge/camera before decrypting every
request, bounds concurrency and authorized per-edge request rate, decrypts
only in memory, zeroes plaintext/key/cipher buffers after use, and returns pose
detections in input-image pixel coordinates. Do not add request-body logging, tracing, queues, or raw-frame
persistence in front of it. Upgrade the worker before the edge. The edge
requires matching home, camera and frame identifiers in the response, limits
it to 512 KiB and rejects malformed poses and redirects.

On a normal stop or restart the worker stops accepting new frames. It allows
five seconds for outstanding requests, then cancels pending authorization
and closes remaining connections. Allow additional time for an active native
inference call to finish and clear its buffers before the model is released.
On Linux, use `bash scripts/ci/smoke-worker.sh IMAGE /path/to/end2end.onnx`
to check startup, shutdown and restart in a container with networking disabled.

## Backup, update, and recovery

Back up:

- PostgreSQL;
- the private snapshot bucket;
- each edge's `/var/lib/lumensight` volume; and
- TLS/secret-manager material through the organization's secure backup system.

Redis is coordination state; persistent PostgreSQL and edge outboxes remain
the recovery sources. Test restoration without reusing one edge identity for
two concurrently active machines.

Replaceable runtime telemetry retains at most the latest 4,096 event sequences
per home. Older observations recover from the edge's current persisted snapshot;
configuration events, command receipts, and pending world commits keep their
journals. Compaction reuses SQLite pages; upgrading does not automatically shrink
an already large database file. See the [protocol retention contract](protocol.md#edge-synchronization).

### Coordinator upgrades

Migration `002_scoped_records.sql` replaces whole-state writes with scoped
records and event slots. Deploy during a maintenance window. Old and new
writers cannot share the migrated database.

1. Finish pending edits, drain pending commands and reconcile each property.
   Stop all coordinator replicas, including processes that could restart an
   old writer. Keep each controller running on its last confirmed configuration.
2. Back up the database, bucket, controller volumes and secrets together.
   Verify a restore on an isolated copy. Keep existing service keys.
3. With the new checkout, frozen root dependencies and the production
   `DATABASE_URL` supplied by the secret manager, run `pnpm run server:migrate`
   once. New database deployments also migrate at startup.
4. Start matching coordinator replicas. Confirm `/readyz` and event resumption
   on each replica. Verify per-property revisions, leases and queued writes.
   Upgrade any inference worker before its controllers. Review Shadow and
   device feedback before authorizing further changes.

Deploy all coordinator replicas together before relying on cancellation of
unsent fixture overrides. The command record now tracks whether dispatch
has started. Existing records without that flag keep their original order.
Upgrade the bound controller before relying on Local Shadow in a new Studio
build. It requires the current writer ID and active lease in the receipt.

Prefer restoring the tested backup when rolling back. A source-only downgrade
to schema 001 is available when 002 is the latest migration. Drain commands
first because the older JSONB representation may reorder their keys. Stop
every writer, take a fresh backup and configure libpq through the protected
environment with a verified TLS connection. Run

```bash
psql -X -v ON_ERROR_STOP=1 -f server/maintenance/restore-001.sql
```

Confirm the export passed its completeness checks before starting only the
previous coordinator version. For platform verification, package publication
and container promotion, follow [Release operations](releases.md).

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

## Desktop installer dependencies

After the frozen root install and desktop service build, run `pnpm run stage:desktop` on
the target OS and architecture before configuring CMake with
`LUMEN_ENABLE_PACKAGING=ON`. The command replaces
`outputs/desktop-runtime/` with the desktop production dependencies resolved
by pnpm from the root lockfile, an application manifest, and the derived
deployment lockfile. The desktop and root projects share runtime version pins
in the root pnpm catalog. CPack combines this payload with the compiled desktop service,
generated protocol bindings, guide, private Node runtime, and native programs.
