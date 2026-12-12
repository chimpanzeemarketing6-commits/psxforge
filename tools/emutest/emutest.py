#!/usr/bin/env python3
"""Boot a PSXForge disc in PCSX-Redux, press buttons on a schedule and save
VRAM snapshots as PNG (no GUI needed; on Linux wrap it in xvfb-run).

  python3 tools/emutest/emutest.py --redux ./pcsx-redux --bios openbios.bin \\
      --cue build/game.cue --out shots \\
      --plan "800:down:START 810:up:START 1000:vram:play 1100:quit"

Frames count emulated vertical blanks (60 a second on NTSC). Each "vram"
step writes <out>/<name>.png: the 640x480 area holding both display
buffers. --memcard keeps a memory card file between runs, so a second run
can test CONTINUE. The emulator's log is written to <out>/redux.log.
"""
import argparse, os, struct, subprocess, sys, zlib


def png(path, w, h, rgb):
    raw = b"".join(b"\0" + rgb[y * w * 3:(y + 1) * w * 3] for y in range(h))
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def vram_to_png(src, dst, w=640, h=480):
    data = open(src, "rb").read()
    out = bytearray()
    for y in range(h):
        row = data[y * 2048:y * 2048 + w * 2]
        for (v,) in struct.iter_unpack("<H", row):
            out += bytes(((v & 31) << 3, ((v >> 5) & 31) << 3, ((v >> 10) & 31) << 3))
    png(dst, w, h, bytes(out))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--redux", required=True, help="pcsx-redux executable")
    ap.add_argument("--bios", help="BIOS image (e.g. Redux's openbios.bin)")
    ap.add_argument("--cue", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--plan", required=True, help='"frame:action[:arg] ..."')
    ap.add_argument("--memcard", help="memory card file for slot 1 (created if missing)")
    ap.add_argument("--timeout", type=int, default=300)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    steps = []
    for item in a.plan.split():
        f, act, *arg = item.split(":")
        steps.append("{%d,%r,%r}" % (int(f), act, arg[0] if arg else ""))
    if not any(":quit" in s for s in a.plan.split()):
        sys.exit("the plan needs a quit step")
    prefix = os.path.join(os.path.abspath(a.out), "")
    lua = os.path.join(os.path.dirname(os.path.abspath(__file__)), "emutest.lua")
    cmd = [a.redux, "-no-ui", "-testmode", "-noupdate", "-iso=" + os.path.abspath(a.cue), "-run",
           "-exec", "OUT=%r; PLAN={%s}" % (prefix, ",".join(steps)), "-dofile=" + lua]
    if a.bios: cmd.insert(1, "-bios=" + os.path.abspath(a.bios))
    if a.memcard: cmd.insert(1, "-memcard1=" + os.path.abspath(a.memcard))
    with open(os.path.join(a.out, "redux.log"), "wb") as log:
        r = subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT, timeout=a.timeout)
    for f in sorted(os.listdir(a.out)):
        if f.endswith(".vram"):
            p = os.path.join(a.out, f)
            vram_to_png(p, p[:-5] + ".png"); os.remove(p)
            print("wrote", p[:-5] + ".png")
    sys.exit(r.returncode)


if __name__ == "__main__":
    main()
