#!/usr/bin/env bash
# Exercise the Linux publisher with a disposable CLI double. No GitHub credentials,
# Git remotes, package registries or repository metadata are needed.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
root=$PWD
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
cd "$temp"
mkdir -p scripts/ci bin downloads/{desktop,guide,standalone}
cp "$root"/scripts/{release,publish-local-feed}.mjs scripts/
cp "$root"/scripts/ci/{plan-release,check-release-target,publish-release,package-mobile-source,test-ios-launcher}.sh scripts/ci/
for dir in . desktop edge mobile guide-site cloud-worker; do
  mkdir -p "$dir"
  echo '{"type":"module","version":"1.0.0","packageManager":"pnpm@11.5.1"}' > "$dir/package.json"
done
mkdir -p mobile/src shared docs
for file in mobile/src/App.tsx mobile/pnpm-lock.yaml shared/{account,activation,camera-health,contracts,light-overrides,light-selection,live-status,occupancy,preferences,releases,wire}.ts docs/mobile.md; do
  echo 'fixture' > "$file"
done
cp "$root/shared/releases.ts" shared/releases.ts
printf '## 1.0.0\n\n- Test release\n' > CHANGELOG.md
cat > bin/git <<'GIT'
#!/usr/bin/env bash
if [[ "$*" == "archive --format=tar $GITHUB_SHA -- mobile shared docs/mobile.md scripts/ci/test-ios-launcher.sh" ]]; then
  exec tar -cf - mobile shared docs/mobile.md scripts/ci/test-ios-launcher.sh
fi
[[ "$*" == "rev-parse HEAD" ]] || exit 1
echo "$GITHUB_SHA"
GIT
cat > bin/gh <<'GH'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  api*'/commits/main '*) if [[ -f uploaded.json ]]; then echo "${AFTER_UPLOAD:-$GITHUB_SHA}"; else echo "${TIP:-$GITHUB_SHA}"; fi ;;
  api*'/commits/'*) echo "${TIP:-$GITHUB_SHA}" ;;
  api*'/git/matching-refs/'*) echo "${EXISTING_TAG:-}" ;;
  api*'/releases?'*'and .draft)'*)
    node --input-type=module <<'JS'
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
const assets = [];
for (const name of await readdir('publish')) {
  const hash = createHash('sha256').update(await readFile('publish/'+name)).digest('hex');
  assets.push({name,state:'uploaded',digest:'sha256:'+(process.env.BAD_UPLOAD ? '' : hash)});
}
console.log(JSON.stringify({draft:true,target_commitish:process.env.GITHUB_SHA,assets}));
JS
    ;;
  api*'/releases?'*) echo "${EXISTING_RELEASE:-}" ;;
  'api --method POST '*'/git/refs '*) [[ "$*" == *"ref=refs/tags/$RELEASE_TAG -f sha=$GITHUB_SHA"* ]] ;;
  'release create '*) [[ "$*" == *'--verify-tag'*'--draft'*'publish/SHA256SUMS'* ]] ;;
  'release edit '*) echo "$*" > published ;;
  'release view '*) echo 'verified' ;;
  *) echo 'Unexpected release operation' >&2; exit 1 ;;
esac
GH
chmod +x bin/gh bin/git
export PATH="$temp/bin:$PATH" GITHUB_REPOSITORY=fixture/lumensight DEFAULT_BRANCH=main
export GITHUB_SHA=0000000000000000000000000000000000000001 GITHUB_REF=refs/heads/main
export GITHUB_OUTPUT="$temp/output" GITHUB_STEP_SUMMARY="$temp/summary" GITHUB_RUN_NUMBER=37
export GITHUB_EVENT_NAME=workflow_dispatch CHANNEL=stable
unset GH_TOKEN GITHUB_TOKEN MOBILE_STORES LUMEN_RELEASE_VERSION TIP EXISTING_TAG EXISTING_RELEASE BAD_UPLOAD AFTER_UPLOAD LUMEN_ANDROID_CERT_SHA256
plan() { bash scripts/ci/plan-release.sh > plan.log 2>&1; }
plan
grep -Fxq tag=v1.0.0 output
if MOBILE_STORES='{"version":"1.0.0","ios":"https://example.org"}' plan || TIP=different plan || EXISTING_TAG=refs/tags/v1.0.0 plan || EXISTING_RELEASE=v1.0.0 plan ||
    GITHUB_REF=refs/heads/other plan || CHANNEL=custom plan; then
  echo 'Release guard accepted a stale or invalid target.' >&2
  exit 1
fi
export CHANNEL=nightly
GITHUB_EVENT_NAME=schedule EXISTING_RELEASE=v1.0.0-nightly.202601010000.36 plan
grep -Fxq build=false output
: > output
plan
grep -Eq '^tag=v1\.0\.0-nightly\.[0-9]{12}\.37$' output
export RELEASE_CHANNEL=$CHANNEL RELEASE_TAG
RELEASE_TAG=$(sed -n 's/^tag=//p' output)
export MOBILE_STORES
MOBILE_STORES=$(printf '{"version":"%s","ios":"https://testflight.apple.com/join/Abcd1234"}' "${RELEASE_TAG#v}")
: > output
plan
grep -Fxq "tag=$RELEASE_TAG" output
printf '<meta name="guide-version" content="%s"><script type="importmap"></script><button data-settings>Preferences</button>' \
  "${RELEASE_TAG#v}" > downloads/guide/standalone.html
for arch in arm64 x64; do
  for system in linux darwin win32; do
    case "$system" in
      linux) extensions=(tar.gz deb rpm) ;;
      win32) extensions=(zip msi) ;;
      darwin) extensions=(zip pkg) ;;
    esac
    for suffix in "${extensions[@]}"; do
      if [[ $suffix != tar.gz && $suffix != zip ]]; then
        echo editor > "downloads/standalone/LumenSight-${RELEASE_TAG#v}-$system-$arch.$suffix"
      fi
      printf '%s\n' "$system-$arch" > "downloads/desktop/LumenSight-Desktop-${RELEASE_TAG#v}-$system-$arch.$suffix"
    done
  done
done
LUMEN_RELEASE_VERSION="${RELEASE_TAG#v}" node scripts/publish-local-feed.mjs \
  --input downloads/standalone --feed downloads/feed --require-complete
if BAD_UPLOAD=1 bash scripts/ci/publish-release.sh > rejected.log 2>&1 || [[ -f published ]]; then
  echo 'Incomplete draft passed the release gate.' >&2
  exit 1
fi
grep -q 'Uploaded file did not verify' rejected.log
mv publish corrupt
mv uploaded.json corrupt.json
if AFTER_UPLOAD=different bash scripts/ci/publish-release.sh > moved.log 2>&1 || [[ -f published ]]; then
  echo 'Publication continued after the branch changed during an upload.' >&2
  exit 1
fi
grep -q 'default branch changed during upload' moved.log
mv publish rejected
mv uploaded.json rejected.json
bash scripts/ci/publish-release.sh
grep -Fq -- '--draft=false --prerelease --latest=false' published
grep -Fxq verified summary
phone="publish/LumenSight-Mobile-${RELEASE_TAG#v}-source.tar.gz"
tar -xOf "$phone" mobile/package.json | grep -Fq "${RELEASE_TAG#v}"
tar -xOf "$phone" scripts/ci/test-ios-launcher.sh | cmp - "$root/scripts/ci/test-ios-launcher.sh"
for contract in light-overrides light-selection releases; do
  tar -xOf "$phone" "shared/$contract.ts" | cmp - "shared/$contract.ts"
done
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {releaseFrom, dataFormats} from './shared/releases.ts';
const body = await readFile('release-notes.md','utf8');
const release = releaseFrom({body,assets:[],draft:false,prerelease:true,
  tag_name:process.env.RELEASE_TAG,target_commitish:process.env.GITHUB_SHA},'nightly');
assert.deepEqual(release.formats,dataFormats);
assert.equal(release.notes,'- Test release');
const links = [...body.matchAll(/\]\(https:\/\/github\.com\/fixture\/lumensight\/releases\/download\/([^/)]+)\/([^/)]+)\)/gu)];
assert.deepEqual(release.stores,{ios:'https://testflight.apple.com/join/Abcd1234'});
assert.ok(body.includes('<!-- lumensight-guide-data 1 -->'));
assert.ok(body.includes('[TestFlight](' + release.stores.ios + ')'));
assert.equal(links.length,17);
assert.ok(links.every(([,tag])=>tag === release.tag));
assert.deepEqual(links.map(([, ,file]) => file).sort(),
  (await readdir('publish')).filter(name=>/\.(msi|pkg|deb|rpm|html)$/u.test(name)).sort());
assert.ok(links.some(([, ,file]) => file === 'LumenSight-'+release.version+'-guide.html'));
JS
grep -Fq "  ${phone#publish/}" publish/SHA256SUMS
# The APK path is available only with an explicit publisher certificate.
mv publish without-apk
mv uploaded.json without-apk.json
mkdir downloads/android
export LUMEN_ANDROID_CERT_SHA256
LUMEN_ANDROID_CERT_SHA256=$(printf '%064d' 1)
apk="LumenSight-Mobile-${RELEASE_TAG#v}-android.apk"
echo test > "downloads/android/$apk"
bash scripts/ci/publish-release.sh
grep -Fq "/$RELEASE_TAG/$apk)" release-notes.md
grep -Fxq "<!-- lumensight-android code=47 signer=$LUMEN_ANDROID_CERT_SHA256 -->" release-notes.md
grep -Fq "  $apk" publish/SHA256SUMS

# Refuse to label the tested Electron payload as another architecture or OS.
mkdir -p packaging 'outputs/desktop/LumenSight Nightly/resources/app'
cp -r "$root/packaging/studio" "$root/packaging/macos" "$root/packaging/WindowsUpgrade.cmake" packaging/
export LUMEN_RELEASE_TAG=$RELEASE_TAG
stage() {
  printf '{"productName":"LumenSight Nightly","version":"%s","arch":"%s","platform":"%s"}\n' \
    "${RELEASE_TAG#v}" "${2:-x64}" "$1" > 'outputs/desktop/LumenSight Nightly/resources/app/package.json'
}
stage linux
cmake -S packaging/studio -B match -DLUMEN_ARCH=x64 > configure.log
# A channel change must replace the same product behind the original shortcut.
grep -Fxq 'set(CPACK_DEBIAN_PACKAGE_NAME "lumensight-studio")' match/CPackConfig.cmake
grep -Fxq 'set(CPACK_RPM_PACKAGE_NAME "lumensight-studio")' match/CPackConfig.cmake
grep -Fxq 'Exec=/opt/lumensight-studio/LumenSight' match/lumensight-studio.desktop
if cmake -S packaging/studio -B wrong-arch -DLUMEN_ARCH=arm64 > rejected-arch.log 2>&1; then
  echo 'Studio accepted an installer for the wrong CPU.' >&2
  exit 1
fi
stage win32
if cmake -S packaging/studio -B wrong-os -DLUMEN_ARCH=x64 > rejected-os.log 2>&1; then
  echo 'Studio accepted an installer for the wrong OS.' >&2
  exit 1
fi
grep -q 'Staged studio' rejected-arch.log
grep -q 'Staged studio' rejected-os.log
# Both supported Windows architectures must install under 64-bit Program Files.
for arch in x64 arm64; do
  stage win32 "$arch"
  cmake -S packaging/studio -B "win-$arch" -DLUMEN_ARCH="$arch" -DCMAKE_SYSTEM_NAME=Windows \
    > "configure-win-$arch.log"
  config="win-$arch/CPackConfig.cmake"
  grep -Fxq 'set(CPACK_WIX_ROOT_FOLDER_ID "ProgramFiles64Folder")' "$config"
  grep -Fxq 'set(CPACK_WIX_PROPERTY_MSIRESTARTMANAGERCONTROL "DisableShutdown")' "$config"
  grep -Fxq "set(CPACK_PACKAGE_INSTALL_DIRECTORY \"LumenSight/LumenSight Studio $arch\")" "$config"
  guid=F5EAB8C0-E5D8-4A95-8B10-BFCCB4FCA85E
  if [[ $arch == arm64 ]]; then guid=D60432AF-C45F-431B-B670-3D4B088F9402; fi
  grep -Fxq "set(CPACK_WIX_UPGRADE_GUID \"$guid\")" "$config"
  grep -Fq 'AllowDowngrades="yes"' "win-$arch/packaging/wix.template.in"
done
# Productbuild needs a named component to reference in the distribution.
stage darwin
bundle='LumenSight Nightly.app/Contents/Resources/app'
mkdir -p "outputs/desktop/$bundle"
cp 'outputs/desktop/LumenSight Nightly/resources/app/package.json' "outputs/desktop/$bundle/"
cmake -S packaging/studio -B mac -DLUMEN_ARCH=x64 -DCMAKE_SYSTEM_NAME=Darwin \
  -DCMAKE_SYSTEM_PROCESSOR=x86_64 -DCMAKE_OSX_SYSROOT=/ > configure-mac.log
cmake --install mac --component Runtime --prefix "$temp/staged" > install-mac.log
cmp "outputs/desktop/$bundle/package.json" "staged/Applications/LumenSight.app/Contents/Resources/app/package.json"
grep -Fxq 'set(CPACK_PRODUCTBUILD_IDENTIFIER "io.lumensight.studio")' mac/CPackConfig.cmake
grep -Fxq 'set(CPACK_COMPONENTS_ALL "Runtime")' mac/CPackConfig.cmake
grep -Fxq "set(CPACK_COMPONENT_RUNTIME_PLIST \"$temp/mac/Runtime.plist\")" mac/CPackConfig.cmake
grep -Fq '<string>Applications/LumenSight.app</string>' mac/Runtime.plist
grep -Fq '<key>BundleIsRelocatable</key><false/>' mac/Runtime.plist
grep -Fq '<key>BundleIsVersionChecked</key><false/>' mac/Runtime.plist
# Upgrades retire only known launchers. Keep other tools and user files intact.
volume="$temp/legacy"
bash "$root/scripts/ci/stage-legacy-macos.sh" "$volume"
app="$volume/Applications/LumenSight Editor.app/Contents"
cli="$volume/usr/local/bin/lumen"
launcher="$app/MacOS/LumenSight Editor"
mkdir -p "$app/Resources/app/dist/cli"
touch "$app/Resources/app/dist/cli/desktop-service.js" "$app/MacOS/lumen_editor_native"
chmod +x "$app/MacOS/lumen_editor_native"
cp "$cli" "$volume/original"
upgrade="$root/packaging/macos/finish-upgrade.sh"
mv "$app/MacOS/lumen_editor_native" "$volume/incomplete"
if sh "$upgrade" package / "$volume" 2> "$volume/diagnostic"; then exit 1; fi
grep -q 'Keeping the previous launchers' "$volume/diagnostic"
[[ -x $cli && -x $launcher ]]
mv "$volume/incomplete" "$app/MacOS/lumen_editor_native"
sh "$upgrade" package / "$volume"
[[ ! -e $cli && ! -e $launcher ]]
ln -s "$volume/original" "$cli"
printf 'custom launcher\n' > "$launcher"
sh "$upgrade" package / "$volume"
[[ -L $cli && $(cat "$launcher") == 'custom launcher' ]]
[[ $(cat "$volume/Library/Application Support/LumenSight/Lumen/fixture") == 'previous package' ]]
echo 'Release guard, draft verification, channels, Android delivery and installer targets passed.'
