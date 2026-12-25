# LumenSight

LumenSight 0.9.0 is a local-first, multi-property camera and lighting system.
Each property runs one Linux edge agent for camera decoding, pose inference,
occupancy, and Home Assistant control. A TypeScript control plane synchronizes
accounts, households, home catalogs, world revisions, commands, and live state
for the desktop editor and Android/iOS app.

A furnished demo works without a server, account or devices. A real property
needs a control plane and its own Linux edge. Local lighting keeps working
when the internet goes down. Fixed-camera video stays on the property by
default. An Owner can opt in to encrypted, memory-only cloud inference per camera.

## Try the demo

Launch **LumenSight Editor** from the applications menu on Windows, macOS
or Linux. In **Timeline**, choose **Add sample walk** and press **Play**.
The person looks away long enough for a light to switch off, then returns.
Drag to the 12-second mark to see the off state. One undo removes the walk.

From a Linux or macOS source checkout, start at the repository root with
Git, CMake 3.22+, a C++20 compiler, Node 24 and pnpm 11.5.1. Review the
dependency prompts before accepting downloads. The first native build
can take several minutes.

```bash
bash ./scripts/activate.sh
```

For a shorter introduction, run the guide by itself. Open the loopback URL
printed after `LUMEN_GUIDE_READY` and select **Standalone editor**.

```bash
pnpm --dir guide-site install --frozen-lockfile
pnpm --dir guide-site dev
```

[See the interface tour](docs/interfaces.md) or
[choose a setup path](docs/running-locally.md).

## What 0.9.0 includes

- A Node 24/Fastify control plane backed by PostgreSQL, Redis, and
  S3-compatible snapshot storage, with local Docker Compose and Railway
  deployment files.
- One Linux x64 or ARM64 Docker edge per property, with ONVIF Profile T
  discovery, Profile S fallback, manual RTSP, FFmpeg decoding, pinned RTMO-s
  inference, SQLite recovery, and Home Assistant WebSocket control.
- **Home controls** in the native desktop editor for accounts, properties,
  edge setup, device configuration, live status and diagnostics. An issues
  filter highlights uncertain counts, camera faults and inconsistent lights.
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
Desktop editor / phone app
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

## Connect a property

Open **Home controls** from the editor menu. **Back to editor** returns to
the current layout. Keep the demo separate from your actual property.

| Task | Where to go |
| --- | --- |
| Configure the server | **Account → Change server**. Use trusted HTTPS for a real installation. The local desktop test uses `http://127.0.0.1:8787`. |
| Enroll or sign in | **Account → Create owner account**. Save the recovery codes offline and verify the authenticator. Existing users can sign in directly or choose **Use browser**. |
| Choose or create a home | **Properties**. A new property starts with an empty world at revision 0, in Draft. |
| Connect the edge | **Property edge → Generate edge code**, then **Bind local edge** after claim. Use **Release edge** only to replace the existing edge. |
| Connect lighting | **Property edge → Connect Home Assistant**, then **Lights → Choose Home Assistant lights → Add fixture**. |
| Map and author | **Property edge → Pair a phone**. Use **Overview → Open property model** to confirm geometry, portals, cameras, zones and fixtures. |
| Commission | **Cameras → Discover cameras**, **Bind authored camera** and **Calibrate**. In **Lights → Manage fixture**, classify the fixture and assign its zones. |
| Check decisions | **Overview → Use shadow mode**. In **Live status**, compare reported and desired states, filter **Issues only** or **Save status JSON**. |
| Operate | Once readiness is confirmed, the Owner can choose **Activate automation**. Use **Use shadow mode** to stop automation. Forced fixture overrides persist until **Resume auto**. |
| Get help | **Settings → Operator guide**. **Get local link** serves the guide without launching a browser. **Diagnostics** checks the installation and can save a redacted JSON report. |

The editor replaces the standalone terminal application. There is no
`lumen` command or non-interactive operator entry point. Existing protected
sessions keep their original keyring identifiers. For integrations use the
[home-scoped API](docs/protocol.md). Keep passwords, camera addresses,
access tokens, recovery codes and pairing challenges out of scripts and logs.

If an action times out, refresh the affected property before trying again.
During an interruption in property creation, retry with the same name and
household. For trusted certificates, commissioning checks, machine roles and
recovery, follow the [deployment guide](docs/deployment.md).

## Layouts and recovery

**Cutaway** reveals a single-floor interior. Select an object by its label
or use **Ctrl+F** (**⌘F** on macOS) to search Object Explorer. Undo and redo
apply to authored changes. Live overlays never enter the undo history.

Use **File → Recent layouts** for saved projects. The editor writes separate
recovery copies while you work. Choose **Open latest copy** after an
interruption or find a copy in **File → Recover draft**. Use **Save As** for
a new destination. Recovery never overwrites the original or publishes a
change to a property. **View → Reset Workspace** restores the panel layout.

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
but remain counted until a valid exit or operator correction. Check the
room before choosing **Occupancy → Clear count** in Home controls.

A confirmed property-exit crossing clears an outdoor token immediately. A
missed outdoor exit expires after ten minutes by default, after which the
zone's normal off-delay applies. Demand arriving exactly at an off deadline
cancels the pending-off transition.

## Mobile app

Build or install the Flutter app, set its control-plane URL at build time, log
in with the same account/TOTP, and choose a home. The app exposes the complete
camera, light, and occupancy state for that home and supports forced on/off,
Resume Auto, outside-light classification, and reconciliation.

In **Property edge → Pair a phone**, request a short-lived challenge.
On the phone, open **Map → Pair local edge**. Compare the trusted HTTPS
address and edge fingerprint. The capture session is protected by Android
Keystore or iOS Keychain and expires after 30 days. Owners can review or
revoke access under **Property edge → Phone access**.

The phone keeps each frame encrypted until the edge confirms its capture,
frame, sequence and ordered chunk hashes, or you confirm a discard. After
an interruption, choose **Finish and upload** in Map to send saved frames.
Use **Settings & help → Saved mapping passes** to remove a local copy,
even after signing out or losing access to a property.

See [Mobile](docs/mobile.md) for platform requirements and the precise capture
flow.

## Preferences, accounts and updates

On desktop, open **Home controls → Settings**. On the phone, open
**Settings & help**. In the browser, open **Guide settings**. New profiles
default to Stable. Automatic release checks require permission, and alerts
can be muted independently. You can always check manually. A channel change
stays pending until the new build opens.

- Background downloads on desktop require a separate choice. Importing
  settings preserves both local permissions. A verified installer stays
  in the local cache until you open it through the system installer. Save
  your work first. Linux sign-in requires `secret-tool` and an unlocked
  Secret Service keyring.
- Phone releases use platform stores or test tracks when a matching build
  has been published. The app never installs its own package.
- The browser guide can export and import setup progress. Export before
  changing files, browser profiles or loopback ports. Each origin keeps
  its own permission to check GitHub Releases.

Under **Account → Account details** on desktop or **Manage account** on
mobile, review sessions, sign out other devices, export personal data or
review deletion. Transfer ownership and release edges as indicated by the
review before confirming. Restoring app preferences keeps user data.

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
kind of change from impersonating another. Mobile and editor streams
resume from the last fully validated sequence; authentication expiry triggers
secure refresh and reconnect. A sequence gap, inconsistent revision, explicit
resync request, or malformed non-snapshot event stops incremental application,
fetches a full home runtime snapshot, and resumes from that snapshot.

## Build and verify

From the root, restore the workspaces used by the checks. Run Docker
services only with isolated test data. The rollout test starts its own stack.

```bash
pnpm install --frozen-lockfile
pnpm --dir guide-site install --frozen-lockfile
pnpm --dir edge install --frozen-lockfile
pnpm --dir cloud-worker install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm --dir guide-site test
pnpm --dir edge run typecheck
pnpm --dir edge test
pnpm --dir cloud-worker run typecheck
pnpm --dir cloud-worker test
pnpm run test:e2e:rollout
```

After configuring the native workspace, build and run its scenarios.

```bash
cmake --build build/managed/debug --target lumen_checks
ctest --test-dir build/managed/debug --output-on-failure
```

For Flutter, Android camera tests and release signing, see the
[mobile checks](mobile/README.md#build-and-test). See also [scenario syntax](docs/scenario-reference.md)
and the [contributor contract](AGENTS.md) for required checks by component.
The Android and iOS builds need their respective SDKs. iOS builds require
macOS and Xcode.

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
| `desktop/` | Private service for the editor’s Home controls and updates |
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

The [release workflow](.github/workflows/release-installers.yml) builds native
installers for both channels. Local builds and fixture feeds do not establish
a public release or store listing. Verify the publisher, package signature
and checksums before installing on an operational machine.
