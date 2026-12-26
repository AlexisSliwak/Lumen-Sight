#!/usr/bin/env bash
# Run after the unsigned device build. Only the simulator created here is changed.
set -euo pipefail
cd -- "$(dirname -- "$0")/../../mobile"

check_launcher() {
  local bundle=$1 plist primary icon
  plist="$bundle/Info.plist"
  primary=CFBundleIcons.CFBundlePrimaryIcon
  [[ $(plutil -extract CFBundleIdentifier raw "$plist") == dev.lumensight.mobile ]]
  [[ $(plutil -extract CFBundleDisplayName raw "$plist") == LumenSight ]]
  [[ $(plutil -extract "$primary.CFBundleIconName" raw "$plist") == AppIcon ]]
  icon=$(plutil -extract "$primary.CFBundleIconFiles.0" raw "$plist")
  [[ $icon == AppIcon60x60 && -s "$bundle/$icon@2x.png" ]]
  [[ -s "$bundle/Assets.car" ]]
  sips -g pixelWidth -g pixelHeight "$bundle/$icon@2x.png" | awk '
    /pixelWidth:/ { width = $2 }
    /pixelHeight:/ { height = $2 }
    END { exit !(width == 120 && height == 120) }'
}

check_launcher ios/build/Build/Products/Debug-iphoneos/Runner.app

# Reuse a compatible phone/runtime pair, never a runner's existing device.
pair=$(xcrun simctl list devices available --json | node -e '
  const {devices} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const runtimes = Object.keys(devices).filter(id => id.includes(".iOS-"))
    .sort((a, b) => b.localeCompare(a, "en", {numeric: true}));
  for (const runtime of runtimes) {
    const phone = devices[runtime].find(d => d.deviceTypeIdentifier?.includes(".iPhone-"));
    if (phone) {
      console.log(phone.deviceTypeIdentifier, runtime);
      process.exit(0);
    }
  }
  throw Error("Install an iOS Simulator runtime with an available iPhone.");
')
read -r model runtime <<< "$pair"
device=$(xcrun simctl create LumenSight-Launcher "$model" "$runtime")
trap 'xcrun simctl delete "$device"' EXIT
# Give CocoaPods a fresh set of framework intermediates for the simulator SDK.
derived=ios/build/launcher-simulator
xcodebuild -workspace ios/Runner.xcworkspace -scheme Runner \
  -configuration Debug -destination "platform=iOS Simulator,id=$device" \
  -derivedDataPath "$derived" ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build
bundle="$derived/Build/Products/Debug-iphonesimulator/Runner.app"
xcrun simctl bootstatus "$device" -b
xcrun simctl install "$device" "$bundle"
installed=$(xcrun simctl get_app_container "$device" dev.lumensight.mobile app)
check_launcher "$installed"
cmp "$bundle/AppIcon60x60@2x.png" "$installed/AppIcon60x60@2x.png"
sips -s format png "$installed/AppIcon60x60@2x.png" --out ios/build/installed-icon.png
# Probe the actual Swift bridge on this simulator, outside the production bundle.
probe="$PWD/$derived/CheckSealedDigest"
minimum=$(plutil -extract MinimumOSVersion raw "$bundle/Info.plist")
xcrun --sdk iphonesimulator swiftc -target "$(uname -m)-apple-ios$minimum-simulator" \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  ios/Runner/{BoundedHTTPRequest,CaptureBridge,LumenPlatform}.swift ios/Tests/main.swift -o "$probe"
data=$(xcrun simctl get_app_container "$device" dev.lumensight.mobile data)
SIMCTL_CHILD_CFFIXED_USER_HOME="$data" SIMCTL_CHILD_HOME="$data" xcrun simctl spawn "$device" "$probe"
xcrun simctl uninstall "$device" dev.lumensight.mobile
if xcrun simctl get_app_container "$device" dev.lumensight.mobile app 2>/dev/null; then
  echo "The simulator still reports an installed LumenSight app." >&2
  exit 1
fi
