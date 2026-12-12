#!/bin/sh
# Build the host simulator for one exported project.
#   tools/hostsim/build.sh <PSn00bSDK prefix> <exported dir with scene_data.c> <out binary> [cc]
# cc defaults to "cc"; pass mipsel-linux-gnu-gcc to build a MIPS binary for qemu-mipsel.
set -e
SDK="$1"; SRC="$2"; OUT="$3"; CC="${4:-cc}"
HERE="$(cd "$(dirname "$0")" && pwd)"
INC="$SDK/include/libpsn00b"
TMP="$(mktemp -d)"
for h in psxgpu psxgte psxpad psxspu psxcd; do ln -s "$INC/$h.h" "$TMP/$h.h"; done
cp "$HERE/inline_c.h" "$HERE/psxapi.h" "$TMP/"
# hardware registers -> a fake memory block
sed -e 's|#define _ADDR8(addr).*|extern uint8_t hw_fake[]; \n#define _ADDR8(addr) ((volatile uint8_t *) (hw_fake + ((addr) \& 0xfffc)))|' \
    -e 's|#define _ADDR16(addr).*|#define _ADDR16(addr) ((volatile uint16_t *) (hw_fake + ((addr) \& 0xfffe)))|' \
    -e 's|#define _ADDR32(addr).*|#define _ADDR32(addr) ((volatile uint32_t *) (hw_fake + ((addr) \& 0xfffc)))|' \
    "$INC/hwregs_c.h" > "$TMP/hwregs_c.h"
EXTRA=""
case "$CC" in *mipsel*) EXTRA="-static -march=r3000 -mfp32 -mno-abicalls -fno-pic -mno-check-zero-division -fno-stack-protector";; esac
GAMEDAT="$(cd "$SRC" && pwd)/GAME.DAT"
$CC -O2 -w -I"$TMP" -I"$SRC" -I"$HERE/../../runtime" $EXTRA -DHOST_GAMEDAT="\"$GAMEDAT\"" -o "$OUT" "$HERE/host_main.c" "$SRC/scene_data.c"
rm -rf "$TMP"
