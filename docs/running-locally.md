# Running LumenSight locally

Use this guide for a LumenSight 0.9.0 source checkout. If you already
installed the editor, launch **LumenSight Editor** and go to Step 5 once
the control plane is ready. For an offline demo, try the sample walk in
Step 2. Home and device actions live in **Home controls** in the editor.

## Choose a route

| Goal | Steps | Requirements |
| --- | --- | --- |
| Hardware-free proof | 1–3 | Node 24, pnpm 11.5.1, Docker Compose |
| Desktop with a local backend | 1, 2, 4–6, 10 | Editor build and bundled loopback HTTP backend |
| Standalone editor demo | 1–2 | Node 24, pnpm, Git, CMake 3.22+, C++20, graphics dependencies |
| Real property | 1–10 | Trusted HTTPS control plane, Linux edge, RTMO, TLS, cameras and Home Assistant |
| Android or iOS | Add the phone in Step 8 | [Flutter and platform tools](../mobile/README.md#build-and-test) |

> The production edge and physical phone cannot use the bundled HTTP control
> plane. Both require a reachable, trusted HTTPS/WSS origin. Use Railway or an
> equivalent correctly trusted TLS deployment for a real property.

## 1. Check prerequisites

Check the tools for your route from the repository root.

```bash
node --version
pnpm --version
docker compose version
git --version
cmake --version
flutter --version
```

Only check tools needed by your route. Choose `http://127.0.0.1:8787` for
desktop-only work, or a trusted `https://...` origin for a property.

On Linux, sign-in requires `secret-tool` and an unlocked Secret Service.
You can edit a local project without signing in.

## 2. Restore dependencies and start the editor

For source development, install the dependencies of the components you
will use. The hardware-free proof needs the JavaScript workspaces.

```bash
corepack enable
corepack prepare pnpm@11.5.1 --activate
pnpm install --frozen-lockfile
pnpm --dir edge install --frozen-lockfile
pnpm --dir cloud-worker install --frozen-lockfile
pnpm --dir guide-site install --frozen-lockfile
```

On Linux and macOS the source helper builds the editor, companion service
and guide, then opens the editor. Review the dependency download prompts.
Use `--build-only` to skip the launch.

```bash
bash ./scripts/activate.sh
```

In the untouched demo, select **Timeline → Add sample walk** and press
**Play**. Scrub to 12 seconds to see the light off and 16 seconds to see it
back on. Hold Shift while dragging to bypass keyframe snapping. Undo removes
the sample. This route needs no backend or physical devices.

**Home controls → Settings → Operator guide** opens the local guide. To
work on the guide separately, run the following command and open the exact
URL printed after `LUMEN_GUIDE_READY`.

```bash
pnpm --dir guide-site dev
```

## 3. Optional hardware-free proof

```bash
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

```bash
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

## 5. Create the first Owner or sign in

In **Home controls → Account → Change server**, set the same origin you
verified in Step 4. A fresh profile can also take its initial server from
`LUMEN_CONTROL_URL`.

- For a new account, select **Create owner account**. Enter the email and
  password, set up the authenticator, save the recovery codes privately
  offline and verify the first code. If setup was interrupted, check the
  account state before registering again.
- For an existing account, sign in with a password and authenticator or
  recovery code. Alternatively, choose **Use browser** and approve the code
  shown by the editor on your trusted server.

Open **Account details** to verify your email, sessions and household roles.
Keep recovery codes and pairing challenges out of screenshots.
If you sign out offline, use **Active sessions** on another signed-in
device to check and revoke the old session.

If the editor cannot read your saved sign-in, unlock the system credential
store and reopen **Account**. If the saved item is gone, **Reset local
session** removes this computer’s login and local edge bindings after
confirmation. Sign in again, revoke the old session and rebind the edge.

## 6. Choose a property

Open **Properties** and select the intended home. Use **Create property**
only for a new site. Enter its name and, if you have more than one
household, the household ID from **Account details**. A new home starts in
Draft with an empty schema-v3 world at revision 0. If interrupted, check the
list and retry with the same name and household to recover a pending request.

For the desktop-only route, review the draft in **Overview** and skip to
Step 10. For a new physical edge, an Owner chooses **Property edge →
Generate edge code** just before the claim in Step 7. Check the expiry.
Leave a working edge paired. For a replacement, follow the
[release procedure](deployment.md#claim-and-start) while the old edge is
still reachable.

## 7. Claim the edge, bind Home Assistant and select lights

On the Linux host, prepare a private file. This keeps an existing file
intact. Preserve the original secret key when upgrading.

```bash
test -e edge/.env || (umask 077 && set -C && cat edge/.env.example > edge/.env)
chmod 600 edge/.env
```

Edit the file now. Replace every `CHANGE_ME`, path and hostname using
the [edge variables](deployment.md#edge-variables).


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

```bash
sha256sum /path/to/rtmo-s-body7-640.onnx
```

Expected:
`d0703d40d19f3921da51ae725402d5fdae4d2478c7442072d3101bd396f370d8`.

```bash
docker compose --env-file edge/.env -f edge/compose.yaml up --build -d --wait
docker compose --env-file edge/.env -f edge/compose.yaml logs --tail 50 edge
```

On the workstation, wait for **Property edge** to show the edge online.
After a successful claim, remove the pairing code from the file and
recreate the container while preserving the data volume.

1. In **Property edge → Bind local edge**, enter the trusted local HTTPS
   origin and the administrator token from the edge. Verify the home and
   hostname before proceeding.
2. In **Connect Home Assistant**, supply its address and access token. The
   editor sends the credentials directly to the bound edge.
3. In **Lights → Choose Home Assistant lights**, check the reported state
   and use **Add fixture** for each selected entity. Record the light IDs
   for authoring. New fixtures are unmanaged and unassigned.
4. Choose **Overview → Use shadow mode** for commissioning. Inspect the
   decisions while physical automation remains disabled.

## 8. Map and author

Use the same trusted control plane and property on the phone and desktop.
To run from source, replace the placeholder with a hostname trusted by the
phone. Start a separate shell at the repository root.

```bash
cd mobile
flutter pub get
flutter analyze
flutter test
flutter run --dart-define=LUMEN_API_ENDPOINT=https://CHANGE_ME_CONTROL_PLANE_HOST
```

`LUMEN_API_ENDPOINT` is a non-secret, build-time setting. A physical phone
cannot reach the workstation at the phone's loopback address.

In the editor, use **Property edge → Pair a phone**. In the app, sign in,
choose the same home and open **Map → Pair local edge**. Enter the trusted
endpoint and one-time code, then compare the fingerprint. Complete the
[guided pass](mobile.md#guided-mapping-pass) and wait for acknowledgements.
After an interruption, review the saved frames before finishing or discarding.

Choose **Overview → Open property model** in the editor. Open the managed
home schema in the Inspector and confirm the records in this order.

1. Property boundary and vertical range
2. Indoor and bounded outdoor sections
3. Directed portals, including exits from the property
4. Camera definitions and expected portal coverage
5. Fixtures using the light IDs and entity bindings from Step 7
6. Zones with matching two-way fixture mappings

Save and confirm `world_revision` advances. Capture proposes structural
surfaces only; it never creates fixtures/zones. Cloud-only fallback is
read-only.

**Gate:** capture complete, records confirmed, mappings agree, revision saved.

## 9. Commission cameras and finalize lights
1. Select **Cameras → Discover cameras** to check the local inventory.
   Select **Bind authored camera** and enter the authored ID, ONVIF or
   RTSP address, optional credentials and the matching profile. Use
   `manual` for an RTSP source.
2. Choose **Calibrate**. Enter at least four real correspondences, one
   `imageX,imageY,worldX,worldZ` row per marker, the floor height in metres
   and the camera's forward vector. Select **Check calibration** after the
   edge has processed the request. Verify online state and portal coverage.
   If the configuration changed during review, reopen **Cameras** or
   **Property edge** and check the current values before submitting again.
3. In **Lights → Manage fixture**, choose **Classify fixture** and **Assign
   zones**. Enable management only after confirming both sides of each
   mapping. An Owner must explicitly enable inferred occupancy on eligible
   outdoor fixtures. Verify actual readings and timestamps.

## 10. Review, activate and stop

Leave unpaired desktop homes in Draft. Open **Live status** to check the
connection and last known state. For real properties, stay in Shadow while
walking across a confirmed portal. Check revisions, occupancy, cameras and
reported fixture state on desktop and phone. **Issues only** isolates faults.
See [the illustrated status check](interfaces.md#review-a-property-in-the-editor)
for an example of a light mismatch in Shadow.
Save a status snapshot only to a location suitable for private home data.

Once commissioning passes, the Owner can choose **Overview → Activate
automation**. Use **Use shadow mode** to stop automation. Use **Resume auto**
to undo a forced light override. Confirm the room is clear before clearing
an uncertain occupancy count.

For local development, check the affected workspaces. The hardware-free
proof in Step 3 runs separately. The native suite uses the build directory
printed by the source helper.

```bash
pnpm run typecheck
pnpm test
pnpm --dir guide-site test
ctest --test-dir "${BUILD_DIR:?Set BUILD_DIR to the native build directory}" --output-on-failure
```

Stop only the development stacks you started. Run each command on its own
host. Stopping an edge interrupts local automation. These commands preserve
the data volumes.

```bash
docker compose -f server/docker-compose.yml down
docker compose --env-file edge/.env -f edge/compose.yaml down
```

## Troubleshooting

1. Verify `/readyz` and the exact server in **Account**. Confirm the signed-in
   email, home and role. Refresh the affected page before retrying an
   interrupted change.
2. Check the edge heartbeat and local binding separately. Test cameras and
   Home Assistant from the Linux edge. Wait for calibration to complete.
3. Use reported state and the observation time to check what happened at
   the fixture. Return to Shadow before changing topology or devices.
4. Choose **Settings → Diagnostics → Save diagnostics JSON** for a redacted
   report. Remove identifiers and private home details from any other
   attachments before sharing.
5. For service variables, optional cloud inference, backups or recovery,
   see [Deployment](deployment.md).
