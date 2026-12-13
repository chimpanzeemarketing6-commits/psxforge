# PyInstaller recipe for the PSXForge desktop app.
#   pip install pyinstaller pywebview pillow   (Linux also: PyQt6 PyQt6-WebEngine qtpy)
#   pyinstaller app/psxforge.spec              (run from the repository root)
# Output: dist/PSXForge.exe (Windows), dist/PSXForge.app (macOS), dist/PSXForge (Linux).
import os
import sys

ROOT = os.path.abspath(os.path.join(SPECPATH, ".."))
datas = [
    (os.path.join(ROOT, "editor", "static"), "editor/static"),
    (os.path.join(ROOT, "runtime"), "runtime"),
    (os.path.join(ROOT, "projects", "demo"), "projects/demo"),
    (os.path.join(ROOT, "projects", "scripting_demo"), "projects/scripting_demo"),
    (os.path.join(ROOT, "projects", "rpg_lantern"), "projects/rpg_lantern"),
    (os.path.join(ROOT, "app", "icon.png"), "app"),
    (os.path.join(ROOT, "README.md"), "."),
    (os.path.join(ROOT, "LICENSE"), "."),
]
datas = [d for d in datas if os.path.exists(d[0])]
icon = os.path.join(ROOT, "app", "icon.png")

a = Analysis(
    [os.path.join(ROOT, "psxforge.py")],
    pathex=[os.path.join(ROOT, "editor"), os.path.join(ROOT, "exporter")],
    datas=datas,
    hiddenimports=["server", "export", "psxscript"],
    excludes=["tkinter", "unittest", "pydoc", "test"],
)
pyz = PYZ(a.pure)

if sys.platform == "darwin":
    exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name="PSXForge", console=False, icon=icon)
    coll = COLLECT(exe, a.binaries, a.datas, name="PSXForge")
    app = BUNDLE(
        coll,
        name="PSXForge.app",
        icon=icon,
        bundle_identifier="org.psxforge.editor",
        info_plist={"NSHighResolutionCapable": True, "CFBundleShortVersionString": "0.9.0",
                    "NSHumanReadableCopyright": "PSXForge"},
    )
else:
    # one file: a single PSXForge.exe / PSXForge to double-click
    exe = EXE(pyz, a.scripts, a.binaries, a.datas, [], name="PSXForge", console=False, icon=icon,
              upx=False)
