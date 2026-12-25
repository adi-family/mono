#!/usr/bin/env bash
#
# Build a standalone `ADI Capture.app` hosting `Contents/PlugIns/ADI Capture.appex`, sign it with
# Developer ID Application (or Apple Development / ad-hoc), optionally notarize + staple it so
# Safari trusts it without "Allow unsigned extensions", and register it with LaunchServices + pluginkit.
#
# Usage:
#   bash apps/browser-extension/safari/build-safari-app.sh [--notarize] [output-app-path]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$EXT_DIR/../.." && pwd)"

NOTARIZE=0
if [ "${1:-}" = "--notarize" ]; then
    NOTARIZE=1
    shift
fi

OUT_APP="${1:-$EXT_DIR/dist/ADI Capture.app}"
BUNDLE_ID="${BUNDLE_ID:-family.adi.capture}"
VERSION="${VERSION:-1.0.0}"
DEPLOY_TARGET="${DEPLOY_TARGET:-13.0}"

# Load local Apple notarization credentials (gitignored) when notarizing.
if [ "$NOTARIZE" = "1" ] && [ -f "$REPO_ROOT/apps/macos/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    . "$REPO_ROOT/apps/macos/.env"
    set +a
fi

# Auto-pick Developer ID Application (preferred) or Apple Development if SIGN_ID isn't provided.
if [ -z "${SIGN_ID:-}" ]; then
    SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null \
        | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1 || true)"
fi
if [ -z "${SIGN_ID:-}" ]; then
    SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null \
        | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1 || true)"
fi

echo "==> building WebExtension bundle"
( cd "$EXT_DIR" && bun scripts/build.ts )

rm -rf "$OUT_APP"
mkdir -p "$OUT_APP/Contents/MacOS" "$OUT_APP/Contents/Resources" "$OUT_APP/Contents/PlugIns"

ICON_PLIST=""
if [ -f "$REPO_ROOT/apps/macos/ADI.icns" ]; then
    cp "$REPO_ROOT/apps/macos/ADI.icns" "$OUT_APP/Contents/Resources/ADI.icns"
    ICON_PLIST=$'    <key>CFBundleIconFile</key>\n    <string>ADI</string>'
fi

cat > "$OUT_APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>ADI Capture</string>
    <key>CFBundleExecutable</key>
    <string>ADI Capture</string>
    <key>CFBundleIdentifier</key>
    <string>${BUNDLE_ID}</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>ADI Capture</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${VERSION}</string>
    <key>LSMinimumSystemVersion</key>
    <string>${DEPLOY_TARGET}</string>
    <key>NSHighResolutionCapable</key>
    <true/>
${ICON_PLIST}
</dict>
</plist>
EOF

echo "==> compiling container app (universal: arm64 x86_64)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SLICES=()
for arch in arm64 x86_64; do
    swiftc -O \
        -target "${arch}-apple-macos${DEPLOY_TARGET}" \
        -framework AppKit \
        -framework SafariServices \
        "$SCRIPT_DIR/HostApp.swift" \
        -o "$TMP/ADI-Capture-${arch}"
    SLICES+=("$TMP/ADI-Capture-${arch}")
done
lipo -create "${SLICES[@]}" -output "$OUT_APP/Contents/MacOS/ADI Capture"

echo "==> building embedded Safari Web Extension"
DEPLOY_TARGET="$DEPLOY_TARGET" SIGN_ID="${SIGN_ID:-}" \
    bash "$SCRIPT_DIR/build-appex.sh" \
    "$OUT_APP/Contents/PlugIns/ADI Capture.appex" \
    "$BUNDLE_ID" \
    "$VERSION"

if [ -n "${SIGN_ID:-}" ]; then
    echo "==> codesign ($SIGN_ID)"
    codesign --force --options runtime --timestamp \
        --entitlements "$SCRIPT_DIR/Entitlements.plist" \
        --sign "$SIGN_ID" "$OUT_APP"
else
    echo "==> ad-hoc codesign (enable Safari -> Develop -> Allow Unsigned Extensions)"
    codesign --force --sign - --timestamp=none \
        --entitlements "$SCRIPT_DIR/Entitlements.plist" \
        "$OUT_APP"
fi

if [ "$NOTARIZE" = "1" ]; then
    if [ -z "${AC_USER:-}" ] || [ -z "${AC_PASS:-}" ]; then
        echo "error: AC_USER and AC_PASS must be set (or present in apps/macos/.env) for --notarize" >&2
        exit 1
    fi
    TEAM_ID="${TEAM_ID:-752556J5V6}"
    ZIP="$TMP/ADI-Capture.zip"
    ditto -c -k --keepParent "$OUT_APP" "$ZIP"
    echo "==> notarizing ADI Capture.app with Apple"
    xcrun notarytool submit "$ZIP" \
        --apple-id "$AC_USER" --team-id "$TEAM_ID" --password "$AC_PASS" --wait
    echo "==> stapling notarization ticket"
    xcrun stapler staple "$OUT_APP"
fi

echo "==> registering with LaunchServices & pluginkit"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$OUT_APP"
pluginkit -a "$OUT_APP/Contents/PlugIns/ADI Capture.appex"

echo "==> Gatekeeper check:"
spctl -a -vv "$OUT_APP" 2>&1 || true

echo "==> registered Safari Web Extensions:"
pluginkit -m -v -p com.apple.Safari.web-extension
