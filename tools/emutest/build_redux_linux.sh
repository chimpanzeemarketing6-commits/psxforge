#!/bin/bash
# Build PCSX-Redux and its OpenBIOS from source on Debian/Ubuntu, for
# tools/emutest. Needs root for apt-get. Usage: build_redux_linux.sh <dir>
# The build is large: allow an hour and a few GB of disk; -j2 keeps memory use down.
set -e
D=${1:-redux-build}
apt-get install -y -qq build-essential pkg-config git cmake ninja-build libcapstone-dev libfreetype-dev \
  libavcodec-dev libavformat-dev libavutil-dev libswresample-dev libcurl4-openssl-dev libuv1-dev zlib1g-dev \
  libx11-dev libxext-dev libgl1-mesa-dev libegl1-mesa-dev libwayland-dev libxkbcommon-dev libxcursor-dev \
  libxi-dev libxrandr-dev libxss-dev libxfixes-dev libxtst-dev libasound2-dev libpulse-dev libdbus-1-dev \
  libudev-dev xvfb gcc-mipsel-linux-gnu
mkdir -p "$D" && cd "$D"
if ! pkg-config --exists sdl3; then             # Redux needs SDL3, which older distros don't package
  [ -d SDL ] || git clone -q --depth 1 https://github.com/libsdl-org/SDL
  cmake -S SDL -B SDL/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DSDL_TESTS=OFF -DSDL_EXAMPLES=OFF
  cmake --build SDL/build && cmake --install SDL/build && ldconfig
fi
[ -d pcsx-redux ] || git clone -q --depth 1 https://github.com/grumpycoders/pcsx-redux
cd pcsx-redux
git submodule update --init --depth 1 --recursive -q
make -j2 pcsx-redux
make -C src/mips/openbios PREFIX=mipsel-linux-gnu FORMAT=elf32-tradlittlemips
echo "emulator: $PWD/pcsx-redux"
echo "BIOS:     $PWD/src/mips/openbios/openbios.bin"
