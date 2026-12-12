#!/usr/bin/env bash
# Builds and installs PSn00bSDK (the open-source PS1 SDK) on Debian/Ubuntu
# using the distro's MIPS cross compiler. Installs to ./sdk inside PSXForge,
# where the editor finds it automatically.
#
#   ./tools/setup_sdk_linux.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX="${PREFIX:-$HERE/sdk}"
SRC="${SRC:-$HERE/.psn00bsdk-src}"

if ! command -v mipsel-linux-gnu-gcc >/dev/null; then
  echo "Installing MIPS cross compiler (needs sudo)..."
  sudo apt-get update
  sudo apt-get install -y gcc-mipsel-linux-gnu g++-mipsel-linux-gnu binutils-mipsel-linux-gnu cmake ninja-build git
fi

if [ ! -d "$SRC" ]; then
  git clone --depth 1 --recurse-submodules --shallow-submodules https://github.com/Lameguy64/PSn00bSDK "$SRC"
fi

cmake -S "$SRC" -B "$SRC/build" -G Ninja --install-prefix "$PREFIX" \
  -DPSN00BSDK_TARGET=mipsel-linux-gnu -DSKIP_EXAMPLES=ON -DCMAKE_BUILD_TYPE=Release
cmake --build "$SRC/build"
cmake --install "$SRC/build"

echo
echo "PSn00bSDK installed to $PREFIX"
echo "Start the editor with:  PSN00BSDK_TARGET=mipsel-linux-gnu python3 editor/server.py"
