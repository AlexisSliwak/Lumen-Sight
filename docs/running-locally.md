# Running LumenSight locally

This is the executable source-checkout runbook for LumenSight 0.9.1. It
covers the guide, durable control plane, desktop workspace and editor, Linux edge,
React Native app, cameras, Home Assistant lights, lifecycle, tests, and shutdown.

## Open the app

Launch **LumenSight** after [installing Studio](releases.md#install-and-verify)
or run `bash scripts/activate.sh`
from a fresh source checkout. The helper builds and opens Electron. Select
**Light study** for an isolated example or **Model editor** for an offline
layout. The native editor installer can also launch **LumenSight Editor**
directly. Its **Workspace** uses the same private account and property services.

## Choose a route

| Goal | Steps | Requirements |
| --- | --- | --- |
| Hardware-free proof | 1, root install in 2, 3 | Node 24, pnpm 11.5.1, Docker |
| Desktop backend and app | 1, 2, 4, 5, 6, 10 | Docker Compose and OS keyring |
| Standalone editor demo | Steps 1-2, then **Model editor** | Git, CMake 3.22+, C++20, graphics dependencies |
| Managed editor | Real-property Steps 1-8 | Trusted control plane and bound property edge |
| Real property | All ten | Trusted HTTPS control plane, Linux edge, RTMO, edge TLS, cameras, HA |
| Android/iOS | Add mobile in 8 | React Native 0.87.1 and platform toolchain |

The desktop stack serves the Linux controller through a dedicated HTTPS
gateway. Use a trusted HTTPS/WSS deployment for a phone or separate host.
The standalone development Compose stack exposes only loopback HTTP.

## 1. Check prerequisites

Use Bash from the repository root. On Windows, use WSL for Linux builds with
Linux tools and a graphical session. For a native Windows build, use Git Bash
with CMake and the Visual Studio C++ desktop workload. The launcher detects
x64 and ARM64. On x64 it uses MinGW if both `mingw32-make` and `g++` are
on the path. Node 24, pnpm 11.5.1 and Git are required for a source build.

For native Windows ARM64 protocol generation and root tests, also install an
x64 copy of Node 24 and set `LUMEN_TS_PROTO_NODE` to its absolute `node.exe`
path. Only the `ts-proto` plugin needs it because its formatter ships a Windows
x64 binding. Keep ARM64 Node on the path for pnpm, Buf and the app build.
The installer workflow configures both runtimes automatically.

Linux sign-in requires `secret-tool` and an unlocked Secret
Service collection. The Electron sandbox requires a supported desktop session.
Linux verification uses GTK 3, NSS, OpenSSL, `unzip`, `secret-tool`, `dbus-run-session`,
`gnome-keyring-daemon` and Xvfb for a headless run. The account test creates
a disposable keyring. Check tools in the environment running the build.

On macOS, use Xcode 26 or later for the native editor. Its live connections
and subprocesses use C++20 `std::jthread` and `std::stop_token`. The Intel
and Apple silicon installer jobs select Xcode 26.3. Check the active toolchain
with `xcodebuild -version`.

```bash
node --version
pnpm --version
docker compose version
git --version
cmake --version
```

Only check tools needed by your route. Choose `http://127.0.0.1:8787` for
desktop-only work, or a trusted `https://...` origin for a property.

**Gate:** each required tool prints a version and the origin is chosen.

## 2. Restore and prove the source runner

```bash
corepack enable
corepack prepare pnpm@11.5.1 --activate
pnpm install --frozen-lockfile
pnpm --dir desktop install --frozen-lockfile
pnpm --dir edge install --frozen-lockfile
pnpm --dir cloud-worker install --frozen-lockfile
pnpm --dir guide-site install --frozen-lockfile
pnpm --dir mobile install --frozen-lockfile
pnpm run typecheck
```

For rollout alone, the frozen root install and Docker suffice. Go to Step 3.
For interactive work, build the editor, desktop services, Electron and guide together. The
helper prompts before installing missing build tools. Use `--accept-downloads`
for unattended setup on a prepared build machine.

```bash
bash scripts/activate.sh
```

Keep the app open for Step 5. To build without opening it, add `--build-only`
and start it later from the repository root with `pnpm start`. During UI
development `pnpm dev` rebuilds the services and Electron before launching.
For a native-only iteration, `bash scripts/activate.sh --native-only` builds
the tools and model editor without installing or building the desktop services,
Electron or the guide. The full verification script uses this path, then runs
each package's frozen install and builds the applications in their test suites.

On Linux, a fresh graphical build uses Autoconf, Automake, Autoconf Archive
and the libtool development macros to build the pinned dependencies. Activation
offers to install these through the system package manager when needed.

On Linux and macOS, some dependency builds misread paths with spaces. For
those checkouts, activation keeps the project in place and prints a separate
native dependency workspace for each build configuration. It prefers
`XDG_CACHE_HOME`, then `~/.cache`, then a temporary directory. If you clear
that workspace, running activation again restores the dependencies. The
application build still lives in `build/managed/`.

If the checkout was moved, activation preserves the old native build under
`build/managed/*.relocated.*`, then
configures a fresh build using the new source path.

Run renderer diagnostics with the built `lumen_editor_native` executable.
Diagnostics and smoke tests report errors to stderr without waiting for a
dialog. The `--graphics-info` flag reports the device or the active SDL
driver. The portable backend uses CPU geometry but lets SDL select its
presentation driver. To avoid an unavailable graphics driver, set
`LUMEN_FORCE_SOFTWARE_RENDERER=1` for the process. This selects the portable
backend and SDL's software driver even if `SDL_RENDER_DRIVER` requests
another driver. It leaves the saved graphics preference unchanged. Using
`--smoke-test --renderer=portable`
or `--smoke-test --renderer=vulkan` exercises presentation. Both smoke modes
check software triangle coverage for transparent shared edges. Vulkan requires
a presentation-capable driver. The Linux build enables X11 and Wayland
surfaces, and Linux CI exercises X11 on a virtual display. Smoke tests use the
default docking layout and leave the operator's saved layout intact.
The desktop test launcher removes each temporary profile once Electron exits,
when Chromium has released its cache files.

The editor handles managed requests with its linked libcurl library. It
does not need a `curl` executable on the user's path. On Windows the
workspace service uses private pipes without opening a console window.

The `editor_live_http` test uses a loopback server to check bearer
authentication, response limits, uploads, redirects, partial replies,
timeouts and cancellation. The `native_editor_local_world` fixture verifies
that an untrusted local controller receives no HTTP requests before cloud
fallback. It checks that cloud outages leave the session intact and that
only an HTTP 401 can trigger one renewal and retry of a cloud read.
An unconfirmed save stays open for review without repeating the upload.
The editor displays the reviewed edit before it starts Save and Close.
That first frame does not count toward save progress. The test server
then waits for one frame during the revision check and two during the
upload. Each phase must show that progress within two seconds.

On Linux, run `bash scripts/ci/test-editor-writer.sh build/managed/debug`
with a native build. It creates a temporary desktop and keyring, then
limits the editor's search path to `secret-tool`. Both the full source
check and Linux native CI run this test. Windows uses the DPAPI helper
in the `native_editor_local_world` CTest.

The `native_editor_local_world` test sets `LUMEN_SMOKE_RUNTIME_PENDING` to a
private marker path for one managed smoke run. The test server creates it
when the background read arrives. The editor waits up to three seconds for
that marker before shutting down. The full run still has to finish within
five seconds without contacting the cloud or opening a WebSocket.

The same fixture checks that each quiet connection resumes from the cloud
cursor even when the local controller has a higher counter. Managed smoke
runs flush their report before closing the editor. A failed output write
returns exit code 4 for runtime and sight checks or 5 for the save check.
The fixture sends one runtime report to a read-only handle to test that case.

For Vulkan failure cleanup, run a fresh smoke process with
`LUMEN_VULKAN_SMOKE_FAILURE` set to each of `reset-pool`, `reset-fence`,
`record-end`, `submit`, `present`, and `present-suboptimal`. These smoke-only injections verify that
failed frame resources cannot be reused and submitted work drains before
cleanup. Use a process-scoped variable after a Linux Debug build.

```bash
LUMEN_VULKAN_SMOKE_FAILURE=submit \
  ./build/managed/debug/lumen_editor_native --smoke-test --renderer=vulkan
```

Linux CI runs all six cases. They do not simulate a physical GPU disconnect
or replace validation on other adapters.

Open the packaged guide in **Application**. For guide development, start the separate guide server in a new terminal.

```bash
pnpm --dir guide-site dev
```

Use its exact `LUMEN_GUIDE_READY` URL. Later commands run in new root
terminals.

**Gate:** the desktop workspace and guide open.

## 3. Optional hardware-free proof

```bash
pnpm run test:e2e:rollout
```

This owns its Docker stack. It creates two homes, drives simulated camera/HA
events, checks blind occupancy and protocol-client parity, interrupts cloud,
restarts the simulated property adapter, and verifies recovery.

It does not launch React Native, the native editor executable, the production edge
image, RTMO, or physical devices.

**Gate:** exit 0 and `LumenSight rollout E2E passed`.

## 4. Start the chosen control plane

### Private desktop stack

Choose **Services → This computer → Private stack → Start**. This uses
Docker Compose with the matching GHCR images and encrypted per-installation
settings. Sign Docker in to GHCR with package read access for private packages.
Use one coordinator on port 8787 at a time. Confirm five running services
and a healthy gateway. The local endpoint is `http://127.0.0.1:8787`.
The Linux controller reaches a separate HTTPS loopback gateway. The optional
inference worker stays stopped until you start it explicitly. A phone or
separate host needs its own trusted HTTPS path to the same coordinator.

For an existing Railway deployment use **Services → Railway** with a token
scoped to the intended project and environment. The token lives in memory
until disconnect or quit. This controls deployments independently of your
LumenSight account. Enter the public coordinator URL under **Account**.
See [Deployment](deployment.md) for operator-managed hosting and recovery.

You can switch between **This computer** and **Railway** while a status check
runs. Filter by service name, deployment or container ID, or status. Choose
**Needs review** to narrow the list. **Review checks** starts with the
dependency or failed deployment most likely to need attention. Use **Check
again** for a fresh status without repeating a start, stop or restart.
**Back to service list** or Escape restores your filter and page.
**Details & logs** explains where to read
Railway logs or gives you a command to read the last 50 Docker log lines
yourself. Review logs for private information before sharing them. **Recent
activity** keeps the last 20 checks and actions for that provider in memory.
After a failed refresh, check again before acting on a stale service card.
Choose **Pin check** before a repair. After another inspection, **Changes
only** includes new, changed and removed services. A removed entry has no
controls. **Clear pin** ends the comparison.

### Desktop-only local backend

```bash
docker compose -f server/docker-compose.yml up --build -d --wait
docker compose -f server/docker-compose.yml ps
```

No variables are required. Compose starts Fastify, PostgreSQL 17, Redis 8,
Silo object storage, bucket creation, and migrations. For an existing
MinIO volume, follow the [backup and upgrade steps](deployment.md) first.
Check these endpoints once the stack is ready.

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

For a reverse proxy, also set `LUMEN_TRUSTED_PROXIES` to its actual IP addresses
or CIDR ranges so authentication limits distinguish clients. Leave it unset
for direct local access; see the deployment reference for proxy requirements.

**Gate:** the exact client origin returns 200 from `/readyz`.

## 5. Create the first Owner

In **Account → Change server**, enter the verified control-plane address, including any path prefix. Choose **Create owner account** and enter an email, household name, and password of at least 12 characters. Add the setup key to your authenticator, save the recovery codes offline, and select **Verify enrollment**. If interrupted after saving the key, choose **Finish authenticator enrollment**.

If the key or recovery codes never arrived, choose **Restart authenticator
enrollment**. Enter the original email and password and confirm replacement.
Keep only the new key and recovery codes. This works only before verification
and preserves your original household. If verification already succeeded,
choose **Sign in** instead. For the interactive bootstrap equivalent, use
`pnpm run owner:setup --restart-enrollment` and review the replacement prompt.

## 6. Sign in and create a property

Choose **Sign in** for an existing account. On the private Docker stack,
use direct sign-in or **Create owner account**. For browser approval,
the coordinator must advertise the same trusted origin and path prefix
you configured. A different host, including a different loopback name,
can prevent approval. Use direct sign-in if the addresses differ.

Choose **Account → Use browser**, enter the displayed code on your
server, then return and choose **Finish sign-in**. Never authorize a
code supplied by someone else.
Check the device code after leaving its field. For a backup code, choose
**Use recovery code** to show a full keyboard. **Use authenticator** returns
to numeric entry. The approval form accepts recovery codes in lowercase,
with spaces or without dashes. Correct a
format error on the page before submitting.
If the browser loses the reply, check the original app or terminal first.
An approval may have succeeded and a recovery code may have been consumed.
Use **Return to approval form** only if the original app is still waiting.
If the app asks for a fresh code, start again in **Account**.
If sign-out could not be confirmed,
open **Account details → Active sessions** and revoke any unused login.
The current device appears first. **Other sign-ins** shows the remaining
sessions, newest first. One device can have several sessions.
When several use the same client, the number in the list and confirmation
identifies the entry in this review. Check the sign-in and expiry times.

In **Properties**, open an authorized property or choose **Create property**.
Leaving the household ID blank uses the first household you own. To choose
by name, open **Choose household**, find the right household or property
in **Account details** and check the IDs. Owners can select **Create property
here** to confirm the household without retyping its ID. A new property
starts as an empty draft. Choose **Generate edge code** for Step 7.

To replace a verified authenticator, sign in and use **Account details →
Replace authenticator**. You need your password, a current code or unused
recovery code, and a code from the new authenticator. Follow the
[session and recovery steps](deployment.md#sessions-ownership-and-deletion)
before retiring the original device.

### Share or withdraw household access

Under **Account → Account details**, check the household ID. As Owner,
choose **Invite member** for a read-only Viewer or a Manager who can
configure devices, control lights, map and correct occupancy. The role
covers the household's current and future properties. Use **Invite Owner**
only to grant full control. Share the one-time code privately before its
displayed expiry. Retrying a lost reply keeps the original deadline.
Leaving the view hides the code.

The recipient needs a verified account on this coordinator with the
invited email. For a first sign-in, use **Create owner account** and verify
enrollment in Studio. Then choose **Accept invitation** in account details
or on the phone's empty Properties screen. Accepting a limited invitation
keeps an existing role. To change a Viewer to Manager or the reverse,
remove the old membership and issue a fresh invitation.

Under **Manage access**, **Withdraw invitation** cancels an offer.
**Remove member** ends a Viewer’s or Manager’s household access and cancels
all outstanding invitations to that address in this household, including
Owner offers. Check each affected property separately under **Controller →
Paired phones**. Local phone grants and other sign-ins remain active.

## 7. Claim edge, bind HA, select initial lights

**Generate edge code** and **Pair a phone** show the property and local
expiry time. Keep each code private. The code closes at its deadline.
When the last open controller code expires, the status returns to unpaired.
If a code expires while you select files, setup stops before starting the
controller. After successful setup, **Retry overview** refreshes the property
without pairing a second time.
If you are unsure whether a claim finished, check **Controller** or
**Paired phones** before generating another code. Closing the view leaves
paired devices connected.

In **Controller**, use **Set up this computer** on the host running the
private stack, or on a Docker host with a trusted remote coordinator. Select
the pinned model and matching trusted TLS files. Host networking must be
available. A LAN address makes the API listen on all IPv4 interfaces.
Limit access to your trusted network. Use **Bind local edge** for an existing
controller. After signing back in choose **Reconnect this computer** to
restore a paired controller’s local binding. Grant UID 1200 read access
to the mounted files without exposing the private key to other accounts.

For a separate Linux edge, run the following from the checkout on the edge.
Create the environment once and keep existing settings when updating.

```bash
if [[ ! -e edge/.env ]]; then
  (umask 077; set -o noclobber; cat edge/.env.example > edge/.env)
fi
chmod 600 edge/.env
```

Replace every `CHANGE_ME` and every site-specific path or hostname. Core variables:

| Variable | Meaning |
| --- | --- |
| `LUMEN_EDGE_SECRET_KEY` | Base64 32-byte edge secret-store encryption key |
| `LUMEN_EDGE_LOCAL_TOKEN` | High-entropy local-admin bearer token |
| `LUMEN_CONTROL_PLANE_URL` | Trusted HTTPS origin as seen from the edge |
| `LUMEN_EDGE_PAIRING_CODE` | One-time code from Step 6 |
| `LUMEN_EDGE_EXPECTED_HOME_ID` | Guard for the selected property ID |
| `LUMEN_RTMO_MODEL_PATH` | Host model path mounted by Compose |
| `LUMEN_EDGE_HOST` / `LUMEN_EDGE_PORT` | LAN bind and API port, normally `0.0.0.0:7341` |
| `LUMEN_EDGE_TLS_CERT_PATH` / `LUMEN_EDGE_TLS_KEY_PATH` | Trusted TLS pair for exact hostname |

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

In **Controller**, check the lease state. After a successful claim, remove the pairing code from the edge environment and recreate the container with its persistent volume.

Choose **Bind local edge** and enter the trusted HTTPS address and local
administrator token. **Connect Home Assistant** validates the Home Assistant
URL and access token at the edge. In **Lights → Choose Home Assistant
lights**, select **Add fixture** and check the entity ID and property.
Check both identifiers. The property fixture ID selects the physical
record. The Home Assistant entity, such as `light.hall`, binds that light
to a record in the model. Reopen the list if your selection
expires or the property changes. Choose **Manage fixture** for an existing
light or **Choose another light** to return to the list. Studio keeps
your search. **Not added** shows just the remaining candidates. Each new
fixture starts unmanaged and unassigned. Choose
**Overview → Request Shadow**.

## 8. Map and author

This step uses the claimed and bound edge from Step 7. For standalone layouts, choose **Model editor**.

Run the phone app and choose the same trusted HTTPS control origin at sign-in.

```bash
cd mobile
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm test
pnpm start
```

Keep Metro running. In a second `mobile/` terminal, use `pnpm android` to install
on a connected Android device/emulator. For iOS on macOS, install pods and run
`pnpm ios` as described in [Mobile](mobile.md). The configured HTTPS origin must
be reachable and trusted by the phone; host localhost is wrong.

The local default `https://127.0.0.1:7341` works on this computer only.
Configure a trusted HTTPS address both devices can reach. Use **Controller
→ Bind local edge** with that exact address before choosing **Pair a phone**.
In **Map → Local pairing → Pair local edge**, enter the address and a fresh
code. Verify the fingerprint before confirming.

During the [guided pass](mobile.md#guided-mapping-pass), the phone shows
capture readings and upload progress. Reconstruction needs pose tracking
and at least 30 qualified frames over three seconds. Wait for exact
acknowledgements, then inspect the returned preview, pass ID and base
revision before choosing **Apply reviewed map**. A later upload result
can refer to a different pass.

Open **Overview → Open property model** in the desktop workspace.

The approved phone grid helps position walls. A cell can affect the editor
preview while leaving live sight clear. Draw missing blockers with **Add →
Shape → Wall**. Leave openings around glass. A window transmits sight and
does not cut a hole in an overlapping solid wall.

In **Inspector → Managed Home Schema**, review the model in this order.

1. Confirm the property boundary and vertical range, then indoor and
   bounded outdoor sections.
2. Add directed portals, including exits. Confirm cameras and their
   expected portal coverage.
3. Under **Explicit Lights**, choose **+ Light Fixture Record** and expand
   the generated ID. In **Selected property light**, match the name, entity
   and fixture ID to the light selected in Step 7. Choose **Bind this light**.
   For manual entry, **HA entity binding ID** takes the entity, for example
   `light.hall`. **Live Home → All lights** shows both identifiers.
4. Under **Light Zones**, expand a zone and edit **Fixture mappings**.
   Verify that both the zone and fixture show the link. A new binding
   clears **Managed** on the model record and retains mappings for review.
   Confirm the intended records and enable management where appropriate.
   Check the separate physical assignments in Step 9.

Choose **File → Publish Home** and check the saved world revision. Opening
a clean layout and saving it again leaves the revision unchanged. Cloud-only
fallback is read-only. Mapping never selects lights or creates zones.

**Gate:** capture complete, records confirmed, mappings agree, revision saved.

For a local demo, **File → New Default Home** opens a furnished room.
Choose **Add sample walk** before editing it, then **Play** or drag the
timeline to inspect the light delay. Undo removes the walk. **Cutaway**
hides the near walls for editing while preserving their effect on sight.
For a blank project, choose **File → New Empty Layout**. See the
[interface tour](interfaces.md) for the guide, editor and phone.

### Find a light or sensor

Studio reopens the last property on startup if the signed-in account still
has access. Use **Properties** to switch homes. Zoom with `Ctrl` (or `⌘` on
macOS) and `+` or `-`. Press the same modifier with `0` to reset.
Observation times use the device's local time. Lights, Cameras and Occupancy
keep the list you opened. When newer property events arrive, choose
**Refresh** to update the list without losing the current filter.

Open **Go to** with `Ctrl+K` or `⌘K`. Search properties from the property
list. Search for **Account details** or **Active sessions** when signed in.
Owners can also find **Paired phones** in a property. Once inside a
property, type a name, ID or Home Assistant entity ID.
Exact identifiers come first. Choose a category to narrow the results.
Use Page Up and Page Down to move through long lists, then the arrow keys
and Enter to inspect a match. Search uses the selected
property's last loaded data. Fixture and zone results open the room even
while reconnecting. Camera and section results refresh from the coordinator.
Selecting a search result never changes a light.

On a detail page, use the link above the title to return to the highlighted
section. For example, **Paired phones** returns to **Controller** and a
fixture returns to **Lights**.

In **Overview**, open **Zone activity** to inspect active and inactive
zones or select **No reading** to find missing observations. Open a camera
from its current sightline, or follow the occupancy link when a blind
section explains the selected zone's activity. **Assigned zones** shows
activity across the whole assignment. Check **Desired** for the controller’s
decision and **Reported** for device feedback. For example, inferred outdoor
occupancy can trigger only eligible outdoor fixtures. Choose **Overrides** to inspect forced and external
overrides. Select a fixture and open **Assigned zones**, or select a zone
and open **Lights in this zone**. These lists work without a floor plan.
An inventory link can show a fixture outside the current search. Choose
**Return to filtered list** to pick up where you left off.

Use `Ctrl+F` or `⌘F` to focus the current list's filter. Combine words to
find an item by its name, ID or a displayed state. For example, in **Live
status** combine a room name with **Issues only**. In **Lights**, choose
**Overrides only** to find forced and external overrides. The count shows how
many rows match. Filtering works on loaded data and leaves **Save status
JSON** complete. Check the export before sharing it.

In Studio, pin up to 24 readings and select **Pinned only** to keep watching
them after an issue clears. The issue count still covers the property.
Pins and filters survive a trip to a reading's details. A missing reading
or a different Home Assistant entity leaves the original pin marked
**No longer reported**. Remove it or wait for the original reading to
return. Leaving the property clears the pins.

In **Application**, type a term in **Find a setting**. Results show the
current choices. Use the arrow keys and Enter to focus a setting. Escape
dismisses the results. **Compare with defaults** shows how the release
channel, notifications and workspace differ from the defaults. Use
**Restore** on one row to reset just that choice. **Review** takes you to
the separate controls for automatic checks and downloads. **Not chosen**
means the update prompt is still unanswered. **Restore defaults** reviews
the full reset before applying it.

**Application → Update activity** lists the last six checks and downloads
in this window. For help without a GitHub account, open **Get help from
your Owner**. The template includes the running version, client type and
questions for you to answer. **Use in support template** adds a snapshot
of the update outcomes, channels and versions. **Select template** lets
you copy it into a message. Nothing is sent automatically. **Clear activity**
removes the history and its template excerpt while leaving downloads,
verified installers and consent unchanged.

Open **Live status** in Studio or the editor’s property workspace. **Issues
only** filters the received data locally. Select an item to review a fresh
list before making changes. Eye height stays unconfirmed until a controller
reports it. A floor-only fit, a pending replacement and a missing frame each
need separate attention. When disconnected, readings remain visible as
last known. **Save status JSON** includes private fixture and occupancy data.
For a support request, **Installation diagnostics → Save diagnostics JSON**
omits paths, property details and credentials.

For the source-only terminal dashboard, run `pnpm run build` and then
`node dist/cli/main.js` in an interactive terminal at the repository root.
Press `/` to combine words from names, IDs, linked zones or states. Use
the arrow keys, Page Up or Page Down to move. In a property, press Enter
to finish searching and Enter again to inspect a result. Escape returns
to the list. `I` filters issues, `V` filters overrides, `?` shows connection
details and shortcuts, `R` refreshes and `S` returns to properties.
Press `P` on a reading or in its details to pin or unpin it. From the list,
`W` opens the watchlist in pin order. Search with `/`, inspect with Enter
and return to all readings with `W` or Escape. Missing items show their
identifiers without stale values or controls. Leaving the property clears
the watchlist.

In a fixture's details, Owners and Managers can press `1` to force on,
`0` to force off or `U` to resume Auto. Use `O` on an eligible section to
review clearing its count. Read the property and target, scrolling with
the arrow keys or End in a small terminal. `Y` or Enter checks the current
state before sending. `N` or Escape cancels. A changed target needs a new
review. If an accepted action is followed by a failed read, use `R`.

### Light overrides

In Studio, choose a fixture in **Overview**. Select **Force on** or **Force
off**, then review **Return to Auto**. In the phone's **Lights** tab, choose
**Force duration** before confirming the force. Owners and Managers can choose
15 minutes, 1 hour, 4 hours, **Until rooms are empty** or **Until I resume
Auto** (default). A timer starts when the coordinator accepts the request.
Check the reported state after each change. A deadline on a disconnected
screen cannot confirm that Auto has resumed.

For an assigned, managed light, **Until rooms are empty** waits for fresh,
confirmed zero counts in every assigned room and for all assigned zones to
be inactive. Missing readings and uncertain occupancy keep the hold in place.
You can always end an override early with **Resume auto**.

To change what happens after a physical switch or another Home Assistant
automation overrides Auto, open **Lights → Manage fixture → Wall-switch
behavior**. The default keeps the override until you resume Auto. Changing
this setting leaves an existing override alone.

To release several holds, open **Overview → Overrides → Resume all** or
choose **Resume all** in the phone's **Lights** tab. Review every affected
fixture, including those hidden by filters. A replacement hold requires a
new review. Returning to Auto in Shadow never operates hardware.

The source-only command harness supports the same force durations. After
`pnpm run build`, for example, the following requests a 15-minute hold.

```bash
node dist/cli/main.js lights set "$LIGHT_ID" on --home "$HOME_ID" --return-to-auto 15m
```

Use `manual`, `15m`, `1h`, `4h` or `when_empty`. Omitting the option keeps
the manual default. Use `lights resume-auto` to end the hold early.

### Reopen a layout or recover an interruption

To find an object, press `Ctrl+F` or `⌘F` in the model editor, type words
from its name, type or linked IDs and press Enter. A matching ID takes
priority even in a long result list. Use `Shift+H` to isolate the selection.
Undo restores the previous visibility. `Alt+H` reveals all hidden objects.
Rows marked **[shared ID]** are read-only. An object and a surface share
that identifier.
To repeat a shape, select one visible, unlocked object in Object mode,
press `Ctrl+J` or `⌘J` and adjust the spacing in metres. Check the preview
and choose **Duplicate**. Undo removes the whole group of new copies.

In the local model editor, **File → Recent layouts** lists up to ten local
projects. Clearing the list preserves the projects. Use **View → Find Object**
(`Ctrl+F` or `⌘F`) to search the entire layout by object ID, type or collection.
Press Enter to focus the first match. A surface result frames its bounds.
A boundary, section, portal, camera or zone opens its Inspector and frames
the matching geometry. A fixture opens its Inspector without moving the view.
Use **View → Frame Selection** (`F`) to fit the selection, **Frame All**
(`Home`) to regain context, or **Previous View** (`Alt+Left`) to return.
Right-click a collection in **Object Explorer** to frame it or hide or show
its contents, including nested collections. Undo reverses the group edit.
Hiding objects changes editor visibility only. While the viewport has focus,
comma and period pause playback at the previous or next keyframe across
all people. The controls stop at either end.
Live camera permission belongs in **Cameras** and live overrides in **Lights**.
**View → Reset Workspace** restores the panels. **Restore graphics defaults**
resets display preferences, including the frame-rate overlay. A renderer,
GPU or scale change may require reopening the editor.

After a crash, choose **Open local editor → File → Recover draft**. An
automatic copy can lag recent edits. Save the recovered layout under a
new name and review it before any manual transfer. An automatic copy
does not publish a managed revision. Use **Export Local Draft** in a
managed editor or **Save As** locally and keep the complete `.lumenworld`
folder. Reopen it with **Open Layout**. Save outside the private Recovery
and editor cache folders of both release channels. **Save As** asks before
replacing an existing layout. **Export Local Draft** requires a new name.
Keep a separate backup before changing a property.

Use `Ctrl+Shift+S` or `⌘⇧S` for **Save As** or **Export Local Draft**.
`Ctrl+Shift+Z` or `⌘⇧Z` redoes the last undone edit. If another window
has saved the project or its manifest disappeared, a normal save stops.
Keep the unsaved edits with **Save As** in a new location, then reopen the
original to compare. Recovery and draft exports never publish a layout.

**File → Publish Home** sends a changed snapshot to the bound writer.
The toolbar shows **World** for the saved property version and **Local rev**
for a standalone draft.
You can keep editing while it saves. Publish again to include later edits.
Closing during publication waits for confirmation and keeps the editor
open if more edits remain. Choose **Keep open** to cancel the pending close.
If the receipt is missing, the writer may already have accepted the layout.
Choose **File → Review Latest and Reapply Draft** before publishing again,
or **Export Local Draft** to preserve a separate copy.

## 9. Commission cameras and finalize lights

In **Cameras**, use **Discover cameras** and **Bind authored camera**. Supply the authored ID, real ONVIF or RTSP address, and required credentials. Choose the profile or allow automatic selection. ONVIF requests have a 10-second deadline and a 4 MiB response limit. If the catalog and controller revisions differ, refresh the property and check the camera ID before retrying the binding.

Use **Calibrate** to request a local 640 × 640 still. Enter at least four floor correspondences and three measured points above the floor for eye-height calibration. Each row contains image X Y in pixels, world X Z in metres and the optional elevation Y. Supply floor height and the camera forward vector. Choose **reachable** for unobstructed eye-to-zone paths or **in_view** to also require measured viewing direction. Reopen **Cameras** to check reported health and calibration.

The marker list identifies the row to correct and counts floor and raised
points separately. A floor-only fit leaves eye height uncalibrated. Wait for
the controller's result before relying on a submitted fit.

For guided entry in Studio, choose **Add marker** or **Edit coordinates**.
Enter image X and Y, world X and Z and, for a raised marker, its absolute
world Y. A blank Y uses the floor height. An Owner can click the requested
still to set the pixel. **Apply marker** or Enter updates the draft and
Escape cancels the edit. Check duplicate pixel and world-position warnings.
**Remove** deletes a row. Undo restores the last marker edit until the next
edit. Submit the complete calibration separately.

To correct one marker in Studio, select its number or place the cursor in
its row. **Edit row** selects the line. With a local still, an Owner can
choose **Re-pick pixel** and click the correct point. The world coordinates
and height stay in place. For keyboard input, use the arrows for one pixel
or Shift and an arrow for ten. Enter applies the change and Escape cancels.
**Undo move** restores the previous pixel until the next marker edit.

Open a camera to check **Last health report** and the next step when
the controller recognizes a failure. A stream sign-in problem calls for a
credential check. A processing backlog calls for checking controller load.
Compare the health and frame times. Cloud permission and recent cloud
processing are separate readings.

In **Lights → Manage fixture**, confirm indoor or outdoor classification and
use **Assign zones** to select published zones. Search by zone name or ID.
Use **Select** or **Clear** on multiple search matches to change just those
rows. Hidden selections stay selected. An assigned zone with **No reading**
stays checked until you explicitly remove it. Expand **changes to review**
to see additions and removals across filters. In Studio, use the arrow keys
to move from the filter through matches and Space to toggle a zone.
**Revert** cancels one change. **Reset changes** restores the original
assignment and management choice. **Undo reset** restores the previous
draft and filter until the next edit. Clear the search and choose
**Selected only** to review the full assignment before saving. Enable
management explicitly. Outdoor inferred occupancy and per-camera cloud
inference require separate Owner consent.

### Retire a selected light

1. As Owner, confirm Shadow on the current controller. Resume Auto to
   release any override. Turn off management and clear all zone assignments.
2. If the model references this selection, open its record under **Explicit
   Lights**. Use **Delete Fixture + Clear Zone Mappings** to remove the
   record and its links, including a direct fixture ID match. Review and
   reconfirm the affected zones. For a replacement, create a new record
   and bind and map the replacement explicitly. Publish the changed model.
3. Wait for pending commands and the latest configuration to be applied.
   In **Lights → Manage fixture → Retire selection**, match the entity and
   property, confirm and check controller sync. This removes the selection
   from LumenSight and leaves Home Assistant unchanged. You can select it
   again later. On a phone, use **Lights → Retire selection** after the
   same preparation.

## 10. Review, activate, operate, verify, stop

In **Overview**, select a fixture and activation zone. The sightline panel
shows the estimated eye height and error bound when available. An empty
frame means no observer was seen. An uncertain path can mean that a source
or eye estimate is missing. Check camera health before drawing conclusions
about an empty room.

Under **Automation**, each failed check identifies the coordinator, the
controller or both. Open a listed light or camera to inspect it. Model IDs
identify records to review in the editor. These are examples. Other items
may need the same repair. Choose **Check again** after a repair. If the
configuration or world changed, choose **Refresh room** to reload it.

While Shadow is confirmed, use **View → Live Home State → Show local sight
lines** in the model. Check a blocked path across a wall and a clear path
through an opening. An unavailable or stale overlay cannot confirm either.

The bound property model has no Workspace menu. Return to **Studio →
Overview → Automation** or to the original standalone editor window
for **Workspace → Overview → Check readiness**.
Owners and Managers can open matching devices and sections directly from
the coordinator’s report. Review model-only records in the Inspector.
Use **Check again** after corrections. To enable lighting, return to
**Overview** and confirm the property, world and configuration as an Owner.

**Session history** keeps 12 updates while Overview is open. Expand an
update to see up to 50 individual changes to fixture connections, reported
states, desired states or overrides. **Selected only** filters these changes
to the current fixture. The local times show when Studio saw a change.
Check the current report to verify the outcome.

When a zone loses its fixture assignment, select a fixture again before
using its controls. A changed world, readiness check or occupancy count
can invalidate an open confirmation. Refresh and review the new readings
before trying again. During an outage you can return from **Live status**
to **Overview** on the last received readings and still use **Pause locally**.

A desktop-only property can stay in draft. For a real property, review cameras, reported and desired light states, occupancy, and the published world in shadow. An Owner selects **Overview → Activate** when readiness checks pass. **Request Shadow** queues a pause. Use **Force on**, **Force off**, or **Resume auto** for a specific light.
Confirm the fixture and check the reported state afterward. If refreshing
fails after the request was accepted, retry the read first. A queued change
is not evidence that the lamp switched.

In **Occupancy**, Owners and Managers can use **Correct count** or **Clear
count** for confirmed blind sections with portal inference. Check the name,
ID and reported count. Enter a whole number from 0 to 10,000, or use the
step controls. A correction can change automatic lighting. After confirming,
check the controller result separately from the observed count. **Queued**
means the controller still needs to respond. After rejection or an
unconfirmed result, use **Refresh occupancy** and review the current
reading. A matching count alone cannot confirm this request. If the
controller, world or reading changed, review it again before submitting.

If a count correction is accepted but local cleanup fails, check the live
count and unlock the credential store. Repeating the same request can return
its earlier receipt. A newer local world or a changed count can prevent
the controller from applying a queued correction. Review the latest readings
before requesting another change.

If the coordinator is unavailable, use **Pause locally** on the bound Owner
desktop. On a cold start, Studio can offer **Review local pause** for a
previously verified property. Check the property ID, controller and
configuration, then confirm within two minutes. This needs a valid saved
sign-in, a verified Owner binding and a reachable controller with an active
lease. The desktop cannot check unseen account changes during an outage.
If the controller reports a newer configuration, review that number and
confirm the pause again. Wait for **Local Shadow** and the confirmed configuration number. Fixture readings show the last report while the coordinator catches up. A pause stops automation and does not guarantee that a lamp is off. After reconnection, verify **Shadow** and the reported light state before reviewing activation again.

Before full verification, follow the [mobile build setup](mobile.md#build-and-launch)
to prepare JDK 17 and install the Android SDK packages. Run both commands from
the repository root.

```bash
pnpm run test:e2e:rollout
bash scripts/verify.sh
```

`verify.sh` does not include rollout. It may skip Docker, builds iOS only on
macOS, and skips real RTMO golden inference unless
`LUMEN_RTMO_GOLDEN_MODEL_PATH` points to the verified model.

Stop while preserving volumes:

```bash
docker compose -f server/docker-compose.yml down
docker compose --env-file edge/.env -f edge/compose.yaml down
```

Add `--volumes` only for an intentional destructive reset.

## Environment summary

### Clients

| Variable | Secret? | Meaning |
| --- | --- | --- |
| `LUMEN_UPDATE_SOURCE` | No | Trusted standalone editor release directory containing `manifest.json` |
| `LUMEN_CONTROL_URL` | No | Default desktop control-plane address |
| `LUMEN_EDGE_LOCAL_TOKEN` | Yes | Local-edge administrator secret used for **Bind local edge** |
| Mobile sign-in server | No | Trusted HTTPS coordinator URL, chosen while signed out |
| `LUMEN_NATIVE_ROOT` / `LUMEN_GUIDE_ROOT` | No | Activation source overrides |

### Services

Production control plane needs HTTPS `PUBLIC_URL`, signing secret, PostgreSQL,
Redis, and complete S3 credentials. Edge values are in `edge/.env.example`.
Camera URLs/passwords and HA tokens use private desktop fields and edge secret storage,
never argv, project files, logs, traces, or crash reports.

Optional cloud inference needs verified RTMO, X25519 private key, the full
control-plane authorization URL, and matching internal secret. Production edge
accepts only HTTPS worker; the local HTTP worker profile needs TLS termination.

## Troubleshooting order

1. Check exact control-plane `/readyz`.
2. Check the address shown in **Account**.
3. Open **Account details** and the selected property’s **Overview**.
4. Check cloud edge status, then trusted local binding.
5. Test camera/HA reachability from Linux edge, not workstation.
6. Poll calibration; submission is not completion.
7. Treat reported state/timestamp as physical truth, not Desired.
8. Return to shadow before changing live topology/devices.
9. Open **Application → Installation diagnostics**.

CLI and mobile HTTP requests time out after 30 seconds across headers and body.
Retry after checking the endpoint and connectivity; a timeout does not prove a
mutation failed. Capture retries retain the capture ID; other mutation retries
must reuse the original idempotency key when that operation supports one.

For an unreadable sign-in, unlock the operating system’s credential store
and retry. **Reset local session** appears when the protected login cannot
be read. It rechecks the stored session and tests the provider before
replacing the local login and controller bindings. Sign in again, revoke
the old server session under **Account details → Active sessions** and
rebind the controller. A network outage alone does not require a reset.

For Studio updates, check the running version and the selected channel
under **Application**. [Release operations](releases.md#update-from-the-app)
covers private repositories, offline verification and switching back to
Stable. Automatic downloads need a separate choice. **Later** keeps a verified
package available in **Application**. Preferences export and restore preserve
accounts and property data. Import keeps
this device’s check and download permissions, including an unanswered prompt.

To retire a phone, sign it out under **Account details → Active sessions**.
From each affected property, an Owner with the local controller bound can
open **Controller → Paired phones**, compare the full fingerprint under
**Map → Local pairing** and confirm **Revoke access** on every matching
active session. See [phone pairing](mobile.md#pair-the-phone-to-the-local-edge).

If the native installer updater reports a leftover lock, it prints the exact path and whether
the recorded owner process still exists. Stop all Lumen updaters before manually
removing that file, then retry. Automatic stale-lock deletion is deliberately
avoided because concurrent recovery can remove another updater's live lock.
