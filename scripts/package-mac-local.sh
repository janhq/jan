#!/usr/bin/env bash
# Build a Jan .dmg for Apple Silicon on a machine with only the Command Line
# Tools (no full Xcode, no Developer ID).
#
#   - engines: llama.cpp with Metal, built here; MLX built with xcodebuild when
#     full Xcode is present, otherwise taken from the official Jan release
#     of the same version (scripts/fetch-mlx-prebuilt.sh)
#   - target: aarch64-apple-darwin only (a universal build needs ~2x disk/time)
#   - signing: ad-hoc ("-"), so the app opens on other Macs after
#     "Open Anyway" in System Settings -> Privacy & Security
#
# Output: src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/Jane_*.dmg
set -euo pipefail
cd "$(dirname "$0")/.."

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
JOBS="${JOBS:-4}" # 8 GB RAM machines swap hard above ~4 parallel jobs

command -v cmake >/dev/null || brew install cmake

# Some Command Line Tools upgrades leave a stub usr/include/c++/v1 (a few files)
# that shadows the SDK's libc++, so `#include <array>` fails. Point clang at the
# SDK's copy instead. Real fix: reinstall the Command Line Tools.
CLT_CXX=/Library/Developer/CommandLineTools/usr/include/c++/v1
if [ -d "$CLT_CXX" ] && [ ! -e "$CLT_CXX/array" ]; then
  export CPLUS_INCLUDE_PATH="$(xcrun --show-sdk-path)/usr/include/c++/v1"
fi

yarn install
yarn build:tauri:plugin:api
yarn build:core
yarn build:extensions
yarn download:bin

if [ ! -x src-tauri/resources/bin/jan-llama-worker ]; then
  make build-engine JAN_ENGINE_VARIANT=metal JAN_ENGINE_JOBS="$JOBS"
fi

if xcrun -f metal >/dev/null 2>&1; then
  make build-mlx-server
else
  bash scripts/fetch-mlx-prebuilt.sh
fi

yarn build:icon
yarn copy:assets:tauri
CARGO_BUILD_JOBS="$JOBS" yarn tauri build \
  --target aarch64-apple-darwin \
  --config src-tauri/tauri.local-macos.conf.json

ls -lh src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/
