# Running LumenSight locally

This is the executable source-checkout runbook for LumenSight 0.9.0. It
covers the guide, durable control plane, CLI, native editor, Linux edge,
Flutter app, cameras, Home Assistant lights, lifecycle, tests, and shutdown.

## Command forms

A source checkout does **not** install a `lumen` executable on `PATH`.

| Context | Form | Behavior |
| --- | --- | --- |
| Source checkout | `pnpm dev -- <command>` | Runs the TypeScript CLI; use this below |
| Built source | `pnpm start -- <command>` | Runs `dist/cli/main.js` |
| Source dashboard | `pnpm dev` | Blocking Ink UI; open after login/home creation |
| Installed package | `lumen <command>` | Launcher supplied by MSI/PKG/DEB/RPM |

## Choose a route

| Goal | Steps | Requirements |
| --- | --- | --- |
| Hardware-free proof | 1-3 | Node 24, pnpm 11.5.1, Docker |
| Desktop backend + CLI | 1, 2, 4, 5, 6, 10 | Bundled loopback HTTP backend |
| Standalone editor demo | Steps 1-2, then `pnpm dev -- editor` | Git, CMake 3.22+, C++20, graphics dependencies |
| Managed editor | Real-property Steps 1-8 | Trusted control plane and bound property edge |
| Real property | All ten | Trusted HTTPS control plane, Linux edge, RTMO, edge TLS, cameras, HA |
| Android/iOS | Add mobile in 8 | Flutter 3.41+ and platform toolchain |

> The production edge and physical phone cannot use the bundled HTTP control
> plane. Both require a reachable, trusted HTTPS/WSS origin. Use Railway or an
> equivalent correctly trusted TLS deployment for a real property.

## 1. Check prerequisites

From the repository root:

```text
node --version
pnpm --version
docker compose version
git --version
cmake --version
flutter --version
```

Only check tools needed by your route. Choose `http://127.0.0.1:8787` for
desktop-only work, or a trusted `https://...` origin for a property.

**Gate:** each required tool prints a version and the origin is chosen.

## 2. Restore and prove the source runner

```text
corepack enable
corepack prepare pnpm@11.5.1 --activate
pnpm install --frozen-lockfile
pnpm --dir edge install --frozen-lockfile
pnpm --dir cloud-worker install --frozen-lockfile
pnpm --dir guide-site install --frozen-lockfile
pnpm dev -- --version
pnpm dev -- --help
```

Expected CLI version: `0.9.0`. Build native tools only for editor/simulator:

```powershell
# Windows
./scripts/activate.ps1 -BuildOnly -AcceptDownloads
```

```sh
# macOS/Linux
bash ./scripts/activate.sh --build-only --accept-downloads
```

Run and keep the guide open:

```text
pnpm --dir guide-site dev
```

Use its exact `LUMEN_GUIDE_READY` URL. Later commands run in new root
terminals.

**Gate:** the source CLI responds and the guide is open.

## 3. Optional hardware-free proof

```text
pnpm run test:e2e:rollout
```

This owns its Docker stack. It creates two homes, drives simulated camera/HA
events, checks blind occupancy and protocol-client parity, interrupts cloud,
restarts the simulated property adapter, and verifies recovery.

It does not launch Flutter, the native editor executable, the production edge
image, RTMO, or physical devices.

**Gate:** exit 0 and `LumenSight rollout E2E passed`.

## 4. Start the chosen control plane

### Desktop-only local backend

```text
docker compose -f server/docker-compose.yml up --build -d --wait
docker compose -f server/docker-compose.yml ps
```

No variables are required. Compose starts Fastify, PostgreSQL 17, Redis 8,
MinIO, bucket creation, and migrations. Check:

- `http://127.0.0.1:8787/healthz`
- `http://127.0.0.1:8787/readyz`
- `http://127.0.0.1:8787/api/v2/openapi.json`

Readiness must return 200, durable dependency mode, and all dependency checks
true. Never expose this HTTP development stack.

### Real-property backend

Deploy `server/Dockerfile` with `server/railway.json`, or equivalent trusted
TLS. Set final HTTPS `PUBLIC_URL` before account creation. Production requires
`NODE_ENV=production`, a 32+ byte `LUMEN_SIGNING_SECRET`, `DATABASE_URL`,
`REDIS_URL`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and
`S3_SECRET_ACCESS_KEY`. Set provider-specific `S3_ENDPOINT`, `S3_REGION`, and
`S3_FORCE_PATH_STYLE` when required. See [Deployment](deployment.md). Verify
`PUBLIC_URL/readyz` from the workstation, phone network, and Linux edge host.

**Gate:** the exact client origin returns 200 from `/readyz`.

## 5. Create the first Owner

Set the same CLI-facing origin in this terminal.

```powershell
# Windows desktop example
$env:LUMEN_CONTROL_URL = "http://127.0.0.1:8787"
pnpm run owner:setup
```

```sh
# macOS/Linux desktop example
export LUMEN_CONTROL_URL=http://127.0.0.1:8787
pnpm run owner:setup
```

Use the trusted HTTPS origin for a property. The interactive helper prompts for
email, household, hidden 12+ character password, displays the authenticator
secret and eight recovery codes once, then verifies a hidden TOTP. Save
recovery codes offline before continuing.

`LUMEN_CONTROL_URL` is non-secret and selects the CLI/Owner-helper control
plane. Set it again in each new terminal. It differs from edge
`LUMEN_CONTROL_PLANE_URL`.

**Gate:** `Owner created and TOTP verified` and recovery codes are safe.

## 6. Login and create the home

Run authentication sequentially:

```text
pnpm dev -- login
pnpm dev -- whoami
pnpm dev -- homes list
```

Create the home once. PowerShell can capture the returned identifiers without
an invalid angle-bracket placeholder:

```powershell
$created = pnpm dev -- homes create --name "Main property" --json | ConvertFrom-Json
$homeId = $created.home.id
$created.edge_pairing
pnpm dev -- home status --home $homeId --json
```

On macOS/Linux, run creation once, copy `home.id` from its JSON, and set a
shell convenience variable:

```sh
pnpm dev -- homes create --name "Main property" --json
export HOME_ID=PASTE_HOME_ID_FROM_JSON
pnpm dev -- home status --home "$HOME_ID" --json
```

1. `login` opens device authorization. Copy the CLI code into the page, enter
   Owner email/password/TOTP, and wait for `Signed in as`.
2. `whoami` must show email, household, and `owner`.
3. `homes list` shows authorized homes.
4. `homes create` creates and selects an empty schema-v3 `draft`. Record
   `home_id`, initial pairing code, and expiry.
5. strict `home status --home` proves the intended scope.

Do not immediately run `homes select` or `edge pair`: creation already does
both jobs. Use `edge pair` only if the original code expires or is lost.
Desktop-only users may jump to Step 10.

**Gate:** status succeeds, lifecycle is `draft`, pairing code is unexpired.

## 7. Claim edge, bind HA, select initial lights

This needs the trusted HTTPS control plane. On the Linux edge:

```text
cp edge/.env.example edge/.env
chmod 600 edge/.env
```

Replace every `CHANGE_ME` and every site-specific path or hostname. Core variables:

| Variable | Meaning |
| --- | --- |
| `LUMEN_EDGE_SECRET_KEY` | Base64 32-byte edge secret-store encryption key |
| `LUMEN_EDGE_LOCAL_TOKEN` | High-entropy local-admin bearer token |
| `LUMEN_CONTROL_PLANE_URL` | Trusted HTTPS origin as seen from the edge |
| `LUMEN_EDGE_PAIRING_CODE` | One-time code from Step 6 |
| `LUMEN_RTMO_MODEL_PATH` | Host model path mounted by Compose |
| `LUMEN_EDGE_HOST` / `PORT` | LAN bind and API port, normally `0.0.0.0:7341` |
| `LUMEN_EDGE_TLS_CERT_PATH` / `KEY_PATH` | Trusted TLS pair for exact hostname |

Verify RTMO:

```text
sha256sum /path/to/rtmo-s-body7-640.onnx
```

Expected:
`d0703d40d19f3921da51ae725402d5fdae4d2478c7442072d3101bd396f370d8`.

```text
docker compose --env-file edge/.env -f edge/compose.yaml up --build -d --wait
docker compose --env-file edge/.env -f edge/compose.yaml logs --tail 50 edge
```

On the authenticated Windows workstation, continue using `$homeId` from Step
6 and set the exact hostname covered by the trusted edge certificate:

```powershell
$edgeEndpoint = "https://CHANGE_ME_EDGE_HOST:7341"
pnpm dev -- edge status --home $homeId
```

Wait for online. Remove the pairing code from `edge/.env`, recreate the
container, and preserve `lumen-edge-data`.

Bind without argv secrets:

```powershell
Get-Content C:\secure\edge-admin-token.txt -Raw | pnpm dev -- edge connect-local --token-stdin --home $homeId --endpoint $edgeEndpoint
```

```sh
export EDGE_ENDPOINT=https://CHANGE_ME_EDGE_HOST:7341
pnpm dev -- edge connect-local --token-stdin --home "$HOME_ID" --endpoint "$EDGE_ENDPOINT" < /secure/edge-admin-token
```

Create protected HA JSON:

```json
{"base_url":"http://ha.local:8123","access_token":"..."}
```

```powershell
Get-Content C:\secure\ha.json -Raw | pnpm dev -- edge home-assistant --config-stdin --home $homeId
```

Select each initial light explicitly:

```powershell
pnpm dev -- lights candidates --home $homeId
pnpm dev -- lights add --entity light.hall --name "Hall sconces" --home $homeId --json
pnpm dev -- home shadow --home $homeId
```

Record light IDs. Actual HA telemetry is initialized, but fixtures remain
unassigned/unmanaged. Cameras/reconstruction never create lights or zones.

**Gate:** edge online, local binding and HA connected, candidates show actual
state, light IDs recorded, lifecycle `shadow`.

## 8. Map and author

This managed-property step requires the claimed and locally bound edge from
Step 7. For a standalone native editor demo instead, run `pnpm dev -- editor`
after Step 2 and omit `--home`. The local demo opens in **Cutaway**. Select
**Timeline → Add sample walk** before editing the room, then press **Play**.
The 16-second route is a normal, undoable path. Scrub to 12 seconds to see
the light off and to 16 seconds to see it back on. Hold Shift while dragging
to bypass keyframe snapping. This sample is only available in the untouched
local demo.

Run Flutter against the same trusted HTTPS control plane:

```text
cd mobile
flutter pub get
flutter analyze
flutter test
flutter run --dart-define=LUMEN_API_ENDPOINT=https://CHANGE_ME_CONTROL_PLANE_HOST
```

`LUMEN_API_ENDPOINT` is non-secret and build-time. It must be reachable/trusted
by the phone; host localhost is wrong. Replace `CHANGE_ME_CONTROL_PLANE_HOST`
before running it.

In another repository-root PowerShell terminal, restore the Step 6 home ID:

```powershell
$homeId = "PASTE_HOME_ID_FROM_STEP_6"
pnpm dev -- edge mobile-pair --home $homeId
```

The remaining workstation examples use this PowerShell `$homeId`. On
macOS/Linux, use `"$HOME_ID"` from Step 6 in the same argument positions.

In the app, log in/select home, choose **Map -> Pair Local Edge**, enter the
trusted edge endpoint/code, compare fingerprint, finish the guided pass, and
wait for exact acknowledgements.

Open the editor:

```powershell
pnpm dev -- editor --home $homeId
```

Author/confirm in order:

1. property boundary and vertical range;
2. indoor and bounded outdoor-property sections;
3. directed portals, including property exits;
4. camera definitions and expected portal coverage;
5. fixtures using Step 7 light IDs/entity bindings;
6. zones with matching two-way fixture mappings.

Save and confirm `world_revision` advances. Capture proposes structural
surfaces only; it never creates fixtures/zones. Cloud-only fallback is
read-only.

**Gate:** capture complete, records confirmed, mappings agree, revision saved.

## 9. Commission cameras and finalize lights

Protected ONVIF JSON:

```json
{"source_address":"http://camera.lan/onvif/device_service","username":"...","password":"...","profile_token":"..."}
```

```powershell
pnpm dev -- cameras discover --home $homeId
Get-Content C:\secure\camera.json -Raw | pnpm dev -- cameras connect front-camera --name "Front camera" --profile T --source-stdin --home $homeId
```

Manual RTSP uses `rtsp(s)://` and `--profile manual`. Submit at least four real
points; these values only demonstrate syntax:

```powershell
pnpm dev -- cameras calibrate front-camera --home $homeId --point 100,500,0,0 --point 500,500,2,0 --point 100,300,0,2 --point 500,300,2,2 --floor-y 0 --forward 0,-0.2,1
pnpm dev -- cameras list --home $homeId --json
```

Calibration queues work. Poll until online/calibrated and confirm coverage.

```powershell
$lightId = "CHANGE_ME_LIGHT_ID"
$zoneId = "CHANGE_ME_ZONE_ID"
pnpm dev -- lights classify $lightId indoor --home $homeId
pnpm dev -- lights assign $lightId --zone $zoneId --home $homeId
pnpm dev -- lights list --home $homeId --json
```

Eligible backyard fixture only:

```powershell
pnpm dev -- lights classify $lightId outdoor_property --inferred-occupancy --home $homeId
```

Without `--inferred-occupancy`, blind outdoor demand stays disabled.
`lights list` separates reported Actual from Desired.

**Gate:** cameras online/calibrated with confirmed coverage; managed lights
classified, assigned, and reporting telemetry.

## 10. Review, activate, operate, verify, stop

> **Desktop-only route:** an unpaired local-development home remains `draft`.
> Use the status, dashboard, verification, and shutdown parts of this step.
> Skip edge, camera, light, shadow, and activation commands.

Review in shadow:

```powershell
pnpm dev -- home status --home $homeId --json
pnpm dev -- edge status --home $homeId
pnpm dev -- cameras list --home $homeId
pnpm dev -- lights list --home $homeId
pnpm dev -- occupancy list --home $homeId
```

Resolve blockers, then activate:

```powershell
pnpm dev -- home activate --home $homeId
```

Activation requires current lifecycle `shadow`; a draft cannot jump active.
Test rollback:

```powershell
pnpm dev -- home shadow --home $homeId
```

Reactivate only when intended. Open long-running clients separately:

```powershell
pnpm dev
pnpm dev -- editor --home $homeId
```

Dashboard uses arrows/Enter and `Q`. CLI/editor/mobile should agree on
revisions, cameras, occupancy, and every light's Actual/Desired/timestamp.

Run verification separately:

```text
pnpm run test:e2e:rollout
./scripts/verify.ps1
```

`verify.ps1` does not include rollout. It may skip Docker, builds iOS only on
macOS, and skips real RTMO golden inference unless
`LUMEN_RTMO_GOLDEN_MODEL_PATH` points to the verified model.

Stop while preserving volumes:

```text
docker compose -f server/docker-compose.yml down
docker compose --env-file edge/.env -f edge/compose.yaml down
```

Add `--volumes` only for an intentional destructive reset.

## Environment summary

### Clients

| Variable | Secret? | Meaning |
| --- | --- | --- |
| `LUMEN_CONTROL_URL` | No | CLI/Owner-helper control-plane origin |
| `LUMEN_EDGE_LOCAL_TOKEN` | Yes | Local-edge admin fallback; stdin preferred |
| `LUMEN_API_ENDPOINT` | No | Flutter build-time HTTPS control origin |
| `NO_COLOR` | No | Color-free CLI output |
| `LUMEN_NATIVE_ROOT` / `LUMEN_GUIDE_ROOT` | No | Activation source overrides |

### Services

Production control plane needs HTTPS `PUBLIC_URL`, signing secret, PostgreSQL,
Redis, and complete S3 credentials. Edge values are in `edge/.env.example`.
Camera URLs/passwords and HA tokens use protected stdin or edge secret storage,
never argv, project files, logs, traces, or crash reports.

Optional cloud inference needs verified RTMO, X25519 private key, the full
control-plane authorization URL, and matching internal secret. Production edge
accepts only HTTPS worker; the local HTTP worker profile needs TLS termination.

## Troubleshooting order

1. Check exact control-plane `/readyz`.
2. Check `LUMEN_CONTROL_URL` in this terminal.
3. Run `whoami` and strict `home status --home <id> --json`.
4. Check cloud edge status, then trusted local binding.
5. Test camera/HA reachability from Linux edge, not workstation.
6. Poll calibration; submission is not completion.
7. Treat reported state/timestamp as physical truth, not Desired.
8. Return to shadow before changing live topology/devices.
9. Use `pnpm dev -- doctor`; set `NO_COLOR=1` for stable logs.
