#!/usr/bin/env bash
#
# Compile the Safari Web Extension `.appex` bundle using swiftc (no Xcode project required).
# Output: apps/browser-extension/dist/ADI Capture.appex (or $1 when supplied by apps/macos/build.sh).
#
# Usage:
#   bash apps/browser-extension/safari/build-appex.sh [output-appex-path] [bundle-id-prefix] [version]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WEB_RESOURCES="$EXT_DIR/dist/safari"
OUT_APPEX="${1:-$EXT_DIR/dist/ADI Capture.appex}"
BUNDLE_PREFIX="${2:-family.adi.app}"
VERSION="${3:-1.0.0}"
DEPLOY_TARGET="${DEPLOY_TARGET:-13.0}"
MODULE_NAME="ADICaptureSafariExtension"

if [ ! -f "$WEB_RESOURCES/manifest.json" ]; then
    echo "==> building WebExtension resources first"
    ( cd "$EXT_DIR" && bun scripts/build.ts )
fi

rm -rf "$OUT_APPEX"
mkdir -p "$OUT_APPEX/Contents/MacOS" "$OUT_APPEX/Contents/Resources"

cp "$SCRIPT_DIR/Info.plist" "$OUT_APPEX/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string "${BUNDLE_PREFIX}.safari-capture" "$OUT_APPEX/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$OUT_APPEX/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$VERSION" "$OUT_APPEX/Contents/Info.plist"
plutil -replace NSExtension.NSExtensionPrincipalClass -string "${MODULE_NAME}.SafariWebExtensionHandler" "$OUT_APPEX/Contents/Info.plist"

cp -R "$WEB_RESOURCES/." "$OUT_APPEX/Contents/Resources/"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ARCHES=(arm64 x86_64)
SLICES=()
for arch in "${ARCHES[@]}"; do
    swiftc -parse-as-library -O \
        -module-name "$MODULE_NAME" \
        -application-extension \
        -target "${arch}-apple-macos${DEPLOY_TARGET}" \
        -Xlinker -e -Xlinker _NSExtensionMain \
        -framework Foundation \
        -framework SafariServices \
        "$SCRIPT_DIR/SafariWebExtensionHandler.swift" \
        -o "$TMP/${MODULE_NAME}-${arch}"
    SLICES+=("$TMP/${MODULE_NAME}-${arch}")
done

lipo -create "${SLICES[@]}" -output "$OUT_APPEX/Contents/MacOS/${MODULE_NAME}"

if [ -n "${SIGN_ID:-}" ]; then
    codesign --force --options runtime --timestamp \
        --entitlements "$SCRIPT_DIR/Entitlements.plist" \
        --sign "$SIGN_ID" "$OUT_APPEX"
else
    codesign --force --sign - --timestamp=none \
        --entitlements "$SCRIPT_DIR/Entitlements.plist" \
        "$OUT_APPEX"
fi

echo "==> built Safari Web Extension: $OUT_APPEX"
