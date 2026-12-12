"""Print the compiled scripts of a project as JSON (what the editor gets from server.py)."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "exporter"))
import export, psxscript  # noqa: E402
p = json.load(open(sys.argv[1]))
sounds, _ = export.resolve_sounds(p)
names = [s["name"] for s in sounds]
print(json.dumps([dict(psxscript.compile_script(s.get("source", ""), names), name=s["name"]) for s in p.get("scripts", [])]))
