# LumenSight Mobile

This is the React Native 0.87.1 Android and iOS client for LumenSight 0.9.0. It manages a selected
property and performs guided mapping passes with real device frames. It does
not show synthetic frame counts or a simulated 3D preview.

## User flows

- Choose a trusted HTTPS coordinator while signed out, then sign in and
  complete a TOTP challenge when required.
- List the homes available to the account and select one explicitly.
- See edge health, camera connection/calibration state, and whether encrypted
  cloud inference is active.
- See every managed light with separate **Reported** and **Desired** state,
  connectivity, Auto/Forced On/Forced Off/external override mode, zones, and
  activation reason.
- Resume Auto, force a light on or off, and classify a light as indoor or
  outside. Outside classification asks separately whether blind outdoor
  occupancy may activate that fixture; the default is off.
- See confirmed or uncertain section counts and reconcile a count manually.
- Capture a guided mapping pass with a paired local controller. Survey three
  real lens positions to align later passes and approve a preview before
  applying a reconstruction.

Lights are authored explicitly in the desktop workspace after
**Lights → Choose Home Assistant lights** lists selectable Home Assistant entities from the
bound property edge. There is no import-all path. Mobile camera frames never
discover or create lights or light zones.

## Network and security boundaries

The versioned REST client uses `/api/v2` for authentication, home catalogs,
runtime snapshots, and mutations. Each home request carries its `home_id`;
mutations carry an idempotency key. The client reconnects before the server’s
12-minute rotation and resumes from `event_sequence`, fetching a full snapshot
if a sequence gap is detected.

Returning to the foreground resumes live state after any busy operation completes.
If a live event arrives during a refresh, the next connection resumes from the
newest snapshot already displayed.
An authorization close is checked through HTTPS so an expired access token can
refresh without misreporting revoked property access.

Access and refresh tokens are held behind the Codegen TurboModule secure-storage API. The Android
implementation uses Android Keystore-backed AES-GCM; iOS uses Keychain entries
restricted to the device. Tokens and camera credentials are never command-line
arguments.

Saved account tokens are bound to the canonical control-plane endpoint. Changing
the endpoint, or upgrading from an older unbound session, requires signing in
again before HTTP requests, token refresh, or live subscriptions can use stored
credentials. Rejected sessions do not clear encrypted mapping data or local edge
pairings.

If local sign-out cleanup fails, choose **Retry sign out** before sharing the
device. Sign-in remains disabled until account cleanup and capture shutdown
succeed. Unconfirmed server revocation while offline is reported separately
after local cleanup completes.

Mapping uploads never use the cloud API endpoint. A mapping pass requires a
per-home local edge HTTPS endpoint and bearer token stored through the same
device-secure boundary. After **Bind local edge**, an Owner creates a
code with **Property edge → Pair a phone**. The operator pairs in the
mapping screen with the exact returned endpoint and code,
then compares the edge fingerprint. The app creates one durable per-device
Ed25519 identity, requests a
short-lived challenge, signs the domain-separated challenge message, derives
and verifies the edge's SHA-256 fingerprint, and rejects endpoint or identity
substitution. Only the claimed endpoint and access token are saved under
per-home keys derived from a SHA-256 digest of the home ID. The Ed25519 private
seed remains in Keychain/Android Keystore-backed storage. If local pairing is
absent or invalid, starting mapping fails with a clear reason; there is no cloud
upload fallback.

If initial device identity creation was interrupted between secure writes, the
next pairing attempt recreates the incomplete identity. Complete identities and
existing home pairings are preserved.

## Capture durability

`src/spool.ts` is a versioned, restart-safe journal:

The schema-3 journal references hashed segments of at most 64 frames. Each
append or acknowledgement replaces only its affected segment and the journal
root; the root commits before obsolete files are removed. Recovery validates
all referenced segments and ciphertext before cleanup. Existing schema-2 journals
migrate automatically without re-encrypting captures. This local migration is
forward-only: older apps cannot open schema-3 journals, including drained ones.


- Each pass has a unique `capture_id`; every frame has a unique `frame_id` and
  strict sequence.
- Frame payloads are split into bounded chunks and encrypted independently
  with device-backed AES-GCM and authenticated capture/frame/sequence data.
- The journal stores ciphertext and plaintext SHA-256 values, never a key.
- Startup verifies every encrypted chunk, removes uncommitted files, and marks
  an interrupted active pass for resumable upload.
- Uploads use bounded batches. A frame is deleted only after the local edge
  returns the exact capture ID, frame ID, sequence, and ordered chunk hashes.
- Finish and cancel are explicit. Cancel removes the local encrypted payload.
- Switching homes or signing out finishes the active pass and preserves its
  encrypted pending frames. Uploads run only for the selected home.
- The native-frame queue and upload wait are bounded. A spool failure stops
  the pass without creating a sequence gap, and late callbacks cannot enter
  another pass.

Native producers admit one frame at a time before encoding and wait for its
exact JavaScript receipt acknowledgement. Up to eight received frames may wait
for encryption. A terminal camera failure finishes the interrupted pass and
preserves its committed frames so the operator can start a new pass.

Closing the application view releases its mapping subscription, including when
initial camera capability checks or journal recovery are still pending.

The app reports only frames received from ARCore, CameraX, ARKit, or AVFoundation.
Pending numbers are read from the durable journal and decrease
only through exact acknowledgements.

After upload, check the sampled geometry, survey and base revision before
selecting **Apply reviewed map**. Approval is tied to the exact candidate.
An expired pass missing previously acknowledged frames requires a fresh scan.
See the [mapping guide](../docs/mobile.md#guided-mapping-pass). A committed
pass shows the new world revision and cloud synchronization state; insufficient
or rejected data shows that the world is unchanged and includes the edge's
quality reasons. Upload acceptance alone does not mean the world was updated.

## Native capture adapters

- Android uses an exclusive ARCore session at up to 5 fps when Google Play
  Services for AR is installed. Each accepted frame carries the physical
  camera pose in a pass-anchored, right-handed metric coordinate frame, the
  unrotated CPU-image intrinsics, JPEG RGB, and metric Depth API samples when
  depth is available. The depth payload is tightly packed little-endian
  float32 meters, with dimensions, timestamp, and a depth-UV-to-RGB-pixel crop
  transform in metadata.
- ARCore depth is honestly marked absent on an individual frame while
  depth-from-motion is still acquiring. ARCore devices without automatic
  metric depth continue to send RGB with real pose and intrinsics so the edge
  can run its monocular-depth fallback. Devices without a usable ARCore
  session use CameraX RGB at up to 5 fps with `metric_depth=false` and no pose
  claim.
  Starting a pass may request installation or an update of Google Play
  Services for AR. If the system setup takes the app into the background,
  finish setup, return to LumenSight, and start a new mapping pass. Declining
  setup keeps the CameraX fallback available. Backgrounding the app finishes the current pass and preserves its encrypted
  pending frames. Start a new pass when returning to capture.
- iOS uses ARKit when world tracking is available and sends pose plus real
  scene-depth bytes only when `sceneDepth` is supported. It falls back to
  AVFoundation RGB on devices without ARKit.
- Both shells expose camera permission, capability, durable-storage,
  device-crypto, and typed TurboModule capture events.


Raw frames exist in memory only long enough to enter the encrypted journal.
The phone camera is not a permanent occupancy camera.

## Build and test

Use Node 24 and pnpm 11.5.1. The mobile package installs independently. Android
requires JDK 17 and the packages in [the SDK list](android/sdk-packages.txt).
See [platform setup](../docs/mobile.md#build-and-launch) for the install command.
iOS requires macOS, Xcode, Ruby, Bundler and CocoaPods. The app uses strict
TypeScript, hooks, Hermes and the New Architecture. Native APIs live in `specs/`.

From `mobile/`:

```text
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm test
pnpm run build:android
pnpm run test:android
```

For iOS, run `bundle install`, `bundle exec pod install --project-directory=ios`,
and `pnpm run build:ios` on macOS. This is an unsigned device build, not a release
signing or hardware capture test.

Android CI also builds a release APK with a disposable key. This exercises
Hermes compilation, verifies the signature and checks 16 KiB alignment on
both supported architectures. The job removes the APK and test key on exit.
Keep `hermes-compiler` visible at the top level of `node_modules` in
`pnpm-workspace.yaml` so the React Native Gradle plugin can find its compiler.

Android release packages are never signed with the shared debug key. A release
build must run in a protected packaging environment that sets
`LUMEN_ANDROID_KEYSTORE_PATH`, `LUMEN_ANDROID_KEYSTORE_PASSWORD`,
`LUMEN_ANDROID_KEY_ALIAS`, and `LUMEN_ANDROID_KEY_PASSWORD`. Release tasks fail
when those values are absent or only partially configured; do not store them in
the repository.

Choose **Use this coordinator** at sign-in with the trusted HTTPS address.
The shipped placeholder prompts for an address. Each coordinator has separate
device pairings and saved passes.
Keep `pnpm start` running for Metro, then use `pnpm android` or `pnpm ios` in a
second mobile terminal. See [the mobile runbook](../docs/mobile.md) for setup.

The default endpoint is intentionally invalid so a build cannot silently send
account data to an unintended server. Android requests camera access only when
a mapping pass starts. iOS declares camera and local-network usage in
`Info.plist`.

Tests cover protocol-v2 model decoding, password/TOTP/home selection, camera
and occupancy views, actual-versus-desired light state, unsupported mapping
states, in-app edge pairing, durable Ed25519 proof-of-possession, endpoint and
fingerprint substitution rejection, SHA-256, encrypted spool restart recovery,
sequence validation, backpressure, and exact acknowledgement behavior.
Android JVM tests additionally lock the padded DEPTH16-to-float32 conversion,
intrinsics layout, and the rule that ARCore RGB/pose remains selected when
automatic depth is unavailable.
