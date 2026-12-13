#!/usr/bin/env python3
"""
PSXForge exporter: converts a PSXForge project (project.json, Y-up editor
space) into a ready-to-build PSn00bSDK project:

    <out>/CMakeLists.txt   build script (psn00bsdk_add_executable + CD image)
    <out>/iso.xml          mkpsxiso CD layout
    <out>/system.cnf       PS1 boot config
    <out>/engine.c/.h      the PSXForge runtime
    <out>/scene_data.c     all meshes, textures and scenes as C data

Usage:
    python3 export.py project.json out_dir [--build] [--sdk PATH] [--target mipsel-none-elf]
"""
import argparse
import base64
import json
import struct
import math
import os
import re
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import psxscript  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
# PSXFORGE_ROOT: where runtime/ and editor/static/ are (the desktop app sets it)
ROOT = os.environ.get("PSXFORGE_ROOT") or os.path.join(HERE, "..")
RUNTIME = os.path.join(ROOT, "runtime")

BEHAVIORS = ["static", "player", "spinner", "collect", "patrol", "goal", "mover", "hazard",
             "checkpoint", "spring", "key", "door", "trigger", "chaser", "falling", "coin", "part", "player2"]
ACTIONS = ["message", "enable", "disable", "toggle", "teleport", "scene", "sound",
           "checkpoint", "score", "life", "hurt", "clear", "music", "animate", "dialogue"]
ANIM_MODES = ["loop", "once", "pingpong"]
SFX_EVENTS = ["jump", "coin", "gem", "hurt", "stomp", "spring", "key", "door",
              "checkpoint", "clear", "select", "message", "1up"]
CAM_MODES = ["follow", "fixed", "side", "top"]
MAX_TEXTURES = 10
GAME_PERF_METER = 0x01   # engine.h GAME_* flags
GAME_DISC_DATA = 0x02
GAME_SAVES = 0x04
GAME_CONTINUE = 0x08
GAME_AUTOSAVE = 0x10
GAME_NO_HUD = 0x20
GAME_RPG = 0x40      # RPG controls: no jumping, no lives or game over
SAVE_CALL = re.compile(r"\b(save_game|load_game|has_save|save_slot|slot_used|peek_save)\s*\(")
SPU_RAM = 0x7f000 - 0x1010   # bytes available for samples
ONE = 4096


class ExportError(Exception):
    pass


# ---------------------------------------------------------------- helpers --

def clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def i16(v, what):
    v = jround(v)
    if v < -32768 or v > 32767:
        raise ExportError(f"{what} = {v} is out of the PS1's 16-bit range (-32768..32767)")
    return v


def deg_to_ang(d):
    return jround(d * ONE / 360.0) % ONE


def c_str(s):
    s = s.encode("ascii", "replace").decode("ascii")
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\f", "\\f") + '"'


def rgb(c, default=(128, 128, 128)):
    if not c:
        c = default
    return [clamp(jround(x), 0, 255) for x in c[:3]]


def normalize(v):
    l = math.sqrt(sum(x * x for x in v))
    return [x / l for x in v] if l > 1e-9 else [0.0, 0.0, 0.0]


def rot_matrix(rx, ry, rz):
    """Rx*Ry*Rz in radians (same order as PSn00bSDK RotMatrix)."""
    sx, cx = math.sin(rx), math.cos(rx)
    sy, cy = math.sin(ry), math.cos(ry)
    sz, cz = math.sin(rz), math.cos(rz)
    X = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]]
    Y = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]]
    Z = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]]

    def mul(a, b):
        return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]
    return mul(mul(X, Y), Z)


def apply(m, v):
    return [sum(m[i][k] * v[k] for k in range(3)) for i in range(3)]


def to_engine(v):
    """Editor space (right-handed, Y up, camera looks -Z) -> engine/GTE space
    (right-handed, Y down, camera looks +Z). This is a 180 degree rotation
    about X, so handedness and winding are preserved."""
    return [v[0], -v[1], -v[2]]


def sanitize_ident(name, maxlen=8):
    s = re.sub(r"[^A-Za-z0-9_]", "", name.upper().replace(" ", "_"))
    if not s or not s[0].isalpha():
        s = "GAME" + s
    return s[:maxlen]


# ---------------------------------------------------------------- textures --

def ps1_color(c, transparent=False):
    r, g, b = rgb(c)
    if transparent:
        return 0x0000
    v = (r >> 3) | ((g >> 3) << 5) | ((b >> 3) << 10)
    # 0x0000 is "transparent" on the PS1; set STP bit for opaque black
    return v if v != 0 else 0x8000


def export_texture(t, idx, disc=False):
    w, h = int(t["w"]), int(t["h"])
    if w % 4 or w > 256 or h > 256 or w < 4 or h < 1:
        raise ExportError(f"texture '{t.get('name')}' must be at most 256x256 with a width divisible by 4 (got {w}x{h})")
    pal = list(t.get("palette", []))[:16]
    while len(pal) < 16:
        pal.append([0, 0, 0])
    clut = [ps1_color(c) for c in pal]
    if t.get("transparent"):
        clut[0] = 0x0000
    pix = t["indices"]
    if len(pix) != w * h:
        raise ExportError(f"texture '{t.get('name')}' has {len(pix)} pixels, expected {w*h}")
    words = []
    for i in range(0, w * h, 8):
        word = 0
        for k in range(8):
            word |= (int(pix[i + k]) & 15) << (4 * k)
        words.append(word)
    if disc:
        # GAME.DAT blob: the packed pixels, then the 16-colour CLUT
        blob = struct.pack("<%dI" % len(words), *words) + struct.pack("<16H", *clut)
        return blob, f"\t{{ 0, 0, {w}, {h} }}"
    lines = [f"static const uint16_t tex{idx}_clut[16] = {{" + ",".join(f"0x{c:04x}" for c in clut) + "};"]
    body = ",\n".join(", ".join(f"0x{wd:08x}" for wd in words[i:i + 8]) for i in range(0, len(words), 8))
    lines.append(f"static const uint32_t tex{idx}_pix[{len(words)}] = {{\n{body}\n}};")
    return "\n".join(lines), f"\t{{ tex{idx}_pix, tex{idx}_clut, {w}, {h} }}"


# ------------------------------------------------------------------ sounds --
#
# Sounds are synthesized from a few parameters (kind "sfx" or "melody") or
# imported as 16-bit PCM (kind "pcm"). editor/static/js/audio.js contains the
# same synthesizer for previews; keep the two in sync.

DEFAULT_SOUNDS_PATH = os.path.join(ROOT, "editor", "static", "default_sounds.json")
SYNTH_RATE = 11025
NOTE_INDEX = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}


def load_default_sounds():
    with open(DEFAULT_SOUNDS_PATH) as f:
        return json.load(f)


def note_freq(tok):
    """'C#5' -> Hz. Returns None for rests."""
    m = re.fullmatch(r"([A-Ga-g])([#b]?)(-?\d)?", tok)
    if not m:
        return None
    n = NOTE_INDEX[m.group(1).upper()] + (1 if m.group(2) == "#" else -1 if m.group(2) == "b" else 0)
    octave = int(m.group(3)) if m.group(3) else 4
    midi = 12 * (octave + 1) + n
    return 440.0 * 2 ** ((midi - 69) / 12)


class Osc:
    def __init__(self, wave):
        self.wave, self.phase, self.seed, self.hold = wave, 0.0, 22222, 0.0

    def rand(self):
        self.seed = (self.seed * 1103515245 + 12345) & 0x7fffffff
        return self.seed / 0x3fffffff - 1.0

    def step(self, f, rate):
        prev = self.phase
        self.phase += f / rate
        if self.wave == "noise":
            if int(self.phase) != int(prev) or prev == 0:
                self.hold = self.rand()
            return self.hold
        fr = self.phase % 1.0
        if self.wave == "square":
            return 1.0 if fr < 0.5 else -1.0
        if self.wave == "triangle":
            return 1.0 - 4.0 * abs(fr - 0.5)
        if self.wave == "saw":
            return 2.0 * fr - 1.0
        return math.sin(2 * math.pi * fr)


def jround(x):
    """Round half up, like JavaScript's Math.round (Python's round() is half-even)."""
    return int(math.floor(x + 0.5))


def synth_sfx(d, rate):
    n = max(28, jround(float(d.get("dur", 0.2)) * rate))
    f0 = max(20.0, float(d.get("freq", 440)))
    f1 = max(20.0, float(d.get("freqEnd", f0)))
    att = max(1.0 / rate, float(d.get("attack", 0.005)))
    arp = d.get("arp") or [0]
    osc = Osc(d.get("wave", "square"))
    out = []
    for i in range(n):
        p = i / n
        f = f0 * (f1 / f0) ** p * 2 ** (arp[min(len(arp) - 1, int(p * len(arp)))] / 12.0)
        env = min(1.0, (i / rate) / att) * (1.0 - p)
        out.append(osc.step(f, rate) * env)
    return out


def synth_melody(d, rate):
    step = 60.0 / max(30.0, float(d.get("tempo", 240)))
    osc = Osc(d.get("wave", "square"))
    out = []
    for tok in str(d.get("notes", "")).split():
        tok, _, mul = tok.partition(":")
        try:
            k = float(mul) if mul else 1.0
        except ValueError:
            k = 1.0
        n = max(1, jround(step * k * rate))
        f = note_freq(tok)
        for i in range(n):
            if f is None:
                out.append(0.0)
                continue
            q = i / n
            env = min(1.0, (i / rate) / 0.004) * (1.0 - 0.5 * q)
            if q > 0.85:
                env *= (1.0 - q) / 0.15
            out.append(osc.step(f, rate) * env)
    return out or [0.0] * 28


C4_HZ = 261.6255653005986      # instruments are synthesized at C4 (MIDI 60)


def note_midi(tok):
    """'C#5' -> 73, or None for a rest / anything else."""
    m = re.fullmatch(r"([A-Ga-g])([#b]?)(-?\d)?", tok)
    if not m:
        return None
    n = NOTE_INDEX[m.group(1).upper()] + (1 if m.group(2) == "#" else -1 if m.group(2) == "b" else 0)
    octave = int(m.group(3)) if m.group(3) else 4
    return clamp(12 * (octave + 1) + n, 1, 127)


def song_notes(text):
    """A song track: 'C4 E4:2 - G4:4' -> [(midi or 0, steps)]. ':n' holds a
    note (or rest: '-', '.', 'r') for n steps. (Mirrored in audio.js.)"""
    out = []
    for tok in str(text or "").split():
        tok, _, mul = tok.partition(":")
        try:
            k = int(mul) if mul else 1
        except ValueError:
            k = 1
        out.append((note_midi(tok) or 0, clamp(k, 1, 255)))
    return out


def sound_root(snd):
    """MIDI note a sound plays at its own sample rate, when used as a song
    instrument. (Mirrored in audio.js.)"""
    r = note_midi(str(snd.get("root") or ""))
    if r:
        return r
    if snd.get("kind") == "sfx":
        f = max(20.0, float(snd.get("freq", 440)))
        return clamp(jround(69 + 12 * math.log2(f / 440.0)), 1, 127)
    return 60


def sound_pcm(snd):
    """Returns (int16 samples, rate) for a sound definition."""
    kind = snd.get("kind", "sfx")
    if kind in ("song", "cdda"):
        return [], SYNTH_RATE
    if kind == "instrument":
        d = dict(snd, freq=C4_HZ, freqEnd=C4_HZ, arp=None, dur=snd.get("dur", 0.6))
        fl = synth_sfx(d, SYNTH_RATE)
        return [clamp(jround(x * 29000), -32768, 32767) for x in fl], SYNTH_RATE
    if kind == "pcm":
        raw = base64.b64decode(snd.get("data", ""))
        n = len(raw) // 2
        return list(struct.unpack("<%dh" % n, raw[:n * 2])), int(snd.get("rate", 22050))
    rate = SYNTH_RATE
    fl = synth_melody(snd, rate) if kind == "melody" else synth_sfx(snd, rate)
    return [clamp(jround(x * 29000), -32768, 32767) for x in fl], rate


ADPCM_FILTERS = [(0, 0), (60, 0), (115, -52), (98, -55), (122, -60)]


def adpcm_encode(samples, loop):
    """Encode int16 samples to SPU ADPCM. Returns bytes padded to 64."""
    if len(samples) % 28:
        samples = samples + [0] * (28 - len(samples) % 28)
    if not samples:
        samples = [0] * 28
    nblocks = len(samples) // 28
    out = bytearray()
    s1 = s2 = 0
    for b in range(nblocks):
        blk = samples[b * 28:(b + 1) * 28]
        best = None
        for fi, (k1, k2) in enumerate(ADPCM_FILTERS):
            # choose a shift from the residual against the ideal signal
            p1, p2, peak = s1, s2, 0
            for x in blk:
                r = x - ((p1 * k1 + p2 * k2 + 32) >> 6)
                peak = max(peak, abs(r))
                p2, p1 = p1, x
            shift = 12
            while shift > 0 and peak * (1 << shift) > 7 * 4096:
                shift -= 1
            # quantize for real, tracking the decoder state
            p1, p2, err, nib = s1, s2, 0, []
            for x in blk:
                pred = (p1 * k1 + p2 * k2 + 32) >> 6
                q = int(round((x - pred) * (1 << shift) / 4096.0))
                q = clamp(q, -8, 7)
                d = clamp(((q << 12) >> shift) + pred, -32768, 32767)
                err += (x - d) * (x - d)
                nib.append(q & 15)
                p2, p1 = p1, d
            if best is None or err < best[0]:
                best = (err, fi, shift, nib, p1, p2)
        _, fi, shift, nib, s1, s2 = best
        flags = 0
        if loop and b == 0:
            flags |= 4
        if b == nblocks - 1:
            flags |= 3 if loop else 1
        out += bytes([shift | (fi << 4), flags])
        out += bytes(nib[i] | (nib[i + 1] << 4) for i in range(0, 28, 2))
    if len(out) % 64:
        out += bytes(64 - len(out) % 64)
    return bytes(out)


def resolve_sounds(project):
    """Returns (sound list, sfx-event -> name map)."""
    if "sounds" in project:
        defaults = None
        sounds = project.get("sounds") or []
        sfx = project.get("sfx")
        if sfx is None:
            defaults = load_default_sounds()
            sfx = defaults["sfx"]
    else:
        defaults = load_default_sounds()
        sounds, sfx = defaults["sounds"], defaults["sfx"]
    return sounds, sfx or {}


def sound_index(sounds, ref):
    """A sound is referenced by name (or index); returns -1 when missing."""
    if ref is None or ref == "" or ref == -1:
        return -1
    if isinstance(ref, int):
        return ref if 0 <= ref < len(sounds) else -1
    for i, s in enumerate(sounds):
        if s.get("name") == ref:
            return i
    return -1


SONG_TRACKS = 4


def export_song(snd, idx, sounds, warnings):
    """C for a sequenced song: note tables + PFSong + its PFSound entry."""
    tracks = (snd.get("tracks") or [])[:SONG_TRACKS]
    out, ptrs, counts, insts, vols, roots, length = [], [], [], [], [], [], 0
    for t in range(SONG_TRACKS):
        tr = tracks[t] if t < len(tracks) else None
        notes = song_notes(tr.get("notes")) if tr else []
        inst = sound_index(sounds, tr.get("instrument")) if tr else -1
        if tr and inst < 0 and notes:
            warnings.append(f"song '{snd.get('name')}' track {t + 1}: instrument '{tr.get('instrument')}' not found")
        if inst >= 0 and sounds[inst].get("kind") in ("song", "cdda"):
            warnings.append(f"song '{snd.get('name')}' track {t + 1}: a {sounds[inst].get('kind')} can't be an instrument")
            inst = -1
        if not notes:
            inst = -1
        if notes:
            out.append(f"static const PFNote song{idx}_{t}[{len(notes)}] = {{ "
                       + ", ".join(f"{{{n},{k}}}" for n, k in notes) + " };")
            length = max(length, sum(k for _, k in notes))
        ptrs.append(f"song{idx}_{t}" if notes else "0")
        counts.append(len(notes))
        insts.append(inst)
        vols.append(clamp(int((tr or {}).get("volume", 100)), 0, 127))
        roots.append(sound_root(sounds[inst]) if inst >= 0 else 60)
    tempo = clamp(int(snd.get("tempo", 480)), 30, 3600)
    out.append("static const PFSong song%d = { { %s }, { %s }, { %s }, { %s }, { %s }, %d, %d };" % (
        idx, ", ".join(ptrs), ", ".join(map(str, counts)), ", ".join(map(str, insts)),
        ", ".join(map(str, vols)), ", ".join(map(str, roots)), tempo, min(length, 65535)))
    vol = clamp(int(snd.get("volume", 100)), 0, 127)
    loop = 0 if snd.get("loop") is False else 1
    entry = f"\t{{ 0, 0, 0, {vol}, {loop}, SND_SONG, 0, 0, &song{idx} }}"
    return "\n".join(out), entry


def export_sound(snd, idx, disc=False):
    pcm, rate = sound_pcm(snd)
    loop = bool(snd.get("loop"))
    data = adpcm_encode(pcm, loop)
    vol = clamp(int(snd.get("volume", 100)), 0, 127)
    rate = clamp(rate, 1000, 44100)
    if disc:
        return data, f"\t{{ 0, {len(data)}, {rate}, {vol}, {1 if loop else 0} }}", len(data)
    words = struct.unpack("<%dI" % (len(data) // 4), data)
    body = ",\n".join(",".join(f"0x{w:08x}" for w in words[i:i + 8]) for i in range(0, len(words), 8))
    return (f"static const uint32_t snd{idx}[{len(words)}] = {{\n{body}\n}};",
            f"\t{{ snd{idx}, {len(data)}, {rate}, {vol}, {1 if loop else 0} }}", len(data))


# ------------------------------------------------------------------ meshes --

def triangulate(faces):
    """Faces may be polygons (fan triangulate)."""
    out = []
    for f in faces:
        vs = f["v"]
        uvs = f.get("uv") or [[0, 0]] * len(vs)
        for k in range(1, len(vs) - 1):
            out.append({**f, "v": [vs[0], vs[k], vs[k + 1]], "uv": [uvs[0], uvs[k], uvs[k + 1]]})
    return out


def export_mesh(m, idx, textures, warnings, disc=False):
    verts = m["verts"]
    if not verts:
        raise ExportError(f"mesh '{m.get('name')}' has no vertices")
    tex = m.get("texture", -1)
    if tex is None or tex < 0 or tex >= len(textures):
        tex = -1
    tw, th = (textures[tex]["w"], textures[tex]["h"]) if tex >= 0 else (1, 1)

    vlines, vbin, fbin = [], [], []
    radius = 0
    for i, v in enumerate(verts):
        e = to_engine(v)
        x, y, z = (i16(c, f"mesh '{m.get('name')}' vertex {i}") for c in e)
        vlines.append(f"{{{x},{y},{z},0}}")
        vbin.append(struct.pack("<4h", x, y, z, 0))
        radius = max(radius, math.sqrt(x * x + y * y + z * z))

    flags_base = 0
    if m.get("doubleSided"):
        flags_base |= 1
    if m.get("unlit"):
        flags_base |= 2
    if m.get("semiTransparent"):
        flags_base |= 4
    if m.get("floor"):
        flags_base |= 8

    flines = []
    for f in triangulate(m["faces"]):
        a, b, c = f["v"]
        pa, pb, pc = verts[a], verts[b], verts[c]
        # Normal in editor space (CCW front faces), converted to engine space.
        # After conversion CCW faces project with a negative GTE NCLIP.
        u = [pb[i] - pa[i] for i in range(3)]
        w = [pc[i] - pa[i] for i in range(3)]
        n = normalize([u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]])
        n = to_engine(n)
        nx, ny, nz = (jround(x * ONE) for x in n)
        col = rgb(f.get("color") or m.get("color"), (200, 200, 200))
        if tex >= 0:
            col = [int(x * 128 / 255) for x in col]  # 128 = neutral for textured prims
        uvs = []
        for uv in f["uv"]:
            uu = clamp(jround(float(uv[0]) * (tw - 1)), 0, 255)
            vv = clamp(jround((1.0 - float(uv[1])) * (th - 1)), 0, 255)
            uvs += [uu, vv]
        flines.append(f"{{{{{a},{b},{c}}},{{{','.join(map(str, uvs))}}},{col[0]},{col[1]},{col[2]},{flags_base},{nx},{ny},{nz}}}")
        fbin.append(struct.pack("<3H6B4B3h", a, b, c, *uvs, col[0], col[1], col[2], flags_base, nx, ny, nz))

    if len(flines) > 3000:
        warnings.append(f"mesh '{m.get('name')}' has {len(flines)} triangles; the PS1 is happiest under ~1500 per frame")

    if disc:
        # verts/faces are filled in when a scene that uses the mesh is loaded from GAME.DAT
        return (b"".join(vbin), b"".join(fbin)), f"\t{{ 0, 0, {len(vlines)}, {len(flines)}, {tex}, {int(radius) + 1} }}"
    data = (f"static const SVECTOR mesh{idx}_v[{len(vlines)}] = {{\n\t" + ",\n\t".join(vlines) + "\n};\n"
            f"static const PFFace mesh{idx}_f[{len(flines)}] = {{\n\t" + ",\n\t".join(flines) + "\n};")
    entry = f"\t{{ mesh{idx}_v, mesh{idx}_f, {len(vlines)}, {len(flines)}, {tex}, {int(radius) + 1} }}"
    return data, entry


def mesh_bounds(m, rot, scale):
    """AABB of a mesh after rotation+scale, in engine space."""
    R = rot_matrix(*[math.radians(a) for a in rot])
    lo, hi = [1e9] * 3, [-1e9] * 3
    for v in m["verts"]:
        p = to_engine([x * scale for x in apply(R, v)])
        for i in range(3):
            lo[i] = min(lo[i], p[i])
            hi[i] = max(hi[i], p[i])
    return lo, hi


def slope_dir(m, rot, scale):
    """Which way a ramp's top rises in engine space: 1 +x, 2 -x, 3 +z, 4 -z
    (the highest vertices sit on the high side). Mirrors compile.js slopeDir()."""
    if not m.get("verts"):
        return 3
    R = rot_matrix(*[math.radians(a) for a in rot])
    pts = [to_engine([x * scale for x in apply(R, v)]) for v in m["verts"]]
    lo, hi = mesh_bounds(m, rot, scale)
    top = [p for p in pts if p[1] <= lo[1] + 0.5]
    dx = sum(p[0] for p in top) / len(top) - (lo[0] + hi[0]) / 2
    dz = sum(p[2] for p in top) / len(top) - (lo[2] + hi[2]) / 2
    if abs(dx) >= abs(dz):
        return 1 if dx >= 0 else 2
    return 3 if dz >= 0 else 4


# ---------------------------------------------------------------- entities --

def export_entity(e, meshes, warnings, action_range=(0, 0), extra=(-1, -1, 0, 0, 0), anims=()):
    beh = e.get("behavior", "static")
    if beh not in BEHAVIORS:
        raise ExportError(f"entity '{e.get('name')}' has unknown behaviour '{beh}'")
    bidx = BEHAVIORS.index(beh)
    mesh = e.get("mesh", -1)
    if mesh is None or mesh >= len(meshes):
        mesh = -1
    flags = 0
    if e.get("solid"):
        flags |= 1
    if e.get("hidden"):
        flags |= 2
    if e.get("stompable"):
        flags |= 4
    if e.get("startDisabled"):
        flags |= 8
    if e.get("shadow"):
        flags |= 16
    if e.get("anim") and e.get("animStopped"):
        flags |= 32
    pos = to_engine(e.get("pos", [0, 0, 0]))
    rot = e.get("rot", [0, 0, 0])
    scale = float(e.get("scale", 1.0))
    if scale <= 0 or scale > 7.9:
        raise ExportError(f"entity '{e.get('name')}' scale must be between 0 and 7.9")

    # Collision box
    box = e.get("box")
    if box:
        c = to_engine(box["center"])
        hx, hy, hz = box["half"]
    elif mesh >= 0:
        lo, hi = mesh_bounds(meshes[mesh], rot, scale)
        c = [(lo[i] + hi[i]) / 2 for i in range(3)]
        hx, hy, hz = [(hi[i] - lo[i]) / 2 for i in range(3)]
    else:
        size = (e.get("params") or {}).get("size") or [64, 64, 64]
        hx, hy, hz = [abs(float(x)) / 2 for x in size[:3]]
        c = [0, -hy, 0]   # zone sits on the entity's position

    # Flat meshes (ground planes) get a box at least 32 units thick, extended
    # downwards (+Y in engine space), so fast falls can't tunnel through.
    if hy < 16:
        c = [c[0], c[1] + (16 - hy), c[2]]
        hy = 16

    prm = e.get("params", {}) or {}
    p = [0, 0, 0, 0]
    if beh in ("player", "player2"):
        p = [prm.get("speed", 6), prm.get("jump", 14), 0, 0]
    elif beh == "spinner":
        p = [round(prm.get("speed", 3) * ONE / 360), 0, 0, 0]
    elif beh in ("patrol", "mover"):
        off = to_engine(prm.get("offset", [0, 0, 0]))
        p = [off[0], off[1], off[2], prm.get("speed", 16)]
    elif beh == "goal":
        p = [1 if prm.get("alwaysOpen") else 0, 0, 0, 0]
    elif beh == "spring":
        p = [prm.get("power", 22), 0, 0, 0]
    elif beh in ("key", "door"):
        p = [clamp(int(prm.get("color", 0)), 0, 7), 0, 0, 0]
    elif beh == "trigger":
        p = [action_range[0], action_range[1],
             (1 if prm.get("once", True) else 0) | (2 if prm.get("pressX") else 0), 0]
    elif beh == "chaser":
        p = [prm.get("range", 600), prm.get("speed", 3), 0, 0]
    elif beh == "falling":
        p = [prm.get("delay", 30), 0, 0, 0]
    elif beh == "coin":
        p = [prm.get("score", 10), 0, 0, 0]
    elif beh == "part":
        names_a = [a.get("name") for a in anims]
        p = [names_a.index(prm[k]) + 1 if prm.get(k) in names_a else 0 for k in ("idle", "move", "air")] + [0]
    slope = beh == "static" and e.get("solid") and e.get("slope")
    push = beh == "static" and e.get("solid") and e.get("pushable") and not slope
    if slope:
        p[2] = slope_dir(meshes[mesh], rot, scale) if mesh >= 0 else 3
        flags |= 0x80
    if push:
        flags |= 0x40

    what = f"entity '{e.get('name')}'"
    pos = [jround(x) for x in pos]
    vals = [mesh, bidx, flags, *pos,
            deg_to_ang(rot[0]), -deg_to_ang(rot[1]) % ONE, -deg_to_ang(rot[2]) % ONE,
            i16(scale * ONE, what + " scale"),
            *[i16(x, what + " box") for x in c],
            *[max(1, i16(x, what + " box")) for x in (hx, hy, hz)],
            *[i16(x, what + " param") for x in p]]
    vals += list(extra)
    return ("\t{ %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, %d, {%d, %d, %d, %d}, %d, %d, %d, %d, %d }"
            % tuple(vals)), beh


def wrap_text(text, width=36, lines=4):
    out = []
    for para in str(text).upper().split("\n"):
        cur = ""
        for w in para.split():
            while len(w) > width:
                if cur:
                    out.append(cur)
                    cur = ""
                out.append(w[:width])
                w = w[width:]
            if cur and len(cur) + 1 + len(w) > width:
                out.append(cur)
                cur = w
            else:
                cur = (cur + " " + w) if cur else w
        out.append(cur)
    return "\n".join(out[:lines])


def export_actions(e, names, sounds, scenes, strings, warnings):
    """Compile an entity's action list. Returns PFAction initializers."""
    out = []
    what = f"entity '{e.get('name')}'"
    for a in e.get("actions") or []:
        t = a.get("type", "message")
        if t not in ACTIONS:
            raise ExportError(f"{what} has an unknown action '{t}'")
        target, va, vb, vc = -1, 0, 0, 0
        if t in ("enable", "disable", "toggle", "animate"):
            target = names.get(a.get("target"), -1)
            if target < 0:
                warnings.append(f"{what}: action '{t}' targets missing entity '{a.get('target')}'")
        elif t == "message":
            va = len(strings)
            strings.append(wrap_text(a.get("text", "")))
            vb = clamp(int(a.get("frames", 180)), 0, 32767)
        elif t in ("teleport", "checkpoint"):
            va, vb, vc = (i16(x, what + " action position") for x in to_engine(a.get("pos", [0, 0, 0])))
        elif t == "dialogue":
            va = len(strings)
            strings.append(str(a.get("speaker", "")).upper().strip()[:psxscript.DIALOGUE_NAME])
            vb = len(strings)
            strings.append(psxscript.wrap_pages(a.get("text", "")))
        elif t == "scene":
            va = clamp(int(a.get("scene", 0)), 0, max(0, len(scenes) - 1))
        elif t in ("sound", "music"):
            va = sound_index(sounds, a.get("sound"))
            if va < 0 and t == "sound":
                warnings.append(f"{what}: action plays missing sound '{a.get('sound')}'")
        elif t in ("score", "life"):
            va = i16(a.get("amount", 100 if t == "score" else 1), what + " action amount")
        out.append("\t{ %d, 0, %d, %d, %d, %d }" % (ACTIONS.index(t), target, va, vb, vc))
    return out


MAX_DEPTH = 15


def scene_tree(elist, warnings=None):
    """Resolve each entity's parent (by name) to an index and its depth in the
    scene tree. Mirrored by compile.js sceneTree()."""
    names = {}
    for i, e in enumerate(elist):
        names.setdefault(e.get("name"), i)
    parent = []
    for i, e in enumerate(elist):
        pn = e.get("parent")
        pi = names.get(pn, -1) if pn else -1
        if pn and pi < 0 and warnings is not None:
            warnings.append(f"'{e.get('name')}' has a parent '{pn}' that isn't in the scene")
        if e.get("behavior") in ("player", "player2") or pi == i:
            pi = -1
        parent.append(pi)
    depth = [0] * len(elist)
    for i in range(len(elist)):
        d, j = 0, i
        while parent[j] >= 0:
            j = parent[j]
            d += 1
            if d > MAX_DEPTH:
                raise ExportError(f"'{elist[i].get('name')}' is nested too deep in the scene tree, or is its own ancestor")
        depth[i] = d
    return parent, depth


def compile_scripts(project, sounds):
    """Compile every script in the project. Raises ExportError on the first error."""
    out = []
    names = [snd.get("name") for snd in sounds]
    for sc in project.get("scripts") or []:
        r = psxscript.compile_script(sc.get("source", ""), names)
        if not r["ok"]:
            err = r["errors"][0]
            raise ExportError(f"script '{sc.get('name')}' line {err['line']}: {err['msg']}")
        r["name"] = sc.get("name", "script")
        out.append(r)
    return out


def export_script(r, idx):
    code = r["code"] or [psxscript.OP["NOP"]]
    body = ",\n".join(",".join(str(b) for b in code[i:i + 24]) for i in range(0, len(code), 24))
    parts = [f"static const uint8_t script{idx}_code[{len(code)}] = {{\n{body}\n}};"]
    funcs = r["funcs"]
    if funcs:
        parts.append(f"static const PFFunc script{idx}_funcs[{len(funcs)}] = {{ " +
                     ", ".join("{ %d, %d, %d }" % (f["addr"], f["nargs"], f["nlocals"]) for f in funcs) + " };")
    if r["strings"]:
        parts.append(f"static const char *const script{idx}_strs[{len(r['strings'])}] = {{\n\t" +
                     ",\n\t".join(c_str(x) for x in r["strings"]) + "\n};")
    cb = [r["callbacks"][n] for n in psxscript.CALLBACKS]
    entry = "\t{ %s, script%d_code, %d, %s, %d, %d, {%s}, %s, %d }" % (
        c_str(r["name"][:32]), idx, len(code), f"script{idx}_funcs" if funcs else "0", len(funcs),
        len(r["vars"]), ",".join(map(str, cb)), f"script{idx}_strs" if r["strings"] else "0", len(r["strings"]))
    return "\n".join(parts), entry


def script_var_values(r, e):
    """Initial values of an entity's script variables: defaults, with the
    entity's overrides for exported ones."""
    over = e.get("vars") or {}
    vals = []
    for v in r["vars"]:
        x = v["default"]
        if v["export"] and v["name"] in over:
            try:
                x = psxscript.i32(jround(float(over[v["name"]])))
            except (TypeError, ValueError, OverflowError):
                pass
        vals.append(x)
    return vals


MAX_POOL = 64


def expand_pools(elist):
    """An entity with "pool": N becomes N copies with the same name that start
    disabled; script spawn("Name", x, y, z) wakes them. Mirrored by compile.js."""
    out = []
    for e in elist:
        try:
            n = 0 if e.get("behavior") in ("player", "player2") else max(0, min(MAX_POOL, int(float(e.get("pool") or 0))))
        except (TypeError, ValueError, OverflowError):
            n = 0
        if not n:
            out.append(e)
            continue
        for _ in range(n):
            c = dict(e, startDisabled=True)
            c.pop("pool", None)
            out.append(c)
    return out


def export_scene(s, idx, meshes, warnings, sounds=(), scenes=(), scripts=(), anims=(), rpg=False):
    ents = []
    behs = []
    elist = expand_pools(s.get("entities", []))
    names = {}
    for i, e in enumerate(elist):
        names.setdefault(e.get("name"), i)
    parent, depth = scene_tree(elist, warnings)
    script_names = [r["name"] for r in scripts]
    var_init = []
    actions, strings = [], []
    for ei, e in enumerate(elist):
        sidx, voff = -1, 0
        if e.get("script"):
            if e["script"] in script_names:
                sidx = script_names.index(e["script"])
                voff = len(var_init)
                var_init += script_var_values(scripts[sidx], e)
            else:
                warnings.append(f"'{e.get('name')}' uses a missing script '{e['script']}'")
        rng = (0, 0)
        if e.get("behavior") == "trigger":
            acts = export_actions(e, names, sounds, scenes, strings, warnings)
            rng = (len(actions), len(acts))
            actions += acts
            if not acts:
                warnings.append(f"trigger '{e.get('name')}' has no actions")
        anim = 0
        if e.get("anim"):
            names_a = [a.get("name") for a in anims]
            if e["anim"] in names_a:
                anim = names_a.index(e["anim"]) + 1
            else:
                warnings.append(f"'{e.get('name')}' uses a missing animation '{e['anim']}'")
        line, beh = export_entity(e, meshes, warnings, rng, (parent[ei], sidx, voff, depth[ei], anim), anims)
        ents.append(line)
        behs.append(beh)
    if not ents:
        raise ExportError(f"scene '{s.get('name')}' has no entities")
    if "player" not in behs:
        warnings.append(f"scene '{s.get('name')}' has no player entity; the camera will be fixed")
    if not rpg and "goal" not in behs and not any("clear" in str(e.get("actions")) for e in elist):
        warnings.append(f"scene '{s.get('name')}' has no goal; the player can't finish it")
    if len(ents) > 256:
        raise ExportError(f"scene '{s.get('name')}' has more than 256 entities")

    L = normalize(to_engine(s.get("lightDir", [0.4, 1.0, -0.3])))
    cam = s.get("camera", {}) or {}
    cpos = to_engine(cam.get("pos", [0, 400, -800]))
    mode = cam.get("mode", "follow")
    mode = CAM_MODES.index(mode) if mode in CAM_MODES else 0
    fog = s.get("fog") or {}
    fog_on = 1 if fog.get("on") else 0
    fog_near = int(fog.get("near", 1500))
    fog_far = max(fog_near + 1, int(fog.get("far", 4000)))
    parts = [f"static const PFEntityDef scene{idx}_ents[{len(ents)}] = {{\n" + ",\n".join(ents) + "\n};"]
    act_ref = str_ref = "0"
    if actions:
        parts.append(f"static const PFAction scene{idx}_acts[{len(actions)}] = {{\n" + ",\n".join(actions) + "\n};")
        act_ref = f"scene{idx}_acts"
    if strings:
        parts.append(f"static const char *const scene{idx}_strs[{len(strings)}] = {{\n\t" +
                     ",\n\t".join(c_str(x) for x in strings) + "\n};")
        str_ref = f"scene{idx}_strs"
    if len(var_init) > 4096:
        raise ExportError(f"scene '{s.get('name')}' has {len(var_init)} script variables (max 4096)")
    var_ref = "0"
    if var_init:
        parts.append(f"static const int32_t scene{idx}_vars[{len(var_init)}] = {{ " + ", ".join(map(str, var_init)) + " };")
        var_ref = f"scene{idx}_vars"
    parts.append(f"static const char *const scene{idx}_names[{len(elist)}] = {{\n\t" +
                 ",\n\t".join(c_str(e.get("name", "")) for e in elist) + "\n};")
    bg, amb = rgb(s.get("bg"), (40, 40, 80)), rgb(s.get("ambient"), (90, 90, 110))
    entry = ("\t{ %s, scene%d_ents, %d, {%d,%d,%d}, {%d,%d,%d}, {%d,%d,%d}, %d, %d, %d, %d, {%d,%d,%d}, %d, %d, "
             "%d, {%d,%d,%d}, %d, %d, %d, %d, %s, %d, %s, %d, %s, %d, %d, scene%d_names }" % (
        c_str(s.get("name", f"Scene {idx+1}")[:38]), idx, len(ents), *bg, *amb,
        *[jround(x * ONE) for x in L],
        mode, int(cam.get("dist", 500)), int(cam.get("height", 220)),
        -deg_to_ang(float(cam.get("yaw", 0))) % ONE,
        *[jround(x) for x in cpos],
        int(-s.get("killY", -1500)), int(s.get("drawDist", 8000)),
        fog_on, *rgb(fog.get("color"), (110, 110, 130)), fog_near, fog_far,
        clamp(int(s.get("timeLimit", 0) or 0), 0, 9999), sound_index(sounds, s.get("music")),
        act_ref, len(actions), str_ref, len(strings), var_ref, len(var_init), max(depth or [0]), idx))
    return "\n".join(parts), entry


# ------------------------------------------------------------------- main --

def generate_scene_data(project):
    warnings = []
    textures = project.get("textures", [])
    meshes = project.get("meshes", [])
    scenes = project.get("scenes", [])
    if len(textures) > MAX_TEXTURES:
        raise ExportError(f"at most {MAX_TEXTURES} textures are supported (got {len(textures)})")
    if not scenes:
        raise ExportError("the project has no scenes")

    disc = bool(project.get("discData"))
    parts = ["/* Generated by PSXForge. Do not edit; re-export from the editor. */",
             "#include <stdint.h>", "#include <psxgte.h>", '#include "engine.h"', ""]
    tex_entries, mesh_entries, scene_entries = [], [], []
    tex_blobs, mesh_blobs, snd_blobs = [], [], []
    for i, t in enumerate(textures):
        d, e = export_texture(t, i, disc)
        (tex_blobs if disc else parts).append(d)
        tex_entries.append(e)
    for i, m in enumerate(meshes):
        d, e = export_mesh(m, i, textures, warnings, disc)
        (mesh_blobs if disc else parts).append(d)
        mesh_entries.append(e)
    sounds, sfx = resolve_sounds(project)
    snd_entries, snd_bytes = [], 0
    cd_track = 1                  # track 1 is the data track
    for i, snd in enumerate(sounds):
        kind = snd.get("kind")
        if kind in ("song", "cdda"):
            if kind == "song":
                c, e = export_song(snd, i, sounds, warnings)
                parts.append(c)
            else:
                cd_track += 1
                if cd_track > 99:
                    raise ExportError("a CD holds at most 98 audio tracks")
                vol = clamp(int(snd.get("volume", 100)), 0, 127)
                e = f"\t{{ 0, 0, 0, {vol}, {0 if snd.get('loop') is False else 1}, SND_CDDA, {cd_track}, 0, 0 }}"
            if disc:
                snd_blobs.append(b"")
            snd_entries.append(e)
            continue
        d, e, n = export_sound(snd, i, disc)
        (snd_blobs if disc else parts).append(d)
        snd_entries.append(e)
        snd_bytes += n
    if snd_bytes > SPU_RAM:
        raise ExportError(f"sounds need {snd_bytes // 1024} KB of SPU RAM but only {SPU_RAM // 1024} KB is available; "
                          "shorten music or lower its sample rate")
    scripts = compile_scripts(project, sounds)
    script_entries = []
    for i, r in enumerate(scripts):
        d, e = export_script(r, i)
        parts.append(d)
        script_entries.append(e)
        for w in r["warnings"]:
            warnings.append(f"script '{r['name']}' line {w['line']}: {w['msg']}")
    for i, s in enumerate(scenes):
        d, e = export_scene(s, i, meshes, warnings, sounds, scenes, scripts, project.get("anims") or [],
                            rpg=project.get("style") == "rpg")
        parts.append(d)
        scene_entries.append(e)

    refs = {}

    def table(ctype, name, entries):
        # an empty table is a null pointer (a pointer variable isn't a constant initializer)
        refs[name] = name if entries else "0"
        if not entries:
            return f"/* no {name} */"
        return f"static const {ctype} {name}[{len(entries)}] = {{\n" + ",\n".join(entries) + "\n};"

    parts.append(table("PFTexture", "textures", tex_entries))
    parts.append(table("PFMesh", "meshes", mesh_entries))
    parts.append(table("PFScene", "scenes", scene_entries))
    parts.append(table("PFSound", "sounds", snd_entries))
    parts.append(table("PFScript", "scripts", script_entries))
    anim_c, nanims = export_anims(project, warnings)
    parts.append(anim_c)
    refs["anims"] = "anims" if nanims else "0"
    gamedat = None
    if disc:
        gamedat, disc_c = build_gamedat(scenes, meshes, tex_blobs, snd_blobs, mesh_blobs)
        parts.append(disc_c)
    else:
        parts.append("const PFDisc pf_disc = { 0, 0, 0, 0, 0, 0 };")
    parts.append(save_c(project))
    tb = rgb(project.get("titleBg"), (20, 10, 40))
    sfx_idx = [sound_index(sounds, sfx.get(ev)) for ev in SFX_EVENTS]
    parts.append("const PFGame pf_game = { %s, %s, %s, %d, %s, %d, scenes, %d, %d, {%d,%d,%d}, "
                 "%s, %d, {%s}, %d, %s, %d, %d, %s, %d };" % (
        c_str(project.get("title", project.get("name", "PSXFORGE GAME"))[:24]),
        c_str(project.get("subtitle", "MADE WITH PSXFORGE")[:36]),
        refs["meshes"], len(mesh_entries), refs["textures"], len(tex_entries), len(scene_entries),
        clamp(int(project.get("lives", 3)), 1, 99), *tb,
        refs["sounds"], len(snd_entries), ",".join(map(str, sfx_idx)), sound_index(sounds, project.get("titleMusic")),
        refs["scripts"], len(script_entries), game_flags(project), refs["anims"], nanims))
    return "\n\n".join(parts) + "\n", warnings, gamedat


def anim_keys(clip):
    """A clip's keys sorted by frame, starting at frame 0, and its length.
    (Mirrored by compile.js animKeys.)"""
    keys = sorted((k for k in clip.get("keys") or []), key=lambda k: int(k.get("t", 0)))
    keys = [k for k in keys if int(k.get("t", 0)) >= 0]
    if not keys or int(keys[0].get("t", 0)) > 0:
        keys = [{"t": 0}] + keys
    last = int(keys[-1].get("t", 0))
    length = clamp(int(clip.get("length") or last or 1), 1, 65535)
    return keys, length


def export_anims(project, warnings):
    clips = project.get("anims") or []
    if len(clips) > 255:
        raise ExportError("a game can have at most 255 animations")
    if not clips:
        return "/* no anims */", 0
    out, tab = [], []
    for i, c in enumerate(clips):
        what = f"animation '{c.get('name')}'"
        keys, length = anim_keys(c)
        rows = []
        for k in keys:
            px, py, pz = to_engine(k.get("pos") or [0, 0, 0])
            r = k.get("rot") or [0, 0, 0]
            rows.append("{ %d, %d, %d, %d, %d, %d, %d, %d }" % (
                clamp(int(k.get("t", 0)), 0, 65535),
                i16(jround(px), what), i16(jround(py), what), i16(jround(pz), what),
                *(i16(sg * jround(float(d) * ONE / 360.0), what + " rotation (at most 8 turns)") for sg, d in zip((1, -1, -1), r)),
                i16(jround(float(k.get("scale", 1)) * ONE), what + " scale")))
        out.append(f"static const PFKey anim{i}_k[{len(rows)}] = {{ " + ", ".join(rows) + " };")
        mode = c.get("mode", "loop")
        tab.append("\t{ anim%d_k, %d, %d, %d, %d }" % (i, len(rows), length,
                   ANIM_MODES.index(mode) if mode in ANIM_MODES else 0, 1 if c.get("smooth") else 0))
    out.append(f"static const PFAnim anims[{len(tab)}] = {{\n" + ",\n".join(tab) + "\n};")
    return "\n".join(out), len(tab)


def game_flags(project):
    saves = project.get("saves") or ""
    return ((GAME_PERF_METER if project.get("perfMeter") else 0) |
            (GAME_DISC_DATA if project.get("discData") else 0) |
            (GAME_SAVES if uses_card(project) else 0) |
            (GAME_CONTINUE if saves in ("continue", "auto") else 0) |
            (GAME_AUTOSAVE if saves == "auto" else 0) |
            (GAME_NO_HUD if project.get("hideHud") or project.get("style") == "rpg" else 0) |
            (GAME_RPG if project.get("style") == "rpg" else 0))


def uses_card(project):
    """The memory card is set up when Game settings turn saves on or a script
    calls save_game(), load_game(), has_save() or a slot function. (Mirrored in game.js.)"""
    if (project.get("saves") or "") in ("continue", "auto"):
        return True
    return any(SAVE_CALL.search(sc.get("source", "")) for sc in project.get("scripts") or [])


def sjis_title(text):
    """Memory card titles are Shift-JIS: ASCII -> full-width, 32 chars max."""
    out = bytearray()
    for ch in text.upper()[:32]:
        o = ord(ch)
        if ch == " ":
            out += b"\x81\x40"
        elif "0" <= ch <= "9":
            out += bytes((0x82, 0x4F + o - 48))
        elif "A" <= ch <= "Z":
            out += bytes((0x82, 0x60 + o - 65))
        else:
            sym = {"-": 0x5D, ".": 0x44, ",": 0x43, "!": 0x49, "?": 0x48, ":": 0x46, "'": 0x66,
                   "&": 0x95, "/": 0x5E, "(": 0x69, ")": 0x6A, "+": 0x7B}.get(ch)
            out += bytes((0x81, sym)) if sym else b"\x81\x40"
    return bytes(out[:64]).ljust(64, b"\0")


# 16x16 save icon: the four pad shapes on the title background (1 = bg, 2-5 shapes)
SAVE_ICON = [
    "1111111111111111",
    "1112111111444111",
    "1122211114111411",
    "1122211114111411",
    "1222221114111411",
    "1222221111444111",
    "1111111111111111",
    "1111111111111111",
    "1311131155555511",
    "1131311151111511",
    "1113111151111511",
    "1131311151111511",
    "1311131151111511",
    "1111111155555511",
    "1111111111111111",
    "1111111111111111",
]


def save_name(project):
    title = project.get("title") or project.get("name") or "PSXFORGE"
    tag = re.sub(r"[^A-Z0-9]", "", title.upper())[:8] or "PSXFORGE"
    num = sum((i + 1) * ord(c) for i, c in enumerate(title)) % 100000
    return f"bu00:BASLUS-{num:05d}{tag}"


def save_header(project):
    """pf_save_head: the 'SC' title frame + 16-colour 16x16 icon frame."""
    def c15(rgb_):
        r, g, b = (v >> 3 for v in rgb_)
        return r | (g << 5) | (b << 10) | 0x8000
    bg = rgb(project.get("titleBg"), (20, 10, 40))
    pal = [0, c15(bg), c15((90, 200, 120)), c15((230, 80, 90)), c15((120, 140, 255)), c15((230, 120, 220))]
    pal += [0] * (16 - len(pal))
    head = bytearray(256)
    head[0:4] = b"SC\x11\x01"                      # magic, 1-frame icon, 1 block
    title = project.get("title") or project.get("name") or "PSXFORGE GAME"
    head[4:68] = sjis_title(title)
    head[0x60:0x80] = struct.pack("<16H", *pal)
    for y, row in enumerate(SAVE_ICON):
        for x in range(0, 16, 2):
            head[128 + y * 8 + x // 2] = int(row[x]) | (int(row[x + 1]) << 4)
    return bytes(head)


def save_c(project):
    if not uses_card(project):
        return 'const char pf_save_name[] = "";\nconst uint8_t pf_save_head[256] = { 0 };'
    head = save_header(project)
    rows = [", ".join(str(b) for b in head[i:i + 32]) for i in range(0, 256, 32)]
    return ("const char pf_save_name[] = %s;\nconst uint8_t pf_save_head[256] = {\n%s\n};"
            % (c_str(save_name(project)), ",\n".join(rows)))


SECTOR = 2048


def build_gamedat(scenes, meshes, tex_blobs, snd_blobs, mesh_blobs):
    """GAME.DAT: every texture and sound, then one mesh pack per scene with the
    meshes that scene uses. Each blob starts on a CD sector. Returns the file
    and the C tables (sector offsets and sizes) that go into scene_data.c."""
    out = bytearray()

    def add(blob):
        lba = len(out) // SECTOR
        out.extend(blob)
        out.extend(b"\0" * (-len(out) % SECTOR))
        return f"{{ {lba}, {len(blob)} }}"

    tex = [add(b) for b in tex_blobs]
    snd = [add(b) for b in snd_blobs]
    packs, biggest = [], 0
    for s in scenes:
        used = sorted({e.get("mesh", -1) for e in expand_pools(s.get("entities", []))} & set(range(len(meshes))))
        # header: count, then per mesh {index, pad, verts offset, faces offset}; arrays 4-byte aligned
        off = 4 + 12 * len(used)
        table, data = [], bytearray()
        for mi in used:
            v, f = mesh_blobs[mi]
            voff = off + len(data); data += v; data += b"\0" * (-len(data) % 4)
            foff = off + len(data); data += f; data += b"\0" * (-len(data) % 4)
            table.append(struct.pack("<HHII", mi, 0, voff, foff))
        pack = struct.pack("<I", len(used)) + b"".join(table) + bytes(data)
        biggest = max(biggest, len(pack))
        packs.append(add(pack))
    # The load buffer holds the biggest scene pack, a whole texture, and sound chunks.
    biggest_tex = max([len(b) for b in tex_blobs] + [0])
    heap = max(biggest, biggest_tex, 8 * SECTOR)
    heap += -heap % SECTOR

    def tab(name, rows):
        if not rows:
            return f"/* no {name} */", "0"
        return f"static const PFBlob {name}[{len(rows)}] = {{ " + ", ".join(rows) + " };", name

    c, refs = [], []
    for name, rows in (("disc_tex", tex), ("disc_snd", snd), ("disc_scene", packs)):
        d, r = tab(name, rows)
        c.append(d)
        refs.append(r)
    c.append(f"static uint32_t disc_heap[{heap // 4}];")
    c.append(f"static PFMesh disc_meshes[{max(1, len(meshes))}];")
    c.append("const PFDisc pf_disc = { %s, %s, %s, disc_heap, %d, disc_meshes };" % (*refs, heap))
    return bytes(out), "\n".join(c)


CMAKE_TEMPLATE = """# Generated by PSXForge
cmake_minimum_required(VERSION 3.21)
project({exe} LANGUAGES C CXX ASM VERSION 1.0.0)

# A patched linker script is generated when building with a Linux-distro
# MIPS toolchain (see export.py: patch_ldscript)
if(EXISTS ${{CMAKE_CURRENT_SOURCE_DIR}}/ldscripts/exe.ld)
	set(PSN00BSDK_LDSCRIPTS ${{CMAKE_CURRENT_SOURCE_DIR}}/ldscripts)
endif()

psn00bsdk_add_executable({exe} GPREL engine.c scene_data.c)
target_compile_options({exe} PRIVATE -O2)

psn00bsdk_add_cd_image(
	iso
	{exe}
	iso.xml
	DEPENDS {exe} system.cnf
)
"""

ISO_TEMPLATE = """<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by PSXForge -->
<iso_project>
	<track type="data">
		<identifiers
			system			="PLAYSTATION"
			volume			="{vol}"
			volume_set		="{vol}"
			publisher		="PSXFORGE"
			data_preparer	="PSXFORGE PSN00BSDK ${{PSN00BSDK_VERSION}}"
			application		="PLAYSTATION"
			copyright		="README.TXT;1"
		/>
		<directory_tree>
			<file name="SYSTEM.CNF"	type="data" source="${{PROJECT_SOURCE_DIR}}/system.cnf" />
			<file name="{exe}.EXE"	type="data" source="{exe_lower}.exe" />{gamedat}
			<dummy sectors="1024"/>
		</directory_tree>
	</track>{audio}
</iso_project>
"""

GAMEDAT_ISO = '\n\t\t\t<file name="GAME.DAT"\ttype="data" source="${PROJECT_SOURCE_DIR}/GAME.DAT" />'

SYSTEM_CNF = "BOOT=cdrom:\\{exe}.EXE;1\r\nTCB=4\r\nEVENT=10\r\nSTACK=801FFFF0\r\n"


CD_AUDIO_DIR = "cdaudio"     # in the project folder: files of the CD audio tracks


def wav_format(path):
    """(rate, channels, bits) of a WAV file, or None if it isn't one."""
    with open(path, "rb") as f:
        head = f.read(4096)
    if head[:4] != b"RIFF" or head[8:12] != b"WAVE":
        return None
    i = 12
    while i + 8 <= len(head):
        cid, n = head[i:i + 4], struct.unpack("<I", head[i + 4:i + 8])[0]
        if cid == b"fmt " and i + 24 <= len(head):
            _, ch, rate, _, _, bits = struct.unpack("<HHIIHH", head[i + 8:i + 24])
            return rate, ch, bits
        i += 8 + n + (n & 1)
    return None


def copy_cd_audio(project, project_dir, out_dir):
    """Copy the CD audio track files next to iso.xml and return the
    <track> elements (tracks 2.. in the order of the sounds list)."""
    sounds, _ = resolve_sounds(project)
    tracks = [s for s in sounds if s.get("kind") == "cdda"]
    dst = os.path.join(out_dir, CD_AUDIO_DIR)
    if os.path.isdir(dst):
        shutil.rmtree(dst)
    if not tracks:
        return ""
    os.makedirs(dst)
    xml = []
    for k, snd in enumerate(tracks):
        fn = os.path.basename(str(snd.get("file") or ""))
        src = os.path.join(project_dir or "", CD_AUDIO_DIR, fn)
        if not fn or not project_dir or not os.path.isfile(src):
            raise ExportError(f"CD audio '{snd.get('name')}': file {CD_AUDIO_DIR}/{fn or '?'} not found in the project folder")
        if fn.lower().endswith(".wav"):
            fmt = wav_format(src)
            if fmt != (44100, 2, 16):
                raise ExportError(f"CD audio '{snd.get('name')}': {fn} must be a 44100 Hz 16-bit stereo WAV "
                                  f"(it is {fmt[0]} Hz, {fmt[2]}-bit, {fmt[1]} channel(s))" if fmt else
                                  f"CD audio '{snd.get('name')}': {fn} is not a valid WAV file")
        name = f"track{k + 2:02d}{os.path.splitext(fn)[1].lower()}"
        shutil.copy(src, os.path.join(dst, name))
        xml.append(f'\n\t<track type="audio" source="${{PROJECT_SOURCE_DIR}}/{CD_AUDIO_DIR}/{name}"/>')
    return "".join(xml)


def export_project(project, out_dir, project_dir=None):
    """project_dir: the project's folder, where CD audio files are found."""
    os.makedirs(out_dir, exist_ok=True)
    data, warnings, gamedat = generate_scene_data(project)
    audio_xml = copy_cd_audio(project, project_dir, out_dir)
    gd_path = os.path.join(out_dir, "GAME.DAT")
    if gamedat is not None:
        with open(gd_path, "wb") as f:
            f.write(gamedat)
    elif os.path.exists(gd_path):
        os.remove(gd_path)
    exe = sanitize_ident(project.get("name", "GAME"))
    exe_lower = exe.lower()
    with open(os.path.join(out_dir, "scene_data.c"), "w") as f:
        f.write(data)
    with open(os.path.join(out_dir, "CMakeLists.txt"), "w") as f:
        f.write(CMAKE_TEMPLATE.format(exe=exe_lower))
    with open(os.path.join(out_dir, "iso.xml"), "w") as f:
        f.write(ISO_TEMPLATE.format(vol=sanitize_ident(project.get("name", "GAME"), 32), exe=exe, exe_lower=exe_lower,
                                    gamedat=GAMEDAT_ISO if gamedat is not None else "", audio=audio_xml))
    with open(os.path.join(out_dir, "system.cnf"), "w", newline="") as f:
        f.write(SYSTEM_CNF.format(exe=exe))
    for fn in ("engine.c", "engine.h"):
        shutil.copy(os.path.join(RUNTIME, fn), os.path.join(out_dir, fn))
    return exe_lower, warnings


def find_sdk(explicit=None):
    """Return the PSn00bSDK lib dir (the one containing cmake/sdk.cmake)."""
    cands = []
    if explicit:
        cands += [explicit, os.path.join(explicit, "lib", "libpsn00b")]
    if os.environ.get("PSN00BSDK_LIBS"):
        cands.append(os.environ["PSN00BSDK_LIBS"])
    for base in ("/usr/local", "/opt/psn00bsdk", os.path.expanduser("~/psn00bsdk"),
                 "C:\\Program Files\\PSn00bSDK", os.path.join(ROOT, "sdk")):
        cands.append(os.path.join(base, "lib", "libpsn00b"))
    for c in cands:
        if c and os.path.isfile(os.path.join(c, "cmake", "sdk.cmake")):
            return os.path.abspath(c)
    return None


def patch_ldscript(libs, out_dir, target, log):
    """Linux-distro MIPS linkers (mipsel-linux-gnu) add a PT_GNU_STACK program
    header at address 0, which elf2x would treat as loadable data and produce
    a 2 GB .exe. Declaring PHDRS explicitly stops ld adding extra headers."""
    dst = os.path.join(out_dir, "ldscripts", "exe.ld")
    if "linux" not in target:
        if os.path.exists(dst):
            os.remove(dst)
        return
    with open(os.path.join(libs, "ldscripts", "exe.ld")) as f:
        ld = f.read()
    if "PHDRS" not in ld:
        ld = ld.replace("SECTIONS {", "PHDRS {\n\tload PT_LOAD;\n}\n\nSECTIONS {", 1)
        ld = ld.replace("} > APP_RAM", "} > APP_RAM :load", 1)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    with open(dst, "w") as f:
        f.write(ld)
    log("Using patched linker script for " + target)


def build(out_dir, sdk=None, target=None, log=print, path=None):
    libs = find_sdk(sdk)
    if not libs:
        raise ExportError("PSn00bSDK not found. Install it and set PSN00BSDK_LIBS "
                          "(e.g. /usr/local/lib/libpsn00b), or pass --sdk.")
    target = target or os.environ.get("PSN00BSDK_TARGET", "mipsel-none-elf")
    patch_ldscript(libs, out_dir, target, log)
    bdir = os.path.join(out_dir, "build")
    gen = ["-G", "Ninja"] if shutil.which("ninja", path=path) else []
    cmds = [
        ["cmake", "-S", out_dir, "-B", bdir, *gen,
         f"-DCMAKE_TOOLCHAIN_FILE={os.path.join(libs, 'cmake', 'sdk.cmake')}",
         f"-DPSN00BSDK_TARGET={target}", "-DCMAKE_BUILD_TYPE=Release", "-Wno-dev"],
        ["cmake", "--build", bdir],
    ]
    env = dict(os.environ, PSN00BSDK_LIBS=libs)
    if path:
        env["PATH"] = path
    cmake = shutil.which("cmake", path=env.get("PATH"))
    if not cmake:
        raise ExportError("CMake not found. Install it (cmake.org) or add its folder in App settings / PATH.")
    for cmd in cmds:
        cmd = [cmake] + cmd[1:]
        log("$ " + " ".join(cmd))
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env,
                             creationflags=0x08000000 if os.name == "nt" else 0)  # CREATE_NO_WINDOW
        for line in p.stdout:
            log(line.rstrip())
        if p.wait() != 0:
            raise ExportError(f"build step failed: {' '.join(cmd[:2])}")
    for f in os.listdir(bdir):
        if f.endswith(".elf"):
            report_ram(os.path.join(bdir, f), log)
    outs = [os.path.join(bdir, f) for f in os.listdir(bdir) if f.endswith((".exe", ".bin", ".cue"))]
    return sorted(outs)


# PS1 RAM: 2 MB, minus the BIOS/kernel area (64 KB) and room for the stack.
# editor/static/js/memory.js uses the same numbers for the memory meter.
RAM_USABLE = (2048 - 64 - 16) * 1024


def elf_ram(path):
    """(program bytes, buffer bytes): sizes of the loaded and zero-filled
    sections of a MIPS ELF (what the .exe occupies in RAM once running)."""
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != b"\x7fELF" or data[4] != 1:
        raise ValueError("not a 32-bit ELF file")
    shoff, = struct.unpack_from("<I", data, 0x20)
    shentsize, shnum = struct.unpack_from("<HH", data, 0x2e)
    prog = bss = 0
    for i in range(shnum):
        _, sh_type, flags, _, _, size = struct.unpack_from("<IIIIII", data, shoff + i * shentsize)
        if not flags & 0x2:          # SHF_ALLOC
            continue
        if sh_type == 8:             # SHT_NOBITS (.bss / .sbss)
            bss += size
        else:
            prog += size
    return prog, bss


def report_ram(elf, log):
    try:
        prog, bss = elf_ram(elf)
    except (OSError, ValueError, struct.error) as e:
        log(f"(couldn't measure RAM use: {e})")
        return
    total = prog + bss
    pct = total * 100 // RAM_USABLE
    log(f"RAM: program {prog // 1024} KB + work buffers {bss // 1024} KB = {total // 1024} KB "
        f"of {RAM_USABLE // 1024} KB ({pct}%)")
    if total > RAM_USABLE:
        raise ExportError(f"the game needs {total // 1024} KB of RAM but the PS1 has {RAM_USABLE // 1024} KB free. "
                          "Turn on 'Load data from CD' in Game settings, or use fewer/smaller textures, sounds and meshes.")
    if pct >= 90:
        log("warning: RAM is nearly full; consider 'Load data from CD' in Game settings")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("project")
    ap.add_argument("out_dir")
    ap.add_argument("--build", action="store_true", help="also compile with PSn00bSDK")
    ap.add_argument("--sdk", help="PSn00bSDK install prefix or lib/libpsn00b dir")
    ap.add_argument("--target", help="toolchain prefix, e.g. mipsel-none-elf or mipsel-linux-gnu")
    a = ap.parse_args()
    with open(a.project) as f:
        project = json.load(f)
    try:
        exe, warnings = export_project(project, a.out_dir, os.path.dirname(os.path.abspath(a.project)))
        for w in warnings:
            print("warning:", w)
        print(f"exported to {a.out_dir}")
        if a.build:
            for o in build(a.out_dir, a.sdk, a.target):
                print("built:", o)
    except ExportError as e:
        print("error:", e, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
