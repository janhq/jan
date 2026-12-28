#!/usr/bin/env bash
# Downloads llama.cpp's own released llama-server for this machine, at the tag
# build.rs pins, and prints the path to it. For the jan-llama-sidecar trial.
#
# CPU builds only, except on macOS where the one published build has Metal: this
# feeds the test suite, which must behave the same on a machine without a GPU.
#
#   fetch-llama-server.sh [dest-dir]
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
build_rs="$root/src-tauri/plugins/tauri-plugin-llamacpp/build.rs"
tag="$(sed -n 's/^pub const LLAMA_CPP_TAG: &str = "\(.*\)";$/\1/p' "$build_rs")"
[ -n "$tag" ] || { echo "no LLAMA_CPP_TAG in $build_rs" >&2; exit 1; }

# The published archives carry no checksums, so these were taken from the files
# themselves. Moving the pin means adding a set for the new tag.
case "$tag $(uname -s) $(uname -m)" in
  "b12359 Linux x86_64")
    asset="bin-ubuntu-x64.tar.gz"
    sha256="0bc1f091e8916102b6d8f2cf944233a620e90a0f856c72d0ce41150c65c2e72e" ;;
  "b12359 Darwin arm64")
    asset="bin-macos-arm64.tar.gz"
    sha256="82b00abc740160e1b9980e6cc79c117345fa34af058c80e6c0a69aa8ddccde75" ;;
  "b12359 MINGW"*" x86_64" | "b12359 MSYS"*" x86_64")
    asset="bin-win-cpu-x64.zip"
    sha256="837c1655e87df3b66989f4be33a792a1399c785bf259038dc75c900096683e69" ;;
  *)
    echo "no llama-server known for $tag on $(uname -sm)" >&2
    exit 1 ;;
esac

dest="${1:-$root/src-tauri/target/llama-server}/$tag"
exe="llama-server"
case "$asset" in *.zip) exe="llama-server.exe" ;; esac

if [ ! -f "$dest/$exe" ]; then
  if [ -e "$dest" ]; then
    echo "$dest exists but holds no $exe; move it away and run this again" >&2
    exit 1
  fi
  tmp="$(mktemp -d)"
  url="https://github.com/ggml-org/llama.cpp/releases/download/$tag/llama-$tag-$asset"
  echo "Downloading $url" >&2
  curl -fsSL --retry 3 -o "$tmp/archive" "$url"
  if command -v sha256sum >/dev/null; then
    actual="$(sha256sum "$tmp/archive" | cut -d' ' -f1)"
  else
    actual="$(shasum -a 256 "$tmp/archive" | cut -d' ' -f1)"
  fi
  if [ "$actual" != "$sha256" ]; then
    echo "checksum mismatch for $url: expected $sha256, got $actual" >&2
    exit 1
  fi
  mkdir "$tmp/out"
  case "$asset" in
    # Windows' own tar reads zips; Git Bash has neither unzip nor a tar that does.
    *.zip) "$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" \
      -xf "$(cygpath -w "$tmp/archive")" -C "$(cygpath -w "$tmp/out")" ;;
    *) tar -xzf "$tmp/archive" -C "$tmp/out" ;;
  esac
  # The tarballs nest everything in one folder; the zips do not.
  found="$(find "$tmp/out" -type f -name "$exe")"
  [ -n "$found" ] || { echo "no $exe in $url" >&2; exit 1; }
  # Moved into place whole, so an interrupted run is not mistaken for a done one.
  mkdir -p "$(dirname "$dest")"
  mv "$(dirname "$found")" "$dest"
fi

# Windows programs do not read /d/a/... paths.
if command -v cygpath >/dev/null; then
  cygpath -m "$dest/$exe"
else
  echo "$dest/$exe"
fi
