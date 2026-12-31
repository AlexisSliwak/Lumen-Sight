# Mobile app

The LumenSight React Native app is an Android/iOS management client and guided
mapping tool. It uses the same account and home-scoped readings as LumenSight
Studio. The phone camera runs only during a mapping pass. Fixed cameras
provide ongoing occupancy observations.

## Build and launch

When the release page offers a publisher-signed Android package, use
**Install on Android** for ARM64 or x86-64. Compare its SHA-256 with the
same release’s `SHA256SUMS` before opening it. Use the system installer and
reopen the app to check its version. If your organization supplies an
approved store build, install and update through that store.

For a source build, use a checkout or extract the **LumenSight-Mobile** source archive.
Keep `mobile/`, `shared/`, `scripts/` and `docs/` together. The archive includes
the shared contracts and the iOS launcher check. On Linux, compare
`sha256sum LumenSight-Mobile-*-source.tar.gz` with the digest in Settings
or the matching release's `SHA256SUMS` before extracting.

Install Node 24 and pnpm 11.5.1. The mobile package installs independently
and pins React Native 0.87.1. iOS builds require macOS, Xcode, Ruby, Bundler
and CocoaPods. The deployment target is in `mobile/ios/Podfile`.

For Android, point `JAVA_HOME` at JDK 17 and `ANDROID_HOME` at your Android
SDK. Put the SDK command-line tools on your Bash path and accept the SDK
licenses. From `mobile/`, install the same set of packages used by CI.
The Gradle plugin also requests Build Tools 36 alongside version 37.

On Windows, keep the checkout and Gradle cache paths short. If Ninja reports
a filename longer than 260 characters, a generated object under `node_modules`
points to the checkout, while a header under `caches/.../transforms` points
to the Gradle cache. Set `GRADLE_USER_HOME` to a short, private folder before
the first build. Use a fresh checkout such as `C:/src/lumen` and reinstall
the phone dependencies there. Existing `mobile/android/app/.cxx` files can
retain absolute paths to the old cache. Run the build a second time to
check the cached paths.

```bash
sdkmanager --package_file=android/sdk-packages.txt
```

The initial `https://control.example.invalid` address prompts for a
coordinator at sign-in. Supply a trusted, device-reachable HTTPS URL. It may
include a reverse proxy path. A physical phone resolves `localhost` to itself.
Local Docker and Railway can serve the same client. No rebuild is needed to
switch coordinators. Keep credentials out of `mobile/src/config.ts`.

Start the app from `mobile/`.

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm test
pnpm start
```

Keep Metro running, then use `pnpm android` in another mobile terminal to install
on an Android emulator/device. On macOS, run `bundle install` once from `mobile/`,
then `bundle exec pod install --project-directory=ios` before `pnpm ios`.
The native projects are checked in; do not initialize a replacement app over them.

`pnpm run build:android` builds the debug APK and `pnpm run test:android` runs the
Android JVM adapters. On macOS, `pnpm run build:ios` performs an unsigned debug
build. Run `bash ../scripts/ci/test-ios-launcher.sh` next to check the installed
icon and the Swift capture recovery bridge on a disposable iPhone simulator.
CI requires both platform builds as well as typecheck, lint and tests.
The Android job builds an ordinary release and a direct Nightly with a
temporary test key. It checks the JavaScript, signer and 16 KiB alignment on
both supported architectures. Only the direct APK may request installation.
The test removes both APKs and the key. Production signing and real-camera
capture need separate validation.

The app uses strict TypeScript, function components and hooks, Hermes, and React
Native's New Architecture. Codegen TurboModule specs define the capture and secure
storage boundary. Camera lifecycle, ARCore/ARKit, and device-backed secrets remain
native; the JS layer owns UI and home-scoped coordination. Preserve accessibility,
safe areas, background cleanup and bounded queues when extending it. See the
[official environment setup](https://reactnative.dev/docs/set-up-your-environment)
and [TurboModule guide](https://reactnative.dev/docs/turbo-native-modules-introduction).

The phone asks for camera access only when you start a mapping pass. If you
decline, allow camera access in the phone’s app settings and try again.
Reviewing saved passes requires no camera access. iOS declares camera and
local-network use in `Info.plist`.

## Settings and updates

At first launch, choose **Enable checks** to check GitHub immediately and
on each launch, then daily while the phone app is open. **No thanks** keeps
checks manual. The phone remembers your choice. Turning off checks cancels
an automatic check in progress. Checks pause in the background.
A release notice shows the channel and version above
the current screen, even before sign-in. Tap **View update** for the
download details or **Dismiss** to hide that version until the next launch.
Notices wait until an active mapping pass ends.

Open **Settings** even while signed out. **What’s new** shows highlights
for the running build offline. Choose **Stable** or **Nightly**, then
**Check for updates** to read the offered changes. A pending switch finishes
when you launch the matching build. A private repository requires signing
in to GitHub through the browser. Keep the app installed if compatibility
with saved passes cannot be verified.

On a publisher-signed direct Android build, finish capture and uploads.
Choose **Download update**. **Cancel download** stops the transfer.
The app verifies the package, digest, publisher, version and data format.
Choose **Later** to keep the download in Settings, or **Install update**.
If prompted, choose **Review Android permission**, return to LumenSight
and select **Install update** again. Confirm the replacement in Android.
If the phone switches away before Android accepts the request, return to
Settings and choose **Install update** again. If Android already has it,
use **Check installation** before retrying. The app rechecks a postponed
download locally when reopening the app. If Android is busy, wait and
try again with the same download. If Android freed that space, check for
updates and download the package again.
Only an explicit download starts a transfer. Automatic checks never install
an update. Store builds leave installation to the store.

Android requires a newer version code from the same publisher. If Stable
has a lower code than the installed Nightly, wait for the next compatible
release. Removing the app or clearing data may erase passes and pairing keys.

**Download phone source** opens the tagged source archive. Its
`mobile/package.json` sets the running version and Android version name.
The iOS native project keeps the base marketing version. Preserve the
trusted signing identity when rebuilding to keep access to local data.

Source releases do not include a distribution key or a signed store build.
A distributor with approved App Store, TestFlight or Google Play tracks can
set the corresponding public links in `mobile/src/config.ts`. Verify both
tracks against the packaged app before distributing it. Never put access
keys in that file. For a store installation, the published version must
also advertise this platform and the exact link for the selected track in
the release’s store metadata. The publication workflow accepts it as
`mobile_stores` and validates the version and track. Wait for capture and uploads to
finish before opening the store. If a track has no matching listing, keep
the current app installed and check again later. A store build never offers
a source archive or direct Android package as a substitute.

Change automatic checks separately from **New versions**, controller
connection and automation alerts in **Settings**. **Export
preferences** shares JSON through the device share sheet. To restore, paste
the complete JSON under **Import preferences**. The import and reset previews
show the proposed channel, new version, controller connection and automation
alert choices. An import keeps this phone's own choice about automatic checks,
including an unanswered prompt. If storage is locked, unlock the phone and
use **Retry loading preferences** or **Retry saving preferences**. A failed
opt-out stops checks for the current session. Retry saving before closing
the app. **Restore default preferences** replaces the saved choices and
preserves the coordinator, session, saved passes and pairings.
**Open quick guide** works offline.
Reports open an editable draft on GitHub and require repository access.
For a private installation, **Share support template** opens the phone's share
sheet with the app version, platform and questions to answer for your Owner.
Leave out camera images, property details and access codes.

## Sign in and select a property

If an Owner invited you, verify the coordinator’s HTTPS address with them.
Use the invited email on that server. For a new account, open Studio and
choose **Account → Create owner account**. Pick a name for your own
household, save the recovery codes privately and **Verify enrollment**
with an authenticator. That household is separate from the one you join.
See [account setup](running-locally.md) if you need to finish enrollment.

1. While signed out, choose **Change coordinator** if the address needs
   updating. Check **HTTPS address** and choose **Use this coordinator**
   or **Keep current address**. Password entry stays locked until you
   confirm the destination. Each coordinator has separate local pairings
   and saved passes.
2. Enter your email and password. Supply an authenticator code or a saved
   single-use recovery code with its hyphens. If the challenge expires,
   enter your password again to start a fresh challenge.
3. If you have an invitation, choose **Accept invitation** on the empty
   property list or in **Settings → Load account details**. Check which
   role the Owner offered before entering the one-time code. A local phone
   pairing code is only for Map. Choose **Join household** if you accept
   the responsibilities, including Owner access if offered. Check the
   effective role on the confirmation. If a follow-up read fails, reload
   account details.
4. Select a property or choose **Refresh properties** to find a new home.
   If the list is still empty, ask the Owner to add a property in Studio.

Owners, Managers and Viewers see only homes available through their household
memberships. The coordinator checks access for every property request.
Viewers can inspect readings. The phone hides controls that require a higher
role. With more than one property, search by property name or ID.
If the list cannot load, check your connection and choose **Refresh
properties**. For a missing property snapshot choose **Retry connection**.

On **Home**, open a light, camera, section or zone and choose **Pin to Home**.
Up to six pins stay available across tabs. They clear when you leave this
property or your access changes. Each light pin follows both the fixture ID
and the Home Assistant entity. If either changes, the previous pin says
**No longer in this snapshot** until you unpin it or the original binding
returns. Check the connection before relying on a last known reading.

Open **Settings → Load account details → Households**. **Show properties**
lists property IDs and controller pairing. With several households or five
properties in a household, search by household, property, ID or role. Check
the IDs before sending an invitation or reviewing deletion. Accessible light
and camera controls include the target name and entity or device ID.

Household Owners can manage every current and future property together.

- **Invite member** starts with **Viewer** for read-only access. Choose
  **Manager** for lighting control, device configuration, mapping and
  occupancy corrections. A new invitation for either role preserves an
  existing member’s role. To change a Viewer or Manager to another limited
  role, remove their access first and issue a fresh invitation.
- **Invite Owner** is a separate handoff for full household control. An
  existing member becomes an Owner only when accepting the Owner offer
  with that confirmation.
- Check the household ID, role and recipient before confirming. Share the
  one-time code privately with the recipient. The deadline shown is the
  original expiry, including after a retry. A used, withdrawn or expired
  code needs a new invitation. Leaving the screen hides the code.
- **Manage access** lists members and pending offers without codes.
  **Withdraw invitation** cancels one offer. **Remove member** ends a
  Viewer’s or Manager’s access and withdraws all pending offers to that
  address in this household. Check every listed offer, including any Owner
  invitation. An Owner cannot be removed here. If anything changed, use
  **Refresh access** and review again.
- Other households and sign-ins remain available. End local mapping
  grants separately in Studio under **Controller → Paired phones** for
  each affected property.

In **Settings → Load account details**, open **Active sessions**.
**This phone** appears above **Other sessions**, ordered newest first.
With five or more other sessions, search by client type or sign-in date.
**Show more sessions** expands the list ten at a time. Entry numbers
distinguish identical displayed times in this review. Check the sign-in
and expiry times before confirming a remote sign-out. Local mapping grants
stay active until revoked separately.

**Export personal data** sends a private JSON
copy to the destination you choose. For a large archive, save to a file
from Studio. Use **Review account deletion** to check property impact.
For a household that needs a new Owner, choose **Invite Owner** from the
review. Wait for the recipient to accept and review the impact again.
Release paired controllers before deleting an otherwise private household.
Confirm your email, password and current authenticator or recovery code.
Finish or cancel a live pass before opening Settings. Account deletion
preserves local passes and pairings. The confirmation shows how many saved
passes will remain or warns if the phone cannot read storage. Use **Review
saved passes** before deleting access you may need to upload them.

To manage local storage while signed in or out, open **Settings → Saved
mapping passes**. Review the property ID, coordinator, time, pass ID and
pending count. When several passes are saved, search by property ID, pass
ID, date or coordinator. Filter interrupted, unsent or acknowledged work.
**This property only** also matches the coordinator, even when two servers
use the same property ID. **Discard from phone** permanently deletes only the selected
local copy after confirmation. It cannot remove frames the controller already
accepted. This action works offline. If the journal cannot be opened, free
space or unlock the phone and choose **Retry storage check**.

To move to a new authenticator, choose **Replace authenticator** under
**Load account details** and select **Prepare new authenticator**. Save
the new key in your authenticator and the new recovery codes offline.
Keep the old credentials until the replacement is confirmed. You'll need
your password, a code from the current authenticator or an unused recovery
code, and a six-digit code from the new authenticator. If you used a
recovery code to sign in, you need another unused one for this step.

A change to your property role leaves authenticator setup and invitation
acceptance open. After you finish, load account details again to see current
permissions. Leaving the app still clears sensitive fields.

A successful replacement signs out your other coordinator sessions.
It leaves local controller pairings alone. If the connection drops, check
the replacement status before trying again.

The selected property has five tabs. Larger screens put them beside the
readings. On a small screen, expand **Property controls** for lifecycle,
controller state, observation time, refresh, sign-out and **Properties**.
Observation times use your phone's local time. **Sign out** asks for
confirmation before stopping capture and ending the account session.
Saved passes and controller pairings remain on the phone.
Returning to the foreground refreshes live state once any busy operation finishes.
When the stream rejects an expired token, an HTTPS authorization check refreshes
the session. Confirmed loss of property access closes that view and stops
mapping. A role change to Viewer also ends capture. Incoming frames are
ignored as soon as access changes. If the phone cannot confirm shutdown,
choose **Retry camera stop** even from the property list, or **Retry sign out**
if sign-out is pending. Close the app if the camera remains active.
Expired or rejected account access returns to sign-in. A network
failure leaves the last known state visible. The coordinator asks connected
phones to recheck changed access even in a quiet room. A disconnected phone
can learn of a remote change on a later request, event or reconnect.
If the coordinator rejects a readiness check and the phone cannot verify
your current role, **Access unconfirmed** suspends mapping and changes.
Choose **Refresh property state** when connected. Saved passes and the
phone’s separate local pairing survive this check.
Owners can request **Shadow** or confirm **Enable automation** after
checking the property name, world and configuration revisions. If a revision
changes while confirmation is open, review the new state first.
Compare the requested mode with the applied one. A queued or rejected change
does not confirm that the controller switched modes. If the coordinator is
offline, use **Pause locally** from the bound desktop.

- **Home** shows lights reporting on, cameras reporting online and people
  counted. Tap a total to see its list. Tap a **Needs attention** item to
  bring that camera, light or section to the top of its list. **Search this
  property** also finds healthy devices. Combine words from the name, ID,
  Home Assistant entity, assigned zone or warning in any order. Tap a result
  to inspect it, then return to **Home** to keep the search. **Clear** returns
  to the overview. Switching properties clears the search.
- **Lights** shows Reported, Desired, connectivity, zones, observation time,
  last reason and override mode.
- **Cameras** shows connection, calibration, last frame and cloud inference.
  **Awaiting calibration** means a result is pending. **Eye height unconfirmed**
  means the controller has not reported an eye-height fit. **Calibration
  needed** indicates a missing, floor-only or rejected calibration.
  When a controller supplies a recognized problem, the warning names it.
  Open that camera to read **Last reported issue** and the suggested action.
  For example, **Processing backlog** means the controller dropped an older
  frame. Check the last health report and frame times alongside the connection
  status. A past failure cannot tell you whether cloud processing is active.
  Owners enable encrypted cloud inference through explicit confirmation.
  An attempted upload does not count as successful processing. Check
  fresh status after a worker response or a change of consent.
- **People** shows section counts, indoor/outdoor classification, uncertainty
  and manual reconciliation. Owners and Managers can correct a confirmed
  blind section using portal inference. Enter a whole number from 0 to
  10,000. Once a correction is queued, the field follows
  the next changed count even if the phone missed an intermediate reading.
  A newer edit stays in place. A matching reading alone does not confirm a
  request whose receipt was lost.
- **Map** handles local pairing, capture, encrypted pending frames and pass controls.

Before activation, Owners and Managers can choose **Home → Check readiness**
on a current connection. The timestamp identifies the last coordinator
check. Tap a listed camera, light or section to inspect its readings. Choose
**Hide checks** to dismiss the results or run the check again after repairs.
Checking makes no changes. An Owner still confirms activation and the local
controller rechecks the property.

Lights, cameras and sections put flagged items first. Choose **Show flagged
only** or **Show all**. Lists with five or more items support searches by
name, ID or warning. Muting a Home alert leaves the readings and flags
visible in these lists. A paused live feed or an expired controller lease leaves the last
known readings visible. If the phone loses its live feed, remote commands
wait for reconnection or a successful **Refresh property state**. You can
still use a valid local pairing for mapping.

The app negotiates the binary `lumen.v2.protobuf` runtime stream and reconnects
at 11 minutes 45 seconds, before the control plane's 12-minute rotation. It
resumes from the last fully validated `event_sequence`. Authentication expiry
uses the refresh token from secure storage and reconnects; revoked access is
reported instead of silently retrying. A sequence gap, inconsistent revision,
explicit resync request, or invalid event payload stops incremental updates,
fetches a complete home-scoped runtime snapshot over HTTPS, and resumes from
that snapshot. If the connection keeps failing, the phone doubles the retry
interval from two seconds to a maximum of 30 seconds. A stable connection or
newer data restores the short interval. You can refresh manually while waiting.

Mode overrides, lifecycle, outside-light classification and camera cloud
consent send the reviewed `expected_config_revision`. Activation and count
corrections also include the reviewed world revision. A correction includes
the previous count, the requested count and the reviewed controller ID
when known. A conflict triggers a fresh
property read. Review the latest readings before confirming again.
After a lost reply, the phone checks the latest state without repeating
the command. A matching reading alone cannot confirm that the request
succeeded. The phone shows an accepted request separately from a failed
follow-up read. Use **Refresh property state** to get a new snapshot before
sending another command. Retrying an unchanged review or invitation reuses
its original request ID across a restart. A changed count, controller or world requires
a new review. Signing out ends that session’s retry history.

## Light controls

The app never creates or imports Home Assistant fixtures. In Studio, use
**Lights → Choose Home Assistant lights** against the bound property edge,
then add each chosen entity explicitly with **Add fixture**.

Choose **Home → Light overrides** or **Lights → Show overrides only** to
find forced and external overrides. Compare the assigned zones with the
fixture's own state. A zone marked **On** or **Pending off** can request
light in Auto. **No reading** means that zone's current state is unknown.

Open **Home → Zone activity** to check what a zone is doing. Search by
zone name, ID, reason or linked light. **Show active only** includes **On**
and **Pending off**. A zone marked **Turning on** is still waiting for its
delay. Choose **Show all zones** to include missing readings and zones
without a linked fixture.

Tap the linked light count on a zone to compare the fixtures that list
its exact ID. Two zones with the same name can serve different lights.
Older reports with only a zone name stay on the fixture card. **Back to
zones** keeps your search and filter. **Show all lights** removes the zone
filter. The same zone can also be opened directly from a Home search.

For each fixture:

- **Reported** is Home Assistant telemetry:
  `on`, `off`, `unknown`, or `unavailable`.
- **Desired** is LumenSight demand.
- **Force duration** sets how long the next **Force On** or **Force Off**
  lasts. Choose 15 minutes, 1 hour, 4 hours or **Until rooms are empty**.
  The default is **Until I resume Auto**.
- **Resume Auto** returns the fixture to zone demand.
- In Auto, a change at the wall switch or from another Home Assistant
  automation can put the fixture into external override. Use **Wall switch**
  to opt into an automatic return for future changes on this fixture.

Timers start on acceptance and run on the controller even if it loses
contact with the coordinator. For a managed light with assigned zones,
**Until rooms are empty** requires fresh, confirmed zero counts in every
assigned room and no active assigned zones. A missing or uncertain reading
cannot release it. The displayed deadline is a schedule. Check the latest
mode and reported state for the outcome.

With a live controller, choose **Lights → Resume all** to review the entire
property, including lights hidden by filters. Confirm only if all listed
lights should return to zone demand. No wall-switch defaults change.

If someone changes the mode while you confirm, the coordinator keeps the
newer override. Review the refreshed mode before sending another request.

An Owner can **Retire selection** for an unused light after the controller
confirms Shadow and the latest settings. First release overrides with
**Resume Auto**. Use Studio to turn off management, clear assignments and
[remove any model references](running-locally.md#retire-a-selected-light).
Check the entity ID and the property before confirming. Check controller
sync separately. The Home Assistant device remains available for selection.

Suppose Home Assistant accepts a request to turn a light on, never confirms
it and then refuses a request to turn it off. If you switch the light on
yourself, the controller can mistake that change for a delayed response and
turn it off again. To keep your choice, select **Force On** or **Force Off**
and check **Reported** and **Last observed**. Select **Resume Auto** when
you want automation to take over again.

Classifying a light as outside reveals a separate inferred-occupancy switch:

- keep inferred outdoor occupancy disabled (default); or
- allow confirmed blind occupancy in its bounded outdoor-property section to
  activate that fixture.

This permission is per fixture. Classifying a backyard does not implicitly
enable every outdoor light.

Enabling outside inferred occupancy and changing encrypted cloud inference require Owner access. Managers can disable outside inferred occupancy.
Managers may perform ordinary device configuration and light control; Viewers
remain read-only. The server enforces these rules even if a client is modified.

## Occupancy reconciliation

The **People** tab lists each confirmed section and its count. An indoor token
that loses evidence becomes uncertain after two seconds but stays counted and
continues to demand eligible zones.

Owners and Managers can correct a confirmed blind section that infers
occupancy from portals. For covered or partially covered sections and blind
sections with inference disabled, the phone explains why corrections are
unavailable. Older reports may omit coverage or inference. The phone leaves
the controls available when the policy is unknown and the controller
checks eligibility.

After checking the property, enter a whole number from 0 to 10,000 or use
**−1** and **+1**. **Reset to** returns the draft to the reported count.
Only **Reconcile** and confirmation send the correction. If the world,
section name, count, coverage or inference setting changes during review,
check the new reading and confirm again. Unsent edits survive tab changes,
Settings and a failed refresh. Use **Home → Count edits** or **People →
Show edited only** to return to them. Matching observations retire edits.
Leaving the property, losing a section or changing roles clears affected
drafts. A queued correction still needs a fresh controller reading.

Reconciliation queues an audited request for the paired edge. The controller
rechecks the world and section count at delivery. If either has changed, it
leaves the correction unapplied. **People** shows the most recent correction
for each section in the current world. Check whether the controller applied
or rejected it. If the result is unavailable, refresh and review the count
before retrying. An applied receipt confirms that request. Only a new
controller reading updates the reported count. Do not clear a count merely because a fixed
camera is temporarily offline.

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

The computer-only desktop default, `https://127.0.0.1:7341`, would point
back to the phone. Configure a trusted HTTPS origin reachable from both
devices. In Studio, choose **Controller → Bind local edge** with that exact
address, then **Pair a phone** for a new code.

In **mapping**:

1. Choose **Pair local edge**.
2. Enter the exact HTTPS endpoint shown on the desktop, including its port. Use a bare origin without a path.
3. Enter the one-time mobile pairing code.
4. Compare the app fingerprint with the fingerprint shown on the desktop.
5. Choose **Confirm** only after comparing the complete value;
   cancelling leaves the code unclaimed and stores no edge session.

The phone creates a persistent Ed25519 device identity in secure storage. It
requests a challenge, signs:

```text
lumensight-mobile-pair-v2\0<pairing-id>\0<home-id>\0<challenge>
```

and claims a single-use code. Only then does it store the home-scoped capture
token and endpoint. Android protects these values through Keystore-backed
AES-GCM; iOS uses device-only Keychain entries.
An interrupted initial identity write is recovered on the next pairing attempt;
complete identities and existing home pairings remain intact.
Background upload reads and pairing replacement commits share a local credential
queue, so an upload receives an endpoint and token from the same pairing. Network
requests do not hold that queue; already-started requests keep their original pair.
Fingerprint confirmation happens before the claim. Pairing and control HTTP
requests have a 30-second deadline covering both response headers and body.

The mobile token can access capture routes for exactly its paired home. It
cannot read runtime state, configure devices, control lights, or act as an edge
administrator.

The capture token expires 30 days after a successful claim. Pair the device
again after expiry. To retire a phone, complete both local and account steps.

1. On the phone open **Map → Local pairing** to find the device fingerprint.
   This identifies the phone. The fingerprint shown when pairing identifies
   the controller.
2. As an Owner in Studio, open **Controller → Paired phones** on the bound
   property. Match the complete device fingerprint. Choose **Revoke access**
   and confirm for every active matching row, in each affected property.
3. On the phone, stop capture and confirm **Forget local pairing** for that
   property. This clears its local credential and preserves other properties,
   the device identity and encrypted passes. Pair again to upload saved work.
4. Review **Active sessions** to sign the device out of the coordinator.
   This is separate from the controller grants. If the phone is missing,
   complete the controller and coordinator steps remotely where available.

A local edge administrator can also inspect and revoke grants through HTTPS.

```text
GET    /api/v2/homes/{home_id}/mobile-sessions
DELETE /api/v2/homes/{home_id}/mobile-sessions/{session_id}
```

Both are local-edge HTTPS routes authenticated with the administrator bearer
token, not the phone token or cloud account token. The list contains session
ID, SHA-256 device-key fingerprint, created/expiry times, optional revocation
time, and `active`. It never exposes the capture token or device public key.
The next capture request after revocation is rejected. A confirmed
controller denial stops capture and blocks uploads until the phone is paired
again. This applies even when a later check times out or you have switched
properties. A delayed denial for an old pairing cannot disable its replacement.
A transport failure alone preserves the ability to capture offline.

If pairing is missing, expired, has a different fingerprint, uses plain HTTP,
or returns a different endpoint, no credential is saved and mapping remains
disabled.

## Guided mapping pass

1. Choose **Check controller**. Verify the base world revision and whether
   metric depth or a supported fallback is available. Keep the controller
   paused during mapping. Select **Start mapping pass**. Complete AR setup
   if prompted. If the camera falls back to RGB without pose tracking, it
   can still record. Survey marks and reconstruction require a phone with
   pose tracking, even with controller depth estimation.
2. For an empty first world the pass establishes the origin. When **Three
   surveyed positions required** appears, use the modeled coordinates of
   three real rear-lens positions. Separate A and B horizontally by at least
   1 m. Place C at least 0.5 m to the side of that line. To prepare all
   three in advance, choose **Paste three positions**, enter one X Y Z
   triple per line in A, B, C order and choose **Use these positions**.
   This fills the fields without marking or uploading a position. Changing
   tabs and returning to Map keeps your typed and pasted coordinates for
   this pass and revision. Finishing or cancelling clears unfinished entries.
3. At each mark, hold the rear camera lens at the measured location. Enter
   X, height Y and Z in metres, select **Mark position A**, **B** or **C**
   and stay still until the counter advances. If **Waiting for next pose**
   appears, stay at the mark. The phone keeps your coordinates until it
   accepts a tracked frame. Correct an invalid distance before continuing.
   The controller checks C independently within 10 cm. If **Check controller**
   is pending or fails, **Last known world** keeps your coordinates tied to
   the last controller revision. A new world revision invalidates the earlier
   survey. Start a new pass for that revision.
4. Move slowly. Keep textured walls, corners and floor boundaries visible.
   The controller needs 30 qualified frames spanning at least three seconds.
   The phone shows saved tracked frames and their time span. Only the
   controller can verify quality after upload. Select **Finish this pass**
   once coverage and any required survey are complete. If a warning appears,
   **Cancel** keeps recording and **Confirm** stops and saves available
   frames. You can stop even during an outstanding network request.
5. The preview becomes available after the pass when the controller
   returns a candidate. Review the sampled geometry from **Top**, **Front**
   and **Side**.
   Check the extent, survey result and base revision.
   Choose **Apply reviewed map** and confirm only if the result matches the
   property. For a bad pass, use **Discard saved pass**. During capture,
   **Cancel and delete pass** removes the local spool.
6. A commit reports the new revision and sync status. Pending or rejected
   results explain the quality issue and leave the world unchanged. On a
   disconnect return to the property network and choose **Retry upload**.
   The phone retains pending encrypted frames across restarts. An expired
   upload whose acknowledged prefix is missing needs a fresh pass. Match
   the pass ID when reviewing or discarding a recording. Zero pending frames
   can still mean the phone is waiting for the controller's final result.

The applied grid helps you position surfaces. In the editor, draw any
missing walls with **Add → Shape → Wall** and publish the reviewed layout.
In Shadow, check a blocked ray and a clear ray. The phone grid alone does
not block the live controller’s sight lines.

**Recent pass results** keeps up to five outcomes for this property during
the current visit, including the latest successful map. Compare pass IDs,
qualified frame counts when reported, world revisions and sync status.
**Dismiss result** clears that message. It leaves the world unchanged.

Use **Pause uploads** to keep recording locally without starting more upload
requests. A request already sent may finish. **Finish this pass** saves the
recording while paused. **Resume uploads** restarts delivery for this
property. The pause applies to this selection and resets when you leave it.

Each upload on **Map** shows how many frames the controller has
acknowledged. If an upload fails, read **Last upload attempt** on the
affected pass. When several passes are saved, search by date, pass ID or
upload issue. Filter to **Unsent**, **Interrupted**, **Upload issues**,
**Awaiting result** or **For review**. Filters leave the upload queue intact.
**Retry this pass** resumes one finished recording. **Retry upload** checks
the whole queue for this property. Neither action submits an interrupted
recording or approves a preview. Once all frames have been acknowledged,
choose **Check final result** to request just the completion receipt.
If the controller cannot confirm it, check the
world in Studio before discarding the phone’s copy.

During a walkthrough, a failed upload retries on the next captured frame.
After another failure the phone waits for a frame at least one second later,
then two, four, eight and finally ten seconds after each failure. Frames stay
encrypted on the phone while it waits. **Retry upload** and **Finish this pass**
bypass this delay when uploads are enabled.

During capture, **Properties** returns to **Map**. Finish or cancel the pass
before switching. If the app closes unexpectedly, you sign out or your
access changes during capture, any saved frames remain encrypted on this
phone. Sign in on the original coordinator and open the same property as
an Owner or Manager. Finished passes retry automatically. For an **Interrupted
recording**, choose **Finish and upload** to send it for review, or
**Discard saved pass** to remove it. **Resume uploads** and **Retry upload**
leave interrupted recordings alone. Viewers cannot upload.

The Map tab shows only the selected property's pending count. Switching
properties clears unfinished pairing entries. Native callbacks from an
earlier pass cannot enter a later one.

Android uses ARCore at up to 5 fps when a usable ARCore installation is
present. It creates a stable pass origin at the first camera position while
retaining ARCore's world axes, so initial phone tilt does not tilt the property.
It sends the physical camera pose in that right-handed metric frame,
unrotated CPU-image intrinsics, JPEG RGB, and
Depth API data when supported and available. Metric depth is converted from
the API's unsigned 16-bit millimeters to tightly packed little-endian float32
meters. Metadata includes depth dimensions, row size, timestamp, and the
depth-UV-to-RGB-pixel transform needed when ARCore crops depth relative to the
CPU image. Transform corners are ordered top-left, top-right, bottom-right,
then bottom-left.

The edge applies this crop to camera intrinsics before reconstruction. Axial
depth becomes calibrated ray range in the native adapter. Rotated, sheared,
reflected, or degenerate crop transforms are rejected explicitly.

Depth from motion can be temporarily unavailable while the user is stationary
or tracking lacks features. Those individual frames are marked
`metric_depth=false`; the app never substitutes fabricated depth. When an
ARCore device lacks automatic metric depth, it still sends real world pose,
intrinsics, and RGB so the edge can apply the gated monocular-depth fallback.
Only a missing, unsupported, or failed ARCore session moves Android to CameraX
RGB at up to 5 fps with `pose_confidence=0` and no metric-depth claim.
Backgrounding finishes the current capture pass and preserves its encrypted
pending frames. Start a new pass when returning to capture. iOS uses ARKit world tracking and real scene-depth bytes on
supported hardware, with AVFoundation RGB fallback.

Because LumenSight is AR Optional, starting an Android pass can open the system
installation/update flow for Google Play Services for AR. If that system flow
backgrounds LumenSight, it ends the pending pass just like other background
transitions. Complete setup, return to the app, and choose **Start mapping pass**
again. If setup is declined or unavailable, CameraX RGB fallback remains available.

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

The schema-3 journal references hashed segments of at most 64 frames. Each
append or acknowledgement replaces only its affected segment and the journal
root; the root commits before obsolete files are removed. Recovery validates
all referenced segments and ciphertext before cleanup. The native bridge reads
sealed chunks in 64 KiB blocks and returns only the digest. It rejects empty or
oversized chunks. A clean recovery leaves the journal unchanged.
Existing schema-2 journals
migrate automatically without re-encrypting captures. This local migration is
forward-only: older apps cannot open schema-3 journals, including drained ones.


Each mapping pass has a unique `capture_id`; each frame has a unique
`frame_id` and strict sequence. Before upload, the app:

- chunks the payload;
- encrypts every chunk independently with device-backed AES-GCM;
- authenticates capture/frame/sequence metadata;
- records ciphertext and plaintext SHA-256 values in its restart-safe journal;
  and
- keeps keys outside the journal.

The edge acknowledges the exact home ID, capture ID, frame ID, sequence, and
ordered chunk hashes, with an explicit `accepted: true`. The phone deletes a
frame only when every value matches. A
partial or mismatched acknowledgement leaves the encrypted frame available for
retry. After a lost final reply, **Retry upload** requests the completion
receipt again without restarting the pass or resending accepted frames.
The phone checks the property, pass ID and final sequence. If the receipt
is unavailable, check the world in Studio before discarding the local copy.
The phone decrypts and verifies one chunk at a time before sending it.
The app checks the decoded byte count and both stored hashes, then passes
the same verified Base64 text to the native HTTP bridge. The edge receives
the original binary bytes. Empty encryption results and malformed encodings fail before the
journal can reference them. If a stored chunk fails its integrity check, the
app stops the upload and keeps the frame. If the edge refuses an individual pass, the app retains it for retry
and continues uploading other passes for the selected property. Connection and
authorization failures pause the batch.

Journal writes, frame appends, acknowledgements, and deletion are serialized.
Frames delivered during camera startup are retained. Finish and cancel wait
for capture work already in progress; cancel also interrupts pending native
startup so an AR installation prompt cannot leave the pass stuck.

At most eight native frames wait for encryption. A persistence failure
interrupts the pass and preserves committed frames rather than skipping a
sequence. Each local HTTP request has a 30-second total deadline and aborts stalled
connections so finishing, cancelling, or leaving a property can complete.

Before encoding, native capture reserves a single delivery slot. It releases
that slot only when JavaScript acknowledges the exact capture and frame IDs,
so a stalled app cannot accumulate raw frames in the native event queue. This
receipt does not delete encrypted data: deletion still requires edge acceptance.
A terminal camera failure finishes the interrupted pass, preserves committed
frames, and allows a new pass to start; late failures and encoding diagnostics from an older pass/session are ignored.

During native startup or capture, **Return to Map** takes you back to the
pass. If camera startup stops before any frame arrives, the phone drops
the empty pass. If storage fills after capture stops, keep the app installed,
free space and retry the upload. Reopen the app if a confirmed cancellation
reports that encrypted files still need cleanup.

Raw frames exist in app memory only long enough to enter the encrypted spool.
They are not uploaded to the cloud control plane. Preview interruption does not
stop capture.

## Privacy and troubleshooting

If sign-out reports incomplete local cleanup, choose **Retry sign out** before
sharing the device. Sign-in stays disabled until account cleanup and capture
shutdown succeed. If only server sign-out could not be confirmed, the app
reports that it has signed out locally; this does not block a new sign-in.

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
7. use **Retry upload** before cancelling, because pending frames remain
   encrypted on the device.

If account state is stale but mapping is already paired, refresh the home. If
the cloud is offline, local capture can continue; management state resumes when
the runtime stream reconnects.

If the edge reports conflicting capture directory identities, stop
the edge and preserve its capture SQLite database (including WAL/SHM files) and
entire capture directory together. Investigate a copy, retaining indexed IDs,
paths, and payload hashes. Do not delete an aliased directory or merge IDs to
clear the error: it may contain another capture's acknowledged frames. Startup
stops before cleanup rather than guessing which payload belongs to which ID.
