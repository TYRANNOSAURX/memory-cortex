#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
APP_INPUT="${1:-$APP_ROOT/dist/Memory Cortex.app}"
EXPECTED_NODE_ARCHIVE_SHA256="ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953"
[[ -d "$APP_INPUT" ]] || {
  echo "error: app bundle not found: $APP_INPUT" >&2
  exit 1
}
APP="$(cd "$(dirname "$APP_INPUT")" && pwd -P)/$(basename "$APP_INPUT")"
NODE="$APP/Contents/Resources/Engine/node"
CLI="$APP/Contents/Resources/Engine/cli/bin.js"
SQLITE="$APP/Contents/Resources/Engine/cli/node_modules/sqlite-vec-darwin-arm64/vec0.dylib"

fail() {
  echo "error: $*" >&2
  exit 1
}

for file in \
  "$APP/Contents/Info.plist" \
  "$APP/Contents/MacOS/MemoryCortex" \
  "$APP/Contents/Resources/MemoryCortex.icns" \
  "$NODE" \
  "$CLI" \
  "$SQLITE" \
  "$APP/Contents/Resources/Legal/MemoryCortex-LICENSE.txt" \
  "$APP/Contents/Resources/Legal/Node-LICENSE.txt" \
  "$APP/Contents/Resources/Legal/THIRD_PARTY_NOTICES.txt" \
  "$APP/Contents/Resources/SBOM/app-bundle.cdx.json" \
  "$APP/Contents/Resources/SBOM/cli.sbom.cdx.json"; do
  [[ -s "$file" ]] || fail "required bundle file is missing: $file"
done

/usr/bin/plutil -lint "$APP/Contents/Info.plist" >/dev/null
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")" == "MemoryCortex" ]] || fail "unexpected bundle executable"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist")" == "org.memorycortex.MemoryCortex" ]] || fail "unexpected bundle identifier"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$APP/Contents/Info.plist")" == "14.0" ]] || fail "unexpected deployment target"

for binary in "$APP/Contents/MacOS/MemoryCortex" "$NODE" "$SQLITE"; do
  /usr/bin/file "$binary" | /usr/bin/grep -q "arm64" || fail "non-arm64 executable in bundle: $binary"
  /usr/bin/lipo -archs "$binary" | /usr/bin/grep -qx "arm64" || fail "unexpected executable architectures: $binary"
done

/usr/bin/codesign --verify --strict "$NODE"
NODE_TEAM="$(/usr/bin/codesign -dv --verbose=4 "$NODE" 2>&1 | /usr/bin/sed -n 's/^TeamIdentifier=//p')"
[[ "$NODE_TEAM" == "HX7739G8FX" ]] || fail "official Node.js Foundation signature was not preserved"
/usr/bin/codesign --verify --deep --strict "$APP"

if find "$APP" -type l -print -quit | /usr/bin/grep -q .; then
  fail "bundle contains a symbolic link"
fi
if find "$APP" \( -perm -002 -o -perm -020 \) -print -quit | /usr/bin/grep -q .; then
  fail "bundle contains group- or world-writable content"
fi
if find "$APP" \( -name '*.map' -o -name '*.swift' -o -name '*.ts' -o -name '.DS_Store' \) -print -quit | /usr/bin/grep -q .; then
  fail "bundle contains source, source-map, or Finder metadata residue"
fi

NODE_VERSION="$(env -i PATH=/usr/bin:/bin "$NODE" --version)"
[[ "$NODE_VERSION" == "v22.23.1" ]] || fail "bundled Node returned unexpected version: $NODE_VERSION"
env -i PATH=/usr/bin:/bin "$NODE" --check "$CLI"

# Exercise the real app-bridge command in an isolated empty home. No
# installation exists there, so the expected outcome is one fixed sanitized
# startup error and no stdout frame—not command-invalid, PATH lookup, or a raw
# diagnostic.
SMOKE_HOME="$(mktemp -d)"
cleanup_smoke() {
  if [[ -e "$SMOKE_HOME" ]]; then find "$SMOKE_HOME" -depth -delete; fi
}
trap cleanup_smoke EXIT
set +e
CLI_OUTPUT="$(env -i HOME="$SMOKE_HOME" TMPDIR="$SMOKE_HOME" PATH=/usr/bin:/bin "$NODE" "$CLI" app-bridge --protocol 1 --install-id packaging-probe 2>"$SMOKE_HOME/stderr")"
CLI_STATUS=$?
set -e
[[ "$CLI_STATUS" -eq 1 && -z "$CLI_OUTPUT" ]] || fail "bundled app-bridge smoke returned an unexpected result"
[[ "$(<"$SMOKE_HOME/stderr")" == "[memory-cortex] app_bridge_start_failed" ]] || fail "bundled app-bridge smoke did not return the fixed startup error"
cleanup_smoke
trap - EXIT

# Validate that the packaged optional dependency resolves beside the bundled
# CLI. The extension itself is loaded later by the owned durable runtime.
RESOLVED_SQLITE="$(cd "$(dirname "$CLI")" && env -i PATH=/usr/bin:/bin "$NODE" --input-type=module --eval 'console.log(import.meta.resolve("sqlite-vec-darwin-arm64/vec0.dylib"))')"
[[ "$RESOLVED_SQLITE" == file://*sqlite-vec-darwin-arm64/vec0.dylib ]] || fail "bundled sqlite-vec extension does not resolve"

verify_system_dependencies() {
  local binary="$1"
  while IFS= read -r dependency; do
    case "$dependency" in
      /usr/lib/*|/System/Library/*) ;;
      dist/vec0.dylib) [[ "$binary" == "$SQLITE" ]] || fail "unexpected dylib identity in $binary" ;;
      *) fail "unexpected dynamic dependency in $binary: $dependency" ;;
    esac
  done < <(/usr/bin/otool -L "$binary" | /usr/bin/awk 'NR > 1 { print $1 }')
}
verify_system_dependencies "$APP/Contents/MacOS/MemoryCortex"
verify_system_dependencies "$NODE"
verify_system_dependencies "$SQLITE"

APP_SBOM="$APP/Contents/Resources/SBOM/app-bundle.cdx.json"
env -i PATH=/usr/bin:/bin "$NODE" --input-type=module --eval '
  import { createHash } from "node:crypto";
  import { readFileSync } from "node:fs";
  const document = JSON.parse(readFileSync(process.argv[1], "utf8"));
  if (document.bomFormat !== "CycloneDX" || document.specVersion !== "1.5") process.exit(2);
  const expected = new Map([
    ["Node.js", process.argv[2]],
    ["memory-cortex", process.argv[3]],
    ["sqlite-vec-darwin-arm64", process.argv[4]],
  ]);
  if (document.metadata?.component?.name !== "Memory Cortex for macOS") process.exit(3);
  for (const [name, path] of expected) {
    const component = document.components.find((item) => item.name === name);
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (component?.hashes?.[0]?.alg !== "SHA-256" || component.hashes[0].content !== actual) process.exit(3);
  }
' "$APP_SBOM" "$NODE" "$CLI" "$SQLITE"

CLI_SBOM="$APP/Contents/Resources/SBOM/cli.sbom.cdx.json"
env -i PATH=/usr/bin:/bin "$NODE" --input-type=module --eval '
  import { readFileSync } from "node:fs";
  const document = JSON.parse(readFileSync(process.argv[1], "utf8"));
  if (document.metadata?.component?.name !== "memory-cortex" || document.metadata.component.version !== "1.0.0") process.exit(2);
' "$CLI_SBOM"

echo "Bundle structure: valid"
echo "Architecture: arm64"
echo "Node runtime: v22.23.1 (official Node.js Foundation signature preserved)"
echo "Node archive SHA-256: $EXPECTED_NODE_ARCHIVE_SHA256"
echo "CLI: 1.0.0 (absolute bundled runtime, empty-environment smoke passed)"
echo "sqlite-vec: 0.1.9 darwin-arm64 (resolution passed)"
echo "Code signature: local ad-hoc outer bundle; nested verification passed"
echo "Distribution: Developer ID signing and notarization NOT proven"
