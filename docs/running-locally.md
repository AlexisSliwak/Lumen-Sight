# Running LumenSight locally

This runbook covers the complete source checkout: the static guide, Fastify
control plane, CLI, native editor, Linux property edge, Flutter app, cameras,
Home Assistant lights, and release-level tests. The visual version is in
`guide-site/` and runs privately on loopback.

## Pick a run path

| Goal | Requirements | Command |
| --- | --- | --- |
| Complete hardware-free proof | Node 24, pnpm 11, Docker Compose | `pnpm run test:e2e:rollout` |
| CLI and guide development | Node 24, pnpm 11 | `pnpm dev` and `pnpm --dir guide-site dev` |
| Native editor and simulator | Git, CMake 3.22+, C++20 compiler, platform graphics dependencies | `./scripts/activate.ps1` or `bash ./scripts/activate.sh` |
| Real property | All of the above plus a Linux x64/ARM64 Docker host, pinned RTMO model, cameras, Home Assistant, and LAN TLS | control plane plus `edge/compose.yaml` |
| Android/iOS app | Flutter 3.41+ and the platform toolchain | `flutter run --dart-define=LUMEN_API_ENDPOINT=https://...` from `mobile/` |

The rollout test is the shortest honest demonstration. It creates two homes,
uses a simulated edge and Home Assistant fixture, binds and calibrates a
camera, moves a person through a portal, verifies blind-section lighting in
the CLI/mobile/editor protocol clients, interrupts the cloud, restarts the
edge, and verifies recovery. It needs no physical devices or model weights.

## 1. Restore and build

From the repository root:

```text
corepack enable
corepack prepare pnpm@11.5.1 --activate
pnpm install --frozen-lockfile
pnpm --dir guide-site install --frozen-lockfile
```

Build the native tools, CLI, and packaged guide:

```powershell
# Windows
./scripts/activate.ps1 -BuildOnly -AcceptDownloads
```

```sh
# macOS or Linux
bash ./scripts/activate.sh --build-only --accept-downloads
```

The activation scripts keep vcpkg inside `build/deps`, use the pinned
revision, and build into `build/managed`. Omit the download-acceptance flag if
you want an interactive confirmation before network activity.

Run the visual guide itself:

```text
pnpm --dir guide-site dev
```

Open the exact `LUMEN_GUIDE_READY` URL printed by the server. It normally uses
`http://127.0.0.1:4173` and automatically selects another loopback port if that
port is busy. The editor walkthrough uses a locally bundled Three.js module;
its WebGL room can be orbited by dragging and zoomed with the mouse wheel.

## 2. Start the control-plane backend

```text
docker compose -f server/docker-compose.yml up --build -d
docker compose -f server/docker-compose.yml ps
```

The stack contains the Fastify control plane, PostgreSQL 17, Redis 8, MinIO,
bucket creation, and migrations. Check:

- `http://127.0.0.1:8787/healthz`
- `http://127.0.0.1:8787/readyz`
- `http://127.0.0.1:8787/api/v2/openapi.json`

The Compose credentials are for local development only. Do not expose this
HTTP stack to the internet. The optional encrypted inference worker requires
the pinned model and X25519 key and starts with the `cloud-inference` profile;
normal local inference and rollout tests do not need it.

## 3. Create an Owner and run the CLI frontend

Create the first Owner with `POST /api/v2/auth/register`, save the single-use
recovery codes offline, and verify TOTP with
`POST /api/v2/auth/totp/verify`. Use a trusted API client that sends secrets in
the request body; never place passwords, TOTP secrets, recovery codes, or
tokens in command-line arguments.

Point the source CLI at the local control plane:

```powershell
$env:LUMEN_CONTROL_URL = "http://127.0.0.1:8787"
pnpm dev
```

```sh
LUMEN_CONTROL_URL=http://127.0.0.1:8787 pnpm dev
```

The bare command opens the Ink dashboard. Source-checkout commands use
`pnpm dev -- <arguments>`; an installed package uses `lumen <arguments>`:

```text
lumen login
lumen whoami
lumen homes list
lumen homes create --name "Main property"
lumen homes select <home-id>
lumen home status
```

## 4. Claim the Linux property edge

Install the exact RTMO artifact recorded in `models/manifest.json`. On the
Linux edge host, create a permission-restricted `edge/.env` with at least:

- `LUMEN_EDGE_SECRET_KEY`
- `LUMEN_EDGE_LOCAL_TOKEN`
- `LUMEN_CONTROL_PLANE_URL`
- the first-claim-only `LUMEN_EDGE_PAIRING_CODE`
- `LUMEN_RTMO_MODEL_PATH`
- certificate and key paths when the phone will connect directly

Generate the one-time code as an Owner, then start the service:

```text
lumen edge pair --home <home-id>
docker compose --env-file edge/.env -f edge/compose.yaml up --build -d
lumen edge status --home <home-id>
```

Remove the pairing code from the environment after the claim succeeds and
preserve the edge volume. Bind the CLI to the trusted local HTTPS endpoint;
pipe the local token with `--token-stdin` when it is not already available
through the protected environment:

```text
lumen edge connect-local --home <home-id> \
  --endpoint https://edge.home.arpa:7341
secure-ha-config | lumen edge home-assistant \
  --config-stdin --home <home-id>
```

The Home Assistant JSON contains only `base_url` and `access_token`. See
[Deployment](deployment.md) for every variable, TLS requirement, network
port, model hash, and replacement-edge fence.

## 5. Run the native editor and mobile frontends

Open the selected managed home in the native editor:

```text
lumen editor --home <home-id>
```

From a source checkout, use `pnpm dev -- editor --home <home-id>`. The active
edge is the world writer. When only the cloud snapshot is reachable, a managed
home is read-only.

Run the Flutter app from `mobile/`:

```text
flutter pub get
flutter analyze
flutter test
flutter run --dart-define=LUMEN_API_ENDPOINT=https://control.home.arpa
```

Use an HTTPS control-plane origin reachable from the phone. A physical phone
cannot use the development computer's `localhost`. Guided mapping uses a
second, direct HTTPS pairing to the property edge:

```text
lumen edge mobile-pair --home <home-id>
```

Enter the endpoint and code in **Map → Pair Local Edge** and compare the edge
fingerprint. See [Mobile](mobile.md) for Android/iOS requirements, secure token
storage, depth fallbacks, and resumable capture behavior.

## 6. Connect cameras and lights

Author and confirm the property boundary, sections, portals, camera geometry,
zones, and fixtures in the editor. Then use the bound local edge:

```text
lumen cameras discover --home <home-id>
lumen cameras list --home <home-id>
secure-camera-source-command | lumen cameras connect <camera-id> \
  --home <home-id> --source-stdin
lumen cameras calibrate <camera-id> --home <home-id> ...

lumen lights candidates --home <home-id>
lumen lights add --home <home-id> \
  --entity light.hall --name "Hall sconces"
lumen lights classify <light-id> indoor --home <home-id>
lumen lights assign <light-id> --zone hall-zone --home <home-id>
lumen lights list --home <home-id>
```

Cameras and reconstruction never create lights or light zones. Outdoor
fixtures do not respond to inferred blind occupancy unless an Owner explicitly
enables that permission. Every new home remains in shadow until its world and
device assignments pass readiness and an Owner runs:

```text
lumen home activate --home <home-id>
```

Use `lumen home shadow --home <home-id>` for immediate physical-command
rollback.

## 7. Verify and stop

Run the complete no-hardware rollout:

```text
pnpm run test:e2e:rollout
```

Run the full repository gate on Windows:

```powershell
./scripts/verify.ps1
```

Stop services without deleting their volumes:

```text
docker compose -f server/docker-compose.yml down
docker compose --env-file edge/.env -f edge/compose.yaml down
```

Add `--volumes` only when intentionally resetting local data. Stop the guide
or source CLI with `Ctrl+C`.

## Troubleshooting order

1. Confirm `/readyz` before debugging a client.
2. Confirm `LUMEN_CONTROL_URL` or the mobile build-time endpoint.
3. Confirm the selected `home_id` and role with `lumen whoami` and
   `lumen homes list`.
4. Confirm `lumen edge status --home <id>` and the trusted local binding.
5. Confirm camera and Home Assistant reachability from the Linux edge, not
   merely from the desktop.
6. Use `lumen doctor`, service logs, and explicit reported timestamps. Never
   treat desired light state as actual telemetry.
7. Return the home to shadow mode before changing live device configuration.
