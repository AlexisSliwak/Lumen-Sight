# Release operations

## Install and verify

Choose a [GitHub release](https://github.com/AlexisSliwak/Lumen-Sight/releases).
Use the stable version for a property. Nightlies are prereleases for testing.
Download the `LumenSight-Desktop` archive for your OS and CPU, `build.json`
and `SHA256SUMS` from the same release. Linux uses `tar.gz`. Windows and
macOS use ZIP. The platform names are `linux`, `win32` and `darwin`.
Architectures are `x64` and `arm64`.

For example, in a fresh Linux x64 download directory run

```bash
archive=LumenSight-Desktop-0.9.0-linux-x64.tar.gz
test -s "$archive" && test -s build.json &&
  grep -F "  $archive" SHA256SUMS &&
  sha256sum --check --strict --ignore-missing SHA256SUMS
```

Look for `OK` for **both** files. Compare the full commit in `build.json`
with the release tag in GitHub. Stop on missing files or a mismatch.
Hashes detect corruption. They cannot authenticate the publisher if an
attacker can replace the files and hashes together. The release workflow
produces unsigned or ad hoc signed builds. It does not provide Developer ID,
notarization or Windows publisher certification. Keep OS security controls
enabled. Use a trusted source build where local policy requires it.

Extract the entire archive to a fresh directory. Launch `LumenSight`,
`LumenSight.exe` or the app bundle. On Linux use a desktop session supporting
the Chromium sandbox, GTK 3, NSS and an unlocked Secret Service keyring
with `secret-tool`. If startup fails, check those prerequisites in
[Running locally](running-locally.md). Keep a verified prior archive for
rollback. Close the current instance before replacing it.

Stable releases also include separate native editor installers for Windows
(MSI), macOS (PKG) and Linux (DEB and RPM). The stable `manifest.json`
describes the local editor installer feed. Its relative paths require the
`artifacts/<version>/` layout. It is unsigned.

## Update from the app

On first launch, Studio and the phone ask **Check for updates automatically?**
Choose **Enable checks** to check public GitHub releases now, on later
launches and once a day while open. The phone pauses in the background and
catches up when you return. **No thanks** keeps checks manual. Both choices
are saved. Profiles with existing preferences keep their current choice.

An available release appears above the workspace or phone screen, even when
signed out. **View update** opens the release details. Dismiss the notice to
hide that version until the next launch. A different version can still appear
during this session. Nothing downloads or installs automatically.

1. To change channels or check manually, open **Application** in Studio or
   **Settings** on the phone. Check the running version and channel.
   Choose **Stable** for normal use or **Nightly** for testing. The selection
   is saved. **Switch pending** means you still have the original build open.
2. Choose **Check for updates**. Stable reads GitHub’s latest release.
   Nightly looks for a published prerelease with the Nightly version format.
   A channel switch can take you back to an older Stable version. Keep a
   compatible backup before switching.
3. In Studio, confirm **Install** and choose a folder with sufficient free
   space. The app checks the release tag, commit, OS, CPU, file sizes and
   GitHub digests against `build.json` and `SHA256SUMS`. It unpacks a separate
   copy and reveals it. Close the old build and start the new one. You can
   cancel a download without replacing your current copy.
4. For a private repository, sign in to GitHub in a browser and download
   the three files above. **Verify a local release** checks a folder offline.
   Compare the displayed commit independently and extract the archive yourself.
   A folder chosen from disk is never run or extracted by this check.

On phones, **Download phone source** opens the matching
`LumenSight-Mobile-<version>-source.tar.gz` archive. Verify the SHA-256
before following [the mobile build instructions](mobile.md). The repository
does not distribute app-store builds or a production-signed APK. The Android
test signer is temporary. Its key and test APK stay out of releases.

Change automatic checks and update alerts independently in **Application**
or phone **Settings**. Muting **Software updates** or **New versions** leaves
checks and their results available. Checks use the public GitHub API without
your account credentials. They cannot discover private releases. For a
private repository, open **Releases** in Studio or **GitHub Releases** on the
phone and sign in through your browser. Retry later after rate limits or
network problems. No update restarts a service or deploys a controller image.

## Channels

- Stable uses `v<version>` from the root manifest, becomes GitHub’s latest
  release and promotes the tested container versions to `latest`.
- Nightly uses `v<version>-nightly.<UTC YYYYMMDDHHmm>.<run number>`. It
  has a separate desktop profile, a purple icon and a **LumenSight Nightly** window
  title. It leaves the stable feed and GitHub’s latest release alone.
  The container alias is `nightly`. Nightlies build and validate the complete
  eight-installer feed and retain the individual installers for seven days.
  Stable releases and standalone installer builds also upload the assembled feed.
- The daily workflow runs at 08:17 UTC and skips a commit already published
  as the last nightly. Set the repository variable `PAUSE_NIGHTLY` to `true`
  to pause scheduled builds. Manual nightlies can rebuild the same commit.

Desktop builds share the release choice and nonsecret preferences. Sessions,
service credentials, editor recovery copies and window positions are separate.
Use a test account and property in Shadow for prereleases. Separate profiles
do not isolate a shared server or physical hardware. The default local ports
also conflict if two private stacks run together. Keep production controllers
on their verified version.

## Publish from the default branch

The studio ships with rendered channel icons. After changing the vector mark,
run `bash scripts/render-icons.sh` with `rsvg-convert` installed and commit
both generated PNGs. Regular builds use the checked-in files.

Local activation and CI read the toolchain revision from `vcpkg.json`.
When updating it, verify the Windows bootstrap checksums against the new
tool metadata. CI caches native dependencies after CMake configures
successfully. Each platform still builds and tests its application and
checks the extracted package on every release. Native packages and desktop
archives include the static operator guide, its local dependencies and notices.
The hosting worker in `guide-site/dist/server/` is only for web deployment.
Both package smoke tests [verify the offline guide](../scripts/ci/check-installed-guide.sh).
Windows and macOS run the
service tests with their native credential providers in both branch CI
and release packaging. The root suite limits each test to one minute,
and the platform service step fails after eight minutes if a process hangs.

1. Match the version and package manager in all six manifests. Update the
   corresponding heading in [the changelog](../CHANGELOG.md), retain the
   frozen lockfiles and review the [upgrade path](deployment.md#coordinator-upgrades).
2. Run `bash scripts/verify.sh` and `pnpm run test:e2e:rollout` from the root.
   Review the staged diff, commit and push. Confirm branch checks complete.
3. Select **Actions → Release LumenSight → Run workflow** on the current
   default branch. Choose **stable** or **nightly**. The repository must
   allow the workflow token to publish releases and GHCR packages.
   Do not create a tag in advance. A running publication holds the channel
   lock. Keep the default branch at that commit through publication.
4. Verify the published tag, `build.json`, checksums and release channel.
   Smoke-test extracted archives before deployment. The containers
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
The pinned model check reads the project-owned reference images in the
checkout. Docker excludes the two source image files from its build context.
The publisher runs [the mobile packaging script](../scripts/ci/package-mobile-source.sh)
against the reviewed commit, includes the shared TypeScript contracts and
stamps the phone manifest with the exact tag version. The source archive
participates in the same digest validation as the desktop packages.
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
