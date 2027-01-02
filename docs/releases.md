# Release operations

## Install and verify

Choose **Stable** for everyday use or **Nightly** for testing on
[GitHub Releases](https://github.com/AlexisSliwak/Lumen-Sight/releases).
The **Install LumenSight** table links to the full Studio installer.
Use the column for your CPU, `x64` for Intel or AMD and `arm64` for
Apple silicon or other ARM64 systems. Use files with **Desktop** in the
name. Download the package, `build.json` and `SHA256SUMS` from the same tag.

| Platform | Package | How to install after verification |
| --- | --- | --- |
| Windows | `win32` MSI | Open the MSI and follow Windows Installer. |
| macOS | `darwin` PKG | Open the PKG and launch the app in Applications. |
| Ubuntu and Debian | `linux` DEB | Open with the package manager or run `sudo apt install ./LumenSight-Desktop-*.deb`. |
| Fedora | `linux` RPM | Open with the package manager or run `sudo dnf install ./LumenSight-Desktop-*.rpm`. |

Use a fresh directory with one installer. For example, to check the
Stable Linux x64 DEB from a Bash shell in that directory, run

```bash
package=LumenSight-Desktop-0.9.1-linux-x64.deb
test -s "$package" && test -s build.json &&
  grep -F "  $package" SHA256SUMS &&
  grep -F '  build.json' SHA256SUMS &&
  sha256sum --check --strict --ignore-missing SHA256SUMS
```

Look for `OK` for both files. Compare the full commit in `build.json`
with the release tag on GitHub. Stop on missing files or a mismatch.
Checksums detect corruption. Confirm the source independently as anyone
who can replace both the files and hashes can make them agree. The default
workflow produces unsigned or ad hoc signed desktop builds. Keep operating
system protections enabled. If your policy requires a trusted publisher,
use a build approved by your administrator.

Launch **LumenSight**. The window title identifies Nightly builds. Both
channels use the same installed Studio shortcut. Linux needs a desktop with
the Chromium sandbox and an unlocked Secret Service keyring with
`secret-tool` for sign-in. See [Running locally](running-locally.md).
The installer includes the editor and offline guide.

For a standalone editor, choose **Editor only**. Its package name omits
`Desktop`. Use **Workspace → Settings → Check now**. Choose **Updates and
alerts** to change the channel, checks or downloads independently of Studio.
An editor started from Studio uses Studio’s **Application** controls.
A verified download can retire an older unopened package for that channel.
Downloads with no receipt or modified contents are left alone.

For a trusted local editor feed, place `manifest.json` and the matching
`artifacts/<version>/` tree together. Set `LUMEN_UPDATE_SOURCE` to the
containing directory, or put the manifest in the machine’s feed directory.
Windows uses `%ProgramData%\LumenSight\UpdateFeed`, macOS uses
`/Library/Application Support/LumenSight/UpdateFeed` and Linux uses
`/var/lib/lumensight/update-feed`. The editor uses the configured feed
even when a check fails. Restrict write access to trusted administrators.
For **Update and Restart**, keep both the running and requested releases
in the feed, including packages for the installed OS and CPU. If the
recovery version is missing, ask the administrator to restore it before
retrying.

The publisher checks the 1 MiB manifest limit before promoting a new version.
When a feed is full, publish the supported versions to a fresh directory,
verify the required channels and platforms, then point clients at the new
directory. Keep the previous feed available until the switch is complete.

## Update from the app

**Starting from Studio 0.9.0 or 0.9.1 on any platform?** Skip **Update and
Restart**. Those builds can mistake a working installation for a failed
startup and roll it back. This also applies if you already chose **Later**
or saw a recovery warning.

1. Preserve unfinished work. Close Studio and the model editor. On Windows,
   0.9.0 can open extra terminal windows while a managed property is open.
   Leave it closed until you update.
2. [Verify and install the matching Desktop package](#install-and-verify).
   For portable Studio, verify the ZIP or tar.gz instead and extract it into
   a new folder. Keep the previous copy and any recovery folder.
3. Launch the updated copy. Check the running version under **Application**
   and confirm your layouts and drafts are available. If you also installed
   the standalone editor, update it separately using **Workspace → Settings
   → Check now** without opening a property, or use **Editor only**.
   Both Windows copies need 0.9.1 or later. This patch keeps the 0.9.0
   saved-data formats.

The in-app steps below apply to newer Studio builds, the standalone editor
and the phone.

Studio and the phone ask **Check for updates automatically?** on first
launch. **Enable checks** contacts the public GitHub API at launch and once
a day while open. **No thanks** keeps checks manual. Each answer is saved.
Changing the layout or notification settings before answering leaves the
question open. The phone pauses checks in the background and catches up on
return. A notice appears outside settings even when signed out. Choose
**View update** or dismiss that version until the next launch. Muting
**Software updates** or **New versions** leaves manual checks available.

In Studio, **Application → Update activity** shows up to six recent checks
and downloads for this window, including stopped and failed attempts.
**Use in support template** copies the outcomes, channels and versions
into a local draft for your Owner. Review the draft before sharing it.
**Clear activity** leaves the selected channel, update permissions, active
transfers and verified installers intact.

1. In Studio **Application** or phone **Settings**, check the running version
   and read **What’s new** offline. Choose **Stable** or **Nightly**.
   **Switch pending** means the original build is still running.
2. Choose **Check for updates**. Review the version and changes. The app
   blocks offers that lack a matching saved-data format. Keep your current
   version and drafts if verification fails. Back up projects and finish
   active work before switching, especially when returning to an older Stable.
3. In Studio choose **Download installer**. **Automatic downloads** requires
   separate permission on this computer and automatic checks. Turn it off or
   use **Cancel update** to stop a download. Import keeps this computer’s
   permissions for checks and downloads. Reset turns both off.
   The standalone editor shows the package type on the download button.
4. Choose **Later** to keep the verified download across restarts. Find it
   again in **Application** or the editor’s **Settings**. Save your work.
   Close Light study and the bundled editor before restarting Studio.
   Choose **Update and Restart**. Keep the app open while it rechecks the
   reviewed release and prepares a verified copy of the running version.
   If either release is unavailable, check the connection or local feed
   and try again. An offline receipt alone cannot start installation.
5. Confirm when you’re ready. The updater starts after confirmation and
   checks the installation again. Approve the system prompt if asked.
   Windows uses Windows Installer, macOS uses Installer and Linux uses `pkexec` with
   `dpkg` or `rpm`. Keep OS protections enabled. If Windows reports files
   in use, save your work and close the listed apps before retrying. The
   Studio and editor packages ask Windows to detect file locks without
   automatically closing those apps. After replacement the updater checks
   startup in a temporary profile and reopens the same path.
   If startup fails, it tries to restore the original version. The system may
   ask for approval again. Check the running version and result on return.
   The startup check works with a locked keyring. On Debian the updater also
   checks that the package finished configuration. If the installed files
   cannot be identified, it stops and keeps the recovery package. Check the
   version and verify the package before repairing the installation.

For a system install, look under `studio-restart/attempt-*/<version>/` or
`editor-restart/attempt-*/<version>/` in the application cache. The cache
defaults to `%LOCALAPPDATA%\LumenSight\Lumen\Cache` on Windows,
`~/Library/Caches/io.lumensight.lumen` on macOS and
`${XDG_CACHE_HOME:-~/.cache}/lumensight` on Linux. A successful update
removes its matching postponed download. A failed attempt keeps it for retry.

Portable Studio updates its existing folder. It compares the folder with the
original published archive before closing. Keep projects outside the app.
If extra files block the switch, move your own files to a safe location and
retry. Keep a retained `.lumensight-update-*` recovery folder until you
have checked your files and the working version.

Checks omit your account credentials. Private releases require signing in
through the browser under **Releases** or **GitHub Releases**. In Studio,
**Offline and portable options → Verify a local release** checks the three
files together without network access. Compare the displayed commit
independently. Verification only reveals the file. It never opens the package.

On phones, use the configured store. On direct publisher-signed Android
builds, choose **Download update**, then **Later** or **Install update**.
Approve installation in Android. Android requires the same signer and a newer
version code. Wait for the next compatible build if a return to Stable is
blocked. Removing the app can erase saved passes. Source builds provide
**Download phone source** for the selected tag. See [phone updates](mobile.md#settings-and-updates).
No client update deploys a service or restarts a property controller.

## Remove a desktop installation

Close Studio and its editor. In Windows **Installed apps**, remove the
installed Studio architecture. On macOS move **LumenSight** from Applications
to the Trash. On Ubuntu or Debian use `sudo apt remove lumensight-studio`.
On Fedora use `sudo dnf remove lumensight-studio`. These names apply to
both channels. To remove a portable copy, remove only its extracted app
directory after checking that you saved no projects inside it.

To remove the standalone editor, uninstall **LumenSight** on Windows, move
**LumenSight Editor** from Applications to the Trash on macOS or remove the
`lumensight` package with your Linux package manager.

Older macOS editor packages also installed files in
`/Library/Application Support/LumenSight/Lumen`. Upgrading removes the original
launchers and leaves that directory in place. If you installed an older build,
inspect the previous receipt with `pkgutil --files io.lumensight.lumen`.
Back up any personal files before removing confirmed leftovers.

System removal leaves preferences, local profiles, credentials, projects and
recovery files in place. Other channels, the standalone editor, Docker stacks,
Railway services and cloud data have their own lifecycle. Before transferring
a computer, sign out and review **Account details → Active sessions**.
Keep an independent backup of projects and unsaved copies.

## Channels

- Stable uses `v<version>` from the root manifest, becomes GitHub’s latest
  release and promotes the tested container versions to `latest`.
- Nightly uses `v<version>-nightly.<UTC YYYYMMDDHHmm>.<run number>`. It
  has a separate desktop profile, a purple icon and a **LumenSight Nightly** window
  title. It leaves the stable feed and GitHub’s latest release alone.
  The container alias is `nightly`.
- The daily workflow runs at 08:17 UTC and skips a commit already published
  as the last nightly. Set the repository variable `PAUSE_NIGHTLY` to `true`
  to pause scheduled builds. Manual nightlies can rebuild the same commit.

Both channels publish eight Studio installers, six portable archives,
eight standalone editor installers, the local editor feed manifest and
`LumenSight-<version>-guide.html`. The single HTML file opens offline.
Export your progress before switching guide copies.

Studio channels on the same computer share the release choice, local
download permission and nonsecret preferences. Sessions,
service credentials, editor recovery copies and window positions are separate.
Use a test account and property in Shadow for prereleases. Separate profiles
do not isolate a shared server or physical hardware. The default local ports
also conflict if two private stacks run together. Keep production controllers
on their verified version.

## Verify installers without publishing

On a disposable branch, run **Actions → Build production installers** with
signing off. This builds Stable and two test Nightlies. Follow one shortcut
from Stable to Nightly, through a damaged upgrade and a working upgrade,
then back to Stable. Verify the running version and retained preferences
before removal and check that the shortcut is gone afterward. Ubuntu runs
the graphical Studio checks. The Fedora container checks the installed
runtime, linked libraries and native editor. On macOS, both installers use one
required Runtime component and target their named bundle in `/Applications`.
System packages leave portable copies in place. The check expands each
package and rejects bundle relocation rules.
The unsigned check installs a legacy editor fixture,
then verifies the new receipt, removal of the original launchers and retention
of files owned by the previous package. It also compares the installed Keychain
helper with the tested binary and exercises the login keychain with disposable
data while keeping the application profile isolated.
Each installed Studio bundle must pass a separate Keychain round trip.
Windows jobs expose the WiX 3 compiler and linker to CPack after installation.
Both Windows architectures install Studio under 64-bit Program Files.
The **Installed Windows apps** jobs download the exact packages from the same
run onto clean machines. They install the standalone editor, test Studio,
then verify that removing Studio leaves the editor usable before removing
it too. Both jobs must pass before the update feed or release can publish.
Each install, channel change, damaged upgrade and removal has its own
Actions step. All steps share the same test preferences. If a hosted runner
loses contact, check the last completed step and rerun the affected job.
The new machine starts at the first step with the same packages. The test
Nightlies expire after one day.
The Windows job in **Light Engine CI** also exercises changes of the standalone
editor’s bundled Node runtime. Keep installation tests off operator machines.

Also exercise **Update and Restart** from a packaged Studio window with
two disposable, verified builds. Choose **Later**, reopen, cancel the
restart once and then confirm. Verify the startup result, the running
version at the original shortcut, retained settings and drafts, and
removal of the matching download. Repeat with a build that fails its
startup check. The previous app should reopen with a recovery message
and the verified download should remain available. Launching just the
Node helper misses the environment that Electron supplies.

In a separate test, close Studio during recovery package preparation
before confirming the restart. Check that the original version opens,
the postponed download still verifies and this attempt’s temporary
directory is gone. Leave any other recovery directories intact.

The **Mobile Capture CI** workflow builds the unsigned iOS app, installs a simulator
build on a temporary iPhone, compares the installed launcher icon with the
built icon and checks removal. Inspect the `installed-ios-launcher` artifact.
This does not verify device signing or store delivery.

## Publish from the default branch

Studio and both phone apps use the same mark. After changing the vector
source, run `bash scripts/render-icons.sh` with `rsvg-convert` installed and
check the generated desktop PNGs, Android foreground and opaque iOS icon.
Regular builds use the checked-in files.

Local activation and CI read the toolchain revision from `vcpkg.json`.
When updating it, verify the Windows bootstrap checksums against the new
tool metadata. CI caches native dependencies after CMake configures
successfully. Linux cache keys include the C and C++ compiler binaries,
CMake and the hosted image version when available. A previous image can
supply packages for the same tools. vcpkg checks compatibility before reuse.
Each platform still builds and tests its application and
checks the extracted package on every release. Native packages and desktop
archives include the static operator guide, its local dependencies and notices.
The hosting worker in `guide-site/dist/server/` is only for web deployment.
Both package smoke tests [verify the offline guide](../scripts/ci/check-installed-guide.sh).
Windows and macOS run the
service tests with their native credential providers in both branch CI
and release packaging. The root suite limits each test to one minute,
and the platform service step fails after eight minutes if a process hangs.
Archive checks and installed Studio checks on macOS and Linux have a
twelve-minute limit. Each **Installed Windows apps** job has fifteen
minutes total, with four minutes per Studio step and five per editor
step. The Windows archive check briefly retries removal after Studio
exits. A file that stays locked still fails the check.

1. Match the version and package manager in all six manifests. Update the
   corresponding heading in [the changelog](../CHANGELOG.md), retain the
   frozen lockfiles and review the [upgrade path](deployment.md#coordinator-upgrades).
   Put upgrade instructions near the top of the release notes. Studio saves
   up to 8,000 characters of displayed notes when someone chooses **Later**.
   The [update test](../cli/tests/studio-updates.test.ts) reopens the current
   notes offline and checks that the full text survived.
2. Run `bash scripts/verify.sh` and `pnpm run test:e2e:rollout` from the root.
   Review the staged diff, commit and push. Confirm branch checks complete.
3. Select **Actions → Release LumenSight → Run workflow** on the current
   default branch. Choose **stable** or **nightly**. The repository must
   allow the workflow token to publish releases and GHCR packages.
   Do not create a tag in advance. A running publication holds the channel
   lock. Keep the default branch at that commit through publication.
4. Verify the published tag, `build.json`, checksums and release channel.
   Exercise the installed app, upgrade and removal in disposable environments.
   Check the portable copies separately. The containers
   `ghcr.io/alexissliwak/lumensight-{server,edge,worker}` use the same tag.
   Private packages require GHCR access. Pin deployments to the release tag.

[Release LumenSight](../.github/workflows/release.yml) calls native and
service CI, mobile builds, model and image tests and the installer matrix.
The native Linux x64 image check starts an isolated 5 fps H.264 stream and
requires the packaged controller to decode a frame within three seconds.
It also checks that a higher sampling limit never repeats a video frame.
To repeat it with a local controller image, run
`bash scripts/ci/smoke-rtsp.sh IMAGE`. Docker needs the pinned MediaMTX
image. The test publishes no ports and uses no physical camera.
If the controller image check fails, **List required package updates** shows
the package and target version when the report supplies a fix. Check the
original step for build or service errors. Both architectures must pass.
The pinned model check reads the project-owned reference images in the
checkout. Docker excludes the two source image files from its build context.
The publisher runs [the mobile packaging script](../scripts/ci/package-mobile-source.sh)
against the reviewed commit, includes the shared TypeScript contracts and
the iOS launcher check, and stamps the phone manifest with the exact tag
version. The source archive gets the same digest checks as the desktop
packages.

For a direct Android release, configure the repository variable
`LUMEN_ANDROID_CERT_SHA256` with the lowercase SHA-256 digest of the public
signing certificate, without separators. Set the four Actions secrets
`LUMEN_ANDROID_KEYSTORE_BASE64`, `LUMEN_ANDROID_KEYSTORE_PASSWORD`,
`LUMEN_ANDROID_KEY_ALIAS` and `LUMEN_ANDROID_KEY_PASSWORD` through your
secret manager. With the variable unset, publication omits the APK. A
configured signer must match the built package or the release fails.
The workflow stamps the channel version and a version code of 10 plus the
publication run number. Keep that number increasing across both channels.
The temporary CI test key and its APK never ship.

Leave `mobile_stores` empty until a matching store build is available.
For manual publication, the optional JSON object needs the exact `version`
and one or both of `android` and `ios`. Use the Google Play listing and App
Store for Stable, or the Play testing link and TestFlight for Nightly.
A Nightly store build supplies the complete Nightly version for that run.
See [phone updates](mobile.md#settings-and-updates) for the accepted tracks.

Update the bundled highlights and saved-data family identifiers in
[`shared/releases.ts`](../shared/releases.ts) when preparing a release.
Increment the relevant family before an incompatible change to layouts,
recovery, settings or the phone journal. Published notes and `build.json`
must agree on the formats. Local editor feeds include `desktopFormat` and
`notes` on each release. Older feeds need regeneration before a newer
installer can be offered.

The workflow checks the current default branch before publishing versioned
containers. It reserves a new Git tag, uploads a draft and checks every asset
against the returned SHA-256 digest before publishing. Container aliases
advance only after publication.

A failure before publication may leave versioned images, a tag or a draft.
Inspect the workflow logs, tag target and uploaded digests before recovery.
Never overwrite a published tag. Use a new version for changed source.
If only promotion failed, confirm the release assets and container digests,
then rerun the failed promotion job. Do not change a property’s active
controller until you have verified its upgrade and rollback paths.
