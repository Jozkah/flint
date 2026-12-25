#!/usr/bin/env bash
set -euo pipefail

ARCH="${ARCH:-"$(uname -m)"}"
case "$ARCH" in
  x86_64|amd64)        ARCH="x86_64"  ;;
  i386|i486|i586|i686) ARCH="i386"    ;;
  arm64|aarch64)       ARCH="aarch64" ;;
  arm*)                ARCH="armhf"   ;;
esac

# wrapper script to pin linuxdeploy version and inject environment variables into the 
# build process. While yarn supports injecting environment vairables via env files,
# this applies to all yarn scripts. Using a wrapper allows granular control over
# when environment variables are injected, and avoids tainting the system .cache

# avoid redownloading corepack if possible
export COREPACK_HOME=${COREPACK_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/node/corepack}
# move cache home to <project root>/.cache
export XDG_CACHE_HOME=${PWD}/.cache

LINUXDEPLOY_VER="1-alpha-20251107-1"
LINUXDEPLOY="$XDG_CACHE_HOME/tauri/linuxdeploy-$LINUXDEPLOY_VER-${ARCH}.AppImage"
# The name the bundler of the pinned @tauri-apps/cli looks for: the commit is
# LINUXDEPLOY_COMMIT_HASH in tauri-bundler's appimage/linuxdeploy.rs. Under any
# other name it downloads and runs a linuxdeploy of its own (checked below).
SYMLINK="$XDG_CACHE_HOME/tauri/linuxdeploy-07333c6-${ARCH}.AppImage"

mkdir -p "$XDG_CACHE_HOME/tauri"

if [ ! -f "$LINUXDEPLOY" ]; then
  GLOB_PATTERN="$XDG_CACHE_HOME/tauri/linuxdeploy-*-${ARCH}.AppImage"
  rm -f $GLOB_PATTERN
  case "$ARCH" in
    x86_64)  LINUXDEPLOY_SHA256="c20cd71e3a4e3b80c3483cef793cda3f4e990aca14014d23c544ca3ce1270b4d" ;;
    aarch64) LINUXDEPLOY_SHA256="620095110d693282b8ebeb244a95b5e911cf8f65f76c88b4b47d16ae6346fcff" ;;
    armhf)   LINUXDEPLOY_SHA256="e359161979fa4bee50b92ce7102fb510299caebf34f711d983fba7a8f4bb1c2e" ;;
    i386)    LINUXDEPLOY_SHA256="a2a88d142aac42db779483ca07c10dbf318b27f514691107fc88a202faae17b5" ;;
    *) echo "No pinned linuxdeploy for architecture $ARCH." >&2; exit 1 ;;
  esac
  wget "https://github.com/linuxdeploy/linuxdeploy/releases/download/$LINUXDEPLOY_VER/linuxdeploy-${ARCH}.AppImage" -O "$LINUXDEPLOY"
  # Checked before it is made executable, so a changed download never runs.
  echo "${LINUXDEPLOY_SHA256}  ${LINUXDEPLOY}" | sha256sum -c - || { echo "linuxdeploy does not match its pinned SHA-256; refusing to run it." >&2; rm -f "$LINUXDEPLOY"; exit 1; }
  chmod a+x "$LINUXDEPLOY"
fi

rm -f "$SYMLINK"
ln -s "$LINUXDEPLOY" "$SYMLINK"

# linuxdeploy, its plugins and appimagetool are all AppImages, which mount
# themselves through FUSE and fail with no output at all where it is missing --
# and the GitHub-hosted images no longer ship libfuse2. Extracting instead is
# the documented fallback and costs a little disk on a host that has FUSE.
export APPIMAGE_EXTRACT_AND_RUN=1

# Libraries that must come from the user's system, never the AppImage. linuxdeploy
# splits this on ';' and matches each entry as a glob.
#
# libggml-vulkan.so needs the Vulkan loader, which reads the host's ICD manifests
# and loads the host's GPU drivers. A loader copied from the build host can crash
# against a newer driver stack, taking down every model load (janhq/jan#9173).
# Nothing else links it and ggml loads the Vulkan backend at runtime, so a host
# without a loader only loses that one backend.
EXCLUDED_LIBRARIES="libvulkan.so*"

# libggml-cuda.so needs libcuda.so.1, which comes with the NVIDIA driver, not the
# toolkit, and linuxdeploy fails on any dependency it cannot resolve. Resolve it
# to the toolkit's stub, and exclude it so the stub never lands in the AppImage:
# at runtime it has to be the user's driver.
# The redist prefix keeps it in lib/stubs; a full toolkit (/usr/local/cuda, as
# on the self-hosted pool, where the release workflow sets no CUDA_PATH) in
# lib64/stubs or targets/*/lib/stubs.
CUDA_ROOT="${CUDA_PATH:-${CUDA_HOME:-}}"
if [ -z "$CUDA_ROOT" ] && command -v nvcc >/dev/null 2>&1; then
  CUDA_ROOT="$(dirname "$(dirname "$(readlink -f "$(command -v nvcc)")")")"
fi
CUDA_STUB=""
if [ -n "$CUDA_ROOT" ]; then
  for c in "$CUDA_ROOT/lib/stubs/libcuda.so" "$CUDA_ROOT/lib64/stubs/libcuda.so" "$CUDA_ROOT"/targets/*/lib/stubs/libcuda.so; do
    if [ -f "$c" ]; then CUDA_STUB="$c"; break; fi
  done
fi
if [ -n "$CUDA_STUB" ]; then
  mkdir -p "$XDG_CACHE_HOME/cuda-stubs"
  cp "$CUDA_STUB" "$XDG_CACHE_HOME/cuda-stubs/libcuda.so.1"
  export LD_LIBRARY_PATH="$XDG_CACHE_HOME/cuda-stubs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  EXCLUDED_LIBRARIES="$EXCLUDED_LIBRARIES;libcuda.so.1"
fi

export LINUXDEPLOY_EXCLUDED_LIBRARIES="${LINUXDEPLOY_EXCLUDED_LIBRARIES:+$LINUXDEPLOY_EXCLUDED_LIBRARIES;}$EXCLUDED_LIBRARIES"

"$@"

# A linuxdeploy that is neither the pinned one nor the link to it was fetched by
# the bundler, so the pin and the exclusions above did not apply to this build.
for found in "$XDG_CACHE_HOME"/tauri/linuxdeploy-*"${ARCH}.AppImage"; do
  case "$found" in
    "$LINUXDEPLOY"|*/linuxdeploy-plugin-*) continue ;;
  esac
  if [ -f "$found" ] && [ ! -L "$found" ]; then
    echo "The bundler used its own linuxdeploy ($found) instead of the pinned one. Update SYMLINK in $0 to that name." >&2
    exit 1
  fi
done
