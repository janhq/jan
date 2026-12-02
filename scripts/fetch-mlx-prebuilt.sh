#!/usr/bin/env bash
# Stage the MLX engine (mlx-server + its Metal shader bundle) without Xcode.
#
# Building mlx-server needs full Xcode: mlx-swift compiles its Metal shaders
# with the `metal` tool, which the Command Line Tools do not ship. On such a
# machine this copies the binary from the official Jan release of the same
# version instead (built by upstream CI from the same mlx-server sources).
# CI keeps building from source (make build-mlx-server).
set -euo pipefail
cd "$(dirname "$0")/.."

DEST=src-tauri/resources/bin
if [ -x "$DEST/mlx-server" ] && [ -f "$DEST/mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib" ]; then
  echo "fetch-mlx-prebuilt: already staged"
  exit 0
fi

VERSION="${JAN_MLX_VERSION:-$(node -p "require('./src-tauri/tauri.conf.json').version")}"
URL="https://github.com/janhq/jan/releases/download/v${VERSION}/Jan_${VERSION}_universal.dmg"
WORK="$(mktemp -d)"
MNT="$WORK/mnt"
trap 'hdiutil detach "$MNT" -quiet 2>/dev/null || true; rm -rf "$WORK"' EXIT

echo "fetch-mlx-prebuilt: downloading Jan ${VERSION} to extract mlx-server"
curl -fL --progress-bar -o "$WORK/jan.dmg" "$URL"
hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$WORK/jan.dmg" >/dev/null
SRC="$MNT/Jan.app/Contents/Resources/resources/bin"
[ -x "$SRC/mlx-server" ] || { echo "fetch-mlx-prebuilt: no mlx-server in $URL" >&2; exit 1; }

mkdir -p "$DEST"
rm -rf "$DEST/mlx-swift_Cmlx.bundle"
ditto "$SRC/mlx-server" "$DEST/mlx-server"
ditto "$SRC/mlx-swift_Cmlx.bundle" "$DEST/mlx-swift_Cmlx.bundle"
echo "fetch-mlx-prebuilt: staged mlx-server and mlx-swift_Cmlx.bundle into $DEST"
