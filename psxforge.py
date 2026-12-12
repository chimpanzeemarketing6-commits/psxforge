#!/usr/bin/env python3
"""
PSXForge desktop app: the editor in its own window.

    python3 psxforge.py                 # or double-click the packaged PSXForge app
    python3 psxforge.py --data-dir DIR  # keep projects somewhere else
    python3 psxforge.py --browser       # use a web browser instead of a window

Starts the editor server on this computer only (127.0.0.1) and shows it in a
native window (pywebview: WebView2 on Windows, WebKit on macOS, Qt or GTK on
Linux). Projects and builds live in Documents/PSXForge when running the
packaged app, or next to this file when running from the source folder.
"""
import argparse
import json
import os
import shutil
import socket
import sys
import threading
import time
import webbrowser

APP_NAME = "PSXForge"
VERSION = "0.9.0"
PREFERRED_PORT = 47842   # fixed, so the window's saved settings (localStorage) persist


def resource_root():
    """Folder with editor/, exporter/, runtime/ and the bundled projects."""
    if getattr(sys, "frozen", False):
        return sys._MEIPASS  # PyInstaller
    return os.path.dirname(os.path.abspath(__file__))


ROOT = resource_root()
os.environ["PSXFORGE_ROOT"] = ROOT
if sys.platform.startswith("linux") and getattr(sys, "frozen", False):
    # The packaged Linux app bundles Qt's web engine. Its Chromium sandbox needs
    # user namespaces, which some distributions (e.g. Ubuntu 24.04) block; the
    # window only ever shows PSXForge's own page from 127.0.0.1, so run without it.
    os.environ.setdefault("PYWEBVIEW_GUI", "qt")
    os.environ.setdefault("QTWEBENGINE_CHROMIUM_FLAGS", "--no-sandbox")
    os.environ.setdefault("QTWEBENGINE_DISABLE_SANDBOX", "1")
sys.path[:0] = [os.path.join(ROOT, "editor"), os.path.join(ROOT, "exporter")]
import server  # noqa: E402


def default_data_dir():
    if not getattr(sys, "frozen", False):
        return ROOT  # running from the source folder: same layout as before
    home = os.path.expanduser("~")
    docs = os.path.join(home, "Documents")
    return os.path.join(docs if os.path.isdir(docs) else home, APP_NAME)


def seed_projects(data_dir):
    """First run: copy the demo projects into the user's projects folder."""
    dst = os.path.join(data_dir, "projects")
    src = os.path.join(ROOT, "projects")
    if os.path.abspath(dst) == os.path.abspath(src) or not os.path.isdir(src):
        return
    os.makedirs(dst, exist_ok=True)
    if any(os.path.isfile(os.path.join(dst, d, "project.json")) for d in os.listdir(dst)):
        return
    for d in os.listdir(src):
        if os.path.isfile(os.path.join(src, d, "project.json")) and not os.path.exists(os.path.join(dst, d)):
            shutil.copytree(os.path.join(src, d), os.path.join(dst, d))


def pick_port(host):
    for port in (PREFERRED_PORT, 0):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind((host, port))
                return port if port else s.getsockname()[1]
        except OSError:
            continue
    return 0


def open_path(path):
    """Show a folder or file in the system file manager."""
    import subprocess
    if sys.platform == "win32":
        os.startfile(path)  # noqa: S606
    elif sys.platform == "darwin":
        subprocess.Popen(["open", path])
    else:
        subprocess.Popen(["xdg-open", path])


class Api:
    """Functions the editor calls through window.pywebview.api (desktop app only)."""

    def __init__(self):
        self.window = None

    def _save_dialog(self, filename):
        import webview
        ext = os.path.splitext(filename)[1].lstrip(".") or "*"
        types = (f"{ext.upper()} file (*.{ext})", "All files (*.*)")
        path = self.window.create_file_dialog(webview.FileDialog.SAVE, save_filename=filename, file_types=types)
        if isinstance(path, (list, tuple)):
            path = path[0] if path else None
        return path

    def save_text(self, filename, text):
        path = self._save_dialog(os.path.basename(str(filename)))
        if not path:
            return {"ok": False}
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return {"ok": True, "path": path}

    def save_build_file(self, project, filename):
        name = server.safe_name(project)
        data, out_name = server.build_output(name, str(filename))
        if data is None:
            return {"ok": False, "error": out_name}
        path = self._save_dialog(out_name)
        if not path:
            return {"ok": False}
        with open(path, "wb") as f:
            f.write(data)
        return {"ok": True, "path": path}

    def open_folder(self, which, project=""):
        if which == "build" and project:
            d = os.path.join(server.BUILDS, server.safe_name(project), "build")
            if not os.path.isdir(d):
                d = os.path.join(server.BUILDS, server.safe_name(project))
        elif which == "project" and project:
            d = os.path.join(server.PROJECTS, server.safe_name(project))
        else:
            d = server.PROJECTS
        os.makedirs(d, exist_ok=True)
        open_path(d)
        return {"ok": True, "path": d}

    # ---- App settings (PS1 SDK, compiler, emulator) ----
    # Set only from the app window through this bridge, never over HTTP: a web
    # page can't reach it, so it can't choose what program the emulator button runs.
    def get_settings(self):
        st = server.build_status()
        return dict(st, sdk_path=server.CONFIG.get("sdk") or "", toolchain=server.CONFIG.get("toolchain") or "",
                    emulator_cmd=server.emulator_command() or "", projects=server.PROJECTS, data=server.DATA)

    def choose_folder(self, key):
        import webview
        if key not in ("sdk", "toolchain"):
            return self.get_settings()
        start = server.CONFIG.get(key) or os.path.expanduser("~")
        r = self.window.create_file_dialog(webview.FileDialog.FOLDER, directory=start)
        if r:
            server.CONFIG[key] = r[0] if isinstance(r, (list, tuple)) else r
            server.save_config()
        return self.get_settings()

    def choose_emulator(self):
        import webview
        if sys.platform == "win32":
            types = ("Programs (*.exe)", "All files (*.*)")
        else:
            types = ("All files (*.*)",)
        start = "/Applications" if sys.platform == "darwin" else os.path.expanduser("~")
        r = self.window.create_file_dialog(webview.FileDialog.OPEN, directory=start, file_types=types)
        if r:
            path = r[0] if isinstance(r, (list, tuple)) else r
            if sys.platform == "darwin" and path.rstrip("/").endswith(".app"):
                server.CONFIG["emulator"] = f'open -a "{path.rstrip("/")}" {{file}}'
            else:
                server.CONFIG["emulator"] = f'"{path}" {{file}}'
            server.save_config()
        return self.get_settings()

    def clear_setting(self, key):
        if key in ("sdk", "toolchain", "emulator"):
            server.CONFIG[key] = None
            server.save_config()
        return self.get_settings()

    def app_info(self):
        return {"name": APP_NAME, "version": VERSION, "data": server.DATA, "projects": server.PROJECTS}


SELF_TEST_JS = """
(() => {
  const sel = document.querySelector('#projectSelect');
  const opts = sel ? [...sel.options].map(o => o.value).filter(Boolean) : [];
  const ents = document.querySelectorAll('#entityList li').length;
  return JSON.stringify({ projects: opts, entities: ents, app: !!(window.pywebview && window.pywebview.api),
                          canvas: !!document.querySelector('#view') });
})()
"""


def _eval_with_timeout(window, js, seconds):
    """window.evaluate_js() can block for good on some platforms (seen on the
    Windows CI runner); run it on a worker thread and give up after a while."""
    box = {}

    def run():
        try:
            box["value"] = window.evaluate_js(js)
        except Exception as e:  # page still loading
            box["error"] = str(e)

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(seconds)
    if t.is_alive():
        return {"error": f"evaluate_js did not answer in {seconds}s"}
    if "error" in box:
        return {"error": box["error"]}
    try:
        return json.loads(box.get("value") or "{}")
    except (TypeError, ValueError) as e:
        return {"error": f"bad answer: {e}"}


def self_test(window, result):
    """--self-test: wait for the editor to load a project, then close."""
    def say(*a):
        print("self-test:", *a, flush=True)

    def watchdog(seconds, why):
        def fire():
            time.sleep(seconds)
            ok = bool(result.get("ok"))
            print("SELF-TEST", "OK" if ok else "FAILED", f"({why} after {seconds}s)",
                  json.dumps(result.get("info")), flush=True)
            os._exit(0 if ok else 3)
        threading.Thread(target=fire, daemon=True).start()

    watchdog(180, "timed out")
    say("waiting for the editor page")
    deadline = time.time() + 90
    while time.time() < deadline:
        time.sleep(1)
        info = _eval_with_timeout(window, SELF_TEST_JS, 15)
        if info.get("projects") and info.get("entities", 0) > 0 and info.get("app"):
            result["ok"] = True
            result["info"] = info
            break
        result["info"] = info
    say("page check", "passed" if result.get("ok") else "failed", json.dumps(result.get("info")))
    if result.get("ok"):
        # the exporter and the PS1 runtime sources must be in the package too
        try:
            import tempfile
            with open(os.path.join(server.PROJECTS, "demo", "project.json")) as f:
                project = json.load(f)
            out = os.path.join(tempfile.mkdtemp(), "demo")
            server.exporter.export_project(project, out)
            files = sorted(os.listdir(out))
            result["info"]["export"] = files
            result["ok"] = all(f in files for f in ("engine.c", "engine.h", "scene_data.c", "iso.xml"))
        except Exception as e:
            result["ok"] = False
            result["info"]["export"] = repr(e)
    print("SELF-TEST", "OK" if result.get("ok") else "FAILED", json.dumps(result.get("info")), flush=True)
    # Closing the window can hang too; the result is known by now, so don't wait for it forever.
    watchdog(20, "window did not close")
    window.destroy()


def main():
    ap = argparse.ArgumentParser(prog=APP_NAME)
    ap.add_argument("--data-dir", help="folder for projects, builds and settings")
    ap.add_argument("--browser", action="store_true", help="open in the web browser instead of an app window")
    ap.add_argument("--sdk", help="PSn00bSDK install prefix (remembered)")
    ap.add_argument("--target", help="toolchain prefix, e.g. mipsel-none-elf (remembered)")
    ap.add_argument("--emulator", help='emulator command, e.g. "duckstation-qt {file}" (remembered)')
    ap.add_argument("--self-test", action="store_true", help="open, check the editor loads, then quit (for CI)")
    ap.add_argument("--debug", action="store_true", help="enable the web inspector")
    a = ap.parse_args()

    data_dir = os.path.abspath(a.data_dir or default_data_dir())
    os.makedirs(data_dir, exist_ok=True)
    # A windowed app has no console: send logs to a file.
    if sys.stdout is None or sys.stderr is None:
        log = open(os.path.join(data_dir, "psxforge.log"), "a", buffering=1, encoding="utf-8")
        sys.stdout = sys.stdout or log
        sys.stderr = sys.stderr or log
    server.set_data_dir(data_dir)
    seed_projects(data_dir)
    server.load_config()
    changed = False
    for k in ("sdk", "target", "emulator"):
        if getattr(a, k):
            server.CONFIG[k] = getattr(a, k)
            changed = True
    if changed:
        with open(server.CONFIG_FILE, "w") as f:
            json.dump(server.CONFIG, f, indent=2)

    host = "127.0.0.1"
    srv, url = server.make_server(host, pick_port(host))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print(f"{APP_NAME} {VERSION}: editor at {url}")
    server.print_status()

    if a.browser:
        webbrowser.open(url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return 0

    try:
        import webview
    except ImportError:
        print("pywebview is not installed (pip install pywebview); opening the browser instead.")
        webbrowser.open(url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return 0

    api = Api()
    window = webview.create_window(APP_NAME, url, js_api=api, width=1440, height=900,
                                   min_size=(1024, 640), background_color="#16181d")
    api.window = window
    result = {}
    # Window icon: only GTK/Qt (Linux) take a PNG. Windows would hand it to
    # System.Drawing.Icon, which needs an .ico and throws; there and on macOS the
    # icon PyInstaller embedded in the .exe / .app is used instead.
    icon = os.path.join(ROOT, "app", "icon.png")
    use_icon = sys.platform.startswith("linux") and os.path.isfile(icon)
    webview.start(self_test if a.self_test else None, (window, result) if a.self_test else None,
                  private_mode=False, storage_path=os.path.join(data_dir, ".webview"), debug=a.debug,
                  icon=icon if use_icon else None)
    srv.shutdown()
    if a.self_test:
        return 0 if result.get("ok") else 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
