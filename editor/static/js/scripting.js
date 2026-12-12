// PSXForge - PSXScript support in the editor: compiler client (the compiler
// itself is exporter/psxscript.py, served by server.py), syntax highlighting
// and a small code editor widget (textarea over a highlighted <pre>).

let REF = null;
export async function loadReference() {
  if (!REF) REF = await (await fetch("/api/script/reference")).json();
  return REF;
}
export const reference = () => REF;

export const SCRIPT_TEMPLATE = name => `# ${name}
# Attach this script to objects in the Inspector.
# "export var" values can be changed per object there.
export var speed = 2

func _ready():
    # runs once when the stage starts
    pass

func _process():
    # runs every frame (60 times a second)
    ry += speed

func _on_enter(other):
    # the player started touching this object
    pass
`;

// ---------------------------------------------------------------- compiler --
const cache = new Map();
const cacheKey = (src, sounds) => sounds.join("\u0001") + "\u0000" + src;

// Compile [{name, source}] -> [{name, ok, errors, vars, code, ...}] in the same order.
export async function compileScripts(scripts, sounds) {
  const need = scripts.filter(s => !cache.has(cacheKey(s.source || "", sounds)));
  if (need.length) {
    const r = await fetch("/api/script/compile", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scripts: need.map(s => ({ name: s.name, source: s.source || "" })), sounds }) });
    if (!r.ok) throw new Error("script compiler: " + r.statusText);
    const j = await r.json();
    if (cache.size > 300) cache.clear();
    need.forEach((s, i) => cache.set(cacheKey(s.source || "", sounds), j.scripts[i]));
  }
  return scripts.map(s => ({ ...cache.get(cacheKey(s.source || "", sounds)), name: s.name }));
}

// --------------------------------------------------------------- highlight --
const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const TOKEN = /(#.*)|("(?:[^"\\]|\\.)*"?)|(\b0x[0-9a-fA-F]+\b|\b\d+\b)|([A-Za-z_]\w*)|(\s+)|([^\sA-Za-z_0-9"#]+)/g;

function classify(word, prev) {
  const r = REF;
  if (prev === "func") return "def";
  if (!r) return null;
  if (r.keywords.includes(word)) return "kw";
  if (word in r.builtins) return "bi";
  if (r.callbacks.includes(word)) return "cb";
  if (word in r.props) return "prop";
  if (word in r.globals) return "glob";
  if (r.constants.includes(word)) return "const";
  return null;
}

export function highlightLine(line) {
  let out = "", prev = "", m;
  TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(line))) {
    const [t, com, str, num, word] = m;
    if (com) out += `<span class="t-com">${esc(t)}</span>`;
    else if (str) out += `<span class="t-str">${esc(t)}</span>`;
    else if (num) out += `<span class="t-num">${t}</span>`;
    else if (word) {
      const c = classify(word, prev);
      out += c ? `<span class="t-${c}">${word}</span>` : word;
      prev = word;
    } else out += esc(t);
  }
  return out;
}

// ------------------------------------------------------------- code editor --
// new CodeEditor(parent, { onInput(text) }) ; .setValue(text) ; .setErrors([{line,col,msg}]) ; .gotoLine(n)
export class CodeEditor {
  constructor(parent, { onInput, onGutter } = {}) {
    this.onInput = onInput || (() => {});
    this.onGutter = onGutter || null;   // click on a line number (debugger breakpoints)
    this.errors = [];
    this.bps = new Set(); this.curLine = 0;
    this.root = document.createElement("div");
    this.root.className = "code";
    this.gutter = document.createElement("div");
    this.gutter.className = "gutter";
    const wrap = document.createElement("div");
    wrap.className = "codewrap";
    this.pre = document.createElement("pre");
    this.pre.className = "hl";
    this.ta = document.createElement("textarea");
    this.ta.spellcheck = false;
    this.ta.setAttribute("autocapitalize", "off");
    this.ta.setAttribute("autocomplete", "off");
    this.ta.wrap = "off";
    wrap.append(this.pre, this.ta);
    this.root.append(this.gutter, wrap);
    parent.append(this.root);
    this.ta.addEventListener("input", () => { this.render(); this.onInput(this.ta.value); });
    this.ta.addEventListener("scroll", () => this.syncScroll());
    this.ta.addEventListener("keydown", ev => this.key(ev));
    this.gutter.addEventListener("click", ev => {
      const n = +ev.target.dataset?.line;
      if (n && this.onGutter) this.onGutter(n);
    });
  }
  setDebug(bps, curLine = 0) {
    this.bps = bps || new Set(); this.curLine = curLine;
    this.render();
  }
  get value() { return this.ta.value; }
  setValue(text) {
    if (this.ta.value === text) return;
    this.ta.value = text;
    this.render();
  }
  setErrors(errors) { this.errors = errors || []; this.render(); }
  focus() { this.ta.focus(); }
  syncScroll() {
    this.pre.scrollTop = this.ta.scrollTop; this.pre.scrollLeft = this.ta.scrollLeft;
    this.gutter.scrollTop = this.ta.scrollTop;
  }
  render() {
    const lines = this.ta.value.split("\n");
    const errLines = new Map();
    for (const e of this.errors) if (!errLines.has(e.line)) errLines.set(e.line, e.msg);
    this.pre.innerHTML = lines.map((l, i) => {
      const h = highlightLine(l);
      if (i + 1 === this.curLine) return `<span class="curline">${h || " "}</span>`;
      return errLines.has(i + 1) ? `<span class="errline">${h || " "}</span>` : h;
    }).join("\n") + "\n\n";
    this.gutter.innerHTML = "";
    lines.forEach((_, i) => {
      const d = document.createElement("div");
      d.textContent = i + 1; d.dataset.line = i + 1;
      if (this.onGutter) d.title = "Click to set or clear a breakpoint";
      if (errLines.has(i + 1)) { d.className = "err"; d.title = errLines.get(i + 1); }
      if (this.bps.has(i + 1)) d.classList.add("bp");
      if (i + 1 === this.curLine) d.classList.add("cur");
      this.gutter.append(d);
    });
    const pad = document.createElement("div"); pad.style.height = "40px";
    this.gutter.append(pad);
    this.syncScroll();
  }
  gotoLine(n, col = 1) {
    const lines = this.ta.value.split("\n");
    let pos = 0;
    for (let i = 0; i < Math.min(n - 1, lines.length); i++) pos += lines[i].length + 1;
    pos += Math.max(0, col - 1);
    this.ta.focus();
    this.ta.setSelectionRange(pos, pos);
    const lh = parseFloat(getComputedStyle(this.ta).lineHeight) || 17;
    this.ta.scrollTop = Math.max(0, (n - 5) * lh);
    this.syncScroll();
  }
  // Insert text through the browser so Ctrl+Z inside the editor keeps working.
  insert(text, selStart, selEnd) {
    const ta = this.ta;
    ta.setSelectionRange(selStart, selEnd);
    const ok = document.execCommand && (text ? document.execCommand("insertText", false, text) : document.execCommand("delete"));
    if (!ok) {
      ta.setRangeText(text, selStart, selEnd, "end");
      ta.dispatchEvent(new Event("input"));
    }
  }
  key(ev) {
    const ta = this.ta, v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
    const lineStart = v.lastIndexOf("\n", s - 1) + 1;
    if (ev.key === "Tab") {
      ev.preventDefault();
      const multi = v.slice(s, e).includes("\n");
      if (!multi && !ev.shiftKey) return this.insert("    ", s, e);
      // indent / dedent every selected line
      const end = e > s && v[e - 1] === "\n" ? e - 1 : e;
      const block = v.slice(lineStart, end);
      const lines = block.split("\n").map(l => ev.shiftKey ? l.replace(/^ {1,4}/, "") : "    " + l);
      const out = lines.join("\n");
      this.insert(out, lineStart, end);
      ta.setSelectionRange(lineStart, lineStart + out.length);
    } else if (ev.key === "Enter" && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
      const line = v.slice(lineStart, s);
      let ind = line.match(/^ */)[0];
      if (/:\s*(#.*)?$/.test(line)) ind += "    ";
      else if (/^\s*(return|pass|break|continue)\b/.test(line)) ind = ind.slice(4);
      this.insert("\n" + ind, s, e);
    } else if (ev.key === "Backspace" && s === e && s > lineStart) {
      const before = v.slice(lineStart, s);
      if (/^ +$/.test(before)) {           // inside indentation: delete back to the previous level
        ev.preventDefault();
        const n = before.length % 4 || 4;
        this.insert("", s - n, s);
      }
    } else if (ev.key === "/" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      const lineEnd = v.indexOf("\n", e - (e > s && v[e - 1] === "\n" ? 1 : 0));
      const stop = lineEnd < 0 ? v.length : lineEnd;
      const lines = v.slice(lineStart, stop).split("\n");
      const allC = lines.every(l => /^\s*#/.test(l) || !l.trim());
      const out = lines.map(l => !l.trim() ? l : allC ? l.replace(/^(\s*)# ?/, "$1") : l.replace(/^(\s*)/, "$1# ")).join("\n");
      this.insert(out, lineStart, stop);
      ta.setSelectionRange(lineStart, lineStart + out.length);
    }
  }
}
