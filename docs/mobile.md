# Mobile app

The LumenSight 0.9.0 Flutter app is an Android/iOS management client and guided
mapping tool. It shares accounts and home-scoped state with the desktop
editor. The phone camera runs only during a mapping pass. Fixed ONVIF
cameras provide ongoing occupancy observations.

## Build and launch

Requirements:

- Flutter 3.41 or newer (CI uses 3.50.4);
- Android SDK, JDK 17, CMake, and the Android NDK for Android builds;
- macOS, Xcode, and an iOS 14 or newer deployment target for iOS builds; and
- a reachable HTTPS control plane.

For Android camera tests and required release credentials, see
[Build and test](../mobile/README.md#build-and-test).

From `mobile/`, substitute your control plane’s trusted hostname.

```bash
flutter pub get
flutter analyze
flutter test
flutter run --dart-define=LUMEN_API_ENDPOINT=https://control.example.com
```

The default API endpoint is intentionally invalid. A build cannot silently
send account data to an unintended server.

Android requests camera permission only when mapping starts. iOS declares
camera and local-network use in `Info.plist`.

## Sign in and select a property

1. Open the app and enter the account email and password.
2. Enter the TOTP code when the server requests two-factor verification.
3. Choose a property from **Your properties**.
4. Refresh the list if a property created in the desktop editor is missing.

Owners, Managers, and Viewers see only homes available through their household
memberships. Role restrictions are applied by the control plane, not just by
disabled app buttons.

Tap a property name to switch homes. Use the bottom bar on a phone or the
side rail on a larger screen to reach the five views.

- **Home** shows the current mode, edge, camera and light status, and people
  counted. Tap a metric to open its list. **Needs attention** links to the
  affected camera, fixture, or section. Owners choose **Review & enable**
  to authorize physical commands or **Return to shadow** to stop them.
  A changed world or configuration cancels an open activation review.
- **Lights** compares Actual and Desired readings, shows the connection,
  zones, last reason, and override mode, and offers a menu for controls.
- **Cameras** shows connection, calibration, diagnostics, and cloud fallback.
  Owners confirm before enabling encrypted cloud inference per camera.
- **People** shows section counts, indoor/outdoor classification, inferred
  automation, uncertainty, and reconciliation.
- **Map** shows local edge pairing, capture capability, encrypted pending
  frames, and pass controls.

The three device and section lists put flagged items first. Tap the filter
icon to show only flagged entries. Lists with five or more items include
name search. Opening a warning from Home puts that item first.

The app negotiates the binary `lumen.v2.protobuf` runtime stream and reconnects
at 11 minutes 45 seconds, before the control plane's 12-minute rotation. It
resumes from the last fully validated `event_sequence`. Authentication expiry
uses the refresh token from secure storage and reconnects; revoked access is
reported instead of silently retrying. A sequence gap, inconsistent revision,
explicit resync request, or invalid event payload stops incremental updates,
fetches a complete home-scoped runtime snapshot over HTTPS, and resumes from
that snapshot.

Lifecycle, outside-light classification, and camera cloud-consent actions send
the snapshot's `expected_config_revision`. A stale view receives a conflict
rather than overwriting newer configuration; the app refreshes state before
the operator retries.

## Settings, updates and account access

Open **Settings & help** from sign-in or from a property. New profiles
start on Stable. Allowing automatic checks permits a GitHub Releases check
at launch and daily while open. Manual checks remain available. Under
**In-app alerts**, control **Update alerts**, **Devices** and **Automation**
separately. Muting a category hides its Home alerts and leaves the underlying
readings available in the device and occupancy tabs.

**What’s New** describes the running version. A different channel stays
pending until you install the corresponding build. Review an offered release
and open the verified store link, or choose **Later**. The store controls
eligibility, installation and removal. If a store cannot provide a safe
switch, keep the working app and finish pending captures. Uninstalling can
remove local frames. See [release delivery](deployment.md#desktop-mobile-and-browser-delivery).

**Copy preferences** and **Import preferences** transfer the channel and
alerts. The receiving phone keeps its own permission for automatic checks.
**Restore defaults** keeps accounts, properties, pairings and saved frames.

When signed in, open **Manage account**. Use **Export personal data** to
save a private file in the system document picker. Use **Sign out device**
to end another sign-in. Revoke local capture access separately. **Review
account deletion** explains which properties would be removed. Arrange
another Owner or release the edge as instructed in the desktop editor.
Use **Review saved passes** before deleting your account. You may lose
permission to upload. The confirmation shows how many saved passes will
remain on the phone or warns if the phone could not check storage.
Review the impact again and provide the email, password and a fresh code
only when ready to delete.

## Light controls

In the desktop editor, open **Home controls → Lights → Choose Home Assistant
lights** for the bound property and choose **Add fixture** for each intended
entity. The phone then shows the selected fixtures.

For each fixture:

- **Actual** is Home Assistant telemetry:
  `on`, `off`, `unknown`, or `unavailable`.
- **Desired** is LumenSight demand.
- **Force On** and **Force Off** persist.
- **Resume Auto** returns the fixture to zone demand.
- A physical or third-party Home Assistant change appears as an external
  override rather than being immediately reversed.

Classifying a light as **Outside** opens a separate choice:

- keep inferred outdoor occupancy disabled (default); or
- allow confirmed blind occupancy in its bounded outdoor-property section to
  activate that fixture.

This permission is per fixture. Classifying a backyard does not implicitly
enable every outdoor light.

Outside inferred occupancy and encrypted cloud inference require Owner access.
Managers may perform ordinary device configuration and light control; Viewers
remain read-only. The server enforces these rules even if a client is modified.

## Occupancy reconciliation

The **People** view lists each confirmed section and its count. An indoor token
that loses evidence becomes uncertain after two seconds but stays counted and
continues to demand eligible zones.

After checking the property, an Owner or Manager can tap **Review count**,
enter the corrected number, and choose **Save**. If the reading changed
during review, reopen it and check the new value. Reconciliation is audited. Do not clear a count merely because
a fixed camera is temporarily offline.

An observed property-exit portal clears outdoor occupancy immediately. A missed
outdoor exit expires after the section policy (ten minutes by default).

## Pair the phone to the local edge

Account login is not sufficient for mapping: mapping frames never route through
the control plane. The phone needs a second, home-scoped local edge session.

Prerequisites:

- the edge is paired to the selected cloud home;
- the local edge API is reachable over HTTPS from the property Wi-Fi;
- the certificate is trusted by the device;
- an Owner has created a short-lived mobile pairing code on that edge; and
- the displayed endpoint is the same endpoint the phone will use.

On the desktop, open **Home controls → Property edge** for this home. If
needed, choose **Bind local edge**. Select **Pair a phone**.

1. On the phone choose **Map → Pair local edge**.
2. Enter the exact HTTPS endpoint from the editor, including its port.
3. Enter the one-time pairing code.
4. Compare the fingerprint with the one displayed by the editor.

The phone creates a persistent Ed25519 device identity in secure storage. It
requests a challenge, signs:

```text
lumensight-mobile-pair-v2\0<pairing-id>\0<home-id>\0<challenge>
```

and claims a single-use code. Only then does it store the home-scoped capture
token and endpoint. Android protects these values through Keystore-backed
AES-GCM; iOS uses device-only Keychain entries.

The mobile token can access capture routes for exactly its paired home. It
cannot read runtime state, configure devices, control lights, or act as an edge
administrator.

The capture token expires after 30 days. Pair again when it expires.
To remove a device, use **Property edge → Phone access → Revoke phone
access** in the desktop editor. The local administrator API supports both
operations.

```text
GET    /api/v2/homes/{home_id}/mobile-sessions
DELETE /api/v2/homes/{home_id}/mobile-sessions/{session_id}
```

Both are local-edge HTTPS routes authenticated with the administrator bearer
token, not the phone token or cloud account token. The list contains session
ID, SHA-256 device-key fingerprint, created/expiry times, optional revocation
time, and `active`. It never exposes the capture token or device public key.
Revocation immediately blocks the next capture request; remove the paired edge
from the phone as well if the device is being retired.

If pairing is missing, expired, has a different fingerprint, uses plain HTTP,
or returns a different endpoint, no credential is saved and mapping remains
disabled.

## Guided mapping pass

1. Stand at a stable starting point and choose **Start mapping pass**.
2. Move slowly through the property while keeping textured walls, corners,
   doors, and floor boundaries visible.
3. Follow the pose/depth quality guidance. Avoid fast turns, featureless walls,
   and covering the camera.
4. The app shows real frames captured, encrypted frames pending, and upload
   state. It does not display a synthetic live room.
5. Choose **Finish this pass** when coverage is complete, or **Cancel and
   delete pass** and confirm removal of that pass’s local frames.
6. Use **Pause uploads** and **Resume uploads** to control transfer. When
   the edge becomes unavailable, reconnect and use **Retry upload**.
7. If recording was interrupted, reopen Map and choose **Finish and upload**
   to use the saved frames or confirm **Discard pass**. Interrupted recordings
   stay local until you decide. Start a new pass to capture more frames.
8. To free space, open **Settings & help → Saved mapping passes**. This
   works while signed out and includes finished and interrupted passes for
   every property on the phone. Check the time and pending frame count.
   **Discard from phone** asks for confirmation and removes only that local
   copy. It cannot remove data that the edge already accepted.

Switching tabs during capture keeps the pass running. Tap **View pass** to
return to it. Finish or cancel the pass before switching properties.

Android uses ARCore at up to 5 fps when a usable ARCore installation is
present. It creates a stable pass origin and sends the physical camera pose in
that right-handed metric frame, unrotated CPU-image intrinsics, JPEG RGB, and
Depth API data when supported and available. Metric depth is converted from
the API's unsigned 16-bit millimeters to tightly packed little-endian float32
meters. Metadata includes depth dimensions, row size, timestamp, and the
depth-UV-to-RGB-pixel transform needed when ARCore crops depth relative to the
CPU image. Transform corners are ordered top-left, top-right, bottom-right,
then bottom-left.

Depth from motion can be temporarily unavailable while the user is stationary
or tracking lacks features. Those individual frames are marked
`metric_depth=false`; the app never substitutes fabricated depth. When an
ARCore device lacks automatic metric depth, it still sends real world pose,
intrinsics, and RGB so the edge can apply the gated monocular-depth fallback.
Only a missing, unsupported, or failed ARCore session moves Android to CameraX
RGB at up to 5 fps with `pose_confidence=0` and no metric-depth claim.
Backgrounding pauses the ARCore session and foregrounding resumes the same
capture pass. iOS uses ARKit world tracking and real scene-depth bytes on
supported hardware, with AVFoundation RGB fallback.

Because LumenSight is AR Optional, starting an Android pass can open the system
installation/update flow for Google Play Services for AR. The pending capture
continues automatically when the app resumes. If the user declines or setup is
unavailable, the same pass starts with CameraX RGB fallback instead.

RGB-only data must pass the shared pose and multi-view quality gates. Optional
Depth Anything V2 Small is an edge-side, operator-supplied, hash-pinned
fallback; the larger non-commercial variants are not selected. CameraX and
AVFoundation frames have no world pose and therefore cannot use this fallback.
ARCore/ARKit RGB frames may use it only when real pose and intrinsics pass the
0.8 confidence gate and at least two translated, textured views yield a stable
bidirectional photometric scale. The app and edge never call the model's raw
relative output metric depth; a failed quality gate leaves the pass pending
with a concrete reason: `rgb_pose_quality_insufficient`,
`rgb_multiview_baseline_insufficient`, `rgb_depth_inference_failed`,
`rgb_photometric_consistency_failed`, or
`rgb_multiview_scale_quality_failed`.

## Encrypted durable spool

Each mapping pass has a unique `capture_id`; each frame has a unique
`frame_id` and strict sequence. Before upload, the app:

- chunks the payload;
- encrypts every chunk independently with device-backed AES-GCM;
- authenticates capture/frame/sequence metadata;
- records ciphertext and plaintext SHA-256 values in its restart-safe journal;
  and
- keeps keys outside the journal.

The edge acknowledges the exact capture ID, frame ID, sequence, and ordered
chunk hashes. The phone deletes a frame only when every value matches. A
partial or mismatched acknowledgement leaves the encrypted frame available for
retry. If the final reply was lost after all frames were accepted, choose
**Retry upload**. The phone requests completion again without resending
frames. The edge keeps a completion receipt for seven days by default.
If the receipt has expired, check the property in the editor before
discarding a pass. A rejected pass stays saved while others can upload.
Revoked pairing pauses uploads for the property until you pair again.

Raw frames exist in app memory only long enough to enter the encrypted spool.
They are not uploaded to the cloud control plane. Preview interruption does not
stop capture.

## Privacy and troubleshooting

- The app performs no facial recognition.
- The phone is not a permanent occupancy camera.
- Camera credentials and Home Assistant tokens are never sent to the app.
- Account, edge, and capture tokens are never printed or placed in argv.
- Screens show stale timestamps and unavailable state instead of inventing
  current telemetry.

If **Mapping unavailable** appears:

1. confirm camera permission;
2. on Android, update or install Google Play Services for AR if pose and
   metric-depth capture are expected (CameraX RGB fallback remains available);
3. confirm the selected home is paired to an online edge;
4. confirm the phone is on the property network;
5. confirm the HTTPS certificate is valid and trusted;
6. pair again with a fresh mobile code; and
7. use **Retry Upload** before cancelling, because pending frames remain
   encrypted on the device.

If account state is stale but mapping is already paired, refresh the home. If
the cloud is offline, local capture can continue; management state resumes when
the runtime stream reconnects.
