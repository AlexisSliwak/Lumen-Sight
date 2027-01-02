# LumenSight flow and risk map

Read this for every audit; use only the selected scope and consequential
dependencies for a narrowed request. Paths are repository-relative unless linked.
This is an investigation map, not a claim that the code is defective or verified.
Refresh paths, symbols, defaults and tests from current source.

Contract owners: [AGENTS.md](../../../../AGENTS.md),
[architecture](../../../../docs/architecture.md),
[protocol](../../../../docs/protocol.md),
[mobile guidance](../../../../docs/mobile.md),
[scenario reference](../../../../docs/scenario-reference.md).
Source and executable tests corroborate these requirements; disagreements need
an explicit authority decision.

## 1. Deterministic observations, occupancy and lighting

**Trace:** [engine](../../../../src/engine.cpp) and
[model](../../../../include/lumen/model.hpp) receive explicit frames/time through
[adapters](../../../../src/adapters.cpp) and the
[native oracle](../../../../src/edge_oracle_main.cpp). Outputs reach edge
[runtime](../../../../edge/runtime.ts) and all live clients.

**Investigate:** Rejection before confidence election; reflected/malformed
observations; deterministic ties and input permutations; duplicate-camera
collapse; zero/non-finite coordinates and degenerate rays; stale and equal
timestamps; monotonic versus wall time; frame-local dynamic carving; equality
at on/off deadlines; section entry/exit direction; multi-person association;
reacquisition, uncertainty, underflow, outdoor eligibility and expiry.
Distinguish an empty frame from reuse of old visibility. Check restored tokens
and world-only reevaluation, not just continuous fresh detections.

**Evidence:** `tests/unit_tests.cpp`, `tests/edge_oracle_cli_tests.cpp`,
`scenarios/01_hysteresis.sim`, `03_multicamera_reflection.sim`,
`13_blind_occupancy.sim`, `14_outdoor_property.sim`, and other affected
scenarios. Inspect all scenario registrations in
[CMakeLists.txt](../../../../CMakeLists.txt). Compare direct core results with
actual subprocess output and edge/client transitions.
**Owner boundary:** keep core decisions together; pair with edge and client reviewers.

## 2. Native worlds, reconstruction and crash recovery

**Trace:** [world](../../../../src/world.cpp),
[managed schema](../../../../src/managed_world.cpp),
[reconstruction](../../../../src/reconstruction.cpp),
[capture CLI](../../../../src/reconstruct_main.cpp), and
[edge reconstruction](../../../../edge/services/reconstruction.ts).

**Investigate:** Snapshot ownership; transaction commit/rollback; undo, redo and
branching; saved identity versus reused revision numbers; atomic automatic-patch
validation; protected geometry; references after deletion; migration of v1/v2;
seven canonical records, manifest publication and recovery journals; concurrent
writers and readers; failure at each filesystem/SQLite publication boundary.
Check coordinate basis, axial depth versus ray range, units, row stride,
endianness, pose/intrinsics, Android crop corners, invalid/overflowing dimensions,
sparse TSDF scaling and quality gates. A hash-valid but semantically invalid
archive must not become active. Synthetic fixtures must match producer semantics.

**Evidence:** `tests/world_tests.cpp`, `managed_world_tests.cpp`,
`reconstruct_cli_tests.cpp`, `scenarios/06_patch_policy.sim`,
`15_reconstruction_protection.sim`, `16_managed_editor_authoring.sim`;
`edge/tests/reconstruction.test.ts`, `world-configuration.test.ts`.
Inject truncated/corrupt files and interrupted writes in isolated directories;
compare reopening with known old/new worlds. Do not infer fsync/power-cut
durability from rename tests.
**Owner boundary:** native persistence plus reconstruction, with edge/mobile handoffs.

## 3. Editor model, graphical shell and rendering

**Trace:** [editor model](../../../../src/editor.cpp),
[application](../../../../src/editor_app.cpp),
[SDL shell](../../../../src/editor_sdl.cpp),
[graphics policy](../../../../src/editor_graphics.cpp),
[renderer](../../../../src/editor_renderer.cpp),
[Vulkan implementation](../../../../src/editor_renderer_vulkan.cpp), and
[shader sources](../../../../src/shaders).

**Investigate:** Selection and object lifetimes; topology edits, snapping,
locked/protected entities, paths and playback; save prompts and dirty branches;
view state versus authored state; runtime overlays; cache invalidation across
undo/reload/branch; CPU/GPU batch identity; minimized/zero-size windows; resize,
swapchain/surface/device loss; partial resource creation and RAII teardown;
fence/semaphore ownership; waits, uploads, render scaling, MSAA and fallback.
Inspect first-party shaders and uniform/layout/color/coordinate agreement, not
only renderer wrappers or a headless smoke test. Repeated resize/backend changes
must release resources and preserve the project. Close on a second display
and reopen with that display disconnected. Interrupt a dirty edit, open the
recovery copy and verify the installed world stays unchanged through Save As.
Check object search after undo and a new branch at the same revision.
Find an exact linked ID beyond the result limit. Duplicate a shape near the
copy limit, cancel a preview and undo the whole group. Check shape identity,
protected entities and device links. Compare isolation undo with Show All
Hidden when the user already hid objects.

**Evidence:** `tests/editor_app_tests.cpp`, `editor_graphics_tests.cpp`,
`editor_renderer_tests.cpp`; scenarios 07-12 and 15-16; graphical smoke modes
from CMake/CI. Compare representative scenes, selection and fallback behavior;
measure CPU submission, GPU execution and presentation separately when available.
**Owner boundary:** assign graphics explicitly in a separate wave if needed.
Unavailable graphics hardware is a verification gap, not permission to omit source.

## 4. Fixed-camera ingestion and inference

**Trace:** [ONVIF](../../../../edge/services/onvif.ts),
[RTSP/FFmpeg](../../../../edge/services/rtsp.ts),
[supervisor](../../../../edge/services/camera-supervisor.ts),
[calibration](../../../../edge/services/calibration.ts),
[inference](../../../../edge/services/inference.ts), and
[oracle wrapper](../../../../edge/services/core-oracle.ts).

**Investigate:** Trusted endpoint/credential handling; XML and stream parsing;
discovery without fixture creation; capability and profile fallback; calibration
quality and projection; chunk assembly; decode/inference/submission queue bounds;
one camera's stall versus other cameras; fairness, dropped work and freshness;
camera stop/restart generations; late callbacks; partial stdout/stderr lines;
native process exit/hang/readiness; timer ordering and idle-home advancement.
Replay steady frames with an empty checkpoint. Change the native session,
replace the durable row and introduce a token. Check restart state, live sight
and return-to-Auto retries across frames that skipped SQLite writes.
Trace [health codes](../../../../shared/camera-health.ts) through the edge
outbox, JSON and binary snapshots. Send unknown diagnostics and check for
source disclosure. Race an old success against an authentication failure,
the no-frame timeout and a rate-limited repeat failure. Confirm a fresh
successful epoch removes the issue without changing cloud consent.
Trace producer timestamps through 200 ms epochs to core output. One-second
observation freshness and current queue limits are implementation facts to
recheck, not immutable product specifications.

**Evidence:** `edge/tests/onvif.test.ts`, `camera-supervisor.test.ts`, `camera-health.test.ts`,
`calibration.test.ts`, `inference.test.ts`, `core-oracle.test.ts`,
fixture files and the real pinned-model golden check. Read
[model manifest](../../../../models/manifest.json) and
[model notices](../../../../models/THIRD_PARTY_NOTICES.md).
**Owner boundary:** edge ingestion/inference; native reviewer challenges temporal semantics.

## 5. Physical lighting, modes and lease ownership

**Trace:** [runtime](../../../../edge/runtime.ts),
[HA transport](../../../../edge/services/home-assistant.ts),
[HA supervisor](../../../../edge/services/home-assistant-supervisor.ts),
[command router](../../../../edge/services/edge-command-router.ts), and
[SQLite store](../../../../edge/services/store.ts).

**Investigate:** Explicit fixture selection; entire-batch validation and rollback;
post-await revisions; zone OR demand and outdoor eligibility; shadow/active
leases; forced modes, Resume Auto and external overrides; dispatch from current
state; stale successes/failures; contradictory pending commands; desired versus
reported telemetry; reconnect reconciliation; device timeout and retry ownership;
stop/release before a late reply; occupancy-clear acknowledgement.
Check request-bound idempotency across payload, operation, home and revision,
including in-flight work, durable restart, legacy records and changed JSON key
order. Preserve local lighting when only the cloud disconnects.
Queue Force on and Resume Auto offline, then reconnect through another
replica. Compare Home Assistant calls with the coordinator dispatch marker.
Repeat after dispatch and with an older command record. Confirm controller
identity and active lease on local pause, including a conflicting revision,
a lost reply and later reactivation. Verify that changing an override cannot
make an old device report appear fresh.
Replace a controller between fixture selection and confirmation using the
same Home Assistant entity ID. Verify that an expired or replaced selection
requires a new review. Change the mode from a second client during Resume
Auto without advancing the configuration. Check that the stale request
leaves the newer override and queued command intact.
Trace [return conditions](../../../../shared/light-overrides.ts) from a
timed force or opted-in wall switch through the command queue, persisted
edge state and live reading. Restart offline across a deadline. Check for
an expired force or cached demand reaching hardware before fresh evidence.
Keep one assigned room uncertain while another reads zero. Replace a hold
in the same mode during Resume all and compare the reviewed identities,
controller events and actual device calls.

**Evidence:** `edge/tests/runtime-races.test.ts`,
`command-idempotency.test.ts`, `property-runtime.test.ts`, `home-assistant.test.ts`,
`home-assistant-secret.test.ts`, `edge-command-router.test.ts`;
realistic HA fixtures. Distinguish simulated acknowledgement from physical state.
**Owner boundary:** keep actuation/ownership coupled; coordinate cloud claim/release.

## 6. Control-plane identity, authorization and persistence

**Trace:** [Fastify routes](../../../../server/app.ts),
[security](../../../../server/security.ts),
[store](../../../../server/store.ts),
[database configuration](../../../../server/database.ts),
[migrations](../../../../server/migration-runner.ts),
[OpenAPI](../../../../server/openapi.ts), and
[shared contracts](../../../../shared/contracts.ts).

**Investigate every relevant route and transport:** role/home scope before reads,
writes and cache replay; exact passwords, TOTP enrollment, recovery/invitation
single use; refresh rotation and logout/revocation races; device login polling/
approval; expired/replaced edge credentials; multiple outstanding pairing codes;
two-sided release; cloud inference authorization; parser limits; spoofed forwarded
addresses; startup dependency cleanup, connection errors and verified TLS.
Check transaction boundaries, concurrent migrations/replicas, read freshness,
idempotent result/event persistence, publication failure and sequence reuse.
Public health/readiness must reflect actual dependency/operating mode.

**Evidence:** `server/tests/control-plane.test.ts`, `config.test.ts`,
`database.test.ts`, `dependency-lifecycle.test.ts`,
`store-concurrency.test.ts`, `migration-integration.test.ts`.
Exercise a second account/home and an untrusted peer; do not assume a shared
helper covers a bypass route.
**Owner boundary:** control plane/shared contracts; overlap only key ownership flows.

## 7. Managed-world activation and offline synchronization

**Commissioning trace:** home creation in [server routes](../../../../server/app.ts)
-> [empty seed](../../../../server/managed-world-template.ts) -> edge pairing
-> local HA candidate attestation -> explicit fixture selection -> authored
section/zone confirmation -> [server `activationReadiness`](../../../../server/activation.ts)
and queued `lifecycle.set` -> [edge runtime](../../../../edge/runtime.ts)
`setLifecycle` / `#activationReadiness` ->
HA reconciliation. Read [server world inspection](../../../../server/world-configuration.ts), [edge world inspection](../../../../edge/services/world-configuration.ts),
and their [shared record primitives](../../../../edge/managed-records.ts) alongside
the native managed schema. The adapters validate different input boundaries.

**Commissioning questions:** Can home creation accept injected fixtures or demo
geometry? Can stale/cross-home candidate attestations or caller readiness flags
bypass selection? Trace [readiness examples](../../../../edge/services/activation-issues.ts)
through [client validation](../../../../shared/activation.ts), Studio and mobile.
Are examples bounded, scoped to the current home and revisions, free of
binding secrets and unable to change the activation decision?
Change the world or section count between review and submission. Check that
a stale request queues nothing and a retry of an accepted request returns
its original receipt. Repeat with a local world installation or changed
count between queueing and delivery. Can a delayed event restore a deleted
zone or section? Upload a new section after its first quiet reading. Check
that it reappears after publication, including when a snapshot acknowledgement
is delayed across an upload or lost during restart.
Do authored fixtures and zones reference each other, with
confirmed sections, camera calibration and inferred-portal coverage? Can a
direct `home.sync` bypass the edge gate? Follow rejected activation back through
the server's command-result handler, safety config revision, `config.changed`,
`home.activation_rolled_back` audit record and queued shadow sync. Check lost,
duplicate and delayed results after newer configuration, reconnect and restart.
Trace shadow transitions through cancellation of pending physical retries;
a cloud lifecycle response alone is not proof of edge mode or device state.

**Commissioning evidence:** `server/tests/managed-world-template.test.ts`,
`server/tests/edge-control.test.ts`, `edge/tests/calibration-api.test.ts` (readiness),
`server/tests/control-plane.test.ts` (derived activation and rollback),
`edge/tests/edge-command-router.test.ts` (active sync and rollback),
`edge/tests/property-runtime.test.ts`, `edge/tests/world-upload-snapshot.test.ts`,
`edge/tests/runtime-races.test.ts` and both world-configuration test suites.
Use mismatched authored/catalog fixtures and delayed command results in isolated
fixtures. Assert empty revision-zero world, rejected invalid activation,
recoverable revisions/events and no HA dispatch in shadow. Compare README's
operator setup and `docs/architecture.md` activation claims with every boundary.
The coordinator owns commissioning across server/edge/client lanes; fixtures,
lifecycle, lease, world revision and config revision are separate state inputs.

**Trace:** editor save -> protected edge binding ->
[edge API](../../../../edge/server.ts) ->
[AuthoredWorldService.commit](../../../../edge/services/authored-world.ts) ->
[archive cache](../../../../edge/services/world-cache.ts) ->
[prepared activation](../../../../edge/services/active-world.ts) ->
[native readiness](../../../../edge/main.ts) -> store revision/receipt/outbox ->
serving-world switch ->
[flushPending](../../../../edge/services/reconstruction.ts) ->
edge-authenticated cloud commit -> live clients.

**Investigate:** Effective lease and expected revision; archive traversal,
symlinks/hard links, entry/expanded-byte limits and checksums; per-home writer
serialization; prepare versus commit; catalog/files/oracle rollback; publication
after persistence; lost/duplicate/old ACKs; newer offline worlds during reconnect;
same-key/different-world conflicts; stale runtime snapshots; cloud reachable
while edge unavailable. Read-only cloud fallback must not become a save path.
Check separate header and archive limits, one PUT for an ambiguous receipt,
and in-process transfers without a command-line HTTP client. Verify the
editor displays the edit before saving. Count only frames presented while
the revision check or upload is pending and check both phases separately.

**Evidence:** `edge/tests/authored-world.test.ts`, `active-world.test.ts`,
`reconstruction.test.ts`, `edge-command-router.test.ts`,
`tests/native_editor_local_world_integration.mjs`,
[private Linux writer check](../../../../scripts/ci/test-editor-writer.sh),
[e2e rollout](../../../../e2e/rollout/runner.ts).
Inject native-readiness, file, database and cloud failures independently.
**Owner boundary:** coordinator owns this cross-lane flow; native/edge/server each
supply evidence at their boundary. No isolated lane can certify the entire commit.

## 8. Live protocol, desktop sessions and operator parity

**Trace:** [protocol schema](../../../../protocol/lumen_v2.proto),
[TS transport](../../../../shared/protocol-v2.ts),
[native transport](../../../../src/editor_live_transport.cpp),
[Electron workspace](../../../../desktop/src/renderer.tsx) →
[isolated desktop bridge](../../../../desktop/src/main.ts) →
[property workspace](../../../../cli/desktop-workspace.ts), [property controls](../../../../cli/services/control-plane.ts),
[session storage](../../../../cli/services/session-store.ts),
[live stream](../../../../cli/services/home-live-stream.ts),
[mobile API](../../../../mobile/src/api.ts).

**Investigate:** Optional fields and unknown enum/default handling; counter width
across C++/JS; gaps, duplicates and stale snapshots; reconnect ordering;
quiet socket cancellation; authentication before subscription; removed accounts;
selected-home changes; canonical endpoint binding before token refresh/migration
or local-edge access; endpoint path/port/IPv6; DPAPI/Keychain and permissions.
Test one renewal on a cloud read's 401, no renewal on outage or denial and
completion of a started rotation during shutdown. Exercise the Windows
workspace helper's pipes without opening a console window.
Compare Pending On/On/Pending Off, occupancy uncertainty, actual/desired state,
stale/error display and read-only state across every supported client.
Delay a telemetry commit and send consecutive binary readings around a gap,
local pause and command result. Compare exact outbox acknowledgements with
the independent property cursor. Count every queued frame toward overload.
Follow [account impact](../../../../server/account.ts) through transaction
commit, restart and both clients. Verify revoke across access, refresh and
live events. Race deletion with another membership or controller change and
retry a removed invitation. Check [personal exports](../../../../shared/account.ts)
and error messages for credentials, invitation codes and cross-account data.
Use `server/tests/account.test.ts` with isolated PostgreSQL for reload coverage.
Drop an unverified registration response and restart enrollment. Check that
a verified user cannot enter this flow. For replacement by a signed-in user,
race cancellation and session revocation against confirmation. Check the old
and new factors, one-use recovery codes, other sessions, lost receipts and
redaction after a restart. Verify that one-time device approval
and bootstrap leave no unused sessions. Test logout after bearer expiry.
Compare equal-time sign-ins before and after filtering and refreshing.
Check pairing expiry while the setup form is open and compare several
grants for the same device with grants sharing only a fingerprint prefix.
Distinguish coordinator sign-out from revoking each phone grant on its bound
controller. Observe a rejected upload, foregrounding, local removal and
re-pairing without losing saved frames.

Trace [count reviews](../../../../shared/occupancy.ts) from the displayed
section through desktop, terminal and phone to the coordinator and edge.
Try a covered section and a blind one without portal inference. Change a
reading, replace the login or hand off the controller between review and
delivery. Verify a delayed write cannot follow a replacement controller.
Drop replies around a correction, clear and return to the first choice.
Check request identity, accepted receipts and later readings separately.

**Evidence:** `cli/tests/control-plane.test.ts`, `session-store.test.ts`,
`home-live-stream.test.ts`, `edge/tests/protocol-v2.test.ts`,
`server/tests/edge-control.test.ts`, `server/tests/socket-work-queue.test.ts`,
`mobile/__tests__/live.test.ts`, `mobile/__tests__/api.test.ts`,
[native HTTP transfers](../../../../tests/editor_live_http_integration.mjs),
[native WebSocket](../../../../tests/editor_live_websocket_integration.mjs)
and rollout parity.
**Owner boundary:** client lane plus contract-owner challenge; regenerate from
owning schemas rather than hand-editing generated bindings.

## 9. Phone capture, secure spool and reconstruction handoff

**Trace:** [app controller](../../../../mobile/src/controller.ts) ->
[MappingController](../../../../mobile/src/mapping.ts) ->
[capture platform](../../../../mobile/src/platform.ts) ->
[Android producers](../../../../mobile/android/app/src/main) /
[iOS bridge](../../../../mobile/ios/Runner/CaptureBridge.swift) ->
[encrypted spool](../../../../mobile/src/spool.ts) ->
[HTTP transport](../../../../mobile/src/platform.ts) ->
[edge capture](../../../../edge/services/capture.ts) -> flow 2/7.

**Investigate:** Permission/install prompt/background/resume; active pass origin;
late callback and sequence assignment; buffers crossing native/React Native boundaries;
queue admission; persistence before sequence advancement; journal recovery,
truncation and disk full; home/account switches and dispose; start/finish/cancel/
upload interleavings; endpoint/token scope and expiry; real request/response
cancellation; partial/duplicate chunks and exact accepted ACK before deletion.
Check crop/pose/intrinsics/depth counts against actual producer encoding.
RGB fallback must not fabricate metric depth or world pose.
Retry just one of several saved passes after a partial upload. Check frame
acknowledgements, interrupted finalization and backgrounding against the
selected pass, leaving the other journals intact.

**Evidence:** `mobile/__tests__/mapping.test.ts`, `mobile/__tests__/platform.test.ts`,
`mobile/__tests__/spool.test.ts`, `mobile/__tests__/App.test.tsx`,
`mobile/__tests__/pairing.test.ts`;
Android JVM tests; `edge/tests/capture.test.ts`, `mobile-pairing.test.ts`,
`depth-anything.test.ts`; platform builds and a physical-device test when available.
**Owner boundary:** mobile lifecycle/crypto with explicit edge/native handoff review.

## 10. Optional cloud inference and data lifetime

**Trace:** per-camera Owner consent -> [edge encryption/request](../../../../edge/services/cloud-inference.ts)
-> [worker admission](../../../../cloud-worker/admission.ts) ->
[worker entrypoint](../../../../cloud-worker/main.ts) ->
[authenticated frame crypto](../../../../cloud-worker/frame-crypto.ts) ->
[RTMO](../../../../cloud-worker/rtmo.ts) -> typed edge results.

**Investigate:** Both ends enforce consent and active home/edge scope; auth before
expensive decode/inference; authenticated metadata and key agreement; malformed/
truncated bodies; request/body/concurrency/per-edge limits; release permits and
buffers on every exception, timeout and disconnect; unintended raw-frame logs/
disk persistence; stale remote completion; unknown outputs; fallback behavior.
Inspect model size/hash/license and local/cloud preprocessing/postprocessing parity.

**Evidence:** `cloud-worker/tests/`, `edge/tests/cloud-inference.test.ts`,
real golden fixtures, bounded admission/error tests. Verify observable cleanup
without claiming a garbage-collected runtime proves immediate memory erasure.
**Owner boundary:** inference lane; control-plane reviewer challenges authorization.

**Desktop controls.** Trace a raised partition in the isolated light study
and a real fixture action in a selected property. Verify only the latter can
reach the scoped controller. Check the last reviewed configuration against a
concurrent change, a lost response, an expired sight report and a released
controller. Compare desired state, device feedback and controller proof. Inspect
[service management](../../../../desktop/src/services.ts) for Docker context,
environment identity, deployment selection, keyring failure and redaction.
Compare the active Compose file to the operator guide. Keep real Railway
mutations and live hardware outside a simulated test.

## 11. Build, installation, updates and developer tools

**Trace:** root/package manifests and locks ->
[Bash activation](../../../../scripts/activate.sh) /
[full verification](../../../../scripts/verify.sh) ->
[CMake](../../../../CMakeLists.txt) ->
[packaging](../../../../cmake/LumenPackaging.cmake) ->
[Linux desktop entry](../../../../packaging/linux/lumensight.desktop) and [macOS bundle](../../../../packaging/macos/Info.plist.in) ->
[update service](../../../../cli/services/update-service.ts) /
[installer](../../../../cli/services/installer.ts).

**Investigate:** Declared versus used toolchain versions; platform/architecture
selection; moved checkout/cache paths; untracked/generated build inputs; asset,
migration and shared-module inclusion; process/argv/environment secret exposure;
checksum/signature/origin/redirect/size validation; interrupted download/install;
owned process cleanup, rollback, the native installer feed and guide failures.
Trace [Studio preferences](../../../../desktop/src/settings-desk.ts),
[standalone editor preferences](../../../../cli/services/preferences.ts) and
[phone settings](../../../../mobile/src/preferences.ts) through the
[channel selection](../../../../shared/releases.ts) and the
[installer verifier](../../../../cli/services/studio-updates.ts). Test Stable to
Nightly and back. Compare selected, downloaded and running versions. Exercise
both launch choices across restarts. Check for no request before consent and
for visible launch and later release notices outside Settings after opt-in.
Interrupt a phone check and resume it. Confirm a disabled check cannot post
a late alert. Opt into downloads separately and withdraw permission from
the other desktop channel while typing. Reopen a postponed installer, corrupt
its contents and check that replacement stops. Reject missing or incompatible data
formats. Verify an offline package without launching it. Follow the primary
release links through [Studio packaging](../../../../packaging/studio/CMakeLists.txt)
and [installation checks](../../../../scripts/ci/smoke-studio-installer.sh).
Check both installs against the [unsigned matrix](../../../../docs/releases.md#verify-installers-without-publishing).
Verify that a damaged upgrade preserves the working build and preferences.
Start a confirmed update from the packaged Electron app so the
[worker launch](../../../../cli/services/managed-update.ts) inherits Studio’s
actual environment. Check that a healthy build reopens as a desktop app and
that a failed startup restores the old app with a visible result. Verify
preferences, drafts and postponed downloads in both cases. Close Studio
mid-transfer before confirming and check for leftover temporary copies.
Follow the same shortcut across channels. Test startup with a locked keyring
separately from the full sign-in diagnostic. Check split releases, missing
metadata, unconfigured Debian packages, recovery, extra files in a portable
app and retained drafts after removal in a disposable OS.
Confirm that only direct signed Android builds request installation and that
Android still requires approval. Check for an evicted download and background
the phone before and after Android accepts the request. Keep interrupted
updates distinct from success.
Test the standalone editor separately. Studio owns updates for the editor it
starts. Importing settings must preserve local checks and download permissions,
including a choice made by another window while the import dialog is open.
Use `cli/tests/studio-updates.test.ts`, `desktop/tests/updates.cjs` and
`mobile/__tests__/preferences.test.ts`.
Trace [mobile source](../../../../scripts/ci/package-mobile-source.sh) and
[optional Android signing](../../../../scripts/ci/package-android.sh).
Verify the embedded version, signer, increasing Android code and native
architectures. Keep test keys out of release artifacts and logs.
Trace [release operations](../../../../docs/releases.md) through the default
branch guard, immutable tag reservation, uploaded digest checks and container
promotion. Verify profile separation, exact filenames, clean archive extraction
and recovery when an existing tag, draft or partial upload interrupts a run.
Check [CI workflows](../../../../.github/workflows), Docker build contexts,
Compose mounts/users, runtime dependencies, executable permissions and
[model artifacts](../../../../models/README.md). A source launch does not test an installer.

**Evidence:** `cli/tests/update-source.test.ts`, `update-service.test.ts`,
`processes.test.ts`, `application.test.ts`, installed smoke gates in release CI,
[owner setup](../../../../scripts/setup-owner.mjs),
[mock HA](../../../../tools/mock-home-assistant.mjs) and rollout.
**Owner boundary:** explicit delivery/tooling lane, not leftover filename sampling.

## 12. UI, operator guidance and agent instructions

**Trace:** [Studio](../../../../desktop/src/renderer.tsx),
[native workspace](../../../../src/editor_workspace.cpp) and [desktop service](../../../../cli/desktop-service.ts),
[mobile UI](../../../../mobile/src/App.tsx),
[guide](../../../../guide-site/index.html) and
[interactive guide code](../../../../guide-site/app.js) against native/client behavior.

**Investigate:** Keyboard/focus paths; loading/empty/error/stale states; rapid
selection/action changes; duplicate submissions; safe defaults; undo/cancel;
scene/listener/animation disposal; truthful previews and capabilities.
Open search during a disconnect and remove a highlighted fixture before Enter.
Check that results stay within the selected property and never trigger a device
command. Check help drafts offline and exclude property and contact details.
Remove a zone reading during assignment and verify the existing link is
preserved. After adding a fixture, check its ID, unmanaged state and the
next selection. Move one calibration marker and verify that undo restores
all the original measurements. Change a fixture override during confirmation.
Follow a service check while a previous operation completes. Restore one preference with
update consent unanswered. In the guide, exercise exact saved destinations,
conflicting tabs, corrupt undo history and storage exhaustion before export.
Cross-check README, docs, commands, environment examples, release notices,
AGENTS.md and this skill/reference package. Confirm links, directories, actual
button labels and current source-versus-installed commands. Do not rewrite
historical changelog claims as if they describe a fresh test run.

**Evidence:** desktop workspace integration and packaged UI smoke tests, React Native component tests, guide tests
and representative manual/browser interactions where available. A static site
test is not full accessibility, visual or interaction verification.
**Owner boundary:** coordinator/guidance reviewer plus each client owner.

## Effective configuration and operational evidence

For every consequential setting, record inputs, precedence, final consumer,
scope, reload behavior, modes and observable non-secret evidence. Enumerate
actual loader/CLI/build inputs; this table is a starting map, not a complete list.

| Configuration family | Source to consumer | Comparisons and guidance |
| --- | --- | --- |
| Control-plane mode, durable services, TLS, proxy trust | `server/entrypoint.ts`, `server/config.ts`, `server/database.ts` -> `createControlPlane` -> persistence/rate limit/readiness | NODE_ENV, in-memory opt-in, PUBLIC_URL, DB/Redis/S3, LUMEN_TRUSTED_PROXIES; compare direct/proxied and dev/production; `docs/deployment.md` and Compose/Railway injection |
| Edge identity, lease, world and local TLS | `edge/main.ts` -> pairing/runtime/world/cache/API | Explicit env versus restored identity/world; simulation-only overrides, inactive lease, HTTPS bind/cert pair, readonly mounts and secret files; `edge/.env.example`, Compose and deployment docs |
| Models, camera cadence and resource budgets | `edge/main.ts`, inference/supervisor/oracle and capture/world limits; `cloud-worker/main.ts`/admission | Missing model, exact pin, alternate executable, queue/time/body/session/retention limits and overloaded behavior; model notices and deployment docs |
| User endpoint and secure bindings | desktop server selection and session loader; editor arguments/secure provider; mobile src/config.ts and per-home secure store | LUMEN_CONTROL_URL versus edge LUMEN_CONTROL_PLANE_URL versus mobile src/config.ts; old sessions, base paths and selected home; local/mobile runbooks |
| Presentation and build targets | graphics preferences/normalization, CMake options, activation, React Native/Gradle and release workflows | Requested versus effective backend/GPU/MSAA/scale; runtime versus build-time choices and required restart; editor/scenario/build guidance |

Follow real error/event sinks: `server/main.ts` enables the server logger;
`server/security.ts` owns recursive redaction; `edge/main.ts` connects
HA/cloud diagnostic events to stderr; runtime and worker have additional
failure sinks. Trace each important producer to its listener/operator view.
Inspect request/home/command/capture/frame/sequence correlation, generic versus
detailed errors, log flood and retry behavior, and logger-disabled tests.
Do not invent a distributed tracing/export pipeline; if one is absent,
assess only the correlation required to diagnose the actual flow.
