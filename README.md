# PSXForge

A game engine and visual editor for making **real Sony PlayStation (PS1) games**.

PSXForge is a desktop app. You build levels in an editor that previews them the way PS1 hardware draws them. You play-test instantly, then press **Build PS1 Disc**. The result is a genuine PS1 executable (`.exe`) and CD image (`.bin`/`.cue`). They run in PS1 emulators and on real consoles.

```
editor (desktop app)  ──►  project.json  ──►  exporter  ──►  C code + PSn00bSDK project  ──►  .exe / .bin / .cue
     ▲ preview & play mode use the same maths as the PS1 runtime ┘
```

## Quick start

**Download the app** from the repository's **Releases** page (or, for the latest build, the **Actions** tab → *Desktop app* → a finished run → *Artifacts*):

| System | File | First launch |
|---|---|---|
| Windows 10/11 | `PSXForge-Windows.exe` | Double-click. The app isn't code-signed, so SmartScreen may say "Windows protected your PC": click **More info → Run anyway**. |
| macOS | `PSXForge-macOS.zip` | Unzip and move **PSXForge** to Applications. It isn't notarized, so the first time **right-click → Open** (or *System Settings → Privacy & Security → Open Anyway*). |
| Linux | `PSXForge-Linux.tar.gz` | Extract and run `./PSXForge`. |

Your projects are kept in **Documents/PSXForge/projects** (📂 in the top bar opens the folder), and builds in **Documents/PSXForge/builds**. The first launch copies in the two demo projects. The `demo` project, *Gem Quest*, has two stages. Press **▶ Play** to try it.

Editing, play-testing and **Export C** work straight away. To compile disc images you also need PSn00bSDK (see [Building real PS1 games](#building-real-ps1-games)); tell the app where it is once with `PSXForge --sdk <path>` and it's remembered.

**Running from the source code** (any system with Python 3.10+):

```bash
pip install -r app/requirements.txt          # Linux: also  pip install -r app/requirements-linux.txt
python3 psxforge.py                          # the desktop app; projects stay in ./projects
python3 editor/server.py                     # or the same editor in a web browser (http://localhost:8642)
```

**Packaging the app yourself:** `pyinstaller app/psxforge.spec` makes `dist/PSXForge.exe` (Windows), `dist/PSXForge.app` (macOS) or `dist/PSXForge` (Linux) on that system. The GitHub workflow in `.github/workflows/desktop-app.yml` does this for all three on every push, checks that each app starts and loads the editor (`--self-test`), and attaches them to a release when you push a version tag such as `v0.9.0`.

## The editor

| Area | What it does |
|---|---|
| **Scene tab** | Pick and add scenes. One-click "add" buttons: Player, Ground, Block, Platform, Moving platform, Gem, Enemy, Spikes, Goal, Decoration, Ramp, Pillar, Coin, Checkpoint, Spring, Key, Door, Chaser, Falling block, Switch, Trigger zone, Character (player), Character (enemy). Entity list. |
| **Assets tab** | Mesh library: built-in low-poly primitives and **Import model**: `.obj` (with `.mtl` colours) or `.gltf`/`.glb` (node transforms, material and vertex colours, base-colour texture). A preview dialog sets the size and reduces big models to a triangle budget with quadric edge collapse, and the texture is converted to a 16-colour PS1 texture. Pick the `.mtl`, `.bin` and image files together with the model. Textures: **import any image**, which is quantised to a 16-colour 4bpp PS1 texture. Procedural textures. |
| **Audio tab** | Sound effects and music. Make sounds with the built-in synthesizer (effects with pitch sweeps and arpeggios, or melodies written as notes like `C4 E4 G4:2 -`), or **import WAV/OGG/MP3**. ▶ previews a sound. A meter shows how much of the PS1's 512 KB sound RAM is used. |
| **Viewport** | 320×240 software renderer that mimics the PS1: affine texture warping, vertex snapping, 15-bit colour with dithering, ordering-table depth sorting (no z-buffer). |
| **Inspector** | Edit the selected entity, mesh, texture, scene or the game settings. |
| **▶ Play** | Runs the actual game logic, ported 1:1 from the C runtime, in the editor. Supports keyboard and gamepad. |
| **Build PS1 Disc** | Exports and compiles with PSn00bSDK. Download links appear for `.exe`, `.bin`, `.cue` and `source.zip`. |
| **Export C** | Generates the PSn00bSDK C project without compiling. Use it if you build on another machine. |

**Editing**

Press **?** or **F1** in the editor for the full shortcut list.

- **Selection:** click to select. Ctrl-click adds or removes entities. Shift-click in the list selects a range. Ctrl+A selects everything that isn't locked.
- **Moving:** drag moves the selection on the ground plane, and Shift+drag moves it up or down. Groups move together.
- **Gizmos:** **W** shows move arrows, **E** rotate rings and **T** scale handles on the selection (buttons for these sit at the top of the viewport). Drag an arrow or ring to move, turn or scale along one axis, and the children come along. Each drag is one undo step.
- **Precise placement:** arrow keys and PgUp/PgDn nudge by the snap size (Shift = ×4). Set the snap size in the status bar. **R** rotates 90°; a group turns around the last-clicked entity.
- **End** drops the selection onto the surface below. The multi-select inspector can also align entities on X, Y or Z, or set mesh, behaviour, scale and Solid for all of them at once.
- **Clipboard:** Ctrl+C / X / V copy, cut and paste entities. The meshes, textures, scripts, animation clips and sounds they use come with them, so you can paste between scenes and between projects. A script or clip the other project already has under the same name is reused if it's identical and added under a new name (`turret_2`) if it isn't; the toast says what changed.
- **Prefabs:** select an object and click **Save as prefab** in the Inspector. It and its children become a reusable prefab, listed on the Assets tab; click one there to place a copy. See [Prefabs](#prefabs).
- **Hide and lock:** **H** hides entities in the editor only, and Alt+H shows them all. **L** locks entities so clicks go through them. Both are also icons in the entity list. The filter box searches by name or behaviour; press Esc to clear it.
- **Camera:** 1 / 3 / 7 switch to front, side and top views (add Ctrl for the opposite side). F focuses the selection and Home frames the whole scene.
- **Playing:** P plays the current scene. **Shift+P** plays from wherever the view is centred, so you can test a tricky jump without replaying the stage.

**Safety net**

- **Problems panel** (status bar): live checks for a missing player or goal, extra players, a spawn over thin air, entities below the death height, movers with no offset, and values outside the PS1's 16-bit range. It also flags too many triangles or textures, unused assets, trigger actions whose target was renamed or deleted, doors without a matching key, disabled entities nothing enables, missing sounds, and sound data that won't fit in SPU RAM. Click a problem to jump to the entity, mesh or scene. **Remove unused assets** (Assets tab) cleans up.
- **Autosave:** every change is autosaved in the browser. If the tab closes before you save, you're offered the changes back the next time you open the project.
- **Undo/redo:** Ctrl+Z / Ctrl+Y undo and redo. Ctrl+S saves.
- **Project files:** **Save As** copies a project. ⤓ downloads the project file and ⤒ imports one, for backups or sharing.

**Play-mode controls:** Arrows/WASD move, Space = ✕ (jump), K = ○, U = □, I = △, Q/E = L1/R1 (camera), Z/C = L2/R2, Backspace = SELECT, Enter = START (pause), Esc stops play mode. A USB gamepad works too. Sounds play in play mode; "Mute play" on the Audio tab turns them off.

### Game model

Each scene is a list of entities. Each entity has a mesh, a transform and a **behaviour**:

| Behaviour | Meaning |
|---|---|
| `static` | Scenery. Tick **Solid** to make it collidable, and **Pushable** or **Slope** for physics (see **Slopes and pushable boxes**). |
| `player` | D-pad/analog stick moves relative to the camera. ✕ jumps. L1/R1 rotate the camera. Has speed and jump parameters. |
| `player2` | A second player on controller 2 (see **Two players** below). Needs a `player` in the scene. |
| `collect` | Pickup. Collect all of them to open the goal. |
| `goal` | Finishes the stage. The goal can be set to "always open". |
| `patrol` | Enemy that ping-pongs along an offset. It hurts on touch. |
| `mover` | Moving platform along an offset. The player rides it. |
| `hazard` | Hurts on touch. |
| `spinner` | Spinning decoration. |
| `coin` | +1 coin and some score. Every 100 coins gives an extra life. |
| `part` | Body part of a rigged character: plays its Standing / Moving / In-air clip by what its root object is doing. |
| `checkpoint` | Touch it and you respawn there instead of at the start. |
| `spring` | Solid; launches the player into the air. Launch power is a parameter. |
| `key` / `door` | Keys are numbered 1–8. A door is solid until the player touches it holding the key with the same number. |
| `chaser` | Enemy that chases the player when they come within its sight range, and walks home otherwise. |
| `falling` | Platform that shakes when stood on, falls after a delay, and comes back 3 seconds later. |
| `trigger` | Runs a list of **actions** when the player walks in, or when they press ✕ inside it (a switch). It can fire once or every time. Without a mesh it is an invisible zone with a size you set. |

**Entity options:** *Solid*, *Hidden*, *Blob shadow* (a dark circle on the ground under it), *Starts disabled* (not there until a trigger enables it) and, for enemies, *Stompable* (jumping on it defeats it and bounces you up).

**Trigger actions** are edited in the inspector and run in order: show a **message** box, **enable**, **disable** or **toggle** another entity (open a gate, make a bridge appear), **teleport** the player, set a **checkpoint**, go to another **scene**, play a **sound**, change the **music**, start a **dialogue**, add **score** or **lives**, **hurt** the player, or **clear** the stage. Dotted lines in the viewport link a trigger to the entities it affects.

**Scene settings:** camera mode (*follow* with L1/R1 rotation, *fixed*, *side-scroller* where the player moves only left and right, or *top-down*), **fog** (colour, start and end; faces past the end aren't drawn), a **time limit**, background **music**, lighting and death height.

**Game settings:** title, lives, **title music**, and which sound each game event plays (jump, coin, gem, hurt, stomp, spring, key, door, checkpoint, clear, menu select, message, extra life). New projects use a built-in set of sound effects until you change one.

**Player feel:** the jump height depends on how long ✕ is held. A jump still works for a few frames after walking off a ledge ("coyote time"), and a press just before landing is remembered.

Scenes play in order. The built game has a title screen, a HUD (score, coins, gems, keys, timer), a pause menu (resume, restart stage, quit), fades between screens, lives, stage-clear, win and game-over screens.

## Scripting (PSXScript)

Like GDScript in Godot or C# scripts in Unity, any object can carry a **script** that gives it custom behaviour. Scripts are written in **PSXScript**, a small Python/GDScript-style language. It compiles to compact bytecode, and a tiny virtual machine runs that bytecode **on the PS1** (in `runtime/engine.c`). The same VM, ported to JavaScript, runs it in Play mode, so what you test is what the console does.

- **Scripts tab** (left panel): create, rename and delete scripts. Click one to open it.
- **Script editor** (a tab next to the scene view): syntax highlighting, auto-indent, Tab/Shift+Tab to indent and dedent, Ctrl+/ to comment lines. Errors are checked as you type and shown in the gutter and the error list. The **API** panel lists every callback, function and property; click an item to insert it. **Reference** opens the language summary.
- **Inspector → Script:** attach a script to the selected objects. Its `export var` values appear as fields you can set per object, and ↺ resets one to the script's default.
- **Console** (status bar): `print()` output and runtime errors from Play mode. Click an error to jump to its line. On the PS1, `print()` goes to the TTY/debug console.
- Open the **scripting_demo** project for working examples: a pickup, an orbiting planet with moons, a switch that opens a gate, and a guard that chases you.
- Play is blocked while a script has compile errors. A script that hits a runtime error (such as an endless loop) stops for that object, and the game keeps running.

```python
# coin.psx
export var spin = 4          # export: editable per object in the Inspector
export var points = 10
var t = 0                    # per-object state

func _process():             # every frame
    t += 1
    ry += spin
    y = start_y + sin(t * 4) * 16 / ONE

func _on_enter(other):       # the player touched this object
    score += points
    play_sound("coin")
    message("GOT ONE!")
    destroy(self)
```

**Callbacks:** `_ready()` runs once at stage start, `_process()` runs every frame, and `_on_enter(other)`, `_on_exit(other)` and `_on_interact(other)` (✕ pressed while touching) run on player contact. `_on_choice(i)` gets the answer to an `ask()`. Scripts run alongside the object's behaviour, so a `static` object is a blank slate.

**Language:** whole numbers only (32-bit). Use `var` and `export var` (object variables), `func`, and locals with `var` inside functions. Control flow: `if`/`elif`/`else`, `while`, `for i in range(n)` or `range(a, b)`, `break`, `continue`, `return` and `pass`. Operators: `+ - * / %` (integer; dividing by 0 gives 0), comparisons, `and or not`, and `& | ^ << >> ~`. `self` is this object and `player` is the player. `find("Name")` returns another object, `null` (−1) means none, and `obj.x` reads or writes its properties.

**Arrays:** `var items[8]` declares 8 numbers in a row, all 0, and `var hp[4] = [120, 80, 95, 60]` gives starting values. Read and write one with `items[i]`; `items[i] += 1` works too. `len(items)` is its size. An index outside 0…size−1 stops the script with "array index out of range", the same as other script errors. Arrays belong to the object like other `var`s and count towards its 255 numbers. They can't be exported.

**Properties** (editor axes, Y up, angles in degrees): `x y z rx ry rz active visible vel_y`, plus read-only `grounded start_x start_y start_z`. **Game values:** `score coins lives keys gems time_left`, plus read-only `frame scene`.

**Functions:** `sin cos` (degrees → −4096…4096, the constant `ONE`), `abs min max clamp rand sqrt atan2 dist`, `btn(CROSS)` (held) and `pressed(CROSS)` (just pressed), `play_sound("name")`, `music("name")`, `message("text", frames)`, `destroy(obj)`, `enable(obj)`, `hurt()`, `clear_stage()`, `goto_scene(n)`, `find("name")`, `touching(a, b)`, `move_toward(obj, speed)`, `look_at(obj)`, `set_checkpoint(x, y, z)`, `spawn("Name", x, y, z)`, `save_game()`, `load_game()`, `has_save()`, `get_global(i)`, `set_global(i, v)`, `play_anim(obj)`, `stop_anim(obj)`, `anim_playing(obj)`, `say("NAME", "text")`, `ask("question", "YES|NO")`, `talking()`, `player2()`, `btn2(CROSS)`, `pressed2(CROSS)`, `draw_text(x, y, "TEXT")`, `draw_num(x, y, n)`, `draw_box(x, y, w, h)` and `print(...)`. The pad constants are `CROSS CIRCLE SQUARE TRIANGLE L1 R1 L2 R2 START SELECT UP DOWN LEFT RIGHT`.

**Limits:** each callback may run 20,000 instructions per frame, with 16 nested calls, 255 object variables (array items included) and 64 locals per script, and 4,096 script variables per scene. The compiler is `exporter/psxscript.py`; run `python3 exporter/psxscript.py file.psx` to compile one from the command line.

**Spawning at runtime:** the PS1 has no memory to spare for creating objects on the fly, so PSXForge uses **spawn pools**. Give an object (a bullet, a particle, an enemy) a **Spawn pool** size N in the Inspector. The game then holds N hidden copies of it. `spawn("Bullet", x, y, z)` wakes the first free copy at that spot, resets it, runs its `_ready()` and returns it, or returns `null` when all N are in use. `destroy(obj)` puts a copy back in the pool. A pool can hold up to 64 copies, and the copies count towards the 256-object limit. The player can't be pooled. The **turret** script in scripting_demo shows this.

**Performance:** tick **Perf meter** in the Game settings to draw `CPU nn% GPU nn%` and `SCRIPT nnnn OPS` in a corner of the screen, on the PS1 and in Play mode. On hardware, CPU is the share of the frame spent in game logic and drawing setup, measured with root counter 1, and GPU is the time spent waiting for drawing to finish. While Play mode runs, the status bar estimates the scripts' share of the PS1's CPU time. Measured on the real runtime compiled for the R3000, one script instruction costs about 60 MIPS instructions with dispatch, so 1,000 ops per frame take about 2% of the CPU at 60 fps. The scripting_demo scripts use about 1%.

**On-screen text and menus:** `draw_box(x, y, w, h)` draws a blue menu window, `draw_text(x, y, "TEXT")` draws text and `draw_num(x, y, n)` draws a number. Positions are screen pixels (320×240), and letters are 8×8, so text 10 letters long is 80 pixels wide. Text always goes on top of windows, and later windows go on top of earlier ones. They last one frame, so call them from `_process()` every frame you want them shown. This is how status panels, shops and menus are made. A frame holds up to 40 texts and 32 windows and boxes. Tick **Hide lives/score** in the Game settings to remove the platformer's lives, score and coins lines.

```
func _process():
    draw_box(8, 8, 128, 34)
    draw_text(16, 16, "HP")
    draw_num(48, 16, hp)
    draw_text(16, 26, "GOLD")
    draw_num(56, 26, coins)
```

**Dialogue and choices:** `say("GUIDE", "Hello!")` opens a dialogue box with the speaker's name. The game waits while it's open: the text types out, ✕ shows it all and then the next page. A blank line in the text (`"Hi.\n\nBye."`) starts a new page, and long text runs on to more pages. Several `say()` calls in a row queue up. `ask("OPEN THE GATE?", "YES|NO")` shows a menu of 2 to 4 options; when the player picks one, the same object's `_on_choice(i)` runs with 0 for the first option, and it can `say()` or `ask()` again for branching conversations. `talking()` is true while a box is open. Objects without scripts can do the same with a trigger's **Dialogue** action (speaker plus text).

```
func _on_interact(other):
    say("OLD MAN", "The gate has been shut for years.\n\nShall I open it?")
    ask("OPEN THE GATE?", "YES|NO")

func _on_choice(i):
    if i == 0:
        find("Gate").active = false
        say("OLD MAN", "There you go.")
```

**Debugging:** click a line number in a script to set a breakpoint (a red dot; a click on a blank line moves to the next line with code). Press Play: when a breakpoint line runs, the game pauses and the **Debugger** panel shows where, the call stack, the locals, the object's variables and the game globals. Values that changed since the previous line are highlighted. **Step over** (F10), **Step in** (F11) and **Step out** (Shift+F11) move line by line; **Continue** (F8) runs to the next breakpoint, and **⏸ Pause** (F8) stops at the next script line that runs. Type a name under **Watch** to keep an eye on it. Script errors such as an endless loop also pause there while breakpoints are set. How it works: while breakpoints are set, Play mode records each line a frame's scripts run, with the values they see, and pauses after a frame that hit one. Stepping walks through that frame's lines, so the game view shows the end of the frame. Recording reads values only, so the game plays exactly as before. Breakpoints are kept per project in the editor, not in the project file.

**Two players:** add **Player 2** from the Add list (it needs a Player in the scene) and the stage becomes co-op. Player 2 runs on controller 2 with the same moves as Player 1. Both players share lives, score, coins and keys. If either is hurt, a life is lost and both go back to the checkpoint. The camera follows the point between them. A Player 2 that falls more than 1,200 units behind is brought back next to Player 1, so nobody gets stranded off screen. Pickups, triggers, goals and scripts react to both players. In `_on_enter(other)` and the other contact callbacks, `other` is the player that touched the object. Scripts can reach Player 2 with `player2()` (`null` when there's none) and read its pad with `btn2()` and `pressed2()`. In Play mode with a Player 2, the keyboard is split: Player 1 uses WASD + Space, and Player 2 uses the arrow keys + Right Shift (✕). A first and second gamepad map to Player 1 and Player 2.

**Globals and saves:** `set_global(i, v)` and `get_global(i)` hold 256 numbers (0–255) that last from stage to stage, unlike object variables. Use them for anything that has to survive a scene change or go into a save: party stats, the inventory, gold, story flags. A new game clears them. `save_game()` writes the current stage, lives, coins, score and the 256 globals to the memory card and returns `true` if the card took it. `load_game()` restores them and jumps to the saved stage, returning `false` when there is no save. `has_save()` tells you whether one exists.

There are 3 **save slots**. `save_slot(n)` picks slot 0, 1 or 2 for `save_game()`, `load_game()` and `has_save()` (slot 0 until you pick one). `slot_used(n)` says whether a slot holds a save, and `peek_save(n, i)` reads global `i` from slot `n` without loading it. A save menu can use it to show each slot's level or play time. CONTINUE on the title screen loads the slot saved most recently. See **Memory card saves** below.

## Music: songs, MIDI and CD audio

Short sounds and loops live in SPU RAM. For longer music there are two options that use almost none of it:

- **Songs** (Audio tab, **+ Song**): up to 4 tracks of notes, each played by an *instrument*, which is any sound: a synth **+ Instrument**, an effect or an imported sample. Write notes as `C4 D#5 Bb3`, `-` for a rest and `:4` to hold for 4 steps (`E5:4`). **Tempo** is steps a minute (480 = sixteenth notes at 120 BPM). Each track plays one note at a time on its own SPU voice, pitched from the instrument's **Root note** (C4 for synth instruments). Only the instruments take SPU RAM; the notes cost 2 bytes each in main RAM.
- **Import MIDI** turns a `.mid` file into a song: it picks the 4 busiest parts, skips drums (channel 10), quantizes to sixteenth notes and keeps the highest note of chords. **Replace from MIDI…** re-imports into an existing song and keeps its instruments.
- **CD audio** (**+ CD audio**): a full-quality track played by the CD drive, with no RAM cost. The file is converted to 44.1 kHz stereo WAV and stored in the project folder's `cdaudio/`; exporting writes it to the disc as audio track 2, 3, …. In "Load data from CD" games the track stops while a stage loads and starts again after. **Download** doesn't include `cdaudio/`: copy that folder along with the project file.

Songs and CD tracks work anywhere music does: scene music, title music, the `music` action and `play_music()` in scripts.

## Memory card saves

Pick a **Memory card** mode in Game settings:

- **CONTINUE on title**: if a save exists, the title screen offers NEW GAME / CONTINUE. Scripts decide when to save, for example at a save point with `save_game()`.
- **CONTINUE + auto-save**: also saves after every stage clear, as "start of the next stage".

The game uses one 8 KB block on the card in slot 1, holding all 3 save slots. In the console's memory card manager it shows the game title and a small icon. The saves are read when the title screen opens, so `has_save()`, `slot_used()`, `peek_save()` and CONTINUE never wait on the card. A save writes only its own slot (1.1 KB). The very first save writes the whole file (3.7 KB). The game pauses while the card is written. Scripts that call `save_game()`, `load_game()` or `has_save()` turn the card on even when the mode is Off. In **Play mode** the save is kept in the editor, one per project, so CONTINUE can be tried without building a disc; **Delete Play-mode save** in Game settings clears it. The card code goes through the BIOS memory card functions. hostsim tests it against a fake card file, and the PCSX-Redux emulator against its emulated card, but it hasn't been tried on real hardware yet.

## Memory and loading from CD

The PS1 has 2 MB of RAM. About 1.9 MB of it is left for the game once the BIOS and the stack have their share. The **RAM nn%** button in the status bar estimates how much the built game will use. Click it for a breakdown (engine, meshes, textures, sounds, scenes, scripts and load buffers), plus video and sound memory bars. The estimate matches real builds to within a few dozen bytes. Above 90% it shows as a warning in the Problems panel and above 100% as an error, and the build stops with a clear message instead of making a disc that crashes.

By default everything is compiled into the program. Ticking **Load data from CD** in Game settings puts textures, sounds and level meshes in a `GAME.DAT` file on the disc instead. At boot, textures and sounds stream straight into video and sound memory, and each level's meshes load from the CD when the level starts, so only one level's geometry is in RAM at a time. Big multi-level games need this. The memory meter tells you when turning it on would help and how much it would free. Play mode is the same either way.

## Object library and project templates

- **Object library** (Assets tab): select objects and press **+ Add selection to library** (or **Add to library** in the Inspector). The objects, their children and everything they use are kept in the `library/` folder next to your projects, so any project can place them: click an item to put a copy at the view centre. It works like the clipboard, but lasts.
- **New** offers a **Starter level** (ground, player and goal), a **Blank** stage, the **examples** that ship with PSXForge, and **your templates**. **Game settings → Save as template…** saves the current project, CD audio included, as a template in `templates/`.

## RPG mode

Set **Game settings → Game style** to **RPG** for games played by walking around and talking rather than jumping:

- ✕ doesn't jump. It is free for talking (`_on_interact()`), confirming menu choices and your own scripts.
- Touching an enemy does no harm. Patrol and chaser enemies still walk around, so you can use them as wandering monsters and start a battle from a script.
- There are no lives and no game over. Falling out of the level or touching spikes still puts the player back at the last checkpoint.
- The lives, score and coins lines are hidden, so the screen is yours to draw on with `draw_box`, `draw_text` and `draw_num`.

**Pausing the world for a menu or battle:** `freeze(1)` stops the player and every other object; only the script that called it keeps running its `_process()`, and it can still read buttons and draw. `freeze(0)` lets everything move again, and `frozen()` says whether the world is frozen. Freezing works in every game style and ends when a new level starts.

```
var open = 0

func _process():
    if pressed(TRIANGLE):
        open = 1 - open
        freeze(open)
    if open:
        draw_box(40, 40, 140, 54)
        draw_text(56, 52, "ITEMS")
        draw_text(56, 68, "SAVE")
```

## Battles and random encounters

**Going to a scene and back:** `call_scene(n)` goes to scene `n` like `goto_scene(n)`, but remembers the scene it left and where the player stood. `return_scene()` goes back there and puts the player (and their checkpoint) on that spot, facing the same way, so a battle, a shop or a house interior drops you back where you came from. The scene you return to starts over like any scene does: keep chests opened, bosses beaten and other story flags in globals. **Colours:** `draw_rect(x, y, w, h, 0x30d040)` draws a plain coloured box, for HP bars, gauges and flashes.

**The RPG kit:** in the Scripts tab, **+ Script from a kit…** adds ready-made scripts that you can read and change:

- **RPG: party setup + status menu** goes on a hidden object in every scene the player walks around in. The first one to run sets up the party (`start_size` heroes, `start_gold`, `start_potions`), and △ opens a window with each hero's level, XP, HP and MP, the gold and the potions, pausing the world until △ or ○ closes it.
- **RPG: random encounters** goes on a hidden object in a field scene. Every `step` units walked there's a 1 in `rate` chance of a battle with one of the area's enemy groups (`first_group`, `groups`). Set these per object in the Inspector, so each area can have its own enemies. After a battle there are a few steps (`grace`) without one.
- **RPG: turn-based battle** goes on a hidden object in a battle scene with a fixed camera, objects `Hero0` to `Hero2` for the party, and a spawn-pool object for each enemy kind (`Foe0`, `Foe1` …, pool size 3). Each hero picks **FIGHT**, **MAGIC** (FIRE on an enemy, HEAL on a friend), **ITEM** (a potion) or **RUN** with the D-pad and ✕, and ○ goes back. Then everyone acts in turn and the enemies hit back. Winning gives XP and gold, with level-ups; if the whole party falls, the game loads the last save, or starts over from the first scene when there is none. The enemy kinds, enemy groups and screen positions are arrays at the top of the script. There are six groups to start with: 0 two Mosslings, 1 a Cave Bat and a Mossling, 2 bat, Mossling and bat, 3 a Stone Imp, 4 bat, imp and bat, and 5 the Old Golem. Groups from `boss_from` (5) on are boss fights you can't run from. It plays the default sounds `stomp`, `hurt`, `checkpoint`, `select` and `clear`; if your project has replaced the default sounds, change those lines.

Both scripts keep the party in globals, so it lasts between scenes and goes into saves: hero `m` (0–2) uses globals `m*8` to `m*8+7` for HP, max HP, MP, max MP, attack, defence, level and XP, then 24 is gold, 25 potions, 26 the party size, 27 the enemy group for the next battle, 28 says the party is set up, and 29 is the group the last battle beat (−1 when you ran or lost). Your own scripts (a shop, an inn, a boss that must stay beaten) can read and change the same globals.

### Example: The Lantern Road

**New → Examples → rpg_lantern** is a small, complete RPG made with the kit, to play and to take apart. The lantern in Ash Hollow has gone dark: talk to the elder in Hollowbrook, recruit Mira by the well and Tobin at his camp in the Greenway, fight your way through random battles, and beat the Old Golem to light the lantern again. It has:

- four scenes: the town of Hollowbrook, the Greenway field, the Ash Hollow cave and the battle scene;
- the kit's party, encounters and battle scripts, with each area's enemy groups set in the Inspector;
- `door` objects that move you between scenes and put you by the matching door on the other side (`to_scene`, `link`, and where to stand);
- NPC scripts for the elder, the inn (10 gold to rest), the potion shop, the two heroes who join, a save crystal with three slots, the golem boss and the lantern, using story globals 30–34 and 40.


## Slopes and pushable boxes

**Slopes:** tick **Slope** on a solid static object (the **Ramp** from the Add list has it already) and players walk up and down it instead of bumping into its side. The top of its collision box rises from the low side to the high side. The high side is the side where the mesh's highest vertices are, so any ramp-shaped model works at any 90° turn. Players are lifted up to 24 units per step and stay stuck to the slope on the way down. At the top they step onto a platform of the same height.

**Pushable boxes:** tick **Pushable** on a solid static object, or add a **Pushable box**. A player standing on the ground who walks into it pushes it at half walking speed. It slides until it meets another solid object, falls off edges and stacks: a box on top of a pushed box goes along with it, and so does anything standing on it. It also rides moving platforms. A box that falls out of the level, and every pushable box when a player loses a life, goes back to where it started, so a puzzle can't get stuck. Pushes and slopes are worked out with whole numbers, the same way in Play mode and on the PS1.

## Prefabs

A **prefab** is a saved object plus its children: a lamp post with its light, an enemy with its shield, a planet with its moons. It works like a prefab in Unity or a saved scene in Godot.

- **Save as prefab** (Inspector) saves the selected object and its children. The originals become the first **instance**.
- **Assets tab → Prefabs:** click a prefab to place a new instance at the view centre. × deletes the prefab; its instances stay as plain objects.
- Instances are marked ◆ in the entity list. Edit one freely, then use **Apply** to copy its changes, including added or deleted children, into the prefab and every other instance in every scene. **Revert** throws an instance's changes away, and **Unlink** turns it into plain objects. **Select all** selects the whole instance.
- Each instance keeps its own position, rotation, parent and object names. The rest comes from the prefab. An instance turned with R or the rotate gizmo keeps its layout turned when updates arrive.
- Prefabs exist only in the editor. The exporter sees ordinary objects, so they cost nothing on the PS1.

## Scene tree (parent / child)

Objects can be **children** of other objects, like nodes in Godot or the Unity hierarchy. Drag an object onto another in the entity list to parent it, or onto empty space to make it top level again. You can also pick a **Parent** in the Inspector. Children follow their parent as it moves **and turns**: in the editor when you drag, nudge or rotate, and in Play mode and on the PS1 when a behaviour or script moves the parent. Ride a platform, orbit a planet, or carry a lantern. A child keeps its own behaviour or script, which moves it relative to where the parent puts it. Positions in the project stay in world space, so reparenting never moves anything. Renaming a parent updates its children, deleting one moves its children up a level, and the ▾ arrows fold branches away. The Problems panel flags parent loops and missing parents.

## Animation

**Animation clips** are assets, like meshes (Assets tab → **+ New animation**, or **Animation → + New animation…** on an object). A clip is a list of keyframes. Each key says how far to **move**, **turn** and **scale** the object at a given frame (60 frames a second), relative to where the object is placed. Values in between are interpolated, with **Smooth** easing in and out of each key. Playback can be **Loop**, **Once** (stops on the last key) or **Ping-pong**.

Pick a clip in an object's **Animation** field. The **Timeline** slider and **▶ Preview** show it in the viewport without changing the object. One clip can drive any number of objects: bobbing pickups, swinging doors, lifts, spinning hazards. The clip's movement is added on top of the object's behaviour and scripts, so an animated moving platform still follows its path. Children follow animated parents, and the player rides animated platforms. Tick **Starts stopped** to wait for a trigger's **Animate** action, or for `play_anim(obj)` in a script. `stop_anim(obj)` pauses a clip and `anim_playing(obj)` checks whether it is running. Collision boxes don't scale with the animation.

On the PS1 a clip costs 12 bytes plus 16 bytes a key, and playing it costs a few dozen instructions per object per frame.

### Animated characters

**Add → Character (player)** or **Character (enemy)** builds a blocky rigged character: an invisible root object (the player, or a chaser) and six **body parts** (body, head, two arms, two legs) parented to it. It also adds six ready-made clips: walk swings, walk bob, idle breathing, and jump poses for arms and legs. Swap the part meshes for your own (imported models work), and edit or replace the clips.

A **Body part** object picks one of three clips by what its root is doing: **Standing**, **Moving** or **In the air** (the air clip is used for the player only; an empty clip falls back to the standing clip). When the state changes, the clip restarts. Turns in a part's clip are applied before the root's facing, so *Turn X* swings a limb forward and back whichever way the character faces. Build limbs with their pivot at the top (shoulder or hip). Parts don't collide; the root's collision box does (tick **Custom box** on the root to resize it).


## Building real PS1 games

PSXForge uses [PSn00bSDK](https://github.com/Lameguy64/PSn00bSDK), the open-source PS1 SDK.

**Linux (Debian/Ubuntu):**

```bash
./tools/setup_sdk_linux.sh        # installs the MIPS cross-compiler, builds PSn00bSDK into ./sdk
python3 psxforge.py               # the editor auto-detects ./sdk
```

**Windows/macOS/other:** install PSn00bSDK and its `mipsel-none-elf` toolchain by following the
[official instructions](https://github.com/Lameguy64/PSn00bSDK/blob/master/doc/installation.md).
Then point PSXForge at the SDK once (it's remembered):

```bash
PSXForge.exe --sdk "C:/Program Files/PSn00bSDK"      # packaged app; or: python3 psxforge.py --sdk ...
```

**Build & Run:** with an emulator available, the **Build & Run** button compiles the disc and opens it straight away. DuckStation, PCSX-Redux and Mednafen are found automatically if they're on your PATH. Otherwise pass a command, with `{file}` standing for the `.cue`:

```bash
python3 editor/server.py --emulator "/Applications/DuckStation.app/Contents/MacOS/DuckStation {file}" --save-config
```

`--save-config` stores `--sdk`, `--target` and `--emulator` in `psxforge.config.json`, so next time `python3 editor/server.py` is enough.
For safety, the emulator command can only be set from the command line or that file, never from the browser.

In the desktop app, **⚙ App settings** (top bar) does the same with folder and file pickers: SDK folder, toolchain folder (if the compiler isn't on your PATH) and emulator. It also shows what was detected, and **📂 Folder** opens the projects or build folder.

**Command-line build without the GUI:**

```bash
python3 exporter/export.py projects/demo/project.json builds/demo --build
```

A prebuilt copy of the demo is in `dist/gem_quest/` (`demo.cue` + `demo.bin`, or `demo.exe`).
It was compiled with PSn00bSDK and Ubuntu's `mipsel-linux-gnu` GCC 12. It has not yet been boot-tested in an emulator or on hardware.

### Running the result

- **Emulators:** open the `.cue` (or the `.exe`) in [DuckStation](https://github.com/stenzek/duckstation) or [PCSX-Redux](https://github.com/grumpycoders/pcsx-redux).
- **Real hardware:** burn the `.bin`/`.cue` to a CD-R. The console needs a way to boot unlicensed discs, such as a modchip or a softmod like FreePSXBoot or Unirom. You can also send the `.exe` over a serial cable with Unirom/NOTPSXSerial. Some PAL and Japanese consoles also need license data in the image. See the comment in the generated `iso.xml`.

### Testing the runtime on a PC (hostsim)

`tools/hostsim/` compiles the **real** `runtime/engine.c` for your PC, or for MIPS under `qemu-mipsel`, with the graphics, sound and pad calls stubbed out. Each frame it prints the game state. `parity.mjs` runs the same random inputs through that binary and the editor's Play mode, then reports the first frame where they disagree. This is how Play mode is kept identical to the console:

```bash
python3 exporter/export.py projects/scripting_demo/project.json builds/sd   # same as "Export C"
tools/hostsim/build.sh <sdk> builds/sd /tmp/sd_host        # optional 4th arg: a mipsel cross-compiler
node tools/hostsim/parity.mjs projects/scripting_demo/project.json /tmp/sd_host 3000 1
```

hostsim replaces the GTE and GPU with C code, so it can't catch problems in how the engine talks to the real hardware. For those, `tools/emutest/` boots a built disc in [PCSX-Redux](https://github.com/grumpycoders/pcsx-redux) with no window, presses buttons on a schedule and saves snapshots of video memory as PNG. With `--memcard` it keeps a memory card between runs, so a second run can test CONTINUE:

```bash
tools/emutest/build_redux_linux.sh ~/redux      # builds the emulator and its open-source BIOS (Debian/Ubuntu)
xvfb-run -a python3 tools/emutest/emutest.py --redux ~/redux/pcsx-redux/pcsx-redux \
    --bios ~/redux/pcsx-redux/src/mips/openbios/openbios.bin --cue builds/demo/build/demo.cue \
    --out shots --plan "800:down:START 810:up:START 1000:vram:play 1010:quit"
```

## Project layout

```
psxforge.py             the desktop app: starts the editor server and shows it in a native window
app/                    app icon, PyInstaller recipe (psxforge.spec), app requirements
editor/server.py        local web server: save/load, export, build, downloads (Python stdlib only)
editor/static/          the GUI (no build step, no dependencies)
  js/render.js          PS1-accurate software renderer
  js/game.js            play-mode simulation, a line-by-line port of runtime/engine.c
  js/compile.js         editor → engine-space conversion (mirrors the exporter exactly)
  js/geometry.js        primitives, demo project
  js/importer.js        model import: OBJ/MTL, glTF/GLB, polygon reduction
  js/texture.js         image → 4bpp/16-colour texture quantiser
  js/validate.js        Problems-panel checks and unused-asset cleanup
  js/audio.js           sound synthesizer (same as the exporter's), song sequencer, WebAudio playback, audio import
  js/midi.js            MIDI file reader and MIDI → song conversion
  js/vm.js              PSXScript virtual machine and scene-tree update (port of the C runtime's)
  js/scripting.js       script editor widget, highlighting, compiler client
  default_sounds.json   the built-in sound effects
  kits/                 ready-made RPG scripts (party, encounters, battle) for + Script from a kit…
exporter/psxscript.py   PSXScript compiler (source → bytecode), also served to the editor
exporter/export.py      project.json → scene_data.c (incl. SPU ADPCM-encoded sounds), CMakeLists.txt, iso.xml, system.cnf
tools/hostsim/          runs engine.c on a PC for parity tests against Play mode
tools/emutest/          boots a built disc in PCSX-Redux and saves screenshots
runtime/engine.c/.h     the PS1 engine: GTE transform, lighting and fog, GPU ordering tables, SPU audio, pad input,
                        physics, behaviours, trigger actions, script VM, scene tree, HUD, pause menu, game states
projects/<name>/        saved projects (project.json, cdaudio/)
                        demo, scripting_demo and rpg_lantern ship as examples
library/, templates/    object library items and your project templates
builds/<name>/          generated C projects and build output
```

**Coordinates:** the editor is right-handed with Y up, and characters face −Z. The PS1 engine uses GTE space: Y down, angles in 4096 units per turn. The exporter converts between them with a 180° rotation about X, so models are never mirrored.

## PS1 limits to keep in mind

- 2 MB of RAM for everything (see **Memory and loading from CD**), 1 MB of video RAM and 512 KB of sound RAM.
- About 1,500 visible triangles per frame at 60 fps. The status bar turns red above that.
- Textures are 4bpp with 16 colours, up to 256×256, at most 10 per game. You can make palette index 0 transparent.
- Collisions use axis-aligned boxes (shown as a yellow wireframe). Ramps collide as boxes.
- The PS1 has no depth buffer, so polygons are depth-sorted. Mark flat ground meshes as **Floor layer**, which built-in ground planes are by default, so objects on them are never cut off.
- Triangles crossing the camera's near plane are dropped on hardware. Large surfaces should be subdivided, which the Ground primitive is. Tick **PS1-accurate clipping** to see this in the editor.
- Up to 256 entities per scene.
- Sounds live in the SPU's 512 KB of RAM (about 504 KB usable), ADPCM-compressed to roughly 3.5:1. Synthesized sounds use 11 kHz and imported audio up to 22 kHz, so a minute of imported music won't fit: use a song or CD audio for longer music.

## Extending

Most custom gameplay can now be written as a **script** without touching the engine. To add a script **function**, add it to `BUILTINS` in `psxscript.py` (name → id, argument count, doc) and implement the id in `builtin()` in both `engine.c` and `vm.js`. New properties go in `PROPS` and in `prop_get`/`prop_set` (C) and `propGet`/`propSet` (JS).

New behaviours go in two places that mirror each other:

- `runtime/engine.c`: `update_entities()` and `update_player()`
- `editor/static/js/game.js`

Then add a name to `BEHAVIORS` in `exporter/export.py`, `compile.js` and the enum in `engine.h`, and add inspector fields in `editor.js`.

New trigger actions are added the same way: `ACT_*` in `engine.h` and `run_actions()` in `engine.c`, `ACTIONS` in `export.py` (`export_actions`) and `compile.js` (`compileActions`), `runActions()` in `game.js`, and the action editor in `editor.js`.

Ideas for the roadmap: CD-DA/XA streamed music, gouraud vertex colours, memory-card saves, sloped collision, skeletal/keyframe animation, and a script debugger.
