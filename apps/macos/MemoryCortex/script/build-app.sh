#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
WORKSPACE="$(cd "$APP_ROOT/../../.." && pwd -P)"
DIST_DIR="$APP_ROOT/dist"
APP="$DIST_DIR/Memory Cortex.app"
STAGING="$DIST_DIR/.Memory Cortex.app.staging.$$"
NODE_VERSION="22.23.1"
NODE_ARCHIVE_NAME="node-v${NODE_VERSION}-darwin-arm64.tar.gz"
NODE_ARCHIVE_SHA256="ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE_NAME}"
NODE_CACHE="$APP_ROOT/.build/vendor/$NODE_ARCHIVE_NAME"
NODE_DOWNLOAD="$NODE_CACHE.download.$$"
NODE_UNPACK="$APP_ROOT/.build/vendor/node-v${NODE_VERSION}-darwin-arm64"
CLI_DIST="$WORKSPACE/packages/cli/dist"
SQLITE_PACKAGE="$WORKSPACE/node_modules/.pnpm/sqlite-vec-darwin-arm64@0.1.9/node_modules/sqlite-vec-darwin-arm64"
ICON_SOURCE="$WORKSPACE/docs/design/macos-app-icon.png"

cleanup_staging() {
  if [[ -e "$STAGING" ]]; then
    chmod -R u+w "$STAGING" 2>/dev/null || true
    find "$STAGING" -depth -delete
  fi
  if [[ -e "$NODE_DOWNLOAD" ]]; then
    chmod u+w "$NODE_DOWNLOAD" 2>/dev/null || true
    find "$NODE_DOWNLOAD" -depth -delete
  fi
}
trap cleanup_staging EXIT

require_command() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "error: required command is unavailable: $1" >&2
    exit 1
  }
}

sha256() {
  /usr/bin/shasum -a 256 "$1" | /usr/bin/awk '{print $1}'
}

for command in swift pnpm curl tar shasum sips iconutil plutil codesign otool lipo ditto; do
  require_command "$command"
done

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "error: Phase 5 packages only macOS Apple silicon (arm64)" >&2
  exit 1
fi

mkdir -p "$DIST_DIR" "$(dirname "$NODE_CACHE")"
cleanup_staging
mkdir -p \
  "$STAGING/Contents/MacOS" \
  "$STAGING/Contents/Resources/Engine/cli/node_modules/sqlite-vec-darwin-arm64" \
  "$STAGING/Contents/Resources/Legal" \
  "$STAGING/Contents/Resources/SBOM"

if [[ ! -f "$NODE_CACHE" ]]; then
  echo "==> Downloading pinned Node.js v$NODE_VERSION"
  /usr/bin/curl --fail --location --silent --show-error "$NODE_URL" --output "$NODE_DOWNLOAD"
  DOWNLOADED_NODE_ARCHIVE_SHA256="$(sha256 "$NODE_DOWNLOAD")"
  if [[ "$DOWNLOADED_NODE_ARCHIVE_SHA256" != "$NODE_ARCHIVE_SHA256" ]]; then
    echo "error: downloaded Node archive checksum mismatch" >&2
    echo "expected: $NODE_ARCHIVE_SHA256" >&2
    echo "actual:   $DOWNLOADED_NODE_ARCHIVE_SHA256" >&2
    exit 1
  fi
  /bin/mv "$NODE_DOWNLOAD" "$NODE_CACHE"
fi
ACTUAL_NODE_ARCHIVE_SHA256="$(sha256 "$NODE_CACHE")"
if [[ "$ACTUAL_NODE_ARCHIVE_SHA256" != "$NODE_ARCHIVE_SHA256" ]]; then
  echo "error: Node archive checksum mismatch" >&2
  echo "expected: $NODE_ARCHIVE_SHA256" >&2
  echo "actual:   $ACTUAL_NODE_ARCHIVE_SHA256" >&2
  exit 1
fi

if [[ -e "$NODE_UNPACK" ]]; then
  chmod -R u+w "$NODE_UNPACK" 2>/dev/null || true
  find "$NODE_UNPACK" -depth -delete
fi
/usr/bin/tar -xzf "$NODE_CACHE" -C "$(dirname "$NODE_UNPACK")"
NODE_SOURCE="$NODE_UNPACK/bin/node"
[[ -x "$NODE_SOURCE" && -s "$NODE_UNPACK/LICENSE" ]] || {
  echo "error: verified Node archive has an unexpected layout" >&2
  exit 1
}
/usr/bin/codesign --verify --strict "$NODE_SOURCE"
NODE_TEAM="$(/usr/bin/codesign -dv --verbose=4 "$NODE_SOURCE" 2>&1 | /usr/bin/sed -n 's/^TeamIdentifier=//p')"
[[ "$NODE_TEAM" == "HX7739G8FX" ]] || {
  echo "error: bundled Node executable is not signed by the Node.js Foundation" >&2
  exit 1
}

PNPM_SCRIPT="$(command -v pnpm)"
[[ "$($NODE_SOURCE "$PNPM_SCRIPT" --version)" == "10.32.1" ]] || {
  echo "error: pnpm 10.32.1 is required" >&2
  exit 1
}

echo "==> Building the bundled CLI with Node.js v$NODE_VERSION"
(cd "$WORKSPACE" && "$NODE_SOURCE" "$PNPM_SCRIPT" --filter memory-cortex build)

for file in bin.js THIRD_PARTY_NOTICES.txt sbom.cdx.json; do
  [[ -s "$CLI_DIST/$file" ]] || {
    echo "error: CLI build did not produce dist/$file" >&2
    exit 1
  }
done
[[ -s "$SQLITE_PACKAGE/vec0.dylib" && -s "$SQLITE_PACKAGE/package.json" ]] || {
  echo "error: sqlite-vec-darwin-arm64 0.1.9 is not installed" >&2
  exit 1
}

echo "==> Building the native app"
(cd "$APP_ROOT" && swift build -c release --arch arm64)
SWIFT_BIN="$(cd "$APP_ROOT" && swift build -c release --arch arm64 --show-bin-path)/MemoryCortex"
[[ -x "$SWIFT_BIN" ]] || {
  echo "error: Swift build did not produce MemoryCortex" >&2
  exit 1
}

echo "==> Staging Memory Cortex.app"
/usr/bin/ditto "$SWIFT_BIN" "$STAGING/Contents/MacOS/MemoryCortex"
/usr/bin/ditto "$APP_ROOT/Resources/Info.plist" "$STAGING/Contents/Info.plist"
/usr/bin/ditto "$NODE_SOURCE" "$STAGING/Contents/Resources/Engine/node"
/usr/bin/ditto "$CLI_DIST" "$STAGING/Contents/Resources/Engine/cli"
/usr/bin/ditto "$SQLITE_PACKAGE/vec0.dylib" "$STAGING/Contents/Resources/Engine/cli/node_modules/sqlite-vec-darwin-arm64/vec0.dylib"
/usr/bin/ditto "$SQLITE_PACKAGE/package.json" "$STAGING/Contents/Resources/Engine/cli/node_modules/sqlite-vec-darwin-arm64/package.json"
/usr/bin/ditto "$WORKSPACE/LICENSE" "$STAGING/Contents/Resources/Legal/MemoryCortex-LICENSE.txt"
/usr/bin/ditto "$NODE_UNPACK/LICENSE" "$STAGING/Contents/Resources/Legal/Node-LICENSE.txt"
/usr/bin/ditto "$CLI_DIST/THIRD_PARTY_NOTICES.txt" "$STAGING/Contents/Resources/Legal/THIRD_PARTY_NOTICES.txt"
/usr/bin/ditto "$CLI_DIST/sbom.cdx.json" "$STAGING/Contents/Resources/SBOM/cli.sbom.cdx.json"
chmod 0755 "$STAGING/Contents/MacOS/MemoryCortex" "$STAGING/Contents/Resources/Engine/node"
chmod 0644 \
  "$STAGING/Contents/Info.plist" \
  "$STAGING/Contents/Resources/Engine/cli/bin.js" \
  "$STAGING/Contents/Resources/Engine/cli/node_modules/sqlite-vec-darwin-arm64/package.json" \
  "$STAGING/Contents/Resources/Legal/"*.txt \
  "$STAGING/Contents/Resources/SBOM/"*.json

echo "==> Generating application icon"
ICONSET="$APP_ROOT/.build/MemoryCortex.iconset"
if [[ -e "$ICONSET" ]]; then find "$ICONSET" -depth -delete; fi
mkdir -p "$ICONSET"
ICON_WIDTH="$(/usr/bin/sips -g pixelWidth "$ICON_SOURCE" | /usr/bin/awk '/pixelWidth/ {print $2}')"
ICON_HEIGHT="$(/usr/bin/sips -g pixelHeight "$ICON_SOURCE" | /usr/bin/awk '/pixelHeight/ {print $2}')"
if [[ "$ICON_WIDTH" -lt 1024 || "$ICON_HEIGHT" -lt 1024 || "$ICON_WIDTH" != "$ICON_HEIGHT" ]]; then
  echo "error: app icon source must be a square image at least 1024 pixels wide" >&2
  exit 1
fi
at_sign="@"
for spec in \
  "16 icon_16x16.png" \
  "32 icon_16x16${at_sign}2x.png" \
  "32 icon_32x32.png" \
  "64 icon_32x32${at_sign}2x.png" \
  "128 icon_128x128.png" \
  "256 icon_128x128${at_sign}2x.png" \
  "256 icon_256x256.png" \
  "512 icon_256x256${at_sign}2x.png" \
  "512 icon_512x512.png" \
  "1024 icon_512x512${at_sign}2x.png"; do
  read -r size name <<<"$spec"
  /usr/bin/sips -z "$size" "$size" "$ICON_SOURCE" --out "$ICONSET/$name" >/dev/null
done
/usr/bin/iconutil -c icns "$ICONSET" -o "$STAGING/Contents/Resources/MemoryCortex.icns"
find "$ICONSET" -depth -delete

echo "==> Applying local ad-hoc executable signature"
# Preserve the official Node.js Foundation Developer ID signature. The
# sqlite-vec package arrives linker-signed, and the Swift executable receives
# a local ad-hoc signature before the outer bundle seal is applied.
/usr/bin/codesign --force --sign - --timestamp=none "$STAGING/Contents/MacOS/MemoryCortex"

echo "==> Generating bundle SBOM"
"$STAGING/Contents/Resources/Engine/node" \
  "$SCRIPT_DIR/generate-bundle-sbom.mjs" \
  "$STAGING/Contents/Resources/SBOM/app-bundle.cdx.json" \
  "$STAGING/Contents/Resources/Engine/node" \
  "$STAGING/Contents/Resources/Engine/cli/bin.js" \
  "$STAGING/Contents/Resources/Engine/cli/node_modules/sqlite-vec-darwin-arm64/vec0.dylib"

echo "==> Applying local ad-hoc bundle signature"
# The outer signature seals Info.plist and resources without replacing the
# verified Node signature. This is intentionally not a public Developer ID or
# notarized distribution claim.
/usr/bin/codesign --force --sign - --timestamp=none "$STAGING"

if [[ -e "$APP" ]]; then
  chmod -R u+w "$APP" 2>/dev/null || true
  find "$APP" -depth -delete
fi
/bin/mv "$STAGING" "$APP"
trap - EXIT

"$SCRIPT_DIR/verify-app.sh" "$APP"
echo "Built: $APP"
