/*
 * PSXForge runtime engine for the Sony PlayStation (PSn00bSDK).
 *
 * Renders the scenes exported by the PSXForge editor with the GTE, plays
 * SPU sound effects and music, and runs the game: player controller,
 * enemies, pickups, keys/doors, springs, checkpoints, moving and falling
 * platforms, event triggers, pause menu, fades and HUD.
 *
 * editor/static/js/game.js is a line-by-line port of the game logic in
 * this file; keep the two in sync.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#include <psxgpu.h>
#include <psxgte.h>
#include <psxapi.h>
#include <psxpad.h>
#include <psxspu.h>
#include <psxcd.h>
#include <inline_c.h>

/* PSn00bSDK's GTE load macros read memory through a pointer but don't tell
   the compiler so (no "memory" clobber). At -O2 GCC may then drop or delay
   the stores that fill a local MATRIX/SVECTOR before the GTE reads it. A
   compiler barrier before each load makes those stores happen first. */
#define GTE_BARRIER() __asm__ volatile ("" ::: "memory")
#include <hwregs_c.h>
#include "engine.h"

/* ---- Configuration ------------------------------------------------------ */

#define SCREEN_W    320
#define SCREEN_H    240
#define OT_LEN      2048
#define OT_SHIFT    2
#define PACKET_LEN  (96 * 1024)
#define NEAR_Z      24
#define GEOM_SCREEN 180

#define MAX_ENTS     256
#define MAX_TEXTURES 10
#define MAX_SOUNDS   64
#define MUSIC_VOICE  20       /* music: voice 20, or 20..23 for a song */
#define SFX_VOICES   20

#define FP           8      /* player fixed point fraction bits */
#define COYOTE       6      /* frames you can still jump after walking off */
#define JUMP_BUFFER  6      /* frames a jump press is remembered            */

typedef struct {
	DISPENV  disp;
	DRAWENV  draw;
	uint32_t ot[OT_LEN];
	uint8_t  pkt[PACKET_LEN];
} DB;

static DB       db[2];
static int      db_active;
static uint8_t *nextpri;
static uint8_t *pkt_end;

static uint16_t tex_tpage[MAX_TEXTURES];
static uint16_t tex_clut[MAX_TEXTURES];

static uint8_t  pad_buff[2][34];
static uint16_t pad_now, pad_prev;
static uint16_t pad2_now, pad2_prev;    /* controller port 2 (player 2) */
static int stick2_x, stick2_y;
/* performance meter: scanlines (root counter 1 counts hblanks) */
static uint16_t perf_t0;
static int perf_cpu, perf_wait, frame_lines = 263;
static int vm_ops, vm_ops_last;          /* script instructions run this / last frame */
static int      stick_x, stick_y;

/* ---- Game state --------------------------------------------------------- */

enum { ST_TITLE, ST_PLAY, ST_DEAD, ST_CLEAR, ST_WIN, ST_GAMEOVER, ST_PAUSE, ST_TALK };

typedef struct {
	int32_t x, y, z;        /* current world position                  */
	int32_t dx, dy, dz;     /* movement this frame (for carrying)       */
	int16_t rx, ry, rz;
	int32_t t;              /* behaviour timer / phase                  */
	int32_t vy;             /* falling platforms                        */
	uint8_t active;
	uint8_t mode;           /* behaviour sub-state                      */
	uint8_t inside;         /* trigger: player was inside last frame    */
	uint8_t hidden;         /* not drawn (script 'visible = false')      */
	uint8_t sinside;        /* script: player touching it last frame     */
	uint8_t noscript;       /* script stopped after a runtime error      */
	int32_t x0, y0, z0;     /* home position (behaviours move around it) */
	int32_t ox, oy, oz;     /* position at the start of the frame        */
	int16_t pry;            /* scene tree: parent yaw last applied       */
	int32_t ax, ay, az;     /* animation offset applied this frame       */
	int16_t arx, ary, arz;
	int16_t scale;          /* drawn scale (animated)                    */
	int32_t at;             /* animation frame                           */
	uint8_t aon;            /* animation playing                         */
	uint8_t acur;           /* animation clip + 1 now playing (0 = none)  */
} EntState;

static EntState ents[MAX_ENTS];
static const PFScene *scene;
static int scene_idx;
static int state, state_timer, pause_sel;
static int lives, collected, to_collect, coins, score, keys;
static int frame, fade, time_left;
static const char *msg_text;
static int msg_timer;
static int talk_n, talk_shown, talk_sel;   /* dialogue queue length, typed characters, menu choice */
static int pending_scene = -1;

/* Player */
static int     player = -1;
static int32_t px, py, pz, pvx, pvy, pvz;
static int     grounded, ground_ent, air_time, jump_buf, jump_cut;

/* Player 2: the engine has one set of player globals (px, grounded, ...,
 * player, the pad). player_swap() trades them with this slot, so
 * update_player() runs for either player; the slot always holds the one that
 * isn't loaded ("the other player"). Same as game.js swapPlayer(). */
typedef struct {
	int32_t px, py, pz, pvx, pvy, pvz;
	int grounded, ground_ent, air_time, jump_buf, jump_cut, pface, player;
	uint16_t pad_now, pad_prev;
	int stick_x, stick_y;
} PlayerSlot;
static PlayerSlot p2;
static int p2_ent = -1;      /* player 2's entity, -1 = no player 2 */
static int p2_turn;          /* update_player() is running for player 2 */
#define IS_OTHER(i) (p2_ent >= 0 && (i) == p2.player)
#define P2_LEASH 1200        /* player 2 warps to player 1 when further away */
static void p2_place(int32_t x, int32_t y, int32_t z);
static int16_t pface;
static int32_t spawn_x, spawn_y, spawn_z;

/* Camera */
static int32_t cam_yaw;
static VECTOR  cam_eye, cam_at;
static MATRIX  view;

/* Audio */
static uint32_t snd_addr[MAX_SOUNDS];
static int      next_voice, music_playing = -2;

/* HUD text queued during the frame, drawn on top at the end */
#define MAX_TEXT 40
static char hud_buf[MAX_TEXT][160];
#define MAX_WIN 32          /* draw_box() windows and draw_rect() boxes per frame */
static int16_t win_r[MAX_WIN][4];
static int32_t win_c[MAX_WIN];      /* draw_rect() colour 0xRRGGBB, or -1 for a draw_box() window */
static int win_n;
static int  hud_x[MAX_TEXT], hud_y[MAX_TEXT], hud_n;
static int  hud_box_y0, hud_box_y1;   /* dark box behind messages, 0 = none */

/* Scripts */
#define MAX_SCRIPT_VARS 4096
#define VM_STACK        160
#define VM_FRAMES       16
#define VM_BUDGET       20000   /* instructions per callback before it is stopped */
static int32_t  script_vars[MAX_SCRIPT_VARS];
static uint32_t rng_state = 12345;
static int32_t script_call(int ent, int cb, int32_t arg);
static uint8_t scripts_off;
static int frozen_by = -1;
static int ret_scene = -1, ret_place;        /* call_scene() / return_scene() */
static int32_t ret_x, ret_y, ret_z, ret_face;     /* freeze(true): only this object's _process runs */

/* ---- Small helpers ------------------------------------------------------ */

static inline int iabs(int v) { return v < 0 ? -v : v; }
static inline int imin(int a, int b) { return a < b ? a : b; }
static inline int imax(int a, int b) { return a > b ? a : b; }

/* atan2 returning PS1 angle units (4096 = 360 deg) such that
   isin(a) ~ y/len and icos(a) ~ x/len. */
static int iatan2(int y, int x) {
	if (x == 0 && y == 0) return 0;
	int ax = iabs(x), ay = iabs(y), a;
	if (ax >= ay) {
		int r = (ay << 12) / ax;
		a = (512 * r + ((178 * r) >> 12) * (4096 - r)) >> 12;
	} else {
		int r = (ax << 12) / ay;
		a = 1024 - ((512 * r + ((178 * r) >> 12) * (4096 - r)) >> 12);
	}
	if (x < 0) a = 2048 - a;
	if (y < 0) a = -a;
	return a & 4095;
}

static void text(int x, int y, const char *fmt, ...) {
	if (hud_n >= MAX_TEXT) return;
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(hud_buf[hud_n], sizeof(hud_buf[0]), fmt, ap);
	va_end(ap);
	hud_x[hud_n] = x; hud_y[hud_n] = y; hud_n++;
}
/* pre + the first n characters of s (PSn00bSDK's printf has no "%.*s") */
static void text_n(int x, int y, const char *pre, const char *s, int n) {
	if (hud_n >= MAX_TEXT) return;
	char *d = hud_buf[hud_n];
	int k = 0, lim = (int)sizeof(hud_buf[0]) - 1;
	while (*pre && k < lim) d[k++] = *pre++;
	while (n-- > 0 && *s && k < lim) d[k++] = *s++;
	d[k] = 0;
	hud_x[hud_n] = x; hud_y[hud_n] = y; hud_n++;
}
/* Centred single line */
static void text_c(int y, const char *s) { text((SCREEN_W - (int)strlen(s) * 8) / 2, y, "%s", s); }

static void cross_s(SVECTOR *a, SVECTOR *b, VECTOR *o) {
	o->vx = ((a->vy * b->vz) - (a->vz * b->vy)) >> 12;
	o->vy = ((a->vz * b->vx) - (a->vx * b->vz)) >> 12;
	o->vz = ((a->vx * b->vy) - (a->vy * b->vx)) >> 12;
}

static void look_at(VECTOR *eye, VECTOR *at, MATRIX *m) {
	VECTOR  t, pos, vec;
	SVECTOR zaxis, xaxis, yaxis, up = { 0, -ONE, 0 };

	setVector(&t, at->vx - eye->vx, at->vy - eye->vy, at->vz - eye->vz);
	while (iabs(t.vx) > 16000 || iabs(t.vy) > 16000 || iabs(t.vz) > 16000) {
		t.vx >>= 1; t.vy >>= 1; t.vz >>= 1;
	}
	/* looking straight down: nudge so the cross product stays valid */
	if (t.vx == 0 && t.vz == 0) t.vz = 1;
	VectorNormalS(&t, &zaxis);
	cross_s(&zaxis, &up, &t);
	VectorNormalS(&t, &xaxis);
	cross_s(&zaxis, &xaxis, &t);
	VectorNormalS(&t, &yaxis);

	m->m[0][0] = xaxis.vx; m->m[1][0] = yaxis.vx; m->m[2][0] = zaxis.vx;
	m->m[0][1] = xaxis.vy; m->m[1][1] = yaxis.vy; m->m[2][1] = zaxis.vy;
	m->m[0][2] = xaxis.vz; m->m[1][2] = yaxis.vz; m->m[2][2] = zaxis.vz;

	pos.vx = -eye->vx; pos.vy = -eye->vy; pos.vz = -eye->vz;
	ApplyMatrixLV(m, &pos, &vec);
	TransMatrix(m, &vec);
}

/* ---- Audio -------------------------------------------------------------- */

/* ---- Data on the CD (GAME_DISC_DATA) ------------------------------------ */

/* GAME.DAT is written by exporter/export.py with these exact layouts */
_Static_assert(sizeof(SVECTOR) == 8, "GAME.DAT vertex layout");
_Static_assert(sizeof(PFFace) == 22, "GAME.DAT face layout");

static const PFMesh *mesh_tab;       /* pf_game.meshes, or pf_disc.meshes   */
static int      disc_mode, disc_ok, disc_err, pack_loaded = -1;
static uint32_t disc_lba0;           /* first sector of GAME.DAT             */

static void cd_interrupted(void);

/* Read whole sectors (blob-relative sector lba) into buf, with retries. */
static int disc_read(uint32_t lba, uint32_t bytes, uint32_t *buf) {
	if (!disc_ok) return 0;
	int n = (bytes + 2047) >> 11;
	for (int tries = 0; tries < 4; tries++) {
		CdlLOC loc;
		CdIntToPos(disc_lba0 + lba, &loc);
		CdControl(CdlSetloc, &loc, 0);
		if (CdRead(n, buf, CdlModeSpeed) && CdReadSync(0, 0) >= 0) return 1;
	}
	disc_err = 1;
	return 0;
}

static void disc_init(void) {
	disc_mode = (pf_game.flags & GAME_DISC_DATA) != 0;
	if (!disc_mode) { mesh_tab = pf_game.meshes; return; }
	CdInit();
	CdlFILE f;
	if (CdSearchFile(&f, "\\GAME.DAT")) { disc_lba0 = CdPosToInt(&f.pos); disc_ok = 1; }
	else disc_err = 1;
	for (int i = 0; i < pf_game.nmeshes; i++) {
		pf_disc.meshes[i] = pf_game.meshes[i];
		pf_disc.meshes[i].verts = 0;
		pf_disc.meshes[i].faces = 0;
	}
	mesh_tab = pf_disc.meshes;
}

/* Load the meshes one scene uses into the heap (disc mode only). */
static void load_pack(int idx) {
	if (!disc_mode || pack_loaded == idx) return;
	cd_interrupted();             /* reading data stops CD audio */
	for (int i = 0; i < pf_game.nmeshes; i++) { pf_disc.meshes[i].verts = 0; pf_disc.meshes[i].faces = 0; }
	pack_loaded = -1;
	const PFBlob *b = &pf_disc.scenes[idx];
	if (b->size > pf_disc.heap_size || !disc_read(b->lba, b->size, pf_disc.heap)) return;
	const uint8_t *h = (const uint8_t *)pf_disc.heap;
	uint32_t n = pf_disc.heap[0];
	for (uint32_t k = 0; k < n; k++) {
		const uint8_t *e = h + 4 + 12 * k;
		int mi = e[0] | (e[1] << 8);
		uint32_t voff = e[4] | (e[5] << 8) | (e[6] << 16) | ((uint32_t)e[7] << 24);
		uint32_t foff = e[8] | (e[9] << 8) | (e[10] << 16) | ((uint32_t)e[11] << 24);
		if (mi >= pf_game.nmeshes) continue;
		pf_disc.meshes[mi].verts = (const SVECTOR *)(h + voff);
		pf_disc.meshes[mi].faces = (const PFFace *)(h + foff);
	}
	pack_loaded = idx;
}

/* ---- CD audio (SND_CDDA) ------------------------------------------------ */

static CdlLOC   cd_toc[100];
static int      cd_ntracks, cd_track, cd_loop;
static volatile int cd_ended;

static void cd_autopause(CdlIntrResult r, uint8_t *res) { (void)r; (void)res; cd_ended = 1; }

static int bcd2int(uint8_t v) { return (v >> 4) * 10 + (v & 15); }

/* Track start times. (PSn00bSDK's CdGetToc() polls CdSync(1) once and gives
   up while the drive is still busy; CdControl() waits for each answer.) */
static int cd_read_toc(void) {
	uint8_t res[8];
	if (!CdControl(CdlGetTN, 0, res)) return 0;
	int first = bcd2int(res[1]), last = bcd2int(res[2]);
	if (first < 1 || last > 99 || last < first) return 0;
	for (int t = first; t <= last; t++) {
		uint8_t tb = (uint8_t)(((t / 10) << 4) | (t % 10));
		if (!CdControl(CdlGetTD, &tb, res)) return t - 1;
		cd_toc[t - 1].minute = res[1];
		cd_toc[t - 1].second = res[2];
		cd_toc[t - 1].sector = 0;
		cd_toc[t - 1].track  = tb;
	}
	return last;
}

static void cd_play(int track, int loop) {
	if (track < 2 || track > cd_ntracks) return;
	uint8_t mode = CdlModeDA | CdlModeAP;
	CdControl(CdlSetmode, &mode, 0);
	CdControl(CdlSetloc, &cd_toc[track - 1], 0);
	CdControl(CdlPlay, 0, 0);
	cd_track = track; cd_loop = loop; cd_ended = 0;
}

static void cd_stop(void) {
	if (cd_track) CdControl(CdlPause, 0, 0);
	cd_track = 0;
}

/* Called before a data read: the drive stops playing, so music has to be
   started again afterwards (play_music() won't skip the same track). */
static void cd_interrupted(void) {
	if (!cd_track) return;
	cd_track = 0;
	music_playing = -2;
}

/* ---- Sequenced songs (SND_SONG) ---------------------------------------- */

static const uint16_t semitone[12] = { 4096, 4340, 4598, 4871, 5161, 5468, 5793, 6137, 6502, 6889, 7298, 7732 };
static const PFSong *song;
static int      song_vol, song_loop, song_fpm = 3600;
static uint32_t song_acc;
static uint16_t song_pos, trk_idx[SONG_TRACKS], trk_left[SONG_TRACKS];

static void song_note(int t) {
	int ch = MUSIC_VOICE + t;
	SpuSetKey(0, 1 << ch);
	if (trk_idx[t] >= song->count[t]) { trk_left[t] = 0xffff; return; }
	const PFNote *n = &song->notes[t][trk_idx[t]++];
	trk_left[t] = n->steps ? n->steps : 1;
	int inst = song->inst[t];
	if (!n->note || inst < 0 || inst >= pf_game.nsounds || inst >= MAX_SOUNDS || !snd_addr[inst]) return;
	const PFSound *s = &pf_game.sounds[inst];
	int d = n->note - song->root[t];
	int oct = d >= 0 ? d / 12 : -((11 - d) / 12);
	uint32_t p = ((uint32_t)getSPUSampleRate(s->rate) * semitone[d - oct * 12]) >> 12;
	p = oct >= 0 ? p << oct : p >> -oct;
	int vol = (int)((0x3fffu * s->volume / 127) * song->vol[t] / 127 * song_vol / 127);
	SPU_CH_FREQ(ch)  = p > 0x3fff ? 0x3fff : p;
	SPU_CH_ADDR(ch)  = getSPUAddr(snd_addr[inst]);
	SPU_CH_VOL_L(ch) = vol;
	SPU_CH_VOL_R(ch) = vol;
	SPU_CH_ADSR1(ch) = 0x00ff;
	SPU_CH_ADSR2(ch) = 0x0006;   /* short release on key off */
	SpuSetKey(1, 1 << ch);
}

static void song_step(void) {
	if (song_pos >= song->length) {
		if (!song_loop) { SpuSetKey(0, 0xf << MUSIC_VOICE); song = 0; return; }
		song_pos = 0;
		for (int t = 0; t < SONG_TRACKS; t++) trk_idx[t] = trk_left[t] = 0;
	}
	for (int t = 0; t < SONG_TRACKS; t++) {
		if (song->inst[t] < 0) continue;
		if (!trk_left[t]) song_note(t);
		if (trk_left[t] != 0xffff) trk_left[t]--;
	}
	song_pos++;
}

static void music_update(void) {
	if (cd_ended) {
		cd_ended = 0;
		if (cd_track && cd_loop) cd_play(cd_track, 1);
		else cd_track = 0;
	}
	if (!song) return;
	song_acc += song->tempo;
	while (song && song_acc >= (uint32_t)song_fpm) { song_acc -= song_fpm; song_step(); }
}

static void audio_init(void) {
	uint32_t addr = 0x1010;
	song_fpm = GetVideoMode() == MODE_PAL ? 3000 : 3600;
	for (int i = 0; i < pf_game.nsounds; i++)
		if (pf_game.sounds[i].kind == SND_CDDA) {
			if (!disc_mode) CdInit();
			cd_ntracks = cd_read_toc();
			CdControl(CdlDemute, 0, 0);
			CdAutoPauseCallback(cd_autopause);
			break;
		}
	for (int i = 0; i < pf_game.nsounds && i < MAX_SOUNDS; i++) {
		const PFSound *s = &pf_game.sounds[i];
		uint32_t size = (s->size + 63) & ~63;
		if (s->kind != SND_SAMPLE || !size) { snd_addr[i] = 0; continue; }
		if (addr + size > 0x7f000) { snd_addr[i] = 0; continue; } /* SPU RAM full */
		SpuSetTransferMode(SPU_TRANSFER_BY_DMA);
		if (disc_mode) {
			/* stream the sound through the heap, a heap-full of sectors at a time */
			const PFBlob *b = &pf_disc.sounds[i];
			uint32_t chunk = pf_disc.heap_size, off;
			for (off = 0; off < size; off += chunk) {
				uint32_t len = imin(chunk, size - off);
				if (!disc_read(b->lba + (off >> 11), imin(len, b->size - off), pf_disc.heap)) break;
				SpuSetTransferStartAddr(addr + off);
				SpuWrite(pf_disc.heap, len);
				SpuIsTransferCompleted(SPU_TRANSFER_WAIT);
			}
			if (off < size) { snd_addr[i] = 0; continue; }
		} else {
			SpuSetTransferStartAddr(addr);
			SpuWrite(s->data, size);
			SpuIsTransferCompleted(SPU_TRANSFER_WAIT);
		}
		snd_addr[i] = addr;
		addr += size;
	}
}

static void voice_play(int ch, int idx) {
	const PFSound *s = &pf_game.sounds[idx];
	int vol = (0x3fff * s->volume) / 127;
	SpuSetKey(0, 1 << ch);
	SPU_CH_FREQ(ch)  = getSPUSampleRate(s->rate);
	SPU_CH_ADDR(ch)  = getSPUAddr(snd_addr[idx]);
	SPU_CH_VOL_L(ch) = vol;
	SPU_CH_VOL_R(ch) = vol;
	SPU_CH_ADSR1(ch) = 0x00ff;
	SPU_CH_ADSR2(ch) = 0x0000;
	SpuSetKey(1, 1 << ch);
}

static void play_sound(int idx) {
	if (idx < 0 || idx >= pf_game.nsounds || idx >= MAX_SOUNDS || !snd_addr[idx]) return;
	voice_play(next_voice, idx);
	next_voice = (next_voice + 1) % SFX_VOICES;
}

static void sfx(int ev) { play_sound(pf_game.sfx[ev]); }

static void play_music(int idx) {
	if (idx == music_playing) return;
	music_playing = idx;
	SpuSetKey(0, 0xf << MUSIC_VOICE);
	song = 0;
	cd_stop();
	if (idx < 0 || idx >= pf_game.nsounds || idx >= MAX_SOUNDS) return;
	const PFSound *s = &pf_game.sounds[idx];
	if (s->kind == SND_CDDA) { cd_play(s->track, s->loop); return; }
	if (s->kind == SND_SONG) {
		if (!s->song || !s->song->length) return;
		song = s->song; song_vol = s->volume; song_loop = s->loop;
		song_acc = 0; song_pos = 0;
		for (int t = 0; t < SONG_TRACKS; t++) trk_idx[t] = trk_left[t] = 0;
		song_step();
		return;
	}
	if (!snd_addr[idx]) return;
	voice_play(MUSIC_VOICE, idx);
}

/* ---- Video -------------------------------------------------------------- */

static void video_init(void) {
	ResetGraph(0);
	TIMER_CTRL(1) = 0x0100;                  /* counter 1: count hblanks, free running */
	frame_lines = GetVideoMode() == MODE_PAL ? 314 : 263;

	SetDefDispEnv(&db[0].disp, 0, 0, SCREEN_W, SCREEN_H);
	SetDefDrawEnv(&db[0].draw, SCREEN_W, 0, SCREEN_W, SCREEN_H);
	SetDefDispEnv(&db[1].disp, SCREEN_W, 0, SCREEN_W, SCREEN_H);
	SetDefDrawEnv(&db[1].draw, 0, 0, SCREEN_W, SCREEN_H);
	for (int i = 0; i < 2; i++) {
		db[i].draw.isbg = 1;
		db[i].draw.dtd  = 1;
		setRGB0(&db[i].draw, 0, 0, 0);
	}
	PutDrawEnv(&db[0].draw);
	ClearOTagR(db[0].ot, OT_LEN);
	ClearOTagR(db[1].ot, OT_LEN);
	db_active = 0;
	nextpri = db[0].pkt;
	pkt_end = db[0].pkt + PACKET_LEN - 64;

	InitGeom();
	gte_SetGeomOffset(SCREEN_W / 2, SCREEN_H / 2);
	gte_SetGeomScreen(GEOM_SCREEN);

	FntLoad(960, 0);   /* debug font in VRAM; drawn with FntSort() */
	SetDispMask(1);
}

static void set_clear_color(const uint8_t *c) {
	setRGB0(&db[0].draw, c[0], c[1], c[2]);
	setRGB0(&db[1].draw, c[0], c[1], c[2]);
}

/* Set the semi-transparency mode for following untextured primitives.
   abr: 0 = 50/50, 1 = add, 2 = subtract, 3 = add 25% */
static void sort_tpage(uint32_t *ot, int abr) {
	DR_TPAGE *t = (DR_TPAGE *)nextpri;
	setDrawTPage(t, 0, 1, getTPage(0, abr, 0, 0));
	addPrim(ot, t);
	nextpri += sizeof(DR_TPAGE);
}

/* Full-width darkening (subtractive) rectangle */
static void sort_dark_tile(uint32_t *ot, int y, int h, int amount) {
	TILE *t = (TILE *)nextpri;
	setTile(t);
	setSemiTrans(t, 1);
	setXY0(t, 0, y);
	setWH(t, SCREEN_W, h);
	setRGB0(t, amount, amount, amount);
	addPrim(ot, t);
	nextpri += sizeof(TILE);
}

/* Overlays live in ot[0] (drawn last). Within one slot the last primitive
   added is drawn first, so add in reverse drawing order. */
static void draw_overlay(void) {
	uint32_t *ot = db[db_active].ot;
	if (fade > 0) {
		sort_tpage(ot, 0);
		sort_dark_tile(ot, 0, SCREEN_H, imin(fade, 255));
		sort_tpage(ot, 2);
	}
	uint8_t *end = db[db_active].pkt + PACKET_LEN;
	for (int i = 0; i < hud_n; i++) {
		if (nextpri + strlen(hud_buf[i]) * 24 + 64 > end) break;   /* out of packet space */
		nextpri = FntSort(ot, nextpri, hud_x[i], hud_y[i], hud_buf[i]);
	}
	for (int i = win_n - 1; i >= 0; i--) {   /* menu windows: border on top of the fill */
		if (nextpri + 6 * sizeof(TILE) > end) break;
		int x = win_r[i][0], y = win_r[i][1], w = win_r[i][2], h = win_r[i][3];
		if (win_c[i] >= 0) {                  /* draw_rect(): one plain box */
			TILE *t = (TILE *)nextpri;
			setTile(t);
			setXY0(t, x, y);
			setWH(t, w, h);
			setRGB0(t, (win_c[i] >> 16) & 255, (win_c[i] >> 8) & 255, win_c[i] & 255);
			addPrim(ot, t);
			nextpri += sizeof(TILE);
			continue;
		}
		const int16_t r[5][4] = { { x, y, w, 2 }, { x, y + h - 2, w, 2 }, { x, y, 2, h }, { x + w - 2, y, 2, h },
		                          { x, y, w, h } };
		for (int k = 0; k < 5; k++) {
			TILE *t = (TILE *)nextpri;
			setTile(t);
			setXY0(t, r[k][0], r[k][1]);
			setWH(t, r[k][2], r[k][3]);
			if (k < 4) setRGB0(t, 210, 210, 230); else setRGB0(t, 20, 28, 96);
			addPrim(ot, t);
			nextpri += sizeof(TILE);
		}
	}
	win_n = 0;
	if (hud_box_y1 > hud_box_y0) {
		sort_tpage(ot, 0);
		sort_dark_tile(ot, hud_box_y0, hud_box_y1 - hud_box_y0, 140);
		sort_tpage(ot, 2);
	}
	hud_n = 0;
	hud_box_y0 = hud_box_y1 = 0;
}

static void video_flip(void) {
	uint16_t t1 = TIMER_VALUE(1);
	DrawSync(0);
	uint16_t t2 = TIMER_VALUE(1);
	perf_cpu = (uint16_t)(t1 - perf_t0);     /* CPU work this frame          */
	perf_wait = (uint16_t)(t2 - t1);         /* waiting for the GPU to finish */
	VSync(0);
	perf_t0 = TIMER_VALUE(1);
	PutDispEnv(&db[db_active].disp);
	DrawOTag(db[db_active].ot + OT_LEN - 1);

	db_active ^= 1;
	nextpri = db[db_active].pkt;
	pkt_end = db[db_active].pkt + PACKET_LEN - 1024;
	ClearOTagR(db[db_active].ot, OT_LEN);
	PutDrawEnv(&db[db_active].draw);
}

static void upload_textures(void) {
	const PFGame *g = &pf_game;
	for (int i = 0; i < g->ntextures && i < MAX_TEXTURES; i++) {
		const PFTexture *t = &g->textures[i];
		const uint32_t *pixels = t->pixels;
		const uint16_t *clut = t->clut;
		if (disc_mode) {
			/* blob: packed pixels, then the CLUT */
			const PFBlob *b = &pf_disc.textures[i];
			if (b->size > pf_disc.heap_size || !disc_read(b->lba, b->size, pf_disc.heap)) continue;
			pixels = pf_disc.heap;
			clut = (const uint16_t *)(pf_disc.heap + (t->w * t->h + 7) / 8);
		}
		/* One 4bpp texture page per texture: x = 640 + 64*(i%5), y = 256*(i/5) */
		int vx = 640 + 64 * (i % 5);
		int vy = 256 * (i / 5);
		RECT r = { vx, vy, t->w / 4, t->h };
		LoadImage(&r, pixels);
		RECT c = { 0, 480 + i, 16, 1 };
		LoadImage(&c, (const uint32_t *)clut);
		DrawSync(0);
		tex_tpage[i] = getTPage(0, 0, vx, vy);
		tex_clut[i]  = getClut(0, 480 + i);
	}
}

/* ---- Input -------------------------------------------------------------- */

static void input_init(void) {
	int card = pf_game.flags & GAME_SAVES;
	if (card) InitCARD(1);          /* 1 = keep the BIOS pad driver running too */
	InitPAD(pad_buff[0], 34, pad_buff[1], 34);
	StartPAD();
	if (card) { StartCARD(); _bu_init(); }
	ChangeClearPAD(0);              /* after StartCARD(), which turns it back on */
}

static void read_pad(const uint8_t *buf, uint16_t *now, int *sx, int *sy) {
	const PADTYPE *pad = (const PADTYPE *)buf;
	*now = 0; *sx = *sy = 0;
	if (pad->stat != 0) return;
	if (pad->type == PAD_ID_DIGITAL || pad->type == PAD_ID_ANALOG_STICK || pad->type == PAD_ID_ANALOG) {
		*now = ~pad->btn;
		if (pad->type != PAD_ID_DIGITAL) {
			int ax = (int)pad->ls_x - 128, ay = (int)pad->ls_y - 128;
			if (iabs(ax) > 40) *sx = ax;
			if (iabs(ay) > 40) *sy = ay;
		}
	}
}

static void input_poll(void) {
	pad2_prev = pad2_now;
	read_pad(pad_buff[1], &pad2_now, &stick2_x, &stick2_y);
	PADTYPE *pad = (PADTYPE *)pad_buff[0];
	pad_prev = pad_now;
	pad_now = 0;
	stick_x = stick_y = 0;
	if (pad->stat != 0) return;
	if (pad->type == PAD_ID_DIGITAL || pad->type == PAD_ID_ANALOG_STICK ||
	    pad->type == PAD_ID_ANALOG) {
		pad_now = ~pad->btn;
		if (pad->type != PAD_ID_DIGITAL) {
			int ax = (int)pad->ls_x - 128, ay = (int)pad->ls_y - 128;
			if (iabs(ax) > 40) stick_x = ax;
			if (iabs(ay) > 40) stick_y = ay;
		}
	}
}

#define HELD(b)    (pad_now & (b))
#define PRESSED(b) ((pad_now & (b)) && !(pad_prev & (b)))

/* ---- Rendering ---------------------------------------------------------- */

/* Blend a colour toward the fog colour by depth z. */
static inline void apply_fog(uint8_t *c, int z, int textured) {
	if (!scene->fog_on || z <= scene->fog_near) return;
	int t = ((z - scene->fog_near) << 8) / imax(1, scene->fog_far - scene->fog_near);
	if (t > 256) t = 256;
	for (int k = 0; k < 3; k++) {
		int target = textured ? (scene->fog[k] * 128) / 255 : scene->fog[k];
		c[k] = c[k] + (((target - c[k]) * t) >> 8);
	}
}

static void draw_mesh(const PFMesh *m, EntState *e, int16_t scale, int yaw_last) {
	MATRIX  omtx, lmtx, light_mtx;
	SVECTOR rot = { e->rx, e->ry, e->rz };
	VECTOR  pos = { e->x, e->y, e->z };
	const int textured = m->texture >= 0 && m->texture < MAX_TEXTURES;

	memset(&light_mtx, 0, sizeof(light_mtx));
	light_mtx.m[0][0] = scene->light[0];
	light_mtx.m[0][1] = scene->light[1];
	light_mtx.m[0][2] = scene->light[2];

	if (yaw_last) {
		/* body parts: pitch/roll in the part's own frame, then its facing */
		MATRIX pr, yw;
		SVECTOR r1 = { e->rx, 0, e->rz }, r2 = { 0, e->ry, 0 };
		RotMatrix(&r1, &pr);
		RotMatrix(&r2, &yw);
		MulMatrix0(&yw, &pr, &omtx);
	} else
		RotMatrix(&rot, &omtx);
	TransMatrix(&omtx, &pos);
	MulMatrix0(&light_mtx, &omtx, &lmtx);
	GTE_BARRIER(); gte_SetLightMatrix(&lmtx);

	if (scale != ONE) {
		VECTOR s = { scale, scale, scale };
		ScaleMatrix(&omtx, &s);
	}
	CompMatrixLV(&view, &omtx, &omtx);
	GTE_BARRIER(); gte_SetRotMatrix(&omtx);
	GTE_BARRIER(); gte_SetTransMatrix(&omtx);

	uint32_t *ot = db[db_active].ot;
	for (int i = 0; i < m->nfaces; i++) {
		const PFFace *f = &m->faces[i];
		int nclip, otz, z0, z1, z2;

		if (nextpri >= pkt_end) return;

		GTE_BARRIER(); gte_ldv3(&m->verts[f->v[0]], &m->verts[f->v[1]], &m->verts[f->v[2]]);
		gte_rtpt();
		gte_nclip();
		gte_stopz(&nclip);
		/* front faces (CCW in the editor) give a negative NCLIP */
		if (nclip >= 0 && !(f->flags & FACE_DOUBLE)) continue;

		gte_stsz3(&z0, &z1, &z2);
		if (z0 < NEAR_Z || z1 < NEAR_Z || z2 < NEAR_Z) continue;

		int depth = (z0 + z1 + z2) / 3;
		if (scene->fog_on && depth >= scene->fog_far) continue; /* fully fogged */
		gte_avsz3();
		gte_stotz(&otz);
		otz >>= OT_SHIFT;
		if (otz <= 0 || otz >= OT_LEN) continue;
		if (f->flags & FACE_FLOOR) otz = OT_LEN - 1;

		uint8_t *rgb;
		if (textured) {
			POLY_FT3 *p = (POLY_FT3 *)nextpri;
			setPolyFT3(p);
			gte_stsxy3(&p->x0, &p->x1, &p->x2);
			if (iabs(p->x0) > 1000 || iabs(p->x1) > 1000 || iabs(p->x2) > 1000 ||
			    iabs(p->y0) > 900  || iabs(p->y1) > 900  || iabs(p->y2) > 900) continue;
			setRGB0(p, f->r, f->g, f->b);
			if (!(f->flags & FACE_UNLIT)) {
				SVECTOR n = { f->nx, f->ny, f->nz };
				GTE_BARRIER(); gte_ldrgb(&p->r0);
				GTE_BARRIER(); gte_ldv0(&n);
				gte_nccs();
				gte_strgb(&p->r0);
			}
			rgb = &p->r0;
			setUV3(p, f->uv[0], f->uv[1], f->uv[2], f->uv[3], f->uv[4], f->uv[5]);
			p->tpage = tex_tpage[m->texture];
			p->clut  = tex_clut[m->texture];
			if (f->flags & FACE_SEMI) setSemiTrans(p, 1);
			addPrim(ot + otz, p);
			nextpri += sizeof(POLY_FT3);
		} else {
			POLY_F3 *p = (POLY_F3 *)nextpri;
			setPolyF3(p);
			gte_stsxy3(&p->x0, &p->x1, &p->x2);
			if (iabs(p->x0) > 1000 || iabs(p->x1) > 1000 || iabs(p->x2) > 1000 ||
			    iabs(p->y0) > 900  || iabs(p->y1) > 900  || iabs(p->y2) > 900) continue;
			setRGB0(p, f->r, f->g, f->b);
			if (!(f->flags & FACE_UNLIT)) {
				SVECTOR n = { f->nx, f->ny, f->nz };
				GTE_BARRIER(); gte_ldrgb(&p->r0);
				GTE_BARRIER(); gte_ldv0(&n);
				gte_nccs();
				gte_strgb(&p->r0);
			}
			rgb = &p->r0;
			if (f->flags & FACE_SEMI) setSemiTrans(p, 1);
			addPrim(ot + otz, p);
			nextpri += sizeof(POLY_F3);
		}
		apply_fog(rgb, depth, textured);
	}
}

/* ---- Collision ---------------------------------------------------------- */

typedef struct { int32_t x0, y0, z0, x1, y1, z1; } Box;

static void ent_box(int i, Box *b) {
	const PFEntityDef *d = &scene->ents[i];
	const EntState *e = &ents[i];
	b->x0 = e->x + d->bx - d->hx; b->x1 = e->x + d->bx + d->hx;
	b->y0 = e->y + d->by - d->hy; b->y1 = e->y + d->by + d->hy;
	b->z0 = e->z + d->bz - d->hz; b->z1 = e->z + d->bz + d->hz;
}

static void player_box(Box *b) {
	const PFEntityDef *d = &scene->ents[player];
	int32_t x = px >> FP, y = py >> FP, z = pz >> FP;
	b->x0 = x + d->bx - d->hx; b->x1 = x + d->bx + d->hx;
	b->y0 = y + d->by - d->hy; b->y1 = y + d->by + d->hy;
	b->z0 = z + d->bz - d->hz; b->z1 = z + d->bz + d->hz;
}

static inline int overlap(const Box *a, const Box *b) {
	return a->x0 < b->x1 && a->x1 > b->x0 &&
	       a->y0 < b->y1 && a->y1 > b->y0 &&
	       a->z0 < b->z1 && a->z1 > b->z0;
}

static int is_solid(int i) {
	const PFEntityDef *d = &scene->ents[i];
	if (!ents[i].active || i == player) return 0;
	switch (d->behavior) {
	case BEH_MOVER: case BEH_DOOR: case BEH_SPRING: case BEH_FALLING: return 1;
	default: return d->flags & FLAG_SOLID;
	}
}

/* Slope surface height under footprint f: the top of a ramp rises from the
 * box's bottom on one side to its top on the other, toward p[2]; a box
 * resting on it touches at its uphill edge. */
#define SLOPE_STEP 24       /* how far a slope lifts the player in one move */
#define SLOPE_SNAP 24       /* walking down a slope keeps the player on it  */
static int32_t slope_top(int i, const Box *b, const Box *f) {
	int32_t span, t;
	switch (scene->ents[i].p[2]) {
	case 1: span = b->x1 - b->x0; t = f->x1 - b->x0; break;
	case 2: span = b->x1 - b->x0; t = b->x1 - f->x0; break;
	case 3: span = b->z1 - b->z0; t = f->z1 - b->z0; break;
	case 4: span = b->z1 - b->z0; t = b->z1 - f->z0; break;
	default: return b->y0;
	}
	if (span <= 0) return b->y0;
	if (t < 0) t = 0;
	if (t > span) t = span;
	int32_t frac = (t << 12) / span;                  /* 0..4096, no 64-bit maths */
	return b->y1 - (((b->y1 - b->y0) * frac) >> 12);
}

/* An entity's collision box; a slope's top is taken under footprint f. */
static void solid_box(int i, Box *b, const Box *f) {
	ent_box(i, b);
	if (scene->ents[i].flags & FLAG_SLOPE) b->y0 = slope_top(i, b, f);
}

/* Slide pushable box i along x (axis 0) or z (axis 2), stopping at solids. */
static int32_t box_move(int i, int axis, int32_t m) {
	EntState *e = &ents[i];
	int32_t *c = axis == 0 ? &e->x : &e->z, start = *c;
	Box b, o;
	*c += m;
	for (int j = 0; j < scene->nents; j++) {
		if (j == i || !is_solid(j)) continue;
		ent_box(i, &b); ent_box(j, &o);
		if (!overlap(&b, &o)) continue;
		if (m > 0) *c -= axis == 0 ? b.x1 - o.x0 : b.z1 - o.z0;
		else       *c += axis == 0 ? o.x1 - b.x0 : o.z1 - b.z0;
	}
	int32_t moved = *c - start;
	if (axis == 0) e->dx += moved; else e->dz += moved;   /* riders move with it */
	return moved;
}

/* Gravity for a pushable box: fall until something solid is under it. */
static void box_fall(int i) {
	EntState *e = &ents[i];
	Box b, o;
	ent_box(i, &b);
	int32_t old_bottom = b.y1;
	if (e->vy < 16) e->vy++;
	e->y += e->vy;
	ent_box(i, &b);
	int best = -1;
	int32_t top = 0;
	for (int j = 0; j < scene->nents; j++) {
		if (j == i || !is_solid(j)) continue;
		solid_box(j, &o, &b);
		if (b.x1 <= o.x0 || b.x0 >= o.x1 || b.z1 <= o.z0 || b.z0 >= o.z1) continue;
		if (o.y0 < old_bottom - 16) continue;           /* beside it, not under it */
		if (best < 0 || o.y0 < top) { top = o.y0; best = j; }
	}
	if (best >= 0 && b.y1 >= top) {
		e->y -= b.y1 - top; e->vy = 0;
		e->x += ents[best].dx; e->z += ents[best].dz;   /* ride moving platforms */
	}
	if (e->y > scene->kill_y + 400) { e->x = e->x0; e->y = e->y0; e->z = e->z0; e->vy = 0; }
}

/* Move the player along one axis and push out of solid boxes. */
static void move_axis(int axis, int32_t delta) {
	const PFEntityDef *d = &scene->ents[player];
	int32_t *p = axis == 0 ? &px : axis == 1 ? &py : &pz;
	*p += delta;
	Box pb, eb;
	for (int i = 0; i < scene->nents; i++) {
		if (!is_solid(i)) continue;
		int fl = scene->ents[i].flags;
		player_box(&pb);
		solid_box(i, &eb, &pb);
		if (!overlap(&pb, &eb)) continue;
		if (axis != 1 && (fl & FLAG_SLOPE) && pb.y1 - eb.y0 <= SLOPE_STEP) {
			py = (eb.y0 - d->by - d->hy) << FP;          /* walk up the slope */
			continue;
		}
		if (axis != 1 && (fl & FLAG_PUSH) && air_time == 0 && delta) {
			int32_t pen = axis == 0 ? (delta > 0 ? pb.x1 - eb.x0 : eb.x1 - pb.x0)
			                        : (delta > 0 ? pb.z1 - eb.z0 : eb.z1 - pb.z0);
			int32_t m = (pen + 1) >> 1;                    /* pushing is half speed */
			box_move(i, axis, delta > 0 ? m : -m);
			ent_box(i, &eb);
			if (!overlap(&pb, &eb)) continue;
		}
		int32_t off = axis == 0 ? d->bx : axis == 1 ? d->by : d->bz;
		int32_t h   = axis == 0 ? d->hx : axis == 1 ? d->hy : d->hz;
		int32_t lo  = axis == 0 ? eb.x0 : axis == 1 ? eb.y0 : eb.z0;
		int32_t hi  = axis == 0 ? eb.x1 : axis == 1 ? eb.y1 : eb.z1;
		if (delta > 0) {
			*p = (lo - off - h) << FP;
			if (axis == 1) { grounded = 1; ground_ent = i; pvy = 0; }
		} else if (delta < 0) {
			*p = (hi - off + h) << FP;
			if (axis == 1) pvy = 0;
		}
	}
}

/* Standing check: is there a solid box 1 unit below the player's feet? */
static void ground_probe(void) {
	Box pb, eb;
	player_box(&pb);
	pb.y0 += 1; pb.y1 += 1;
	for (int i = 0; i < scene->nents; i++) {
		if (!is_solid(i)) continue;
		solid_box(i, &eb, &pb);
		if (overlap(&pb, &eb)) { grounded = 1; ground_ent = i; return; }
	}
}

/* Walking down a slope: stay on it instead of stepping off into the air. */
static void slope_snap(void) {
	Box pb, eb;
	player_box(&pb);
	int32_t best = SLOPE_SNAP + 1;
	int bi = -1;
	for (int i = 0; i < scene->nents; i++) {
		if (!(scene->ents[i].flags & FLAG_SLOPE) || !is_solid(i)) continue;
		solid_box(i, &eb, &pb);
		if (pb.x1 <= eb.x0 || pb.x0 >= eb.x1 || pb.z1 <= eb.z0 || pb.z0 >= eb.z1) continue;
		int32_t gap = eb.y0 - pb.y1;
		if (gap >= 0 && gap < best) { best = gap; bi = i; }
	}
	if (bi < 0) return;
	py += best << FP;
	grounded = 1; ground_ent = bi; pvy = 0;
}

/* Highest solid surface below a point within a footprint; returns 1 if found */
static int surface_below(int32_t x, int32_t y, int32_t z, int32_t r, int skip, int32_t *top) {
	int found = 0;
	Box eb, f = { x - r, y, z - r, x + r, y, z + r };
	for (int i = 0; i < scene->nents; i++) {
		if (i == skip || !is_solid(i)) continue;
		solid_box(i, &eb, &f);
		if (x + r <= eb.x0 || x - r >= eb.x1 || z + r <= eb.z0 || z - r >= eb.z1) continue;
		if (eb.y0 < y - 2) continue;
		if (!found || eb.y0 < *top) { *top = eb.y0; found = 1; }
	}
	return found;
}

/* Dark octagon on the ground below an entity (subtractive blending). */
static void draw_shadow(int i) {
	const PFEntityDef *d = &scene->ents[i];
	const EntState *e = &ents[i];
	int32_t cx = e->x + d->bx, cz = e->z + d->bz, feet = e->y + d->by + d->hy;
	int32_t top = 0;
	if (!surface_below(cx, feet, cz, 4, i, &top)) return;
	int h = top - feet;
	if (h > 1200) return;
	int r = imax(d->hx, d->hz) * (1200 - h) / 1200 + 2;
	int gy = top - 1;

	GTE_BARRIER(); gte_SetRotMatrix(&view);
	GTE_BARRIER(); gte_SetTransMatrix(&view);
	SVECTOR c = { cx, gy, cz };
	SVECTOR pt[8];
	for (int k = 0; k < 8; k++) {
		int a = k * 512;
		pt[k].vx = cx + ((icos(a) * r) >> 12);
		pt[k].vy = gy;
		pt[k].vz = cz + ((isin(a) * r) >> 12);
	}
	uint32_t *ot = db[db_active].ot;
	int otz_slot = 0;
	int dark = 64;
	for (int k = 0; k < 8; k++) {
		if (nextpri >= pkt_end) return;
		int z0, z1, z2, otz;
		GTE_BARRIER(); gte_ldv3(&c, &pt[k], &pt[(k + 1) & 7]);
		gte_rtpt();
		gte_stsz3(&z0, &z1, &z2);
		if (z0 < NEAR_Z || z1 < NEAR_Z || z2 < NEAR_Z) return;
		gte_avsz3();
		gte_stotz(&otz);
		otz = (otz >> OT_SHIFT) - 2;
		if (otz <= 1 || otz >= OT_LEN - 1) return;
		if (!otz_slot) { otz_slot = otz; sort_tpage(ot + otz_slot, 0); }
		POLY_F3 *p = (POLY_F3 *)nextpri;
		setPolyF3(p);
		setSemiTrans(p, 1);
		gte_stsxy3(&p->x0, &p->x1, &p->x2);
		setRGB0(p, dark, dark, dark);
		addPrim(ot + otz_slot, p);
		nextpri += sizeof(POLY_F3);
	}
	if (otz_slot) sort_tpage(ot + otz_slot, 2);
}

static void draw_scene(void) {
	const PFGame *g = &pf_game;
	for (int i = 0; i < scene->nents; i++) {
		const PFEntityDef *d = &scene->ents[i];
		EntState *e = &ents[i];
		if (!e->active || d->mesh < 0 || d->mesh >= g->nmeshes) continue;
		if (e->hidden) continue;

		int dist = iabs(e->x - cam_eye.vx) + iabs(e->y - cam_eye.vy) + iabs(e->z - cam_eye.vz);
		const PFMesh *m = &mesh_tab[d->mesh];
		if (!m->verts) continue;            /* disc mode: not loaded */
		int r = (m->radius * e->scale) >> 12;
		if (dist - r > scene->draw_dist) continue;

		draw_mesh(m, e, e->scale, d->behavior == BEH_PART);
		if (d->flags & FLAG_SHADOW) draw_shadow(i);
	}
}

/* ---- Scene control ------------------------------------------------------ */

/* An entity's state as the stage starts */
static void ent_reset(int i) {
	const PFEntityDef *d = &scene->ents[i];
	EntState *e = &ents[i];
	e->x = d->x; e->y = d->y; e->z = d->z;
	e->dx = e->dy = e->dz = 0;
	e->rx = d->rx; e->ry = d->ry; e->rz = d->rz;
	e->t = 0; e->vy = 0; e->mode = 0; e->inside = 0;
	e->active = !(d->flags & FLAG_DISABLED);
	e->hidden = (d->flags & FLAG_HIDDEN) != 0;
	e->sinside = 0; e->noscript = 0;
	e->x0 = e->ox = d->x; e->y0 = e->oy = d->y; e->z0 = e->oz = d->z;
	e->pry = d->parent >= 0 ? scene->ents[d->parent].ry : 0;
	e->ax = e->ay = e->az = 0; e->arx = e->ary = e->arz = 0;
	e->scale = d->scale;
	e->at = 0;
	e->acur = d->behavior == BEH_PART ? (uint8_t)d->p[0] : d->anim;
	e->aon = e->acur && !(d->flags & FLAG_ANIM_STOP);
}

/* ---- Animation clips --------------------------------------------------- */

static const PFAnim *ent_anim(int i) {
	int a = ents[i].acur;
	return a && a <= pf_game.nanims ? &pf_game.anims[a - 1] : 0;
}

/* Removes last frame's animation offset (before behaviours run). */
static void anim_unapply(EntState *e) {
	e->x -= e->ax; e->y -= e->ay; e->z -= e->az;
	e->rx -= e->arx; e->ry -= e->ary; e->rz -= e->arz;
}

/* Works out this frame's offset, adds it, and moves the clock on. */
static void anim_apply(int i) {
	const PFAnim *a = ent_anim(i);
	const PFEntityDef *d = &scene->ents[i];
	EntState *e = &ents[i];
	int L = a->length ? a->length : 1, t = e->at;
	if (a->mode == ANIM_PINGPONG) t = t <= L ? t : 2 * L - t;
	else if (t > L) t = L;
	const PFKey *k = a->keys, *k0 = k, *k1 = k;
	int f = 0;
	if (a->nkeys > 1 && t > k[0].t) {
		int j = 0;
		while (j + 1 < a->nkeys && k[j + 1].t <= t) j++;
		k0 = &k[j];
		k1 = j + 1 < a->nkeys ? &k[j + 1] : k0;
		if (k1 != k0) {
			f = ((t - k0->t) << 12) / (k1->t - k0->t);
			if (a->smooth) f = (((f * f) >> 12) * (3 * ONE - 2 * f)) >> 12;
		}
	}
#define LERP(fld) (k0->fld + (((k1->fld - k0->fld) * f) >> 12))
	e->ax = LERP(x); e->ay = LERP(y); e->az = LERP(z);
	e->arx = LERP(rx); e->ary = LERP(ry); e->arz = LERP(rz);
	e->scale = (d->scale * LERP(scale)) >> 12;
#undef LERP
	e->x += e->ax; e->y += e->ay; e->z += e->az;
	e->rx += e->arx; e->ry += e->ary; e->rz += e->arz;
	if (!e->aon) return;
	e->at++;
	if (a->mode == ANIM_ONCE) { if (e->at > L) { e->at = L; e->aon = 0; } }
	else if (e->at >= (a->mode == ANIM_PINGPONG ? 2 * L : L)) e->at = 0;
}

static void anim_play(int i, int on) {
	if (i < 0 || i >= scene->nents || !ent_anim(i)) return;
	if (on) ents[i].at = 0;
	ents[i].aon = on;
}

/* script spawn(): wake the first inactive object with this name at x, y, z
   (engine space), fresh as at stage start. Spawn pools are N copies with
   the same name that start disabled. Returns its index or -1. */
static int spawn_depth;
static int spawn_obj(const char *name, int32_t x, int32_t y, int32_t z) {
	for (int i = 0; i < scene->nents; i++) {
		if (ents[i].active || i == player || strcmp(scene->names[i], name)) continue;
		const PFEntityDef *d = &scene->ents[i];
		EntState *e = &ents[i];
		ent_reset(i);
		e->active = 1;
		e->x = e->x0 = e->ox = x; e->y = e->y0 = e->oy = y; e->z = e->z0 = e->oz = z;
		if (d->script >= 0 && d->script < pf_game.nscripts) {
			int nv = pf_game.scripts[d->script].nvars;
			if (d->vars + nv <= MAX_SCRIPT_VARS) memcpy(script_vars + d->vars, scene->var_init + d->vars, nv * 4);
		}
		if (spawn_depth < 4) { spawn_depth++; script_call(i, CB_READY, 0); spawn_depth--; }
		return i;
	}
	return -1;
}

static void scene_load(int idx) {
	const PFGame *g = &pf_game;
	if (idx < 0 || idx >= g->nscenes) idx = 0;
	scene_idx = idx;
	scene = &g->scenes[idx];
	load_pack(idx);
	player = -1; p2_ent = -1;
	collected = to_collect = 0;
	keys = 0;
	msg_text = 0; msg_timer = 0;
	talk_n = 0; frozen_by = -1;
	int n = scene->nents < MAX_ENTS ? scene->nents : MAX_ENTS;
	for (int i = 0; i < n; i++) {
		const PFEntityDef *d = &scene->ents[i];
		ent_reset(i);
		if (d->behavior == BEH_PLAYER && player < 0) player = i;
		if (d->behavior == BEH_PLAYER2 && p2_ent < 0) p2_ent = i;
		if (d->behavior == BEH_COLLECT) to_collect++;
	}
	if (player < 0) p2_ent = -1;
	if (p2_ent >= 0) {
		const PFEntityDef *d = &scene->ents[p2_ent];
		p2_place(d->x, d->y, d->z);
		p2.pface = d->ry; p2.player = p2_ent;
		p2.pad_now = p2.pad_prev = 0; p2.stick_x = p2.stick_y = 0;
	}
	if (player >= 0) {
		const PFEntityDef *d = &scene->ents[player];
		spawn_x = d->x; spawn_y = d->y; spawn_z = d->z;
		px = d->x << FP; py = d->y << FP; pz = d->z << FP;
		pvx = pvy = pvz = 0;
		pface = d->ry;
		cam_yaw = scene->cam_mode >= CAM_SIDE ? scene->cam_yaw : d->ry;
		if (ret_place) {                      /* back from call_scene(): where the player left */
			spawn_x = ret_x; spawn_y = ret_y; spawn_z = ret_z;
			px = ret_x << FP; py = ret_y << FP; pz = ret_z << FP;
			ents[player].x = ret_x; ents[player].y = ret_y; ents[player].z = ret_z;
			pface = ret_face;
			if (scene->cam_mode < CAM_SIDE) cam_yaw = ret_face;
			if (p2_ent >= 0) p2_place(ret_x + 48, ret_y, ret_z);
		}
	}
	ret_place = 0;
	grounded = 0; ground_ent = -1; air_time = 0; jump_buf = 0; jump_cut = 0;
	time_left = scene->time_limit * 60;
	fade = 255;
	set_clear_color(scene->fog_on ? scene->fog : scene->bg);
	gte_SetBackColor(scene->ambient[0], scene->ambient[1], scene->ambient[2]);
	{
		MATRIX cm = { { { ONE, 0, 0 }, { ONE, 0, 0 }, { ONE, 0, 0 } }, { 0, 0, 0 } };
		GTE_BARRIER(); gte_SetColorMatrix(&cm);
	}
	play_music(scene->music);
	if (scene->nvars) memcpy(script_vars, scene->var_init, imin(scene->nvars, MAX_SCRIPT_VARS) * 4);
	rng_state = 12345 + idx;
	for (int i = 0; i < n; i++) script_call(i, CB_READY, 0);
}

static void respawn(void) {
	px = spawn_x << FP; py = spawn_y << FP; pz = spawn_z << FP;
	pvx = pvy = pvz = 0;
	air_time = 0; jump_buf = 0;
	if (p2_ent >= 0) {
		p2_place(spawn_x + 48, spawn_y, spawn_z);
		ents[p2_ent].active = 1;
	}
	for (int i = 0; i < scene->nents; i++)        /* pushable boxes go back home */
		if (scene->ents[i].flags & FLAG_PUSH) {
			EntState *e = &ents[i];
			e->x = e->x0; e->y = e->y0; e->z = e->z0; e->vy = 0;
		}
	if (scene->time_limit) time_left = scene->time_limit * 60;
	fade = 255;
}

/* ---- memory card ----------------------------------------------------- *
 * The save file (all slots) lives in RAM (card_buf) and is read from the
 * card when the title screen opens. BIOS file calls block while the card
 * works (about a second for a write on hardware). */
#define CARD_FREAD     0x1
#define CARD_FWRITE    0x2
#define CARD_FCREATE   0x200
#define CARD_BLOCKS(n) ((n) << 16)
#define CARD_BYTES     (256 + SAVE_SLOTS * SAVE_SLOT_BYTES)   /* header + slots, 128-byte frames */

static uint32_t card_buf[CARD_BYTES / 4];   /* the save file as on the card: all slots */
static int32_t globals[SAVE_GLOBALS];
static int save_ok, title_sel, cur_slot;    /* save_ok: some slot holds a save */
static int card_file_ok;                    /* the save file on the card is ours and complete */

static int32_t *slot_rec(int k) { return (int32_t *)((uint8_t *)card_buf + 256 + k * SAVE_SLOT_BYTES); }
static int slot_used(int k) {
	if (k < 0 || k >= SAVE_SLOTS) return 0;
	const int32_t *r = slot_rec(k);
	return r[0] == SAVE_MAGIC && r[1] >= 0 && r[1] < pf_game.nscenes;
}

static void card_read_save(void) {
	save_ok = 0; card_file_ok = 0;
	memset(card_buf, 0, CARD_BYTES);
	if (!(pf_game.flags & GAME_SAVES)) return;
	int fd = open(pf_save_name, CARD_FREAD);
	if (fd < 0) return;
	int n = read(fd, card_buf, CARD_BYTES);
	close(fd);
	const uint8_t *b = (const uint8_t *)card_buf;
	if (n != CARD_BYTES || b[0] != 'S' || b[1] != 'C') { memset(card_buf, 0, CARD_BYTES); return; }
	card_file_ok = 1;
	/* CONTINUE picks the slot saved last */
	int best = -1;
	for (int k = 0; k < SAVE_SLOTS; k++)
		if (slot_used(k) && (best < 0 || slot_rec(k)[5] > slot_rec(best)[5])) best = k;
	if (best >= 0) { save_ok = 1; cur_slot = best; }
}

/* Saves progress in the current slot as "at the start of scene `scene_no`". 1 if the card took it. */
static int card_write_save(int scene_no) {
	if (!(pf_game.flags & GAME_SAVES)) return 0;
	int32_t seq = 0;
	for (int k = 0; k < SAVE_SLOTS; k++) if (slot_used(k) && slot_rec(k)[5] > seq) seq = slot_rec(k)[5];
	int32_t *r = slot_rec(cur_slot);
	r[0] = SAVE_MAGIC; r[1] = scene_no;
	r[2] = lives; r[3] = coins; r[4] = score; r[5] = seq + 1;
	memcpy(r + 6, globals, sizeof globals);
	save_ok = 1;
	uint8_t *b = (uint8_t *)card_buf;
	memcpy(b, pf_save_head, 256);
	int fd = open(pf_save_name, CARD_FWRITE);
	if (fd < 0) {
		fd = open(pf_save_name, CARD_FCREATE | CARD_BLOCKS(1));
		if (fd >= 0) close(fd);
		fd = open(pf_save_name, CARD_FWRITE);
	}
	if (fd < 0) return 0;
	int n, want;
	if (card_file_ok) {          /* only this slot's frames: a card write blocks the game */
		lseek(fd, 256 + cur_slot * SAVE_SLOT_BYTES, 0);
		want = SAVE_SLOT_BYTES;
		n = write(fd, b + 256 + cur_slot * SAVE_SLOT_BYTES, want);
	} else {                     /* new or foreign file: write it all once */
		want = CARD_BYTES;
		n = write(fd, b, want);
		card_file_ok = n == want;
	}
	close(fd);
	return n == want;
}

static void apply_save(void) {
	const int32_t *r = slot_rec(cur_slot);
	lives = r[2]; coins = r[3]; score = r[4];
	memcpy(globals, r + 6, sizeof globals);
}

static void hurt_player(void) {
	if (state != ST_PLAY) return;
	sfx(SFX_HURT);
	if (!(pf_game.flags & GAME_RPG)) lives--;   /* RPG: back to the checkpoint, no lives */
	state = lives > 0 || (pf_game.flags & GAME_RPG) ? ST_DEAD : ST_GAMEOVER;
	state_timer = 0;
}

static void clear_stage(void) {
	if (state != ST_PLAY) return;
	sfx(SFX_CLEAR);
	state = ST_CLEAR;
	state_timer = 0;
}

static void add_coins(int n) {
	int before = coins / 100;
	coins += n;
	if (coins / 100 > before) { lives++; sfx(SFX_1UP); }
}

/* ---- Events ------------------------------------------------------------- */

static void set_active(int t, int on) {
	if (t < 0 || t >= scene->nents) return;
	ents[t].active = on;
	if (!on && ground_ent == t) { grounded = 0; ground_ent = -1; }
}

/* ---- Dialogue -----------------------------------------------------------
 * say(), ask() and the dialogue action queue pages. While any are queued the
 * game is in ST_TALK: the world waits, text types out, X shows the next page,
 * and the answer to a choice goes to the asking object's _on_choice(i).
 * Same as game.js. */
#define TALK_MAX 16
typedef struct { const char *who, *txt, *opts; int16_t len, owner; } TalkPage;
static TalkPage talk_q[TALK_MAX];

static void talk_say(const char *who, const char *txt) {
	if (!txt) return;
	for (;;) {
		const char *e = txt;
		while (*e && *e != '\f') e++;
		if (e > txt && talk_n < TALK_MAX) {
			TalkPage *p = &talk_q[talk_n++];
			p->who = who; p->txt = txt; p->len = (int16_t)(e - txt); p->opts = 0; p->owner = -1;
		}
		if (!*e) break;
		txt = e + 1;
	}
}

static void talk_ask(int owner, const char *q, const char *opts) {
	if (!q || !opts || talk_n >= TALK_MAX) return;
	TalkPage *p = &talk_q[talk_n++];
	p->who = 0; p->txt = q; p->len = (int16_t)strlen(q); p->opts = opts; p->owner = (int16_t)owner;
}

static int talk_nopts(const char *o) {
	int n = 1;
	for (; *o; o++) if (*o == '|') n++;
	return n;
}

static void draw_talk(void) {
	const TalkPage *p = &talk_q[0];
	hud_box_y0 = 152; hud_box_y1 = 228;
	if (p->opts) {
		text_n(16, 158, "", p->txt, p->len);
		const char *o = p->opts;
		for (int k = 0; *o; k++) {
			const char *e = o;
			while (*e && *e != '|') e++;
			text_n(24, 178 + k * 10, k == talk_sel ? "> " : "  ", o, (int)(e - o));
			o = *e ? e + 1 : e;
		}
	} else {
		int y = 158;
		if (p->who && p->who[0]) { text(16, y, "%s", p->who); y += 12; }
		text_n(16, y, "", p->txt, imin(talk_shown, p->len));
		if (talk_shown >= p->len && ((frame >> 4) & 1)) text(296, 216, ">");
	}
}

static void run_actions(int first, int count) {
	for (int k = 0; k < count; k++) {
		int i = first + k;
		if (i < 0 || i >= scene->nactions) return;
		const PFAction *a = &scene->actions[i];
		switch (a->type) {
		case ACT_MESSAGE:
			msg_text = (a->a >= 0 && a->a < scene->nstrings) ? scene->strings[a->a] : 0;
			msg_timer = a->b ? a->b : 180; sfx(SFX_MESSAGE); break;
		case ACT_ENABLE:  set_active(a->target, 1); break;
		case ACT_DISABLE: set_active(a->target, 0); break;
		case ACT_TOGGLE:  if (a->target >= 0 && a->target < scene->nents) set_active(a->target, !ents[a->target].active); break;
		case ACT_TELEPORT:
			px = a->a << FP; py = a->b << FP; pz = a->c << FP; pvx = pvy = pvz = 0; break;
		case ACT_SCENE:   pending_scene = a->a; break;
		case ACT_SOUND:   play_sound(a->a); break;
		case ACT_CHECKPOINT: spawn_x = a->a; spawn_y = a->b; spawn_z = a->c; sfx(SFX_CHECKPOINT); break;
		case ACT_SCORE:   score += a->a; break;
		case ACT_LIFE:    lives += a->a; if (a->a > 0) sfx(SFX_1UP); break;
		case ACT_HURT:    hurt_player(); break;
		case ACT_CLEAR:   clear_stage(); break;
		case ACT_MUSIC:   play_music(a->a); break;
		case ACT_ANIMATE: anim_play(a->target, 1); break;
		case ACT_DIALOGUE:
			if (a->b >= 0 && a->b < scene->nstrings)
				talk_say(a->a >= 0 && a->a < scene->nstrings ? scene->strings[a->a] : 0, scene->strings[a->b]);
			break;
		}
	}
}

/* ---- Scene tree ----------------------------------------------------------
 * Children follow their parent: each frame they move by the parent's
 * movement and turn with its Y rotation (around the parent). Pitch and roll
 * of a parent are not passed on. Safe to call more than once per frame. */

static void update_tree(void) {
	/* A child's home is a fixed offset from its parent's start pose, turned
	 * by however far the parent has turned since then, so it never drifts.
	 * Whatever the child's own behaviour/script added on top of its home is
	 * carried along and turned with it. Parents are always updated first
	 * (depth order), and the function is idempotent. */
	for (int depth = 1; depth <= scene->max_depth; depth++) {
		for (int i = 0; i < scene->nents; i++) {
			const PFEntityDef *d = &scene->ents[i];
			if (d->depth != depth || d->parent < 0 || i == player || IS_OTHER(i)) continue;
			const PFEntityDef *pd = &scene->ents[d->parent];
			EntState *e = &ents[i];
			int32_t qx, qy, qz; int qry;
			if (d->parent == player) { qx = px >> FP; qy = py >> FP; qz = pz >> FP; qry = pface; }
			else { EntState *pe = &ents[d->parent]; qx = pe->x; qy = pe->y; qz = pe->z; qry = pe->ry; }
			int rot = (qry - pd->ry) & 4095;
			int s = isin(rot), c = icos(rot);
			int32_t hx = d->x - pd->x, hz = d->z - pd->z;
			int32_t nx = qx + ((hx * c + hz * s) >> 12);
			int32_t ny = qy + (d->y - pd->y);
			int32_t nz = qz + ((-hx * s + hz * c) >> 12);
			int32_t ox = e->x - e->x0, oy = e->y - e->y0, oz = e->z - e->z0;
			int dry = (int16_t)(qry - e->pry);
			if (dry) {
				s = isin(dry & 4095); c = icos(dry & 4095);
				int32_t rx = (ox * c + oz * s) >> 12;
				oz = (-ox * s + oz * c) >> 12; ox = rx;
				e->ry += dry; e->pry = qry;
			}
			e->x0 = nx; e->y0 = ny; e->z0 = nz;
			e->x = nx + ox; e->y = ny + oy; e->z = nz + oz;
		}
	}
}

/* ---- Script VM ------------------------------------------------------------
 * Runs PSXScript bytecode (exporter/psxscript.py). editor/static/js/vm.js is
 * a line-by-line port; keep them identical. Scripts see the editor's axes
 * (Y up) and angles in degrees. */

enum { OP_NOP, OP_PUSH8, OP_PUSH16, OP_PUSH32, OP_POP, OP_DUP, OP_LDL, OP_STL, OP_LDV, OP_STV,
       OP_LDG, OP_STG, OP_LDP, OP_STP, OP_LDEP, OP_STEP,
       OP_ADD, OP_SUB, OP_MUL, OP_DIV, OP_MOD, OP_EQ, OP_NE, OP_LT, OP_LE, OP_GT, OP_GE,
       OP_BAND, OP_BOR, OP_BXOR, OP_SHL, OP_SHR, OP_NEG, OP_NOT,
       OP_JMP, OP_JZ, OP_JNZ, OP_CALL, OP_RET, OP_CALLB, OP_SELF, OP_PLAYER,
       OP_PRINTS, OP_PRINTI, OP_PRINTNL, OP_LDVI, OP_STVI };

static inline int ang_to_deg(int a) { int d = ((a & 4095) * 360 + 2048) >> 12; return d >= 360 ? d - 360 : d; }
static inline int deg_to_ang(int32_t d) { return (d * 4096) / 360; }

static int32_t isqrt(int32_t v) {
	if (v <= 0) return 0;
	uint32_t n = v, r = 0, bit = 1u << 30;
	while (bit > n) bit >>= 2;
	while (bit) {
		if (n >= r + bit) { n -= r + bit; r = (r >> 1) + bit; } else r >>= 1;
		bit >>= 2;
	}
	return r;
}

/* Engine-space position of an object (the player's lives in px/py/pz) */
static void get_pos(int i, int32_t *x, int32_t *y, int32_t *z) {
	if (i == player) { *x = px >> FP; *y = py >> FP; *z = pz >> FP; return; }
	*x = ents[i].x; *y = ents[i].y; *z = ents[i].z;
}
static void set_pos(int i, int32_t x, int32_t y, int32_t z) {
	if (i == player) { px = x << FP; py = y << FP; pz = z << FP; }
	else if (IS_OTHER(i)) { p2.px = x << FP; p2.py = y << FP; p2.pz = z << FP; }
	ents[i].x = x; ents[i].y = y; ents[i].z = z;
}

static int32_t prop_get(int i, int p) {
	if (i < 0 || i >= scene->nents) return 0;
	EntState *e = &ents[i];
	int32_t x, y, z;
	get_pos(i, &x, &y, &z);
	switch (p) {
	case 0: return x;
	case 1: return -y;
	case 2: return -z;
	case 3: return ang_to_deg(e->rx);
	case 4: return ang_to_deg(-(i == player ? pface : IS_OTHER(i) ? p2.pface : e->ry));
	case 5: return ang_to_deg(-e->rz);
	case 6: return e->active;
	case 7: return !e->hidden;
	case 8: return i == player ? -(pvy >> FP) : IS_OTHER(i) ? -(p2.pvy >> FP) : 0;
	case 9: return i == player ? grounded : IS_OTHER(i) ? p2.grounded : 0;
	case 10: return i == player || IS_OTHER(i) ? spawn_x : e->x0;
	case 11: return -(i == player || IS_OTHER(i) ? spawn_y : e->y0);
	case 12: return -(i == player || IS_OTHER(i) ? spawn_z : e->z0);
	}
	return 0;
}

static void prop_set(int i, int p, int32_t v) {
	if (i < 0 || i >= scene->nents) return;
	EntState *e = &ents[i];
	int32_t x, y, z;
	get_pos(i, &x, &y, &z);
	switch (p) {
	case 0: set_pos(i, v, y, z); break;
	case 1: set_pos(i, x, -v, z); break;
	case 2: set_pos(i, x, y, -v); break;
	case 3: e->rx = deg_to_ang(v); break;
	case 4:
		if (i == player) pface = -deg_to_ang(v);
		else if (IS_OTHER(i)) p2.pface = (int16_t)-deg_to_ang(v);
		e->ry = -deg_to_ang(v); break;
	case 5: e->rz = -deg_to_ang(v); break;
	case 6: set_active(i, v != 0); break;
	case 7: e->hidden = v == 0; break;
	case 8:
		if (i == player) {
			pvy = -(v << FP); jump_cut = 0;
			if (v > 0) { grounded = 0; air_time = COYOTE + 1; }
		} else if (IS_OTHER(i)) {
			p2.pvy = -(v << FP); p2.jump_cut = 0;
			if (v > 0) { p2.grounded = 0; p2.air_time = COYOTE + 1; }
		}
		break;
	}
}

static int32_t glob_get(int g) {
	switch (g) {
	case 0: return score;
	case 1: return coins;
	case 2: return lives;
	case 3: return keys;
	case 4: return collected;
	case 5: return (time_left + 59) / 60;
	case 6: return frame;
	case 7: return scene_idx;
	}
	return 0;
}

static void glob_set(int g, int32_t v) {
	switch (g) {
	case 0: score = v; break;
	case 1: coins = 0; add_coins(v); break;
	case 2: lives = v; break;
	case 3: keys = v; break;
	case 4: collected = v; break;
	case 5: time_left = v * 60; break;
	}
}

static void obj_box(int i, Box *b) {
	if (i == player) player_box(b); else ent_box(i, b);
}

__attribute__((noinline)) static int32_t builtin(int id, int self, const PFScript *s, int32_t *a) {
	int32_t x, y, z, tx, ty, tz;
	switch (id) {
	case 0: return isin(deg_to_ang(a[0]) & 4095);
	case 1: return icos(deg_to_ang(a[0]) & 4095);
	case 2: return a[0] < 0 ? -a[0] : a[0];
	case 3: return imin(a[0], a[1]);
	case 4: return imax(a[0], a[1]);
	case 5: return a[0] < a[1] ? a[1] : a[0] > a[2] ? a[2] : a[0];
	case 6:
		rng_state = rng_state * 1103515245u + 12345u;
		return a[0] > 0 ? (int32_t)((rng_state >> 16) & 0x7fff) % a[0] : 0;
	case 7: return isqrt(a[0]);
	case 8: return ang_to_deg(iatan2(a[0], a[1]));
	case 9:
	case 21: {
		int target = id == 9 ? a[1] : a[0];
		int from = id == 9 ? a[0] : self;
		if (target < 0 || target >= scene->nents || from < 0 || from >= scene->nents) return 0;
		get_pos(from, &x, &y, &z);
		get_pos(target, &tx, &ty, &tz);
		int32_t dx = tx - x, dy = ty - y, dz = tz - z, sdx = dx, sdy = dy, sdz = dz;
		int sh = 0;
		while (iabs(sdx) > 16000 || iabs(sdy) > 16000 || iabs(sdz) > 16000) { sdx >>= 1; sdy >>= 1; sdz >>= 1; sh++; }
		int32_t len = isqrt(sdx * sdx + sdy * sdy + sdz * sdz) << sh;
		if (id == 9) return len;
		if (len <= a[1] || len == 0) { set_pos(self, tx, ty, tz); return 1; }
		set_pos(self, x + dx * a[1] / len, y + dy * a[1] / len, z + dz * a[1] / len);
		return 0;
	}
	case 10: return (pad_now & a[0]) != 0;
	case 11: return (pad_now & a[0]) && !(pad_prev & a[0]);
	case 12: play_sound(a[0]); return 0;
	case 13: play_music(a[0]); return 0;
	case 14:
		msg_text = (a[0] >= 0 && a[0] < s->nstrings) ? s->strings[a[0]] : 0;
		msg_timer = a[1] > 0 ? a[1] : 180;
		sfx(SFX_MESSAGE);
		return 0;
	case 15: set_active(a[0], 0); return 0;
	case 16: hurt_player(); return 0;
	case 17: clear_stage(); return 0;
	case 18: pending_scene = a[0]; return 0;
	case 19:
		if (a[0] < 0 || a[0] >= s->nstrings) return -1;
		for (int i = 0; i < scene->nents; i++)
			if (!strcmp(scene->names[i], s->strings[a[0]])) return i;
		return -1;
	case 20: {
		if (a[0] < 0 || a[0] >= scene->nents || a[1] < 0 || a[1] >= scene->nents) return 0;
		Box b0, b1;
		obj_box(a[0], &b0);
		obj_box(a[1], &b1);
		return overlap(&b0, &b1);
	}
	case 22:
		if (a[0] < 0 || a[0] >= scene->nents) return 0;
		get_pos(self, &x, &y, &z);
		get_pos(a[0], &tx, &ty, &tz);
		if (tx == x && tz == z) return 0;
		ents[self].ry = iatan2(tx - x, tz - z);
		if (self == player) pface = ents[self].ry;
		return 0;
	case 23: spawn_x = a[0]; spawn_y = -a[1]; spawn_z = -a[2]; return 0;
	case 24: set_active(a[0], 1); return 0;
	case 25:
		if (a[0] < 0 || a[0] >= s->nstrings) return -1;
		return spawn_obj(s->strings[a[0]], a[1], -a[2], -a[3]);
	case 26: return card_write_save(scene_idx);
	case 27:
		if (!slot_used(cur_slot)) return 0;
		apply_save();
		pending_scene = slot_rec(cur_slot)[1]; ret_scene = -1;
		return 1;
	case 28: return slot_used(cur_slot);
	case 29: return (uint32_t)a[0] < SAVE_GLOBALS ? globals[a[0]] : 0;
	case 30: if ((uint32_t)a[0] < SAVE_GLOBALS) globals[a[0]] = a[1]; return 0;
	case 31: anim_play(a[0], 1); return 0;
	case 32: anim_play(a[0], 0); return 0;
	case 33: return a[0] >= 0 && a[0] < scene->nents && ents[a[0]].aon;
	case 34:
	case 35: {
		const char *s0 = a[0] >= 0 && a[0] < s->nstrings ? s->strings[a[0]] : 0;
		const char *s1 = a[1] >= 0 && a[1] < s->nstrings ? s->strings[a[1]] : 0;
		if (id == 34) talk_say(s0, s1); else talk_ask(self, s0, s1);
		return 0;
	}
	case 36: return talk_n > 0;
	case 37: return p2_ent;
	case 38: return (pad2_now & a[0]) != 0;
	case 39: return (pad2_now & a[0]) && !(pad2_prev & a[0]);
	case 40:
		if (a[2] >= 0 && a[2] < s->nstrings) text(a[0], a[1], "%s", s->strings[a[2]]);
		return 0;
	case 41: text(a[0], a[1], "%d", (int)a[2]); return 0;
	case 43: if (a[0] >= 0 && a[0] < SAVE_SLOTS) cur_slot = a[0]; return cur_slot;
	case 44: return slot_used(a[0]);
	case 45: return slot_used(a[0]) && (uint32_t)a[1] < SAVE_GLOBALS ? slot_rec(a[0])[6 + a[1]] : 0;
	case 46: frozen_by = a[0] ? self : -1; return 0;
	case 47: return frozen_by >= 0;
	case 42:
		if (win_n < MAX_WIN && a[2] > 0 && a[3] > 0) {
			win_r[win_n][0] = a[0]; win_r[win_n][1] = a[1]; win_r[win_n][2] = a[2]; win_r[win_n][3] = a[3];
			win_c[win_n++] = -1;
		}
		return 0;
	case 48:
		if (win_n < MAX_WIN && a[2] > 0 && a[3] > 0) {
			win_r[win_n][0] = a[0]; win_r[win_n][1] = a[1]; win_r[win_n][2] = a[2]; win_r[win_n][3] = a[3];
			win_c[win_n++] = a[4] & 0xffffff;
		}
		return 0;
	case 49:                                  /* call_scene(n): go, remembering where the player is */
		ret_scene = scene_idx;
		ret_x = px >> FP; ret_y = py >> FP; ret_z = pz >> FP; ret_face = pface;
		pending_scene = a[0];
		return 1;
	case 50:                                  /* return_scene(): back to that spot */
		if (ret_scene < 0) return 0;
		pending_scene = ret_scene; ret_scene = -1; ret_place = 1;
		return 1;
	}
	return 0;
}

static const uint8_t builtin_nargs[] = { 1, 1, 1, 2, 2, 3, 1, 1, 2, 2, 1, 1, 1, 1, 2, 1, 0, 0, 1, 1, 2, 2, 1, 3, 1, 4, 0, 0, 0, 1, 2, 1, 1, 1, 2, 2, 0, 0, 1, 1, 3, 3, 4, 1, 1, 2, 1, 0, 5, 1, 0 };

static void script_fail(int ent, const PFScript *s, const char *why, int pc) {
	printf("script error: %s in '%s' (object %d, at %d)\n", why, s->name, ent, pc);
	ents[ent].noscript = 1;
}

/* Calls callback `cb` of entity `ent`'s script. Returns its result. */
__attribute__((noinline)) static int32_t script_call(int ent, int cb, int32_t arg) {
	if (scripts_off) return 0;     /* the title screen's backdrop runs no scripts */
	const PFEntityDef *d = &scene->ents[ent];
	if (d->script < 0 || d->script >= pf_game.nscripts || ents[ent].noscript) return 0;
	const PFScript *s = &pf_game.scripts[d->script];
	int fn = s->cb[cb];
	if (fn < 0) return 0;
	int32_t st[VM_STACK];
	struct { uint16_t pc, bp; } fr[VM_FRAMES];
	int32_t *vars = script_vars + d->vars;
	const uint8_t *code = s->code;
	int sp = 0, nf = 0, budget = VM_BUDGET;
	const PFFunc *f = &s->funcs[fn];
	if (f->nargs) st[sp++] = arg;
	int bp = sp - f->nargs;
	for (int k = f->nargs; k < f->nlocals; k++) st[sp++] = 0;
	int pc = f->addr;
	int32_t a, b;
#define POP()   (st[--sp])
#define PUSH(v) (st[sp++] = (v))
#define LEAVE(v) do { vm_ops += VM_BUDGET - budget; return (v); } while (0)
	for (;;) {
		if (--budget < 0) { script_fail(ent, s, "too many steps (endless loop?)", pc); LEAVE(0); }
		if (sp > VM_STACK - 8) { script_fail(ent, s, "stack overflow", pc); LEAVE(0); }
		int op = code[pc++];
		switch (op) {
		case OP_NOP: break;
		case OP_PUSH8: PUSH((int8_t)code[pc]); pc++; break;
		case OP_PUSH16: PUSH((int16_t)(code[pc] | (code[pc + 1] << 8))); pc += 2; break;
		case OP_PUSH32:
			PUSH((int32_t)((uint32_t)code[pc] | ((uint32_t)code[pc + 1] << 8) |
			               ((uint32_t)code[pc + 2] << 16) | ((uint32_t)code[pc + 3] << 24)));
			pc += 4; break;
		case OP_POP: sp--; break;
		case OP_DUP: a = st[sp - 1]; PUSH(a); break;
		case OP_LDL: PUSH(st[bp + code[pc]]); pc++; break;
		case OP_STL: st[bp + code[pc]] = POP(); pc++; break;
		case OP_LDV: PUSH(vars[code[pc]]); pc++; break;
		case OP_STV: vars[code[pc]] = POP(); pc++; break;
		case OP_LDVI:                     /* items[i]: base, size; index on the stack */
		case OP_STVI:
			if (op == OP_STVI) b = POP();
			a = POP();
			if ((uint32_t)a >= code[pc + 1]) { script_fail(ent, s, "array index out of range", pc - 1); LEAVE(0); }
			if (op == OP_LDVI) PUSH(vars[code[pc] + a]); else vars[code[pc] + a] = b;
			pc += 2; break;
		case OP_LDG: PUSH(glob_get(code[pc])); pc++; break;
		case OP_STG: glob_set(code[pc], POP()); pc++; break;
		case OP_LDP: PUSH(prop_get(ent, code[pc])); pc++; break;
		case OP_STP: prop_set(ent, code[pc], POP()); pc++; break;
		case OP_LDEP: a = POP(); PUSH(prop_get(a, code[pc])); pc++; break;
		case OP_STEP: b = POP(); a = POP(); prop_set(a, code[pc], b); pc++; break;
		case OP_ADD: b = POP(); a = POP(); PUSH((int32_t)((uint32_t)a + (uint32_t)b)); break;
		case OP_SUB: b = POP(); a = POP(); PUSH((int32_t)((uint32_t)a - (uint32_t)b)); break;
		case OP_MUL: b = POP(); a = POP(); PUSH((int32_t)((uint32_t)a * (uint32_t)b)); break;
		case OP_DIV: b = POP(); a = POP(); PUSH(b == 0 ? 0 : (b == -1 ? (int32_t)(0u - (uint32_t)a) : a / b)); break;
		case OP_MOD: b = POP(); a = POP(); PUSH(b == 0 || b == -1 ? 0 : a % b); break;
		case OP_EQ: b = POP(); a = POP(); PUSH(a == b); break;
		case OP_NE: b = POP(); a = POP(); PUSH(a != b); break;
		case OP_LT: b = POP(); a = POP(); PUSH(a < b); break;
		case OP_LE: b = POP(); a = POP(); PUSH(a <= b); break;
		case OP_GT: b = POP(); a = POP(); PUSH(a > b); break;
		case OP_GE: b = POP(); a = POP(); PUSH(a >= b); break;
		case OP_BAND: b = POP(); a = POP(); PUSH(a & b); break;
		case OP_BOR: b = POP(); a = POP(); PUSH(a | b); break;
		case OP_BXOR: b = POP(); a = POP(); PUSH(a ^ b); break;
		case OP_SHL: b = POP(); a = POP(); PUSH((int32_t)((uint32_t)a << (b & 31))); break;
		case OP_SHR: b = POP(); a = POP(); PUSH(a >> (b & 31)); break;
		case OP_NEG: a = POP(); PUSH((int32_t)(0u - (uint32_t)a)); break;
		case OP_NOT: a = POP(); PUSH(!a); break;
		case OP_JMP: pc = code[pc] | (code[pc + 1] << 8); break;
		case OP_JZ: a = POP(); pc = a ? pc + 2 : (code[pc] | (code[pc + 1] << 8)); break;
		case OP_JNZ: a = POP(); pc = a ? (code[pc] | (code[pc + 1] << 8)) : pc + 2; break;
		case OP_CALL:
			f = &s->funcs[code[pc++]];
			if (nf >= VM_FRAMES || sp + f->nlocals > VM_STACK - 8) { script_fail(ent, s, "calls nested too deep", pc); LEAVE(0); }
			fr[nf].pc = pc; fr[nf].bp = bp; nf++;
			bp = sp - f->nargs;
			for (int k = f->nargs; k < f->nlocals; k++) st[sp++] = 0;
			pc = f->addr;
			break;
		case OP_RET:
			a = POP();
			sp = bp;
			if (nf == 0) LEAVE(a);
			nf--; pc = fr[nf].pc; bp = fr[nf].bp;
			PUSH(a);
			break;
		case OP_CALLB: {
			int id = code[pc++];
			int n = id < (int)sizeof(builtin_nargs) ? builtin_nargs[id] : 0;
			sp -= n;
			a = builtin(id, ent, s, st + sp);
			if (ents[ent].noscript) LEAVE(0);
			PUSH(a);
			break;
		}
		case OP_SELF: PUSH(ent); break;
		case OP_PLAYER: PUSH(player); break;
		case OP_PRINTS: a = code[pc] | (code[pc + 1] << 8); pc += 2; if (a < s->nstrings) printf("%s", s->strings[a]); break;
		case OP_PRINTI: printf("%d", (int)POP()); break;
		case OP_PRINTNL: printf("\n"); break;
		default: script_fail(ent, s, "bad instruction", pc - 1); LEAVE(0);
		}
	}
#undef POP
#undef PUSH
#undef LEAVE
}

/* ---- Behaviours --------------------------------------------------------- */

static void update_entities(void) {
	for (int i = 0; i < scene->nents; i++) {
		const PFEntityDef *d = &scene->ents[i];
		EntState *e = &ents[i];
		e->ox = e->x; e->oy = e->y; e->oz = e->z;
		if (frozen_by >= 0) continue;               /* freeze(): the world stands still */
		if (d->behavior == BEH_FALLING && !e->active) {
			/* respawn fallen platforms after 3 seconds */
			if (++e->t > 180) { e->active = 1; e->mode = 0; e->t = 0; e->x = e->x0; e->y = e->y0; e->z = e->z0; e->ax = e->ay = e->az = 0; }
			continue;
		}
		if (!e->active) continue;
		if (e->ax | e->ay | e->az | e->arx | e->ary | e->arz) anim_unapply(e);
		switch (d->behavior) {
		case BEH_SPINNER:
			e->ry += d->p[0] ? d->p[0] : 32;
			break;
		case BEH_COLLECT:
		case BEH_KEY:
		case BEH_COIN:
			e->ry += d->behavior == BEH_COIN ? 96 : 48;
			e->t += 64;
			e->y = e->y0 + ((isin(e->t) * 8) >> 12);
			break;
		case BEH_CHECKPOINT:
			if (e->mode) e->ry += 64;
			break;
		case BEH_PATROL:
		case BEH_MOVER: {
			int spd = d->p[3] ? d->p[3] : 16;
			e->t += spd;
			int k = (ONE - icos(e->t)) >> 1;
			int32_t nx = e->x0 + ((d->p[0] * k) >> 12);
			int32_t ny = e->y0 + ((d->p[1] * k) >> 12);
			int32_t nz = e->z0 + ((d->p[2] * k) >> 12);
			int32_t mx = nx - e->x, mz = nz - e->z;
			e->x = nx; e->y = ny; e->z = nz;
			if (d->behavior == BEH_PATROL && (mx || mz))
				e->ry = iatan2(mx, mz);
			break;
		}
		case BEH_CHASER: {
			if (player < 0) break;
			int range = d->p[0] ? d->p[0] : 600, spd = d->p[1] ? d->p[1] : 3;
			int tx = (px >> FP) - e->x, tz = (pz >> FP) - e->z;
			int dist = iabs(tx) + iabs(tz);
			if (dist > range || dist < 8 || state != ST_PLAY) {
				/* drift back home */
				tx = e->x0 - e->x; tz = e->z0 - e->z;
				if (iabs(tx) + iabs(tz) < 4) break;
				spd = spd > 1 ? spd / 2 : 1;
			}
			int a = iatan2(tx, tz);
			e->x += (isin(a) * spd) >> 12; e->z += (icos(a) * spd) >> 12;
			e->ry = a;
			break;
		}
		case BEH_FALLING:
			if (e->mode == 1) {                       /* shaking */
				e->t++;
				e->x = e->x0 + ((e->t & 2) ? 2 : -2);
				if (e->t >= (d->p[0] ? d->p[0] : 30)) { e->mode = 2; e->vy = 0; e->x = e->x0; }
			} else if (e->mode == 2) {                /* falling */
				e->vy += 1;
				e->y += e->vy;
				if (e->y > scene->kill_y + 400) { e->active = 0; e->t = 0; }
			}
			break;
		case BEH_PART: {
			/* idle / move / air clip, from the root of its branch */
			int r = i, g = 0;
			while (scene->ents[r].parent >= 0 && g++ < 16) r = scene->ents[r].parent;
			int st;
			if (r == player) st = air_time > 3 ? 2 : (pvx || pvz) ? 1 : 0;
			else if (IS_OTHER(r)) st = p2.air_time > 3 ? 2 : (p2.pvx || p2.pvz) ? 1 : 0;
			else st = (ents[r].dx || ents[r].dz) ? 1 : 0;
			int c = d->p[st] ? d->p[st] : d->p[0];
			if (c != e->acur) { e->acur = c; e->at = 0; e->aon = 1; }
			break;
		}
		default:
			if (d->flags & FLAG_PUSH) box_fall(i);
			break;
		}
		if (e->acur && i != player && !IS_OTHER(i) && ent_anim(i)) anim_apply(i);
		else { e->ax = e->ay = e->az = 0; e->arx = e->ary = e->arz = 0; e->scale = d->scale; }
	}
	if (state == ST_PLAY)
		for (int i = 0; i < scene->nents; i++)
			if (ents[i].active && (frozen_by < 0 || i == frozen_by)) script_call(i, CB_PROCESS, 0);
	update_tree();
	for (int i = 0; i < scene->nents; i++) {
		EntState *e = &ents[i];
		e->dx = e->x - e->ox; e->dy = e->y - e->oy; e->dz = e->z - e->oz;
	}
}

static void player_swap(void) {
	PlayerSlot t = { px, py, pz, pvx, pvy, pvz, grounded, ground_ent, air_time, jump_buf, jump_cut, pface, player,
	                 pad_now, pad_prev, stick_x, stick_y };
	px = p2.px; py = p2.py; pz = p2.pz; pvx = p2.pvx; pvy = p2.pvy; pvz = p2.pvz;
	grounded = p2.grounded; ground_ent = p2.ground_ent; air_time = p2.air_time;
	jump_buf = p2.jump_buf; jump_cut = p2.jump_cut; pface = (int16_t)p2.pface; player = p2.player;
	pad_now = p2.pad_now; pad_prev = p2.pad_prev; stick_x = p2.stick_x; stick_y = p2.stick_y;
	p2 = t;
}

static void p2_place(int32_t x, int32_t y, int32_t z) {
	p2.px = x << FP; p2.py = y << FP; p2.pz = z << FP;
	p2.pvx = p2.pvy = p2.pvz = 0;
	p2.grounded = 0; p2.ground_ent = -1; p2.air_time = 0; p2.jump_buf = 0; p2.jump_cut = 0;
}

static void update_player(void);
/* Player 2's turn: its pad, its state, the same update; then a warp back to
 * player 1 when it falls far behind (the camera only follows the middle). */
static void update_player2(void) {
	if (p2_ent < 0 || state != ST_PLAY || !ents[p2_ent].active) return;
	p2.pad_now = pad2_now; p2.pad_prev = pad2_prev; p2.stick_x = stick2_x; p2.stick_y = stick2_y;
	player_swap(); p2_turn = 1;
	update_player();
	p2_turn = 0; player_swap();
	int32_t dx = (p2.px - px) >> FP, dy = (p2.py - py) >> FP, dz = (p2.pz - pz) >> FP;
	if (iabs(dx) > P2_LEASH || iabs(dy) > P2_LEASH || iabs(dz) > P2_LEASH) {
		p2_place(px >> FP, py >> FP, pz >> FP);
		ents[p2_ent].x = px >> FP; ents[p2_ent].y = py >> FP; ents[p2_ent].z = pz >> FP;
	}
}

static void update_player(void) {
	if (player < 0) return;
	const PFEntityDef *d = &scene->ents[player];
	int speed = d->p[0] ? d->p[0] : 6;
	int jump  = d->p[1] ? d->p[1] : 14;
	int32_t prev_feet = (py >> FP) + d->by + d->hy;

	/* Camera-relative movement */
	int in_x = 0, in_z = 0;
	if (HELD(PAD_LEFT))  in_x -= 127;
	if (HELD(PAD_RIGHT)) in_x += 127;
	if (HELD(PAD_UP))    in_z += 127;
	if (HELD(PAD_DOWN))  in_z -= 127;
	if (stick_x || stick_y) { in_x = stick_x; in_z = -stick_y; }
	if (scene->cam_mode == CAM_SIDE) in_z = 0;     /* 2.5D: left/right only */

	int s = isin(cam_yaw), c = icos(cam_yaw);
	int32_t wx = (in_x * c + in_z * s) >> 12;
	int32_t wz = (-in_x * s + in_z * c) >> 12;
	pvx = (wx * speed << FP) / 127;
	pvz = (wz * speed << FP) / 127;
	if (wx || wz) pface = iatan2(wx, wz);

	/* Jumping: buffered press, coyote time, variable height */
	if (pf_game.flags & GAME_RPG) jump_buf = 0;   /* X talks and confirms instead */
	else if (PRESSED(PAD_CROSS)) jump_buf = JUMP_BUFFER;
	else if (jump_buf) jump_buf--;
	if (jump_buf && air_time <= COYOTE) {
		pvy = -(jump << FP);
		jump_buf = 0; air_time = COYOTE + 1; jump_cut = 1;
		sfx(SFX_JUMP);
	}
	if (jump_cut && !HELD(PAD_CROSS) && pvy < 0) { pvy /= 2; jump_cut = 0; }
	if (pvy >= 0) jump_cut = 0;

	pvy += 1 << (FP - 1);
	if (pvy > (24 << FP)) pvy = 24 << FP;

	if (grounded && ground_ent >= 0) {
		const EntState *g = &ents[ground_ent];
		px += g->dx << FP; pz += g->dz << FP;
		if (g->dy) py += g->dy << FP;
	}

	grounded = 0;
	ground_ent = -1;
	move_axis(0, pvx);
	move_axis(2, pvz);
	move_axis(1, pvy);
	if (!grounded && pvy >= 0) ground_probe();
	if (!grounded && pvy >= 0 && air_time == 0) slope_snap();
	if (scene->cam_mode == CAM_SIDE) {            /* stay on the depth plane */
		int32_t fs = isin(cam_yaw), fc = icos(cam_yaw);
		int32_t ox = (px >> FP) - spawn_x, oz = (pz >> FP) - spawn_z;
		int32_t along = (ox * fs + oz * fc) >> 12;
		px -= ((along * fs) >> 12) << FP; pz -= ((along * fc) >> 12) << FP;
	}
	air_time = grounded ? 0 : air_time + 1;

	/* Ground reactions */
	if (grounded && ground_ent >= 0) {
		const PFEntityDef *g = &scene->ents[ground_ent];
		EntState *ge = &ents[ground_ent];
		if (g->behavior == BEH_SPRING) {
			pvy = -((g->p[0] ? g->p[0] : 22) << FP);
			grounded = 0; air_time = COYOTE + 1; jump_cut = 0;
			sfx(SFX_SPRING);
		} else if (g->behavior == BEH_FALLING && ge->mode == 0) {
			ge->mode = 1; ge->t = 0;
		}
	}

	EntState *e = &ents[player];
	e->x = px >> FP; e->y = py >> FP; e->z = pz >> FP;
	e->ry = pface;

	if (e->y > scene->kill_y) { hurt_player(); return; }

	/* Interactions */
	Box pb, eb;
	player_box(&pb);
	for (int i = 0; i < scene->nents; i++) {
		const PFEntityDef *o = &scene->ents[i];
		EntState *oe = &ents[i];
		if (i == player || IS_OTHER(i) || !oe->active) continue;
		int b = o->behavior;
		if (b == BEH_DOOR) {
			/* touching a door with the right key opens it */
			ent_box(i, &eb);
			eb.x0 -= 4; eb.x1 += 4; eb.z0 -= 4; eb.z1 += 4;
			if (overlap(&pb, &eb) && (keys & (1 << (o->p[0] & 7)))) { set_active(i, 0); sfx(SFX_DOOR); }
			continue;
		}
		if (b != BEH_COLLECT && b != BEH_PATROL && b != BEH_HAZARD && b != BEH_GOAL &&
		    b != BEH_CHECKPOINT && b != BEH_KEY && b != BEH_TRIGGER && b != BEH_CHASER && b != BEH_COIN) continue;
		ent_box(i, &eb);
		int in = overlap(&pb, &eb);
		if (b == BEH_TRIGGER) {
			int bit = p2_turn ? 2 : 1;      /* each player enters a zone on its own */
			int fire = (o->p[2] & 2) ? (in && PRESSED(PAD_CROSS)) : (in && !(oe->inside & bit));
			oe->inside = in ? oe->inside | bit : oe->inside & ~bit;
			if (fire) {
				run_actions(o->p[0], o->p[1]);
				if (o->p[2] & 1) oe->active = 0;
			}
			continue;
		}
		if (!in) continue;
		switch (b) {
		case BEH_COLLECT:
			oe->active = 0; collected++; score += 100; sfx(SFX_GEM);
			break;
		case BEH_COIN:
			oe->active = 0; add_coins(1); score += o->p[0] ? o->p[0] : 10; sfx(SFX_COIN);
			break;
		case BEH_KEY:
			oe->active = 0; keys |= 1 << (o->p[0] & 7); sfx(SFX_KEY);
			break;
		case BEH_CHECKPOINT:
			if (!oe->mode) {
				oe->mode = 1;
				spawn_x = oe->x; spawn_y = oe->y - 4; spawn_z = oe->z;
				sfx(SFX_CHECKPOINT);
			}
			break;
		case BEH_PATROL:
		case BEH_CHASER:
			/* stomp: falling onto the enemy's top from above */
			if ((o->flags & FLAG_STOMP) && pvy > 0 && prev_feet <= eb.y0 + 8) {
				oe->active = 0;
				pvy = -(10 << FP); jump_cut = 0;
				score += 200;
				sfx(SFX_STOMP);
				break;
			}
			if (pf_game.flags & GAME_RPG) break;   /* enemies start battles from their scripts */
			hurt_player();
			return;
		case BEH_HAZARD:
			hurt_player();
			return;
		case BEH_GOAL:
			if (o->p[0] || collected >= to_collect) clear_stage();
			break;
		}
	}

	/* Script callbacks: touching counts standing on/next to it (box grown by 1) */
	for (int i = 0; i < scene->nents && state == ST_PLAY; i++) {
		const PFEntityDef *o = &scene->ents[i];
		EntState *oe = &ents[i];
		if (i == player || IS_OTHER(i) || o->script < 0) continue;
		int in = 0;
		if (oe->active) {
			ent_box(i, &eb);
			eb.x0--; eb.y0--; eb.z0--; eb.x1++; eb.y1++; eb.z1++;
			in = overlap(&pb, &eb);
		}
		int bit = p2_turn ? 2 : 1;
		int was = oe->sinside & bit;
		oe->sinside = in ? oe->sinside | bit : oe->sinside & ~bit;
		if (in && !was) script_call(i, CB_ENTER, player);
		if (!in && was) script_call(i, CB_EXIT, player);
		if (in && PRESSED(PAD_CROSS) && oe->active) script_call(i, CB_INTERACT, player);
	}

	if (scene->time_limit && state == ST_PLAY && !p2_turn) {
		if (--time_left <= 0) hurt_player();
	}
}

static void update_camera(void) {
	if (scene->cam_mode == CAM_FOLLOW) {
		if (HELD(PAD_L1) || HELD(PAD_L2)) cam_yaw -= 40;
		if (HELD(PAD_R1) || HELD(PAD_R2)) cam_yaw += 40;
	}
	if (player >= 0) {
		int32_t ax = px >> FP, ay = py >> FP, az = pz >> FP;
		if (p2_ent >= 0 && ents[p2_ent].active) {   /* two players: look between them */
			ax = (ax + (p2.px >> FP)) >> 1; ay = (ay + (p2.py >> FP)) >> 1; az = (az + (p2.pz >> FP)) >> 1;
		}
		cam_at.vx = ax;
		cam_at.vy = ay - scene->cam_height / 3;
		cam_at.vz = az;
	}
	if (scene->cam_mode == CAM_FIXED || player < 0) {
		cam_eye.vx = scene->cam_pos[0];
		cam_eye.vy = scene->cam_pos[1];
		cam_eye.vz = scene->cam_pos[2];
		if (player < 0) { cam_at.vx = 0; cam_at.vy = 0; cam_at.vz = 0; }
	} else {
		int dist = scene->cam_dist, height = scene->cam_height;
		if (scene->cam_mode == CAM_TOP) { height = dist; dist = dist / 4; }
		VECTOR want = {
			cam_at.vx - ((isin(cam_yaw) * dist) >> 12),
			cam_at.vy - height,
			cam_at.vz - ((icos(cam_yaw) * dist) >> 12)
		};
		cam_eye.vx += (want.vx - cam_eye.vx) >> 2;
		cam_eye.vy += (want.vy - cam_eye.vy) >> 2;
		cam_eye.vz += (want.vz - cam_eye.vz) >> 2;
	}
	look_at(&cam_eye, &cam_at, &view);
}

/* ---- Main loop ---------------------------------------------------------- */

static void snap_camera(void) {
	int dist = scene->cam_dist, height = scene->cam_height;
	if (scene->cam_mode == CAM_TOP) { height = dist; dist = dist / 4; }
	cam_eye.vx = (px >> FP) - ((isin(cam_yaw) * dist) >> 12);
	cam_eye.vy = (py >> FP) - height;
	cam_eye.vz = (pz >> FP) - ((icos(cam_yaw) * dist) >> 12);
}

static void start_game(void) {
	lives = pf_game.lives ? pf_game.lives : 3;
	coins = score = 0;
	memset(globals, 0, sizeof globals);
	scripts_off = 0; ret_scene = -1;
	scene_load(0);
	snap_camera();
	state = ST_PLAY;
}

static void continue_game(void) {
	apply_save();
	scripts_off = 0; ret_scene = -1;
	scene_load(slot_rec(cur_slot)[1]);
	snap_camera();
	state = ST_PLAY;
}

static void go_title(void) {
	card_read_save();
	title_sel = save_ok;
	scripts_off = 1;
	scene_load(0);
	snap_camera();
	play_music(pf_game.title_music);
	state = ST_TITLE;
}

static void draw_hud(void) {
	if (!(pf_game.flags & GAME_NO_HUD)) {
		text(8, 12, "%s", scene->name);
		text(8, 20, "LIVES %d  SCORE %d", lives, score);
		char line[64];
		int n = 0;
		if (to_collect) n += sprintf(line + n, "GEMS %d/%d  ", collected, to_collect);
		n += sprintf(line + n, "COINS %d", coins);
		if (keys) {
			n += sprintf(line + n, "  KEYS ");
			for (int k = 0; k < 8; k++) if (keys & (1 << k)) line[n++] = '1' + k;
			line[n] = 0;
		}
		text(8, 28, "%s", line);
	}
	if (scene->time_limit) text(SCREEN_W - 80, 12, "TIME %3d", (time_left + 59) / 60);
	if (pf_game.flags & GAME_PERF_METER) {
		text(SCREEN_W - 112, 20, "CPU %3d%% GPU %3d%%", perf_cpu * 100 / frame_lines, perf_wait * 100 / frame_lines);
		text(SCREEN_W - 112, 28, "SCRIPT %5d OPS", vm_ops_last);
	}
	if (msg_timer > 0 && msg_text) {
		hud_box_y0 = 172; hud_box_y1 = 228;
		text(16, 180, "%s", msg_text);
	}
}

int main(void) {
	video_init();
	input_init();
	SpuInit();          /* before CdInit(), as in the PSn00bSDK examples */
	disc_init();
	audio_init();
	upload_textures();

	go_title();

	for (;;) {
		vm_ops_last = vm_ops; vm_ops = 0;
		music_update();
		input_poll();
		frame++;
		state_timer++;

		switch (state) {
		case ST_TITLE:
			cam_yaw += 6;
			update_entities();
			snap_camera();
			set_clear_color(pf_game.title_bg);
			text_c(72, pf_game.title);
			text_c(96, pf_game.subtitle);
			if (disc_err) text_c(200, "CD READ ERROR: GAME.DAT");
			if ((pf_game.flags & GAME_CONTINUE) && save_ok) {
				static const char *items[2] = { "NEW GAME", "CONTINUE" };
				for (int k = 0; k < 2; k++) text(116, 152 + k * 12, "%s %s", k == title_sel ? ">" : " ", items[k]);
				if (PRESSED(PAD_UP) || PRESSED(PAD_DOWN)) { title_sel ^= 1; sfx(SFX_SELECT); }
				if (PRESSED(PAD_START) || PRESSED(PAD_CROSS)) {
					sfx(SFX_SELECT);
					if (title_sel) continue_game(); else start_game();
				}
				break;
			}
			if ((frame >> 5) & 1) text_c(160, "PRESS START");
			if (PRESSED(PAD_START) || PRESSED(PAD_CROSS)) { sfx(SFX_SELECT); start_game(); }
			break;

		case ST_PLAY:
			update_entities();
			if (frozen_by < 0) { update_player(); update_player2(); }
			update_tree();      /* children of the players follow them */
			if (msg_timer > 0) msg_timer--;
			if (pending_scene >= 0) {
				int s = pending_scene; pending_scene = -1;
				scene_load(s); snap_camera();
			}
			draw_hud();
			if (talk_n && state == ST_PLAY) { state = ST_TALK; talk_shown = 0; talk_sel = 0; sfx(SFX_MESSAGE); }
			else if (PRESSED(PAD_START) && state == ST_PLAY) { state = ST_PAUSE; pause_sel = 0; sfx(SFX_SELECT); }
			break;

		case ST_TALK: {
			const TalkPage *p = &talk_q[0];
			int done = 0;
			draw_hud();
			if (p->opts) {
				int n = talk_nopts(p->opts);
				if (PRESSED(PAD_UP))   { talk_sel = (talk_sel + n - 1) % n; sfx(SFX_SELECT); }
				if (PRESSED(PAD_DOWN)) { talk_sel = (talk_sel + 1) % n; sfx(SFX_SELECT); }
				if (PRESSED(PAD_CROSS)) done = 1;
			} else {
				talk_shown += 2;
				if (PRESSED(PAD_CROSS)) { if (talk_shown < p->len) talk_shown = p->len; else done = 1; }
			}
			draw_talk();
			if (done) {
				int owner = p->opts ? p->owner : -1, sel = talk_sel;
				talk_n--;
				memmove(talk_q, talk_q + 1, talk_n * sizeof(TalkPage));
				talk_shown = 0; talk_sel = 0;
				sfx(SFX_SELECT);
				if (owner >= 0) script_call(owner, CB_CHOICE, sel);
				if (!talk_n && state == ST_TALK) state = ST_PLAY;
			}
			break;
		}

		case ST_PAUSE: {
			static const char *items[3] = { "RESUME", "RESTART STAGE", "QUIT TO TITLE" };
			draw_hud();
			hud_box_y0 = 80; hud_box_y1 = 160;
			text_c(88, "PAUSED");
			for (int k = 0; k < 3; k++) {
				char buf[32];
				sprintf(buf, "%s %s", k == pause_sel ? ">" : " ", items[k]);
				text(104, 108 + k * 12, "%s", buf);
			}
			if (PRESSED(PAD_UP))   { pause_sel = (pause_sel + 2) % 3; sfx(SFX_SELECT); }
			if (PRESSED(PAD_DOWN)) { pause_sel = (pause_sel + 1) % 3; sfx(SFX_SELECT); }
			if (PRESSED(PAD_START)) pause_sel = 0, state = ST_PLAY;
			else if (PRESSED(PAD_CROSS)) {
				sfx(SFX_SELECT);
				if (pause_sel == 0) state = ST_PLAY;
				else if (pause_sel == 1) { scene_load(scene_idx); snap_camera(); state = ST_PLAY; }
				else go_title();
			}
			break;
		}

		case ST_DEAD:
			update_entities();
			draw_hud();
			text_c(112, "OUCH!");
			if (state_timer > 20) fade = imin(255, (state_timer - 20) * 8);
			if (state_timer > 60) { respawn(); snap_camera(); state = ST_PLAY; }
			break;

		case ST_CLEAR:
			update_entities();
			draw_hud();
			text_c(112, "STAGE CLEAR!");
			if (state_timer > 60) fade = imin(255, (state_timer - 60) * 8);
			if (state_timer > 92) {
				if (scene_idx + 1 >= pf_game.nscenes) {
					state = ST_WIN; state_timer = 0; fade = 0;
				} else {
					if (pf_game.flags & GAME_AUTOSAVE) card_write_save(scene_idx + 1);
					scene_load(scene_idx + 1);
					snap_camera();
					state = ST_PLAY;
				}
			}
			break;

		case ST_WIN:
			text_c(96, "YOU WIN!");
			text_c(112, "THANKS FOR PLAYING");
			{ char b[40]; sprintf(b, "FINAL SCORE %d", score); text_c(132, b); }
			if ((frame >> 5) & 1) text_c(160, "PRESS START");
			if (PRESSED(PAD_START)) go_title();
			break;

		case ST_GAMEOVER:
			text_c(104, "GAME OVER");
			if ((frame >> 5) & 1) text_c(140, "PRESS START");
			if (PRESSED(PAD_START)) go_title();
			break;
		}

		/* fade in after loads / respawns */
		if ((state == ST_PLAY || state == ST_TITLE || state == ST_TALK) && fade > 0) fade = imax(0, fade - 16);

		if (state != ST_TITLE) set_clear_color(scene->fog_on ? scene->fog : scene->bg);
		if (state != ST_PAUSE) update_camera();
		else look_at(&cam_eye, &cam_at, &view);
		draw_scene();
		draw_overlay();
		video_flip();
	}
	return 0;
}
