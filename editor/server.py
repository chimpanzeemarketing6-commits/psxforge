#!/usr/bin/env python3
"""
PSXForge editor server.

Serves the browser-based editor and handles saving projects, exporting them
to PSn00bSDK C code and building PS1 executables / CD images.

    python3 editor/server.py [--port 8642] [--sdk /usr/local] [--target mipsel-none-elf]

Then open http://localhost:8642 in a browser.
"""
import argparse
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import traceback
import webbrowser
import zipfile
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import unquote

HERE = os.path.dirname(os.path.abspath(__file__))
# PSXFORGE_ROOT: where editor/static, runtime/ and exporter/ are (the desktop app sets it)
ROOT = os.path.abspath(os.environ.get("PSXFORGE_ROOT") or os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(ROOT, "exporter"))
import export as exporter  # noqa: E402
import psxscript  # noqa: E402

STATIC = os.path.join(ROOT, "editor", "static")
CONFIG = {"sdk": None, "target": None, "emulator": None, "toolchain": None}


def set_data_dir(d):
    """Where projects/, builds/ and the settings file live."""
    global DATA, PROJECTS, BUILDS, CONFIG_FILE, LIBRARY, TEMPLATES
    DATA = os.path.abspath(d)
    PROJECTS = os.path.join(DATA, "projects")
    LIBRARY = os.path.join(DATA, "library")        # object library: one bundle .json per item
    TEMPLATES = os.path.join(DATA, "templates")    # the user's project templates: <name>/project.json
    BUILDS = os.path.join(DATA, "builds")
    CONFIG_FILE = os.path.join(DATA, "psxforge.config.json")


set_data_dir(ROOT)

# Emulators tried (in order) when none is configured. "{file}" is replaced by
# the .cue (or .exe) path; without it the path is appended.
EMULATORS = [
    ("duckstation-qt", "duckstation-qt {file}"),
    ("duckstation", "duckstation {file}"),
    ("pcsx-redux", "pcsx-redux -iso {file} -run"),
    ("PCSX-Redux", "PCSX-Redux -iso {file} -run"),
    ("mednafen", "mednafen {file}"),
]


def emulator_command():
    """Returns the emulator command template, or None."""
    if CONFIG["emulator"]:
        return CONFIG["emulator"]
    for exe, tmpl in EMULATORS:
        if shutil.which(exe):
            return tmpl
    return None


def emulator_name():
    cmd = emulator_command()
    if not cmd:
        return None
    try:
        parts = shlex.split(cmd, posix=os.name != "nt")
    except ValueError:
        return None
    first = parts[0]
    if first == "open" and "-a" in parts[:-1]:   # macOS: open -a "/Applications/X.app" {file}
        first = parts[parts.index("-a") + 1]
    name = os.path.basename(first.strip('"').rstrip("/\\"))
    return re.sub(r"\.(app|exe)$", "", name, flags=re.I)
JOBS = {}
JOBS_LOCK = threading.Lock()

NAME_RE = re.compile(r"^[A-Za-z0-9_\- ]{1,48}$")
AUDIO_RE = re.compile(r"^[A-Za-z0-9_\-]{1,64}\.(wav|flac|mp3)$")
AUDIO_TYPES = {"wav": "audio/wav", "flac": "audio/flac", "mp3": "audio/mpeg"}
MAX_AUDIO = 400 * 1024 * 1024


def extra_path():
    """Folders searched for the compiler, cmake and the SDK tools before PATH:
    the configured toolchain folder and the SDK's own bin folder."""
    dirs = []
    tc = CONFIG.get("toolchain")
    if tc:
        dirs += [tc, os.path.join(tc, "bin")]
    libs = exporter.find_sdk(CONFIG["sdk"])
    if libs:
        dirs.append(os.path.normpath(os.path.join(libs, "..", "..", "bin")))
    return [d for d in dirs if os.path.isdir(d)]


def search_path():
    return os.pathsep.join(extra_path() + [os.environ.get("PATH", "")])


def detect_target():
    if CONFIG["target"]:
        return CONFIG["target"]
    if os.environ.get("PSN00BSDK_TARGET"):
        return os.environ["PSN00BSDK_TARGET"]
    for t in ("mipsel-none-elf", "mipsel-unknown-elf", "mipsel-linux-gnu"):
        if shutil.which(t + "-gcc", path=search_path()):
            return t
        for base in ("/usr/local", "/opt", "/usr", "C:\\"):
            if os.path.isfile(os.path.join(base, t, "bin", t + "-gcc")):
                return t
    return "mipsel-none-elf"


def audio_path(project, fn):
    """projects/<project>/cdaudio/<fn>, for a checked file name."""
    fn = unquote(fn)
    if not AUDIO_RE.match(fn):
        raise ValueError("invalid audio file name")
    return os.path.join(PROJECTS, safe_name(project), exporter.CD_AUDIO_DIR, fn)


def safe_name(name):
    name = unquote(name)
    if not NAME_RE.match(name):
        raise ValueError("invalid project name")
    return name


EXAMPLES = os.path.join(ROOT, "projects")   # the example projects that ship with PSXForge


def template_dir(kind, name):
    return os.path.join(EXAMPLES if kind == "example" else TEMPLATES, safe_name(name))


def list_templates():
    out = []
    for kind, base in (("example", EXAMPLES), ("user", TEMPLATES)):
        if not os.path.isdir(base):
            continue
        for d in sorted(os.listdir(base)):
            fn = os.path.join(base, d, "project.json")
            if not (NAME_RE.match(d) and os.path.isfile(fn)):
                continue
            try:
                with open(fn) as f:
                    pj = json.load(f)
            except (OSError, ValueError):
                continue
            out.append({"kind": kind, "name": d, "title": pj.get("title", d),
                        "scenes": len(pj.get("scenes", [])), "scripts": len(pj.get("scripts", []))})
    return out


def copy_project_dir(src, dst, new_name):
    """project.json (renamed) plus its CD audio files."""
    with open(os.path.join(src, "project.json")) as f:
        data = json.load(f)
    data["name"] = new_name
    os.makedirs(dst, exist_ok=True)
    tmp = os.path.join(dst, "project.json.tmp")
    with open(tmp, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(tmp, os.path.join(dst, "project.json"))
    sa, da = os.path.join(src, exporter.CD_AUDIO_DIR), os.path.join(dst, exporter.CD_AUDIO_DIR)
    if os.path.isdir(sa):
        os.makedirs(da, exist_ok=True)
        for fn in os.listdir(sa):
            if AUDIO_RE.match(fn):
                shutil.copy(os.path.join(sa, fn), os.path.join(da, fn))


def library_list():
    out = []
    if os.path.isdir(LIBRARY):
        for fn in sorted(os.listdir(LIBRARY), key=str.lower):
            name = fn[:-5]
            if not (fn.endswith(".json") and NAME_RE.match(name)):
                continue
            try:
                with open(os.path.join(LIBRARY, fn)) as f:
                    b = json.load(f)
            except (OSError, ValueError):
                continue
            out.append({"name": name, "objects": len(b.get("ents", [])), "meshes": len(b.get("meshes", {})),
                        "scripts": [x.get("name") for x in b.get("scripts", [])], "from": b.get("from", "")})
    return out


def run_build(name, project, do_build):
    job = JOBS[name]

    def log(line):
        with JOBS_LOCK:
            job["log"].append(line)

    try:
        out = os.path.join(BUILDS, name)
        exe, warnings = exporter.export_project(project, out, os.path.join(PROJECTS, name))
        for w in warnings:
            log("warning: " + w)
        log(f"Exported C project to builds/{name}/")
        if do_build:
            files = exporter.build(out, CONFIG["sdk"], detect_target(), log=log, path=search_path())
            job["files"] = [os.path.basename(f) for f in files]
            log("")
            log("BUILD OK: " + ", ".join(job["files"]))
        job["ok"] = True
    except exporter.ExportError as e:
        log("ERROR: " + str(e))
        job["ok"] = False
    except Exception:
        log("ERROR: " + traceback.format_exc())
        job["ok"] = False
    finally:
        job["done"] = True


def build_status():
    path = search_path()
    target = detect_target()
    return {"sdk": exporter.find_sdk(CONFIG["sdk"]), "target": target,
            "compiler": bool(shutil.which(target + "-gcc", path=path)),
            "cmake": bool(shutil.which("cmake", path=path)),
            "emulator": emulator_name()}


def save_config():
    with open(CONFIG_FILE, "w") as f:
        json.dump(CONFIG, f, indent=2)


def build_output(name, fn):
    """(bytes, file name) of a build result or the exported source as a zip;
    (None, error) if there is none."""
    if fn == "source.zip":
        src = os.path.join(BUILDS, name)
        if not os.path.isdir(src):
            return None, "export the project first"
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for f in os.listdir(src):
                fp = os.path.join(src, f)
                if os.path.isfile(fp):
                    z.write(fp, f"{name}/{f}")
        return buf.getvalue(), f"{name}-source.zip"
    if "/" in fn or "\\" in fn or fn.startswith("."):
        return None, "bad file"
    fp = os.path.join(BUILDS, name, "build", fn)
    if not os.path.isfile(fp):
        return None, "not found"
    with open(fp, "rb") as f:
        return f.read(), fn


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):
        if "/api/build" in (str(args[0]) if args else "") or not sys.stderr:
            return
        sys.stderr.write("[psxforge] " + (fmt % args) + "\n")

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, obj, code=200):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_bytes(self, data, ctype, filename=None):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(data)

    def read_json(self):
        n = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(n) or b"{}")

    # ------------------------------------------------------------- GET --
    def do_GET(self):
        p = self.path.split("?")[0]
        try:
            if p == "/api/script/reference":
                return self.send_json(psxscript.api_reference())
            if p == "/api/status":
                libs = exporter.find_sdk(CONFIG["sdk"])
                return self.send_json(build_status())
            if p == "/api/projects":
                os.makedirs(PROJECTS, exist_ok=True)
                names = sorted(d for d in os.listdir(PROJECTS)
                               if os.path.isfile(os.path.join(PROJECTS, d, "project.json")))
                return self.send_json(names)
            m = re.match(r"^/api/project/([^/]+)$", p)
            if m:
                fn = os.path.join(PROJECTS, safe_name(m.group(1)), "project.json")
                if not os.path.isfile(fn):
                    return self.send_json({"error": "not found"}, 404)
                with open(fn) as f:
                    return self.send_json(json.load(f))
            m = re.match(r"^/api/project/([^/]+)/cdaudio/([^/]+)$", p)
            if m:
                fn = audio_path(m.group(1), m.group(2))
                if not os.path.isfile(fn):
                    return self.send_json({"error": "not found"}, 404)
                with open(fn, "rb") as f:
                    return self.send_bytes(f.read(), AUDIO_TYPES[fn.rsplit(".", 1)[1]])
            if p == "/api/library":
                return self.send_json(library_list())
            m = re.match(r"^/api/library/([^/]+)$", p)
            if m:
                fn = os.path.join(LIBRARY, safe_name(m.group(1)) + ".json")
                if not os.path.isfile(fn):
                    return self.send_json({"error": "not found"}, 404)
                with open(fn) as f:
                    return self.send_json(json.load(f))
            if p == "/api/templates":
                return self.send_json(list_templates())
            m = re.match(r"^/api/build/([^/]+)/log$", p)
            if m:
                name = safe_name(m.group(1))
                with JOBS_LOCK:
                    job = JOBS.get(name)
                    if not job:
                        return self.send_json({"done": True, "ok": None, "log": [], "files": []})
                    return self.send_json(dict(job, log=list(job["log"])))
            m = re.match(r"^/api/download/([^/]+)/([^/]+)$", p)
            if m:
                name, fn = safe_name(m.group(1)), unquote(m.group(2))
                data, out_name = build_output(name, fn)
                if data is None:
                    return self.send_json({"error": out_name}, 404)
                return self.send_bytes(data, "application/zip" if fn == "source.zip" else "application/octet-stream", out_name)
        except ValueError as e:
            return self.send_json({"error": str(e)}, 400)
        return super().do_GET()

    # ------------------------------------------------------------ POST --
    def do_POST(self):
        p = self.path.split("?")[0]
        try:
            m = re.match(r"^/api/project/([^/]+)/cdaudio/([^/]+)$", p)
            if m:
                fn = audio_path(m.group(1), m.group(2))
                n = int(self.headers.get("Content-Length", 0))
                if not 0 < n <= MAX_AUDIO:
                    raise ValueError("audio file too large" if n else "empty audio file")
                os.makedirs(os.path.dirname(fn), exist_ok=True)
                with open(fn + ".tmp", "wb") as f:
                    left = n
                    while left:
                        chunk = self.rfile.read(min(left, 1 << 20))
                        if not chunk:
                            raise ValueError("upload cut short")
                        f.write(chunk)
                        left -= len(chunk)
                os.replace(fn + ".tmp", fn)
                return self.send_json({"ok": True})
            m = re.match(r"^/api/library/([^/]+?)(/delete)?$", p)
            if m:
                fn = os.path.join(LIBRARY, safe_name(m.group(1)) + ".json")
                if m.group(2):
                    if os.path.isfile(fn):
                        os.remove(fn)
                    return self.send_json({"ok": True})
                data = self.read_json()
                if not isinstance(data, dict) or not isinstance(data.get("ents"), list) or not data["ents"]:
                    raise ValueError("a library item needs objects")
                os.makedirs(LIBRARY, exist_ok=True)
                with open(fn + ".tmp", "w") as f:
                    json.dump(data, f, separators=(",", ":"))
                os.replace(fn + ".tmp", fn)
                return self.send_json({"ok": True})
            m = re.match(r"^/api/template/([^/]+?)(/delete)?$", p)
            if m:
                dst = os.path.join(TEMPLATES, safe_name(m.group(1)))
                if m.group(2):
                    if os.path.isdir(dst):
                        shutil.rmtree(dst)
                    return self.send_json({"ok": True})
                src = os.path.join(PROJECTS, safe_name(str(self.read_json().get("from", ""))))
                if not os.path.isfile(os.path.join(src, "project.json")):
                    raise ValueError("save the project first")
                if os.path.isdir(dst):
                    shutil.rmtree(dst)
                copy_project_dir(src, dst, safe_name(m.group(1)))
                return self.send_json({"ok": True})
            m = re.match(r"^/api/project/([^/]+)/fromtemplate$", p)
            if m:
                data = self.read_json()
                name = safe_name(m.group(1))
                dst = os.path.join(PROJECTS, name)
                if os.path.exists(os.path.join(dst, "project.json")):
                    raise ValueError(f'a project called "{name}" already exists')
                src = template_dir(str(data.get("kind")), str(data.get("name", "")))
                if not os.path.isfile(os.path.join(src, "project.json")):
                    raise ValueError("template not found")
                copy_project_dir(src, dst, name)
                return self.send_json({"ok": True})
            m = re.match(r"^/api/project/([^/]+)/copyaudio$", p)
            if m:
                # "Save as": the new project gets the old one's CD audio files
                src = os.path.join(PROJECTS, safe_name(str(self.read_json().get("from", ""))), exporter.CD_AUDIO_DIR)
                dst = os.path.join(PROJECTS, safe_name(m.group(1)), exporter.CD_AUDIO_DIR)
                if os.path.isdir(src) and os.path.abspath(src) != os.path.abspath(dst):
                    os.makedirs(dst, exist_ok=True)
                    for fn in os.listdir(src):
                        if AUDIO_RE.match(fn):
                            shutil.copy(os.path.join(src, fn), os.path.join(dst, fn))
                return self.send_json({"ok": True})
            m = re.match(r"^/api/project/([^/]+)$", p)
            if m:
                name = safe_name(m.group(1))
                data = self.read_json()
                d = os.path.join(PROJECTS, name)
                os.makedirs(d, exist_ok=True)
                tmp = os.path.join(d, "project.json.tmp")
                with open(tmp, "w") as f:
                    json.dump(data, f, separators=(",", ":"))
                os.replace(tmp, os.path.join(d, "project.json"))
                return self.send_json({"ok": True})
            if p == "/api/script/compile":
                data = self.read_json()
                sounds = [str(s) for s in data.get("sounds", [])][:256]
                out = []
                for sc in data.get("scripts", [])[:256]:
                    src = str(sc.get("source", ""))[:200000]
                    r = psxscript.compile_script(src, sounds)
                    r["name"] = str(sc.get("name", ""))
                    out.append(r)
                return self.send_json({"scripts": out})
            m = re.match(r"^/api/run/([^/]+)$", p)
            if m:
                return self.run_emulator(safe_name(m.group(1)))
            m = re.match(r"^/api/(build|export)/([^/]+)$", p)
            if m:
                name = safe_name(m.group(2))
                project = self.read_json()
                with JOBS_LOCK:
                    if name in JOBS and not JOBS[name]["done"]:
                        return self.send_json({"error": "a build is already running"}, 409)
                    JOBS[name] = {"done": False, "ok": None, "log": [], "files": []}
                threading.Thread(target=run_build, args=(name, project, m.group(1) == "build"),
                                 daemon=True).start()
                return self.send_json({"started": True})
        except ValueError as e:
            return self.send_json({"error": str(e)}, 400)
        self.send_json({"error": "not found"}, 404)


def _run_emulator(self, name):
    """Launch the configured emulator on the last build of a project.
    The command comes only from the CLI / config file, never from a request."""
    cmd = emulator_command()
    if not cmd:
        return self.send_json({"error": "no emulator configured (use --emulator)"}, 400)
    bdir = os.path.join(BUILDS, name, "build")
    files = os.listdir(bdir) if os.path.isdir(bdir) else []
    pick = next((f for ext in (".cue", ".exe") for f in sorted(files) if f.endswith(ext)), None)
    if not pick:
        return self.send_json({"error": "build the project first"}, 400)
    path = os.path.join(bdir, pick)
    args = shlex.split(cmd, posix=os.name != "nt")
    if os.name == "nt":  # non-POSIX splitting keeps the quotes around "C:\Program Files\..."
        args = [x[1:-1] if len(x) > 1 and x[0] == x[-1] == '"' else x for x in args]
    args = [a.replace("{file}", path) for a in args] if "{file}" in cmd else args + [path]
    try:
        kw = {"start_new_session": True} if os.name != "nt" else {"creationflags": 0x00000008}  # DETACHED_PROCESS
        subprocess.Popen(args, cwd=bdir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)
    except OSError as e:
        return self.send_json({"error": str(e)}, 500)
    return self.send_json({"ok": True, "file": pick})


Handler.run_emulator = _run_emulator


def load_config():
    if os.path.isfile(CONFIG_FILE):
        with open(CONFIG_FILE) as f:
            data = json.load(f)
        for k in CONFIG:
            if data.get(k):
                CONFIG[k] = data[k]


def make_server(host="127.0.0.1", port=8642):
    srv = ThreadingHTTPServer((host, port), Handler)
    return srv, f"http://{host}:{srv.server_address[1]}/"


def print_status():
    libs = exporter.find_sdk(CONFIG["sdk"])
    print(f"  projects:  {PROJECTS}")
    print(f"  PSn00bSDK: {libs or 'NOT FOUND (export still works; building needs the SDK)'}")
    print(f"  toolchain: {detect_target()}")
    print(f"  emulator:  {emulator_command() or 'none found (pass --emulator to enable Build & Run)'}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8642)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--sdk", help="PSn00bSDK install prefix (default: auto-detect / $PSN00BSDK_LIBS)")
    ap.add_argument("--target", help="toolchain prefix (default: auto-detect)")
    ap.add_argument("--emulator", help='emulator command, e.g. "duckstation-qt {file}" (default: auto-detect)')
    ap.add_argument("--save-config", action="store_true", help="remember --sdk/--target/--emulator in psxforge.config.json")
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    load_config()
    for k in ("sdk", "target", "emulator"):
        if getattr(a, k):
            CONFIG[k] = getattr(a, k)
    if a.save_config:
        save_config()
        print(f"Saved settings to {CONFIG_FILE}")
    srv, url = make_server(a.host, a.port)
    print(f"PSXForge editor running at {url}")
    print_status()
    if not a.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
