#!/usr/bin/env bash
#
# Build AdiDNS.app (a menu-bar app bundling the adi-dns resolver) and package a
# DMG. No Xcode project — the .app is assembled by hand and the Swift sources are
# compiled with swiftc, so the whole thing is one scriptable step.
#
# Output:  build/AdiDNS.app  and  build/AdiDNS.dmg
#
# Requirements: Xcode command-line toolchain (swiftc), cargo, codesign, hdiutil.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

# Which install this bundle will be. `release` is the real one; `dev` builds "ADI Dev.app",
# serving .adi-dev from its own store, ports and launchd namespace, so it can be installed and
# run beside the real one instead of over it. Any other id works too — see `adi-mono flavor`.
#
# The identity itself is NOT defined here. build.sh asks the CLI it just built (below), so the
# presets have one definition, in Rust, rather than a second copy in a build script that
# nothing keeps in step with it.
FLAVOR="${FLAVOR:-release}"
if [ "${1:-}" = "--flavor" ]; then
    FLAVOR="${2:?--flavor needs an id}"
    shift 2
fi

DEPLOY_TARGET="13.0"
BUILD="$SCRIPT_DIR/build"
ICNS="$SCRIPT_DIR/ADI.icns"

# Build a universal (arm64 + x86_64) app so it runs on both Apple Silicon and
# Intel Macs. A single-arch build fails to launch on the other arch with
# "bad CPU type in executable". Rust builds per-triple, Swift per-arch, then
# `lipo` fuses each Mach-O into one fat binary.
RUST_TARGETS=(aarch64-apple-darwin x86_64-apple-darwin)
SWIFT_ARCHES=(arm64 x86_64)

# Regenerate the app icon from icon-gen.swift (matches Sources/ADILogo.swift), then exit.
if [ "${1:-}" = "--regen-icon" ]; then
    echo "==> regenerating ADI.icns"
    TMP="$(mktemp -d)"
    trap 'rm -rf "$TMP"' EXIT
    # Compiled with Sources/Trefoil.swift, not run as a script: the geometry has one
    # definition now, and swiftc only permits top-level code in main.swift — hence @main.
    swiftc -parse-as-library -O \
        "$SCRIPT_DIR/Sources/Trefoil.swift" "$SCRIPT_DIR/icon-gen.swift" -o "$TMP/icon-gen"
    "$TMP/icon-gen" "$TMP/icon_1024.png"
    mkdir -p "$TMP/ADI.iconset"
    for s in 16 32 128 256 512; do
        sips -z "$s" "$s" "$TMP/icon_1024.png" --out "$TMP/ADI.iconset/icon_${s}x${s}.png" >/dev/null
        sips -z "$((s*2))" "$((s*2))" "$TMP/icon_1024.png" --out "$TMP/ADI.iconset/icon_${s}x${s}@2x.png" >/dev/null
    done
    iconutil -c icns "$TMP/ADI.iconset" -o "$ICNS"
    echo "    wrote $ICNS"
    exit 0
fi

# The git tag is the source of truth for the version (scripts/version.sh). Resolve it *before*
# cargo runs and export it: the binaries compile `ADI_VERSION` in as `BUILT_VERSION`, and the
# bundle's Info.plist is stamped with the same number below. The updater compares the installed
# Info.plist against the published manifest, so the two must never be derived separately.
VERSION="$("$ROOT/scripts/version.sh")"
export ADI_VERSION="$VERSION"

# adi-app embeds the webapp at compile time and happily embeds nothing — see the script.
"$ROOT/scripts/require-webapp-dist.sh"

# Keep the bundle honest about the macOS 13.0 it advertises.
#
# `numkong` — the C core under `usearch`, which the indexer uses for vector search — probes the
# *compiler* for each ISA, not the deployment target. Build on a machine with a recent Xcode and
# its SME probe passes, so the SME kernels compile in and their memset lowers to `__sme_memset`,
# a libSystem symbol that exists only on very recent macOS. Nothing catches it: `minos` is still
# stamped 13.0, the binary signs, notarizes and staples, and it runs fine on the build machine.
# It aborts at dyld time on an older Mac — and since every button in the app shells out to
# `adi-mono`, the failure surfaces as a control panel where clicking does nothing at all
# (`AppModel.perform` discards the CLI's output). Forcing the probes off costs a vector-search
# kernel on the newest Apple Silicon and buys back every Mac we claim to support.
for probe in SME SME2 SME2P1 SMEF64 SMEHALF SMEBF16 SMEBI32 SMELUT2 SMEFA64; do
    export "NK_TARGET_$probe=0"
done

echo "==> building adi-dns + adi-hive + adi-app + adi-channelsd + adi-mcpd + adi-mono (release, universal: ${RUST_TARGETS[*]}, v$VERSION)"
( cd "$ROOT" && MACOSX_DEPLOYMENT_TARGET="$DEPLOY_TARGET" cargo build \
    -p adi-dns -p adi-hive -p adi-app -p adi-channelsd -p adi-mcpd -p adi-cli --release \
    "${RUST_TARGETS[@]/#/--target=}" )
# Each --target=<triple> lands its output in target/<triple>/release/, so verify
# every binary exists for every arch before we lipo them together.
for name in adi-dns adi-hive adi-app adi-channelsd adi-mcpd adi-mono; do
    for t in "${RUST_TARGETS[@]}"; do
        [ -x "$ROOT/target/$t/release/$name" ] || { echo "error: $ROOT/target/$t/release/$name missing"; exit 1; }
    done
done

# The identity, straight from the binary that will enforce it at runtime. Read it from the
# host slice — the per-triple builds are identical here, and this runs before `lipo`.
HOST_TRIPLE="$([ "$(uname -m)" = "arm64" ] && echo aarch64-apple-darwin || echo x86_64-apple-darwin)"
# ADI_* variables override a flavour field by field, which is what lets a one-off build rename one.
# But a build started from inside a *running* install — an agent run, a hive service — inherits
# that install's whole identity, and when it is another flavour those values are not overrides,
# they are the other install: `--flavor dev` run from a release agent session assembled "ADI.app"
# serving .adi from ~/.adi, with only ADIFlavor saying dev. Drop them in that case.
flavor_env=()
if [ -n "${ADI_FLAVOR:-}" ] && [ "$ADI_FLAVOR" != "$FLAVOR" ]; then
    echo "    note: ignoring the ADI_* identity this shell inherited from the '$ADI_FLAVOR' install"
    for key in $(compgen -e); do
        case "$key" in
            ADI_VERSION) ;;
            ADI_*) flavor_env+=(-u "$key") ;;
        esac
    done
fi
eval "$(env ${flavor_env[@]+"${flavor_env[@]}"} "$ROOT/target/$HOST_TRIPLE/release/adi-mono" --flavor "$FLAVOR" flavor --env)"
APP_NAME="$ADI_APP_NAME"
APP="$BUILD/$APP_NAME.app"
echo "    flavor:  $ADI_FLAVOR ($APP_NAME, .$ADI_DOMAIN, ~/$ADI_DIR)"

echo "==> assembling $APP_NAME.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$SCRIPT_DIR/Info.plist" "$APP/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$VERSION" "$APP/Contents/Info.plist"
echo "    version: $VERSION"
# Info.plist ships the release identity; every flavour restamps it. ADIFlavor is the one the
# app reads back at runtime (Sources/Core.swift) to pin the CLI it launches — without it a dev
# bundle would drive the real install, because both ship the same adi-mono.
plutil -replace CFBundleName -string "$APP_NAME" "$APP/Contents/Info.plist"
plutil -replace CFBundleDisplayName -string "$APP_NAME" "$APP/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string "$ADI_BUNDLE_ID" "$APP/Contents/Info.plist"
plutil -replace CFBundleExecutable -string "$APP_NAME" "$APP/Contents/Info.plist"
plutil -replace ADIFlavor -string "$ADI_FLAVOR" "$APP/Contents/Info.plist"
plutil -replace ADIDomain -string "$ADI_DOMAIN" "$APP/Contents/Info.plist"
plutil -replace ADILabelPrefix -string "$ADI_LABEL_PREFIX" "$APP/Contents/Info.plist"
plutil -replace ADIDir -string "$ADI_DIR" "$APP/Contents/Info.plist"
# The panel window is a WKWebView on https://app.$ADI_DOMAIN, but its pages still link to plain
# http:// hosts in the zone, and App Transport Security blocks those unless the zone is excepted
# by name. The zone is the flavour's, so this is stamped
# here rather than written once in Info.plist: a dev build serving .adi-dev would otherwise ship
# an exception for .adi and show an empty window with a policy error in Console.
plutil -replace NSAppTransportSecurity -json "{
    \"NSAllowsLocalNetworking\": true,
    \"NSExceptionDomains\": {
        \"$ADI_DOMAIN\": {
            \"NSIncludesSubdomains\": true,
            \"NSExceptionAllowsInsecureHTTPLoads\": true
        }
    }
}" "$APP/Contents/Info.plist"
plutil -replace CFBundleURLTypes -json "[
    {
        \"CFBundleURLName\": \"$ADI_BUNDLE_ID.link\",
        \"CFBundleTypeRole\": \"Viewer\",
        \"CFBundleURLSchemes\": [\"$ADI_DOMAIN\"]
    }
]" "$APP/Contents/Info.plist"
# App icon (Info.plist references it via CFBundleIconFile = ADI). Regenerate with
# `build.sh --regen-icon`.
[ -f "$ICNS" ] && cp "$ICNS" "$APP/Contents/Resources/$APP_NAME.icns"
# The faces the window is set in (design/DESIGN.md §4): Geist and Geist Mono, variable TTFs,
# with their OFL beside them. Info.plist's ATSApplicationFontsPath points at this directory, so
# the app registers them at launch; missing, the views fall back to the system face.
cp -R "$SCRIPT_DIR/Resources/Fonts" "$APP/Contents/Resources/Fonts"
cp "$SCRIPT_DIR/Resources/background-activity-guide.png" "$APP/Contents/Resources/background-activity-guide.png"
if [ -d "$ROOT/apps/browser-extension" ] && command -v bun >/dev/null 2>&1; then
    echo "==> building ADI Capture overlay & Safari Web Extension resources"
    ( cd "$ROOT/apps/browser-extension" && ADI_VERSION="$VERSION" bun scripts/build.ts )
fi
[ -f "$SCRIPT_DIR/Resources/capture-overlay.js" ] && cp "$SCRIPT_DIR/Resources/capture-overlay.js" "$APP/Contents/Resources/capture-overlay.js"
plutil -replace CFBundleIconFile -string "$APP_NAME" "$APP/Contents/Info.plist"
# adi-mono resolves the service binaries as siblings, so they all live side by side
# in Resources (the user Hive supervises adi-channelsd). Fuse the
# per-arch builds into one universal Mach-O each.
for name in adi-dns adi-hive adi-app adi-channelsd adi-mcpd adi-mono; do
    srcs=(); for t in "${RUST_TARGETS[@]}"; do srcs+=("$ROOT/target/$t/release/$name"); done
    lipo -create "${srcs[@]}" -output "$APP/Contents/Resources/$name"
done

# The guard for the paragraph above: a probe that leaks back in is invisible in every other
# check, so look at the one thing that actually broke — an undefined symbol no older macOS
# exports. Cheap, and it fails the build rather than the friend's Mac.
for name in adi-dns adi-hive adi-app adi-channelsd adi-mcpd adi-mono; do
    if nm -arch arm64 -u "$APP/Contents/Resources/$name" 2>/dev/null | grep -q '_sme_'; then
        echo "error: $name references an SME libSystem symbol, which only very recent macOS has" >&2
        echo "       it would abort at launch on macOS $DEPLOY_TARGET (dyld: Symbol not found)" >&2
        echo "       the NK_TARGET_SME* exports above are meant to prevent exactly this" >&2
        exit 1
    fi
done

echo "==> compiling Swift (universal: ${SWIFT_ARCHES[*]}, macos$DEPLOY_TARGET)"
SWIFT_TMP="$(mktemp -d)"
trap 'rm -rf "$SWIFT_TMP"' EXIT
swift_slices=()
helper_slices=()
for a in "${SWIFT_ARCHES[@]}"; do
    swiftc -parse-as-library -O \
        -target "${a}-apple-macos${DEPLOY_TARGET}" \
        -o "$SWIFT_TMP/$APP_NAME-$a" \
        "$SCRIPT_DIR"/Sources/*.swift
    swift_slices+=("$SWIFT_TMP/$APP_NAME-$a")

    swiftc -parse-as-library -O \
        -target "${a}-apple-macos${DEPLOY_TARGET}" \
        -o "$SWIFT_TMP/adi-helper-$a" \
        "$SCRIPT_DIR/Sources/HelperProtocol.swift" \
        "$SCRIPT_DIR/Helper/HelperMain.swift"
    helper_slices+=("$SWIFT_TMP/adi-helper-$a")
done
lipo -create "${swift_slices[@]}" -output "$APP/Contents/MacOS/$APP_NAME"
lipo -create "${helper_slices[@]}" -output "$APP/Contents/MacOS/adi-helper"

mkdir -p "$APP/Contents/Library/LaunchDaemons"
HELPER_LABEL="${ADI_LABEL_PREFIX}.helper"
cat > "$APP/Contents/Library/LaunchDaemons/${HELPER_LABEL}.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${HELPER_LABEL}</string>
    <key>BundleProgram</key>
    <string>Contents/MacOS/adi-helper</string>
    <key>MachServices</key>
    <dict>
        <key>${HELPER_LABEL}</key>
        <true/>
    </dict>
</dict>
</plist>
EOF

mkdir -p "$APP/Contents/PlugIns"
if [ -f "$ROOT/apps/browser-extension/safari/build-appex.sh" ]; then
    echo "==> building Safari Web Extension (ADI Capture.appex)"
    DEPLOY_TARGET="$DEPLOY_TARGET" SIGN_ID="${SIGN_ID:-}" \
        bash "$ROOT/apps/browser-extension/safari/build-appex.sh" \
        "$APP/Contents/PlugIns/ADI Capture.appex" \
        "$ADI_BUNDLE_ID" \
        "$VERSION"
fi

# Sign nested Mach-O first, then the bundle. With SIGN_ID set (a "Developer ID
# Application" identity) we sign for distribution: hardened runtime + secure
# timestamp, which notarization requires. Without it, ad-hoc — fine for local use.
if [ -n "${SIGN_ID:-}" ]; then
    echo "==> codesign (Developer ID: $SIGN_ID)"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/adi-dns"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/adi-hive"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/adi-app"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/adi-channelsd"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/adi-mcpd"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/adi-mono"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/MacOS/adi-helper"
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP"
    codesign --verify --strict --verbose=2 "$APP/Contents/PlugIns/ADI Capture.appex"
    codesign --verify --strict --verbose=2 "$APP"
else
    echo "==> ad-hoc codesign (set SIGN_ID=\"Developer ID Application: …\" for a distributable build)"
    codesign --force --sign - --timestamp=none "$APP/Contents/Resources/adi-dns"
    codesign --force --sign - --timestamp=none "$APP/Contents/Resources/adi-hive"
    codesign --force --sign - --timestamp=none "$APP/Contents/Resources/adi-app"
    codesign --force --sign - --timestamp=none "$APP/Contents/Resources/adi-channelsd"
    codesign --force --sign - --timestamp=none "$APP/Contents/Resources/adi-mcpd"
    codesign --force --sign - --timestamp=none "$APP/Contents/Resources/adi-mono"
    codesign --force --sign - --timestamp=none "$APP/Contents/MacOS/adi-helper"
    codesign --force --sign - --timestamp=none "$APP"
fi

echo "==> building DMG"
"$SCRIPT_DIR/dmg/make-dmg.sh" "$APP" "$BUILD/$APP_NAME.dmg" "$ADI_FLAVOR"

echo
echo "==> done"
echo "    app: $APP"
echo "    dmg: $BUILD/$APP_NAME.dmg"
