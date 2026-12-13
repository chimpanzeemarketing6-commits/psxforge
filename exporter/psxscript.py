#!/usr/bin/env python3
"""
PSXScript: the PSXForge scripting language.

A small GDScript-like language for game logic. Scripts compile to bytecode
that runs in a tiny stack VM, implemented twice and kept in sync:

    runtime/engine.c          (on the PlayStation)
    editor/static/js/vm.js    (in the editor's play mode)

The PS1 has no FPU, so every value is a 32-bit integer. Entities are
referred to by number (self, player, find("Name")); null is -1.

    export var speed = 2        # editable per object in the inspector
    var t = 0                   # per-object variable

    func _ready():              # once when the scene starts
        print("hello from ", self)

    func _process():            # every frame (60 Hz)
        t += 1
        ry += speed             # rotate (degrees)
        y = start_y + sin(t * 4) * 16 / ONE

    func _on_enter(other):      # the player started touching this object
        score += 100
        play_sound("coin")
        destroy(self)

Positions use the editor's axes (Y up). Angles are in degrees. sin/cos
return fixed point where ONE (4096) = 1.0.

This module is the only compiler; the editor calls it through the server.
"""
import json
import re
import sys

# ------------------------------------------------------------------ tables --
# These numbers are shared with engine.c and vm.js. Only ever append.

OPS = ["NOP", "PUSH8", "PUSH16", "PUSH32", "POP", "DUP", "LDL", "STL", "LDV", "STV",
       "LDG", "STG", "LDP", "STP", "LDEP", "STEP",
       "ADD", "SUB", "MUL", "DIV", "MOD", "EQ", "NE", "LT", "LE", "GT", "GE",
       "BAND", "BOR", "BXOR", "SHL", "SHR", "NEG", "NOT",
       "JMP", "JZ", "JNZ", "CALL", "RET", "CALLB", "SELF", "PLAYER",
       "PRINTS", "PRINTI", "PRINTNL", "LDVI", "STVI"]
OP = {n: i for i, n in enumerate(OPS)}

# Entity properties: name -> (id, writable)
PROPS = {"x": (0, True), "y": (1, True), "z": (2, True),
         "rx": (3, True), "ry": (4, True), "rz": (5, True),
         "active": (6, True), "visible": (7, True), "vel_y": (8, True),
         "grounded": (9, False), "start_x": (10, False), "start_y": (11, False),
         "start_z": (12, False)}

# Game globals: name -> (id, writable)
GLOBALS = {"score": (0, True), "coins": (1, True), "lives": (2, True), "keys": (3, True),
           "gems": (4, True), "time_left": (5, True), "frame": (6, False), "scene": (7, False)}

# Built-in functions: name -> (id, nargs, string-arg positions, sound-arg positions, doc)
BUILTINS = {
    "sin":          (0, 1, (), (), "sin(degrees) -> -ONE..ONE"),
    "cos":          (1, 1, (), (), "cos(degrees) -> -ONE..ONE"),
    "abs":          (2, 1, (), (), "abs(v)"),
    "min":          (3, 2, (), (), "min(a, b)"),
    "max":          (4, 2, (), (), "max(a, b)"),
    "clamp":        (5, 3, (), (), "clamp(v, lo, hi)"),
    "rand":         (6, 1, (), (), "rand(n) -> 0..n-1"),
    "sqrt":         (7, 1, (), (), "sqrt(v) (integer)"),
    "atan2":        (8, 2, (), (), "atan2(y, x) -> degrees"),
    "dist":         (9, 2, (), (), "dist(a, b): distance between two objects"),
    "btn":          (10, 1, (), (), "btn(CROSS): is the button held"),
    "pressed":      (11, 1, (), (), "pressed(CROSS): was it pressed this frame"),
    "play_sound":   (12, 1, (), (0,), 'play_sound("name")'),
    "music":        (13, 1, (), (0,), 'music("name") or music(null) to stop'),
    "message":      (14, 2, (0,), (), 'message("text", frames=180)'),
    "destroy":      (15, 1, (), (), "destroy(obj): remove an object"),
    "hurt":         (16, 0, (), (), "hurt(): damage the player"),
    "clear_stage":  (17, 0, (), (), "clear_stage(): finish this stage"),
    "goto_scene":   (18, 1, (), (), "goto_scene(n): go to scene n (0 = first)"),
    "find":         (19, 1, (0,), (), 'find("Name") -> object or null'),
    "touching":     (20, 2, (), (), "touching(a, b): do their boxes overlap"),
    "move_toward":  (21, 2, (), (), "move_toward(obj, speed): step self toward obj; true when arrived"),
    "look_at":      (22, 1, (), (), "look_at(obj): turn self to face obj"),
    "set_checkpoint": (23, 3, (), (), "set_checkpoint(x, y, z): respawn point"),
    "enable":       (24, 1, (), (), "enable(obj): bring back a removed/disabled object"),
    "spawn":        (25, 4, (0,), (), 'spawn("Name", x, y, z) -> a free copy of a spawn-pool object placed at x, y, z (or null)'),
    "save_game":    (26, 0, (), (), "save_game(): save progress (this stage, lives, coins, score, globals) to the memory card; true if it worked"),
    "load_game":    (27, 0, (), (), "load_game(): load the save and go to its stage; false if there is none"),
    "has_save":     (28, 0, (), (), "has_save(): is there a save on the memory card"),
    "get_global":   (29, 1, (), (), "get_global(i): one of 256 values (0-255) that last across stages and are saved with save_game()"),
    "set_global":   (30, 2, (), (), "set_global(i, v): set global value i (0-255); a new game clears them"),
    "play_anim":    (31, 1, (), (), "play_anim(obj): play the object's animation from the start"),
    "stop_anim":    (32, 1, (), (), "stop_anim(obj): pause the object's animation where it is"),
    "anim_playing": (33, 1, (), (), "anim_playing(obj): is its animation running (a 'once' clip stops at the end)"),
    "say":          (34, 2, (0, 1), (), 'say("NAME", "text"): a dialogue box; the game waits, X shows the next page. Long text becomes more pages'),
    "ask":          (35, 2, (0, 1), (), 'ask("Question?", "YES|NO"): a choice menu of 2-4 options; the answer calls _on_choice(i), 0 = the first'),
    "talking":      (36, 0, (), (), "talking(): is a dialogue box or choice menu open"),
    "player2":      (37, 0, (), (), "player2(): the second player (a 'player2' object on controller 2), or null"),
    "btn2":         (38, 1, (), (), "btn2(CROSS): is the button held on controller 2"),
    "pressed2":     (39, 1, (), (), "pressed2(CROSS): was it pressed on controller 2 this frame"),
    "draw_text":    (40, 3, (2,), (), 'draw_text(x, y, "TEXT"): text on screen this frame (8x8 letters, screen 320x240)'),
    "draw_num":     (41, 3, (), (), "draw_num(x, y, n): a number on screen this frame"),
    "draw_box":     (42, 4, (), (), "draw_box(x, y, w, h): a menu window on screen this frame (text goes on top)"),
    "save_slot":    (43, 1, (), (), "save_slot(n): use save slot n (0-2) for save_game(), load_game() and has_save(); returns the slot"),
    "slot_used":    (44, 1, (), (), "slot_used(n): does save slot n (0-2) hold a save"),
    "peek_save":    (45, 2, (), (), "peek_save(n, i): global i stored in save slot n, without loading it (0 if empty)"),
    "freeze":       (46, 1, (), (), "freeze(on): freeze(1) stops the player and every other object so only this script's process() runs (menus, battles); freeze(0) lets the world run again"),
    "frozen":       (47, 0, (), (), "frozen(): is the world frozen by freeze(1)"),
    "draw_rect":    (48, 5, (), (), "draw_rect(x, y, w, h, 0xRRGGBB): a plain coloured box on screen this frame (HP bars, flashes)"),
    "call_scene":   (49, 1, (), (), "call_scene(n): go to scene n (a battle, a house) remembering where the player stands, for return_scene()"),
    "return_scene": (50, 0, (), (), "return_scene(): go back to the scene call_scene() left, with the player where they were; false if there is none"),
}
BUILTIN_DEFAULTS = {"message": {1: 180}}
DRAW_TEXT_MAX = 40   # characters in one draw_text()

CONSTANTS = {"ONE": 4096, "true": 1, "false": 0, "null": -1,
             "SELECT": 1 << 0, "START": 1 << 3, "UP": 1 << 4, "RIGHT": 1 << 5, "DOWN": 1 << 6,
             "LEFT": 1 << 7, "L2": 1 << 8, "R2": 1 << 9, "L1": 1 << 10, "R1": 1 << 11,
             "TRIANGLE": 1 << 12, "CIRCLE": 1 << 13, "CROSS": 1 << 14, "SQUARE": 1 << 15}

CALLBACKS = ["_ready", "_process", "_on_enter", "_on_exit", "_on_interact", "_on_choice"]
KEYWORDS = {"var", "export", "func", "if", "elif", "else", "while", "for", "in", "range",
            "return", "pass", "break", "continue", "and", "or", "not", "self", "player"}
MAX_LOCALS = 64
MAX_VARS = 255          # object variables, array slots included


class ScriptError(Exception):
    def __init__(self, msg, line=0, col=0):
        super().__init__(msg)
        self.msg, self.line, self.col = msg, line, col


def wrap_pages(text, width=36, lines=4):
    """Dialogue pages: a blank line starts a new page, and a page longer than
    4 lines continues on the next. Pages are joined with a form feed."""
    pages = []
    for para in str(text).replace("\r", "").split("\n\n"):
        if not para.strip():
            continue
        ls = wrap_text(para, width, 10000).split("\n")
        pages += ["\n".join(ls[k:k + lines]) for k in range(0, len(ls), lines)]
    return "\f".join(pages[:32])


DIALOGUE_NAME = 20      # longest speaker name shown


def ask_options(text):
    """'yes|no' -> 'YES|NO' (2 to 4 options of up to 28 characters), or None."""
    opts = [o.strip().upper()[:28] for o in str(text).split("|")]
    return "|".join(opts) if 2 <= len(opts) <= 4 and all(opts) else None


def wrap_text(text, width=36, lines=4):
    """Same wrapping as message boxes in the exporter (upper case, 36x4)."""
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


# --------------------------------------------------------------- tokenizer --

TOKEN_RE = re.compile(r"""
    (?P<ws>[ \t]+) |
    (?P<comment>\#[^\n]*) |
    (?P<num>0x[0-9a-fA-F]+|\d+) |
    (?P<str>"(?:[^"\\\n]|\\.)*") |
    (?P<name>[A-Za-z_][A-Za-z0-9_]*) |
    (?P<op>\+=|-=|\*=|/=|%=|==|!=|<=|>=|<<|>>|[-+*/%<>=(),.:&|^~\[\]]) |
    (?P<bad>.)
""", re.X)


class Tok:
    __slots__ = ("kind", "val", "line", "col")

    def __init__(self, kind, val, line, col):
        self.kind, self.val, self.line, self.col = kind, val, line, col

    def __repr__(self):
        return f"{self.kind}:{self.val!r}@{self.line}"


def tokenize(src):
    toks = []
    indents = [0]
    paren = 0
    lines = src.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for ln, raw in enumerate(lines, 1):
        stripped = raw.strip()
        if paren == 0:
            if not stripped or stripped.startswith("#"):
                continue
            if "\t" in raw[:len(raw) - len(raw.lstrip())] and " " in raw[:len(raw) - len(raw.lstrip())]:
                raise ScriptError("mixed tabs and spaces in indentation", ln, 1)
            ind = len(raw.expandtabs(4)) - len(raw.expandtabs(4).lstrip())
            if ind > indents[-1]:
                indents.append(ind)
                toks.append(Tok("INDENT", None, ln, 1))
            else:
                while ind < indents[-1]:
                    indents.pop()
                    toks.append(Tok("DEDENT", None, ln, 1))
                if ind != indents[-1]:
                    raise ScriptError("indentation doesn't match any outer block", ln, 1)
        pos = 0
        while pos < len(raw):
            m = TOKEN_RE.match(raw, pos)
            kind = m.lastgroup
            text = m.group(kind)
            col = pos + 1
            pos = m.end()
            if kind in ("ws", "comment"):
                continue
            if kind == "bad":
                raise ScriptError(f"unexpected character {text!r}", ln, col)
            if kind == "num":
                toks.append(Tok("NUM", int(text, 0), ln, col))
            elif kind == "str":
                body = text[1:-1]
                body = re.sub(r"\\(.)", lambda mm: {"n": "\n", "t": " ", "\\": "\\", '"': '"'}.get(mm.group(1), mm.group(1)), body)
                toks.append(Tok("STR", body, ln, col))
            elif kind == "name":
                toks.append(Tok("KW" if text in KEYWORDS else "NAME", text, ln, col))
            else:
                if text == "(":
                    paren += 1
                elif text == ")":
                    paren = max(0, paren - 1)
                toks.append(Tok("OP", text, ln, col))
        if paren == 0:
            toks.append(Tok("NL", None, ln, len(raw) + 1))
    n = len(lines)
    while len(indents) > 1:
        indents.pop()
        toks.append(Tok("DEDENT", None, n, 1))
    toks.append(Tok("EOF", None, n + 1, 1))
    return toks


# ------------------------------------------------------------------ parser --
# AST nodes are tuples: (kind, line, col, ...)

class Parser:
    def __init__(self, toks):
        self.t, self.i = toks, 0

    def peek(self, k=0):
        return self.t[min(self.i + k, len(self.t) - 1)]

    def next(self):
        tok = self.t[self.i]
        self.i += 1
        return tok

    def at(self, kind, val=None):
        tok = self.peek()
        return tok.kind == kind and (val is None or tok.val == val)

    def accept(self, kind, val=None):
        if self.at(kind, val):
            return self.next()
        return None

    def expect(self, kind, val=None, what=None):
        tok = self.peek()
        if not self.at(kind, val):
            want = what or (repr(val) if val else kind.lower())
            got = {"NL": "end of line", "EOF": "end of file", "INDENT": "an indented block",
                   "DEDENT": "end of block"}.get(tok.kind, repr(tok.val))
            raise ScriptError(f"expected {want}, found {got}", tok.line, tok.col)
        return self.next()

    # program
    def program(self):
        items = []
        while not self.at("EOF"):
            if self.accept("NL"):
                continue
            tok = self.peek()
            if self.at("KW", "export") or self.at("KW", "var"):
                exp = bool(self.accept("KW", "export"))
                self.expect("KW", "var")
                name = self.expect("NAME", what="a variable name")
                size = None
                if self.accept("OP", "["):             # var items[8]
                    size = self.expr()
                    self.expect("OP", "]")
                init = None
                if self.accept("OP", "="):
                    if size is not None and self.at("OP", "["):
                        lt = self.next()
                        vals = []
                        if not self.at("OP", "]"):
                            vals.append(self.expr())
                            while self.accept("OP", ","):
                                vals.append(self.expr())
                        self.expect("OP", "]")
                        init = ("list", lt.line, lt.col, vals)
                    elif self.at("OP", "["):
                        t = self.peek()
                        raise ScriptError(f"a list needs an array: var {name.val}[size] = [...]", t.line, t.col)
                    else:
                        init = self.expr()
                self.expect("NL", what="end of line")
                items.append(("var", tok.line, tok.col, name.val, init, exp, size))
            elif self.at("KW", "func"):
                self.next()
                name = self.expect("NAME", what="a function name")
                self.expect("OP", "(")
                args = []
                if not self.at("OP", ")"):
                    args.append(self.expect("NAME", what="an argument name").val)
                    while self.accept("OP", ","):
                        args.append(self.expect("NAME", what="an argument name").val)
                self.expect("OP", ")")
                self.expect("OP", ":")
                body = self.block()
                items.append(("func", tok.line, tok.col, name.val, args, body))
            elif self.at("INDENT"):
                raise ScriptError("unexpected indentation", tok.line, tok.col)
            else:
                raise ScriptError("only 'var', 'export var' and 'func' are allowed at the top level "
                                  "(code must go inside a function)", tok.line, tok.col)
        return items

    def block(self):
        if not self.at("NL"):                      # one-liner: "if x: y = 1"
            st = self.simple()
            self.expect("NL", what="end of line")
            return [st]
        self.expect("NL")
        if not self.at("INDENT"):
            tok = self.peek()
            raise ScriptError("expected an indented block", tok.line, tok.col)
        self.next()
        body = []
        while not self.at("DEDENT") and not self.at("EOF"):
            if self.accept("NL"):
                continue
            body.append(self.statement())
        self.accept("DEDENT")
        return body

    def statement(self):
        tok = self.peek()
        if self.accept("KW", "if"):
            branches = [(self.expr(), None)]
            self.expect("OP", ":")
            branches[0] = (branches[0][0], self.block())
            other = None
            while True:
                if self.accept("KW", "elif"):
                    c = self.expr()
                    self.expect("OP", ":")
                    branches.append((c, self.block()))
                elif self.accept("KW", "else"):
                    self.expect("OP", ":")
                    other = self.block()
                    break
                else:
                    break
            return ("if", tok.line, tok.col, branches, other)
        if self.accept("KW", "while"):
            c = self.expr()
            self.expect("OP", ":")
            return ("while", tok.line, tok.col, c, self.block())
        if self.accept("KW", "for"):
            name = self.expect("NAME", what="a loop variable")
            self.expect("KW", "in")
            self.expect("KW", "range", what="range(...)")
            self.expect("OP", "(")
            a = self.expr()
            b = None
            if self.accept("OP", ","):
                b = self.expr()
            self.expect("OP", ")")
            self.expect("OP", ":")
            if b is None:
                a, b = ("num", tok.line, tok.col, 0), a
            return ("for", tok.line, tok.col, name.val, a, b, self.block())
        if self.at("KW", "elif") or self.at("KW", "else"):
            raise ScriptError(f"'{tok.val}' without a matching 'if'", tok.line, tok.col)
        st = self.simple()
        self.expect("NL", what="end of line")
        return st

    def simple(self):
        tok = self.peek()
        if self.accept("KW", "pass"):
            return ("pass", tok.line, tok.col)
        if self.accept("KW", "break"):
            return ("break", tok.line, tok.col)
        if self.accept("KW", "continue"):
            return ("continue", tok.line, tok.col)
        if self.accept("KW", "return"):
            val = None if self.at("NL") else self.expr()
            return ("return", tok.line, tok.col, val)
        if self.accept("KW", "var"):
            name = self.expect("NAME", what="a variable name")
            init = self.expr() if self.accept("OP", "=") else None
            return ("local", tok.line, tok.col, name.val, init)
        if self.at("KW", "func"):
            raise ScriptError("functions can't be declared inside other code", tok.line, tok.col)
        e = self.expr()
        for op in ("=", "+=", "-=", "*=", "/=", "%="):
            if self.at("OP", op):
                optok = self.next()
                if e[0] not in ("name", "attr", "index"):
                    raise ScriptError("can only assign to a variable, array item or property", optok.line, optok.col)
                return ("assign", tok.line, tok.col, e, op, self.expr())
        return ("expr", tok.line, tok.col, e)

    # expressions, lowest precedence first
    def expr(self):
        return self.or_()

    def or_(self):
        l = self.and_()
        while self.at("KW", "or"):
            t = self.next()
            l = ("or", t.line, t.col, l, self.and_())
        return l

    def and_(self):
        l = self.not_()
        while self.at("KW", "and"):
            t = self.next()
            l = ("and", t.line, t.col, l, self.not_())
        return l

    def not_(self):
        if self.at("KW", "not"):
            t = self.next()
            return ("un", t.line, t.col, "not", self.not_())
        return self.cmp()

    def binlevel(self, ops, sub):
        l = sub()
        while self.peek().kind == "OP" and self.peek().val in ops:
            t = self.next()
            l = ("bin", t.line, t.col, t.val, l, sub())
        return l

    def cmp(self):
        return self.binlevel(("==", "!=", "<", "<=", ">", ">="), self.bor)

    def bor(self):
        return self.binlevel(("|",), self.bxor)

    def bxor(self):
        return self.binlevel(("^",), self.band)

    def band(self):
        return self.binlevel(("&",), self.shift)

    def shift(self):
        return self.binlevel(("<<", ">>"), self.add)

    def add(self):
        return self.binlevel(("+", "-"), self.mul)

    def mul(self):
        return self.binlevel(("*", "/", "%"), self.unary)

    def unary(self):
        if self.peek().kind == "OP" and self.peek().val in ("-", "+", "~"):
            t = self.next()
            return ("un", t.line, t.col, t.val, self.unary())
        return self.postfix()

    def postfix(self):
        e = self.atom()
        while True:
            if self.at("OP", "("):
                t = self.next()
                if e[0] != "name":
                    raise ScriptError("only named functions can be called", t.line, t.col)
                args = []
                if not self.at("OP", ")"):
                    args.append(self.expr())
                    while self.accept("OP", ","):
                        args.append(self.expr())
                self.expect("OP", ")")
                e = ("call", e[1], e[2], e[3], args)
            elif self.at("OP", "."):
                t = self.next()
                name = self.expect("NAME", what="a property name")
                e = ("attr", t.line, t.col, e, name.val)
            elif self.at("OP", "["):
                t = self.next()
                if e[0] != "name":
                    raise ScriptError("only an array variable can be indexed, e.g. items[i]", t.line, t.col)
                idx = self.expr()
                self.expect("OP", "]")
                e = ("index", t.line, t.col, e[3], idx)
            else:
                return e

    def atom(self):
        t = self.peek()
        if t.kind == "NUM":
            self.next()
            return ("num", t.line, t.col, t.val)
        if t.kind == "STR":
            self.next()
            return ("str", t.line, t.col, t.val)
        if t.kind == "KW" and t.val in ("self", "player"):
            self.next()
            return (t.val, t.line, t.col)
        if t.kind == "NAME":
            self.next()
            return ("name", t.line, t.col, t.val)
        if self.accept("OP", "("):
            e = self.expr()
            self.expect("OP", ")")
            return e
        got = {"NL": "end of line", "EOF": "end of file"}.get(t.kind, repr(t.val))
        raise ScriptError(f"expected a value, found {got}", t.line, t.col)


# ---------------------------------------------------------------- codegen --

def i32(v):
    v &= 0xffffffff
    return v - (1 << 32) if v & 0x80000000 else v


def c_div(a, b):
    if b == 0:
        return 0
    q = abs(a) // abs(b)
    return i32(q if (a < 0) == (b < 0) else -q)


def c_mod(a, b):
    if b == 0:
        return 0
    return i32(a - c_div(a, b) * b)


class FuncCtx:
    def __init__(self, name, args):
        self.name = name
        self.locals = {a: i for i, a in enumerate(args)}
        self.nargs = len(args)
        self.nlocals = len(args)
        self.loops = []          # [(continue_patch_list, break_patch_list)]

    def new_local(self, name, line, col):
        if name in self.locals:
            return self.locals[name]
        if self.nlocals >= MAX_LOCALS:
            raise ScriptError(f"too many local variables (max {MAX_LOCALS})", line, col)
        self.locals[name] = self.nlocals
        self.nlocals += 1
        return self.locals[name]

    def temp(self):
        self.nlocals += 1
        if self.nlocals > MAX_LOCALS:
            raise ScriptError(f"too many local variables (max {MAX_LOCALS})")
        return self.nlocals - 1


class Compiler:
    def __init__(self, sounds):
        self.sounds = list(sounds)
        self.code = bytearray()
        self.strings = []
        self.vars = {}           # name -> index
        self.arrays = {}         # name -> (first slot, size)
        self.var_info = []       # [{name, default, export, line}]
        self.funcs = {}          # name -> index
        self.func_info = []      # [{name, nargs, nlocals, addr}]
        self.warnings = []
        self.lines = []          # [(code offset, source line)] for runtime errors

    # emit helpers
    def emit(self, op, *args):
        self.code.append(OP[op])
        for a in args:
            self.code += a

    def u8(self, v):
        return bytes([v & 255])

    def u16(self, v):
        return bytes([v & 255, (v >> 8) & 255])

    def push(self, v):
        v = i32(v)
        if -128 <= v <= 127:
            self.emit("PUSH8", self.u8(v))
        elif -32768 <= v <= 32767:
            self.emit("PUSH16", self.u16(v))
        else:
            self.emit("PUSH32", bytes([v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255]))

    def jump(self, op, target=None):
        self.emit(op, self.u16(target or 0))
        return len(self.code) - 2

    def patch(self, at, target=None):
        target = len(self.code) if target is None else target
        self.code[at] = target & 255
        self.code[at + 1] = target >> 8

    def string(self, s):
        if s not in self.strings:
            self.strings.append(s)
        return self.strings.index(s)

    # constant folding for top-level initializers
    def const(self, e):
        k = e[0]
        if k == "num":
            return i32(e[3])
        if k == "name" and e[3] in CONSTANTS:
            return CONSTANTS[e[3]]
        if k == "un":
            v = self.const(e[4])
            return {"-": i32(-v), "+": v, "~": i32(~v), "not": int(not v)}[e[3]]
        if k == "bin":
            a, b = self.const(e[4]), self.const(e[5])
            return i32(self.binop(e[3], a, b))
        raise ScriptError("a top-level variable must start as a constant (a number, true/false, null "
                          "or simple maths); set it in _ready() instead", e[1], e[2])

    @staticmethod
    def binop(op, a, b):
        return {"+": a + b, "-": a - b, "*": a * b, "/": c_div(a, b), "%": c_mod(a, b),
                "==": int(a == b), "!=": int(a != b), "<": int(a < b), "<=": int(a <= b),
                ">": int(a > b), ">=": int(a >= b), "&": a & b, "|": a | b, "^": a ^ b,
                "<<": a << (b & 31), ">>": a >> (b & 31)}[op]

    def compile(self, items):
        # declarations first so functions can call each other in any order
        for it in items:
            if it[0] == "var":
                _, line, col, name, init, exp, size = it
                self.check_name(name, line, col, "variable")
                if name in self.vars or name in self.arrays:
                    raise ScriptError(f"variable '{name}' is declared twice", line, col)
                if size is not None:
                    n = self.const(size)
                    if exp:
                        raise ScriptError("an array can't be exported; export single variables", line, col)
                    if n < 1 or len(self.var_info) + n > MAX_VARS:
                        raise ScriptError(f"array size must be 1 or more, and all variables together at most {MAX_VARS} numbers", line, col)
                    vals = []
                    if init is not None:
                        if init[0] != "list":
                            raise ScriptError(f"start an array with a list in brackets, e.g. var {name}[3] = [1, 2, 3]", line, col)
                        vals = [self.const(v) for v in init[3]]
                        if len(vals) > n:
                            raise ScriptError(f"{len(vals)} starting values for an array of {n}", line, col)
                    self.arrays[name] = (len(self.var_info), n)
                    for k in range(n):
                        self.var_info.append({"name": f"{name}[{k}]", "default": vals[k] if k < len(vals) else 0,
                                              "export": False, "line": line})
                    continue
                if init is not None and init[0] == "list":
                    raise ScriptError(f"only arrays start with a list; did you mean var {name}[{len(init[3])}] = [...]?", line, col)
                if len(self.var_info) >= MAX_VARS:
                    raise ScriptError(f"too many variables (max {MAX_VARS})", line, col)
                self.vars[name] = len(self.var_info)
                self.var_info.append({"name": name, "default": self.const(init) if init else 0,
                                      "export": exp, "line": line})
            else:
                _, line, col, name, args, body = it
                self.check_name(name, line, col, "function")
                if name in self.funcs:
                    raise ScriptError(f"function '{name}' is declared twice", line, col)
                if name in self.vars or name in self.arrays:
                    raise ScriptError(f"'{name}' is already a variable", line, col)
                if len(set(args)) != len(args):
                    raise ScriptError("two arguments have the same name", line, col)
                for a in args:
                    self.check_name(a, line, col, "argument")
                if name == "_on_choice" and len(args) != 1:
                    raise ScriptError("_on_choice takes one argument: the option picked (0 = the first)", line, col)
                if name in CALLBACKS and len(args) > 1:
                    raise ScriptError(f"{name} takes at most one argument (the other object)", line, col)
                if name in ("_ready", "_process") and args:
                    raise ScriptError(f"{name}() takes no arguments", line, col)
                self.funcs[name] = len(self.func_info)
                self.func_info.append({"name": name, "nargs": len(args), "nlocals": len(args), "addr": 0})
        for it in items:
            if it[0] != "func":
                continue
            _, line, col, name, args, body = it
            fi = self.func_info[self.funcs[name]]
            fi["addr"] = len(self.code)
            ctx = FuncCtx(name, args)
            for st in body:
                self.stmt(st, ctx)
            self.push(0)
            self.emit("RET")
            fi["nlocals"] = ctx.nlocals
            fi["locals"] = sorted(ctx.locals, key=ctx.locals.get)   # names by slot, for the debugger
        if len(self.code) > 65000:
            raise ScriptError("script is too long")
        for name in self.funcs:
            if name.startswith("_") and name not in CALLBACKS:
                ln = next(it[1] for it in items if it[0] == "func" and it[3] == name)
                self.warnings.append({"line": ln, "col": 1, "msg": f"'{name}' isn't a callback the engine calls "
                                      f"({', '.join(CALLBACKS)})"})

    def check_name(self, name, line, col, what):
        if name == "len":
            raise ScriptError(f"'len' is a built-in function; pick another {what} name", line, col)
        if name in PROPS:
            raise ScriptError(f"'{name}' is an object property; pick another {what} name", line, col)
        if name in GLOBALS:
            raise ScriptError(f"'{name}' is a game global; pick another {what} name", line, col)
        if name in BUILTINS:
            raise ScriptError(f"'{name}' is a built-in function; pick another {what} name", line, col)
        if name in CONSTANTS:
            raise ScriptError(f"'{name}' is a constant; pick another {what} name", line, col)

    def mark(self, node):
        self.lines.append((len(self.code), node[1]))

    # statements
    def stmt(self, s, ctx):
        k = s[0]
        self.mark(s)
        if k == "pass":
            return
        if k == "expr":
            e = s[3]
            if e[0] == "call" and e[3] == "print":
                self.print_call(e, ctx)
                return
            self.expr(e, ctx)
            self.emit("POP")
            return
        if k == "local":
            _, line, col, name, init = s
            self.check_name(name, line, col, "variable")
            if name in self.vars or name in self.arrays:
                self.warnings.append({"line": line, "col": col, "msg": f"local '{name}' hides the object variable of the same name"})
            if init is not None:
                self.expr(init, ctx)
            else:
                self.push(0)
            idx = ctx.new_local(name, line, col)
            self.emit("STL", self.u8(idx))
            return
        if k == "assign":
            _, line, col, target, op, val = s
            if target[0] == "name":
                store, load = self.lvalue(target, ctx)
                if op == "=":
                    self.expr(val, ctx)
                else:
                    load()
                    self.expr(val, ctx)
                    self.emit(self.arith(op[0]))
                store()
            elif target[0] == "index":                    # items[i]
                base, n = self.array(target[3], target[1], target[2])
                self.expr(target[4], ctx)
                if op != "=":
                    self.emit("DUP")
                    self.emit("LDVI", self.u8(base), self.u8(n))
                    self.expr(val, ctx)
                    self.emit(self.arith(op[0]))
                else:
                    self.expr(val, ctx)
                self.emit("STVI", self.u8(base), self.u8(n))
            else:                                         # obj.prop
                _, l2, c2, obj, prop = target
                pid, wr = self.prop(prop, l2, c2)
                if not wr:
                    raise ScriptError(f"'{prop}' is read-only", l2, c2)
                self.expr(obj, ctx)
                if op != "=":
                    self.emit("DUP")
                    self.emit("LDEP", self.u8(pid))
                    self.expr(val, ctx)
                    self.emit(self.arith(op[0]))
                else:
                    self.expr(val, ctx)
                self.emit("STEP", self.u8(pid))
            return
        if k == "if":
            _, line, col, branches, other = s
            ends = []
            for cond, body in branches:
                self.expr(cond, ctx)
                jz = self.jump("JZ")
                for st in body:
                    self.stmt(st, ctx)
                ends.append(self.jump("JMP"))
                self.patch(jz)
            if other:
                for st in other:
                    self.stmt(st, ctx)
            for e in ends:
                self.patch(e)
            return
        if k == "while":
            _, line, col, cond, body = s
            top = len(self.code)
            self.expr(cond, ctx)
            jz = self.jump("JZ")
            ctx.loops.append(([], []))
            for st in body:
                self.stmt(st, ctx)
            conts, breaks = ctx.loops.pop()
            for c in conts:
                self.patch(c, top)
            self.jump("JMP", top)
            self.patch(jz)
            for b in breaks:
                self.patch(b)
            return
        if k == "for":
            _, line, col, name, a, b, body = s
            self.check_name(name, line, col, "loop variable")
            i = ctx.new_local(name, line, col)
            end = ctx.temp()
            self.expr(a, ctx)
            self.emit("STL", self.u8(i))
            self.expr(b, ctx)
            self.emit("STL", self.u8(end))
            top = len(self.code)
            self.emit("LDL", self.u8(i))
            self.emit("LDL", self.u8(end))
            self.emit("LT")
            jz = self.jump("JZ")
            ctx.loops.append(([], []))
            for st in body:
                self.stmt(st, ctx)
            conts, breaks = ctx.loops.pop()
            step = len(self.code)
            for c in conts:
                self.patch(c, step)
            self.emit("LDL", self.u8(i))
            self.push(1)
            self.emit("ADD")
            self.emit("STL", self.u8(i))
            self.jump("JMP", top)
            self.patch(jz)
            for b in breaks:
                self.patch(b)
            return
        if k in ("break", "continue"):
            if not ctx.loops:
                raise ScriptError(f"'{k}' outside a loop", s[1], s[2])
            ctx.loops[-1][1 if k == "break" else 0].append(self.jump("JMP"))
            return
        if k == "return":
            if s[3] is not None:
                self.expr(s[3], ctx)
            else:
                self.push(0)
            self.emit("RET")
            return
        raise ScriptError(f"internal: unknown statement {k}", s[1], s[2])

    def arith(self, ch):
        return {"+": "ADD", "-": "SUB", "*": "MUL", "/": "DIV", "%": "MOD"}[ch]

    def array(self, name, line, col):
        if name not in self.arrays:
            if name in self.vars:
                raise ScriptError(f"'{name}' is not an array (declare it with var {name}[size])", line, col)
            raise ScriptError(f"unknown array '{name}' (declare it with var {name}[size])", line, col)
        return self.arrays[name]

    def prop(self, name, line, col):
        if name not in PROPS:
            raise ScriptError(f"objects have no property '{name}' (they have {', '.join(PROPS)})", line, col)
        return PROPS[name]

    def lvalue(self, target, ctx):
        _, line, col, name = target
        if name in ctx.locals:
            i = ctx.locals[name]
            return (lambda: self.emit("STL", self.u8(i))), (lambda: self.emit("LDL", self.u8(i)))
        if name in self.vars:
            i = self.vars[name]
            return (lambda: self.emit("STV", self.u8(i))), (lambda: self.emit("LDV", self.u8(i)))
        if name in PROPS:
            pid, wr = PROPS[name]
            if not wr:
                raise ScriptError(f"'{name}' is read-only", line, col)
            return (lambda: self.emit("STP", self.u8(pid))), (lambda: self.emit("LDP", self.u8(pid)))
        if name in GLOBALS:
            gid, wr = GLOBALS[name]
            if not wr:
                raise ScriptError(f"'{name}' is read-only", line, col)
            return (lambda: self.emit("STG", self.u8(gid))), (lambda: self.emit("LDG", self.u8(gid)))
        if name in CONSTANTS:
            raise ScriptError(f"can't assign to the constant '{name}'", line, col)
        if name in self.arrays:
            raise ScriptError(f"'{name}' is an array; set one item with {name}[i] = ...", line, col)
        raise ScriptError(f"unknown variable '{name}' (declare it with 'var {name} = ...')", line, col)

    def print_call(self, e, ctx):
        for a in e[4]:
            if a[0] == "str":
                self.emit("PRINTS", self.u16(self.string(a[3])))
            else:
                self.expr(a, ctx)
                self.emit("PRINTI")
        self.emit("PRINTNL")

    # expressions: leave exactly one value on the stack
    def expr(self, e, ctx):
        k = e[0]
        if k == "num":
            self.push(e[3])
        elif k == "str":
            raise ScriptError("text can only be used in print(), message(), find(), spawn(), play_sound() and music()", e[1], e[2])
        elif k == "self":
            self.emit("SELF")
        elif k == "player":
            self.emit("PLAYER")
        elif k == "name":
            name = e[3]
            if name in ctx.locals:
                self.emit("LDL", self.u8(ctx.locals[name]))
            elif name in self.vars:
                self.emit("LDV", self.u8(self.vars[name]))
            elif name in PROPS:
                self.emit("LDP", self.u8(PROPS[name][0]))
            elif name in GLOBALS:
                self.emit("LDG", self.u8(GLOBALS[name][0]))
            elif name in CONSTANTS:
                self.push(CONSTANTS[name])
            elif name in self.arrays:
                raise ScriptError(f"'{name}' is an array; use {name}[i] for one item or len({name}) for its size", e[1], e[2])
            elif name in self.funcs or name in BUILTINS:
                raise ScriptError(f"'{name}' is a function; call it with {name}(...)", e[1], e[2])
            else:
                raise ScriptError(f"unknown name '{name}'", e[1], e[2])
        elif k == "attr":
            _, line, col, obj, prop = e
            pid, _ = self.prop(prop, line, col)
            self.expr(obj, ctx)
            self.emit("LDEP", self.u8(pid))
        elif k == "un":
            op = e[3]
            if e[4][0] == "num" and op == "-":
                self.push(-e[4][3])
                return
            self.expr(e[4], ctx)
            if op == "-":
                self.emit("NEG")
            elif op == "not":
                self.emit("NOT")
            elif op == "~":
                self.push(-1)
                self.emit("BXOR")
        elif k == "bin":
            ops = {"+": "ADD", "-": "SUB", "*": "MUL", "/": "DIV", "%": "MOD", "==": "EQ", "!=": "NE",
                   "<": "LT", "<=": "LE", ">": "GT", ">=": "GE", "&": "BAND", "|": "BOR", "^": "BXOR",
                   "<<": "SHL", ">>": "SHR"}
            self.expr(e[4], ctx)
            self.expr(e[5], ctx)
            self.emit(ops[e[3]])
        elif k in ("and", "or"):
            self.expr(e[3], ctx)
            self.emit("DUP")
            j = self.jump("JZ" if k == "and" else "JNZ")
            self.emit("POP")
            self.expr(e[4], ctx)
            self.patch(j)
        elif k == "index":
            base, n = self.array(e[3], e[1], e[2])
            self.expr(e[4], ctx)
            self.emit("LDVI", self.u8(base), self.u8(n))
        elif k == "call":
            self.call(e, ctx)
        else:
            raise ScriptError(f"internal: unknown expression {k}", e[1], e[2])

    def call(self, e, ctx):
        _, line, col, name, args = e
        if name == "print":
            raise ScriptError("print() doesn't return a value; use it on its own line", line, col)
        if name == "len":
            if len(args) != 1 or args[0][0] != "name":
                raise ScriptError("len(array) takes the name of an array", line, col)
            self.push(self.array(args[0][3], args[0][1], args[0][2])[1])
            return
        if name in self.funcs:
            fi = self.func_info[self.funcs[name]]
            if len(args) != fi["nargs"]:
                raise ScriptError(f"{name}() takes {fi['nargs']} argument(s), got {len(args)}", line, col)
            for a in args:
                self.expr(a, ctx)
            self.emit("CALL", self.u8(self.funcs[name]))
            return
        if name not in BUILTINS:
            raise ScriptError(f"unknown function '{name}'", line, col)
        bid, nargs, str_args, snd_args, doc = BUILTINS[name]
        args = list(args)
        for pos, val in BUILTIN_DEFAULTS.get(name, {}).items():
            if len(args) == pos:
                args.append(("num", line, col, val))
        if len(args) != nargs:
            raise ScriptError(f"{name}() takes {nargs} argument(s), got {len(args)}. Usage: {doc}", line, col)
        for i, a in enumerate(args):
            if i in str_args:
                if a[0] != "str":
                    raise ScriptError(f"{name}() needs text in quotes here", a[1], a[2])
                text = a[3]
                if name == "message":
                    text = wrap_text(text)
                elif name == "draw_text":
                    text = text.upper()[:DRAW_TEXT_MAX]
                elif name == "say":
                    text = wrap_pages(text) if i else text.upper().strip()[:DIALOGUE_NAME]
                elif name == "ask":
                    if i == 0:
                        text = wrap_text(text, 36, 2)
                    else:
                        text = ask_options(text)
                        if text is None:
                            raise ScriptError('ask() needs 2 to 4 options split by |, e.g. "YES|NO"', a[1], a[2])
                self.push(self.string(text))
            elif i in snd_args:
                if a[0] == "name" and a[3] == "null":
                    self.push(-1)
                    continue
                if a[0] != "str":
                    raise ScriptError(f'{name}() needs a sound name in quotes, e.g. {name}("jump")', a[1], a[2])
                if a[3] not in self.sounds:
                    raise ScriptError(f'there is no sound called "{a[3]}"', a[1], a[2])
                self.push(self.sounds.index(a[3]))
            else:
                self.expr(a, ctx)
        self.emit("CALLB", self.u8(bid))


def compile_script(source, sounds=()):
    """Compile PSXScript source. Returns a dict that engine.c (via the
    exporter) and vm.js both understand:
        ok, errors[{line,col,msg}], warnings, code[bytes], funcs[{name,nargs,nlocals,addr}],
        vars[{name,default,export,line}], strings, callbacks{name: func index}, lines"""
    c = Compiler(sounds)
    try:
        c.compile(Parser(tokenize(source)).program())
    except ScriptError as e:
        return {"ok": False, "errors": [{"line": e.line, "col": e.col, "msg": e.msg}], "warnings": c.warnings,
                "vars": c.var_info}
    return {"ok": True, "errors": [], "warnings": c.warnings, "code": list(c.code), "funcs": c.func_info,
            "vars": c.var_info, "strings": c.strings,
            "callbacks": {n: c.funcs.get(n, -1) for n in CALLBACKS}, "lines": c.lines}


def api_reference():
    """Everything the editor needs for highlighting, autocomplete and help."""
    return {"keywords": sorted(KEYWORDS), "props": {k: v[1] for k, v in PROPS.items()},
            "globals": {k: v[1] for k, v in GLOBALS.items()},
            "builtins": {**{k: v[4] for k, v in BUILTINS.items()}, "len": "len(array): how many items it holds"}, "constants": sorted(CONSTANTS),
            "callbacks": CALLBACKS}


if __name__ == "__main__":
    src = open(sys.argv[1]).read() if len(sys.argv) > 1 else sys.stdin.read()
    print(json.dumps(compile_script(src, sys.argv[2:]), indent=1))
