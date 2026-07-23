# LumenSight Mobile

This is the Android and iOS client for LumenSight 0.9.0. It manages a selected
property and performs guided mapping passes with real device frames. It does
not show synthetic frame counts or a simulated 3D preview.

## User flows

- Sign in with password and complete a TOTP challenge when required.
- List the homes available to the account and select one explicitly.
- See edge health, camera connection/calibration state, and whether encrypted
  cloud inference is active.
- See every managed light with separate **Actual** and **Desired** state,
  connectivity, Auto/Forced On/Forced Off/external override mode, zones, and
  activation reason.
- Resume Auto, force a light on or off, and classify a light as indoor or
  outside. Outside classification asks separately whether blind outdoor
  occupancy may activate that fixture; the default is off.
- See confirmed or uncertain section counts and reconcile a count manually.
- Capture a guided mapping pass when the device and a directly paired local
  edge are available.

Lights are authored explicitly through the CLI/editor after
`lumen lights candidates` lists selectable Home Assistant entities from the
bound property edge. There is no import-all path. Mobile camera frames never
discover or create lights or light zones.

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
device-secure boundary. After `lumen edge connect-local`, an Owner creates a
code with `lumen edge mobile-pair --home <home-id>`. The operator pairs in the
Map screen with the exact returned endpoint and code,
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
- Startup verifies every encrypted chunk, removes uncommitted files, and marks
  an interrupted active pass for resumable upload.
- Uploads use bounded batches. A frame is deleted only after the local edge
  returns the exact capture ID, frame ID, sequence, and ordered chunk hashes.
- Finish and cancel are explicit. Cancel removes the local encrypted payload.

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

Use Flutter 3.44.7 with an Android SDK. iOS builds require macOS and
Xcode.

```text
flutter pub get
flutter analyze
flutter test
flutter build apk --debug
# Windows: .\android\gradlew.bat -p android testDebugUnitTest
# macOS/Linux: ./android/gradlew -p android testDebugUnitTest
```

Android release packages are never signed with the shared debug key. A release
build must run in a protected packaging environment that sets
`LUMEN_ANDROID_KEYSTORE_PATH`, `LUMEN_ANDROID_KEYSTORE_PASSWORD`,
`LUMEN_ANDROID_KEY_ALIAS`, and `LUMEN_ANDROID_KEY_PASSWORD`. Release tasks fail
when those values are absent or only partially configured; do not store them in
the repository.

Select the control-plane endpoint at build time:

```text
flutter run --dart-define=LUMEN_API_ENDPOINT=https://control.example.com
```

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
