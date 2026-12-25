# LumenSight Mobile

This is the Android and iOS client for LumenSight 0.9.0. It manages a selected
property and performs guided mapping passes with real device frames. It does
not show synthetic frame counts or a simulated 3D preview.

## User flows

- Sign in with password and complete a TOTP challenge when required.
- List the homes available to the account and select one explicitly.
- Open Home to review automation mode and edge health. Tap a warning to
  inspect a flagged camera, light, or occupancy count. Filter long lists to
  flagged entries, or search by name when five or more items are available.
- Check camera connection and calibration, and whether encrypted cloud
  inference is active.
- See every managed light with separate **Actual** and **Desired** state,
  connectivity, Auto/Forced On/Forced Off/external override mode, zones, and
  activation reason.
- Resume Auto, force a light on or off, and classify a light as indoor or
  outside. Outside classification asks separately whether blind outdoor
  occupancy may activate that fixture; the default is off.
- Use **People → Review count** to reconcile a section manually.
- Capture a guided mapping pass when the device and a directly paired local
  edge are available. **View pass** stays visible across other tabs while
  recording. Finish or cancel the pass before switching properties.

Use **Home controls → Lights → Choose Home Assistant lights** in the
desktop editor to add individual fixtures from the property edge. Camera
frames never create fixtures or zones.

**Settings & help** is available before sign-in. It groups release channel,
automatic check permission, separate update, device and automation alerts,
preference backup and recovery, help and feedback. **Saved mapping passes**
lists interrupted and finished passes on the phone, including passes for
properties you can no longer open. **Manage account** adds
session controls, personal data export and guarded deletion after sign-in.
See the [mobile guide](../docs/mobile.md) for the operating sequence.

## Network and security boundaries

The versioned REST client uses `/api/v2` for authentication, home catalogs,
runtime snapshots, and mutations. Each home request carries its `home_id`;
mutations carry an idempotency key. Runtime state reconnects before Railway's
connection limit and resumes from `event_sequence`, fetching a full snapshot
if a sequence gap is detected.

Access and refresh tokens are held behind `SecureCredentialStore`. The Android
implementation uses Android Keystore-backed AES-GCM; iOS uses Keychain entries
restricted to the device. Tokens and camera credentials are never command-line
arguments.

Mapping uploads never use the cloud API endpoint. A mapping pass requires a
per-home local edge HTTPS endpoint and bearer token stored through the same
device-secure boundary. In the editor, the Owner chooses **Property edge →
Bind local edge** and then **Pair a phone**. The operator enters the trusted
endpoint and code in **Map → Pair local edge** on the phone,
then compares the edge fingerprint. The app creates one durable per-device
Ed25519 identity, requests a
short-lived challenge, signs the domain-separated challenge message, derives
and verifies the edge's SHA-256 fingerprint, and rejects endpoint or identity
substitution. Only the claimed endpoint and access token are saved under
per-home keys derived from a SHA-256 digest of the home ID. The Ed25519 private
seed remains in Keychain/Android Keystore-backed storage. If local pairing is
absent or invalid, mapping is disabled with a clear reason; there is no cloud
upload fallback.

## Capture durability

`CaptureSpool` is a versioned, restart-safe journal:

- Each pass has a unique `capture_id`; every frame has a unique `frame_id` and
  strict sequence.
- Frame payloads are split into bounded chunks and encrypted independently
  with device-backed AES-GCM and authenticated capture/frame/sequence data.
- The journal stores ciphertext and plaintext SHA-256 values, never a key.
- Startup verifies encrypted chunks and removes uncommitted files. An
  interrupted recording needs confirmation before its saved frames upload.
- Uploads use bounded batches. A frame is deleted only after the local edge
  returns the exact capture ID, frame ID, sequence, and ordered chunk hashes.
- A lost finish reply can be retried without resending acknowledged frames.
  A rejected pass stays available for review while later passes can upload.
- **Discard from phone** requires confirmation and removes just that local
  pass. Account deletion keeps saved passes on the phone.

The app reports only frames received from CameraX, ARKit, or AVFoundation.
Pending numbers are read from the durable journal and uploaded numbers advance
only through exact acknowledgements.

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
  Services for AR; capture resumes after that system flow. Declining it keeps
  the CameraX fallback available. Backgrounding the app pauses ARCore and
  foregrounding resumes the same pass.
- iOS uses ARKit when world tracking is available and sends pose plus real
  scene-depth bytes only when `sceneDepth` is supported. It falls back to
  AVFoundation RGB on devices without ARKit.
- Both shells expose camera permission, capability, durable-storage,
  device-crypto, and capture event channels.
- `native/light_capture.h` is the stable exported C ABI for shared deterministic
  capture-quality thresholds. Android links it as
  `liblight_engine_capture.so`; iOS links the same C++ source into Runner.

Raw frames exist in memory only long enough to enter the encrypted journal.
The phone camera is not a permanent occupancy camera.

## Build and test

From `mobile/`, use Flutter 3.41 or newer. CI uses Flutter 3.50.4.
Android builds need the Android SDK, JDK 17, CMake and the NDK. iOS
builds need macOS and Xcode. When changing SDKs, run `flutter clean`
before restoring dependencies. On Flutter 3.41,
`material_ui` provides the SDK widgets. Newer SDKs can use the standalone
Material library through the same import.

```bash
flutter pub get
flutter analyze
flutter test
flutter build apk --debug
./android/gradlew -p android :app:testDebugUnitTest
```

The debug build provisions the Gradle wrapper. Debug builds and camera
tests need no release credentials. To sign an Android release, supply
all four variables from a protected build environment.

| Variable | Value |
| --- | --- |
| `LUMEN_ANDROID_KEYSTORE_PATH` | Absolute path to the upload keystore |
| `LUMEN_ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `LUMEN_ANDROID_KEY_ALIAS` | Upload key alias |
| `LUMEN_ANDROID_KEY_PASSWORD` | Upload key password |

Keep the keystore and passwords out of source control. A partial
configuration stops the build. With no signing configuration, APK and
app bundle release tasks fail instead of using the debug key.

Select the control-plane endpoint at build time:

```bash
flutter run --dart-define=LUMEN_API_ENDPOINT=https://control.example.com
```

The default endpoint is intentionally invalid so a build cannot silently send
account data to an unintended server. Android requests camera access only when
a mapping pass starts. iOS declares camera and local-network usage in
`Info.plist`.

Use `--dart-define=LUMEN_RELEASE_VERSION=<version>` for a channel build.
The default is 0.9.0 Stable. A Nightly release needs the matching version
and a verified tester link. Store availability and signing are deployment
prerequisites. See [delivery](../docs/deployment.md#desktop-mobile-and-browser-delivery).

For the phone-to-server account test, install and compile the root workspace
with Node 24 and pnpm 11.5.1. From the repository root run

```bash
pnpm install --frozen-lockfile
pnpm build
cd mobile
flutter test integration/account_test.dart
```

The test uses the real authentication routes with an in-memory repository.
It covers sign-in, session revocation, export, failed proof and deletion.

Tests cover protocol-v2 model decoding, password/TOTP/home selection, camera
and occupancy views, actual-versus-desired light state, unsupported mapping
states, in-app edge pairing, durable Ed25519 proof-of-possession, endpoint and
fingerprint substitution rejection, SHA-256, encrypted spool restart recovery,
sequence validation, backpressure, and exact acknowledgement behavior.
Android JVM tests additionally lock the padded DEPTH16-to-float32 conversion,
intrinsics layout, and the rule that ARCore RGB/pose remains selected when
automatic depth is unavailable.
