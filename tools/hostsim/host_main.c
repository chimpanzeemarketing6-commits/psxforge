/*
 * hostsim - runs the PSXForge runtime's game logic on a PC (or under
 * qemu-mipsel) with rendering, sound and the pad stubbed out.
 *
 * Input (stdin): one line per frame, the pad button mask (PSXScript bit
 * layout: CROSS = 1<<14 ...), optionally followed by controller 2's mask. Output (stdout): print() output from scripts,
 * plus one "F ..." state line per frame. tools/hostsim/parity.mjs runs the
 * editor's game.js on the same input and compares the two.
 */
#define main pf_engine_main
#include "../../runtime/engine.c"
#undef main
#include <stdlib.h>

uint8_t hw_fake[0x10000];
static long vm_ops_total;

/* ---- stubs ---- */
void ResetGraph(int mode) { (void)mode; }
int DrawSync(int mode) { (void)mode; return 0; }
/* Hashes of everything sent to VRAM / SPU RAM and of each scene's meshes go to
   stderr, so embedded and disc (GAME.DAT) builds can be compared. */
static uint32_t fnv(uint32_t h, const void *p, size_t n) {
	const uint8_t *b = p;
	while (n--) h = (h ^ *b++) * 16777619u;
	return h;
}
int LoadImage(const RECT *rect, const uint32_t *data) {
	size_t n = (size_t)rect->w * rect->h * 2;
	fprintf(stderr, "VRAM %d,%d %dx%d %08x\n", rect->x, rect->y, rect->w, rect->h, fnv(2166136261u, data, n));
	return 0;
}
void ClearOTagR(uint32_t *ot, size_t length) { (void)ot; (void)length; }
int DrawOTag(const uint32_t *ot) { (void)ot; return 0; }
void PutDrawEnv(DRAWENV *env) { (void)env; }
void PutDispEnv(const DISPENV *env) { (void)env; }
DRAWENV *SetDefDrawEnv(DRAWENV *env, int x, int y, int w, int h) { (void)x; (void)y; (void)w; (void)h; return env; }
DISPENV *SetDefDispEnv(DISPENV *env, int x, int y, int w, int h) { (void)x; (void)y; (void)w; (void)h; return env; }
void SetDispMask(int mask) { (void)mask; }
void FntLoad(int x, int y) { (void)x; (void)y; }
static char hud_log[8192];
void *FntSort(uint32_t *ot, void *pri, int x, int y, const char *text) {
	(void)ot; (void)x; (void)y;
	size_t n = strlen(hud_log);
	snprintf(hud_log + n, sizeof(hud_log) - n, "%s%s", n ? "|" : "", text);
	for (char *c = hud_log + n; *c; c++) if (*c == '\n') *c = '/';
	return pri;
}
void InitGeom(void) {}
MATRIX *RotMatrix(SVECTOR *r, MATRIX *m) { (void)r; return m; }
MATRIX *TransMatrix(MATRIX *m, VECTOR *r) { (void)r; return m; }
MATRIX *ScaleMatrix(MATRIX *m, VECTOR *s) { (void)s; return m; }
MATRIX *MulMatrix0(MATRIX *m0, MATRIX *m1, MATRIX *m2) { (void)m0; (void)m1; return m2; }
MATRIX *CompMatrixLV(MATRIX *v0, MATRIX *v1, MATRIX *v2) { (void)v0; (void)v1; return v2; }
VECTOR *ApplyMatrixLV(MATRIX *m, VECTOR *v0, VECTOR *v1) { (void)m; (void)v0; v1->vx = v1->vy = v1->vz = 0; return v1; }
void VectorNormalS(VECTOR *v0, SVECTOR *v1) { (void)v0; v1->vx = v1->vy = v1->vz = 0; }
void StartPAD(void) {}
void ChangeClearPAD(int mode) { (void)mode; }
void SpuInit(void) {}
GPU_VideoMode GetVideoMode(void) { return MODE_NTSC; }
static uint32_t spu_addr;
static uint8_t spu_ram[512 * 1024];
size_t SpuWrite(const uint32_t *data, size_t size) {
	if (spu_addr + size <= sizeof(spu_ram)) memcpy(spu_ram + spu_addr, data, size);
	return size;
}
uint32_t SpuSetTransferStartAddr(uint32_t addr) { spu_addr = addr; return addr; }

/* CD: GAME.DAT from the exported folder (HOST_GAMEDAT) */
#ifndef HOST_GAMEDAT
#define HOST_GAMEDAT "GAME.DAT"
#endif
#define FAKE_LBA0 1000
static FILE *cd_file;
static int cd_pos;
int CdInit(void) { cd_file = fopen(HOST_GAMEDAT, "rb"); return 1; }
CdlLOC *CdIntToPos(int i, CdlLOC *p) {
	i += 150;
	int m = i / 4500, sec = (i / 75) % 60, f = i % 75;
	p->minute = (uint8_t)(((m / 10) << 4) | (m % 10));
	p->second = (uint8_t)(((sec / 10) << 4) | (sec % 10));
	p->sector = (uint8_t)(((f / 10) << 4) | (f % 10));
	p->track = 0;
	return p;
}
static int bcd(uint8_t v) { return (v >> 4) * 10 + (v & 15); }
int CdPosToInt(const CdlLOC *p) { return bcd(p->minute) * 4500 + bcd(p->second) * 75 + bcd(p->sector) - 150; }
CdlFILE *CdSearchFile(CdlFILE *loc, const char *name) {
	if (!cd_file || strcmp(name, "\\GAME.DAT")) return 0;
	fseek(cd_file, 0, SEEK_END);
	loc->size = (uint32_t)ftell(cd_file);
	CdIntToPos(FAKE_LBA0, &loc->pos);
	return loc;
}
static int cd_plays;
int CdControl(CdlCommand cmd, const void *param, uint8_t *result) {
	if (cmd == CdlSetloc) cd_pos = CdPosToInt((const CdlLOC *)param);
	if (cmd == CdlPlay) cd_plays++;
	/* a fake disc: data track + 98 audio tracks, one a minute */
	if (cmd == CdlGetTN && result) { result[1] = 0x01; result[2] = 0x99; }
	if (cmd == CdlGetTD && result) { int t = bcd(*(const uint8_t *)param); result[1] = (uint8_t)(((t / 10) << 4) | (t % 10)); result[2] = 0; }
	return 1;
}
CdlCB CdAutoPauseCallback(CdlCB func) { (void)func; return 0; }
static int cd_reads;
int CdRead(int sectors, uint32_t *buf, int mode) {
	(void)mode;
	memset(buf, 0, (size_t)sectors * 2048);
	fseek(cd_file, (long)(cd_pos - FAKE_LBA0) * 2048, SEEK_SET);
	if (fread(buf, 1, (size_t)sectors * 2048, cd_file) == 0) return 0;  /* past the end */
	cd_reads++;
	return 1;
}
int CdReadSync(int mode, uint8_t *result) { (void)mode; (void)result; return 0; }

static int hashed_scene = -1;
static void hash_meshes(void) {
	if (!scene || scene_idx == hashed_scene) return;
	hashed_scene = scene_idx;
	uint32_t h = 2166136261u;
	int n = 0;
	for (int i = 0; i < scene->nents; i++) {
		int m = scene->ents[i].mesh;
		if (m < 0 || m >= pf_game.nmeshes) continue;
		const PFMesh *pm = &mesh_tab[m];
		if (!pm->verts) { fprintf(stderr, "MESH %d NOT LOADED (entity %d)\n", m, i); continue; }
		h = fnv(h, pm->verts, pm->nverts * sizeof(SVECTOR));
		h = fnv(h, pm->faces, pm->nfaces * sizeof(PFFace));
		n++;
	}
	fprintf(stderr, "SCENE %d meshes %d %08x\n", scene_idx, n, h);
}
SPU_TransferMode SpuSetTransferMode(SPU_TransferMode mode) { return mode; }
int SpuIsTransferCompleted(int mode) { (void)mode; return 1; }

/* isin/icos: same algorithm as libpsn00b (coranac isin_S4) */
static int _isin(int qN, int x) {
	int c, x2, y; (void)x2;
	c = x << (30 - qN); x -= 1 << qN;
	x <<= (31 - qN); x >>= (31 - qN);
	x *= x; x >>= (2 * qN - 14);
	y = 19900 - (x * 3516 >> 14);
	y = (1 << 12) - (x * y >> 16);
	return c >= 0 ? y : -y;
}
int isin(int x) { return _isin(10, x); }
int icos(int x) { return _isin(10, x + (1 << 10)); }

/* ---- pad + per-frame dump ---- */
static void next_pad(void) {
	char line[64];
	PADTYPE *pad = (PADTYPE *)pad_buff[0];
	if (!fgets(line, sizeof(line), stdin)) { fflush(stdout); exit(0); }
	char *rest;
	unsigned mask = (unsigned)strtoul(line, &rest, 10);
	unsigned mask2 = (unsigned)strtoul(rest, 0, 10);   /* optional second pad */
	pad->stat = 0;
	pad->type = PAD_ID_DIGITAL;
	pad->btn = (uint16_t)~mask;
	PADTYPE *pad2 = (PADTYPE *)pad_buff[1];
	pad2->stat = 0;
	pad2->type = PAD_ID_DIGITAL;
	pad2->btn = (uint16_t)~mask2;
}
void InitPAD(uint8_t *buff1, int len1, uint8_t *buff2, int len2) {
	(void)buff1; (void)len1; (void)buff2; (void)len2;
	next_pad();
}
int VSync(int mode) {
	(void)mode;
	if (state == ST_TITLE && frame == 0) return 0;   /* video_init's VSync */
	hash_meshes();
	printf("F %d %d %d %d %d %d %d %d %d %d %d %d %d %d", frame, state, (int)px, (int)py, (int)pz, (int)pvy,
	       score, coins, state == ST_TITLE ? -1 : lives, keys, collected, time_left, msg_timer, vm_ops);
	if (scene)
		for (int i = 0; i < scene->nents; i++)
			printf(" %d,%d,%d,%d,%d%d", (int)ents[i].x, (int)ents[i].y, (int)ents[i].z, ents[i].ry & 4095, ents[i].active, ents[i].hidden);
	printf("\nH %s\n", hud_log);
	hud_log[0] = 0;
	next_pad();
	return 0;
}

/* memory card: one save file per run, kept in $HOST_CARD (no card if unset) */
static int card_inited, card_writes;
static FILE *card_fp;
#undef open
#undef read
#undef write
#undef close
#undef lseek
void InitCARD(int pad_enable) { (void)pad_enable; card_inited |= 1; }
void StartCARD(void) { card_inited |= 2; }
void _bu_init(void) { card_inited |= 4; }
int card_open(const char *path, int mode) {
	const char *f = getenv("HOST_CARD");
	if (!f || card_inited != 7 || strncmp(path, "bu00:B", 6) || card_fp) return -1;
	if (mode & 0x200) {                       /* FCREATE: a blank 8 KB block */
		FILE *t = fopen(f, "rb");
		if (t) { fclose(t); return -1; }      /* already exists */
		t = fopen(f, "wb");
		static const uint8_t zero[8192];
		fwrite(zero, 1, sizeof zero, t);
		fclose(t);
		card_fp = fopen(f, "rb");
		return card_fp ? 3 : -1;
	}
	card_fp = fopen(f, (mode & 2) ? "r+b" : "rb");
	return card_fp ? 3 : -1;
}
int card_read(int fd, void *buf, size_t len) { return fd == 3 && card_fp ? (int)fread(buf, 1, len, card_fp) : -1; }
int card_write(int fd, const void *buf, size_t len) {
	if (fd != 3 || !card_fp || (len & 127)) return -1;
	card_writes++;
	return (int)fwrite(buf, 1, len, card_fp);
}
int card_lseek(int fd, unsigned offset, int mode) {
	if (fd != 3 || !card_fp || mode != 0 || (offset & 127)) return -1;   /* BIOS: frame-aligned, from the start */
	return fseek(card_fp, (long)offset, SEEK_SET) ? -1 : (int)offset;
}
int card_close(int fd) { if (fd == 3 && card_fp) { fclose(card_fp); card_fp = 0; } return 0; }

static void dump_spu(void) {
	for (int i = 0; i < pf_game.nsounds && i < MAX_SOUNDS; i++) {
		uint32_t a = snd_addr[i], n = (pf_game.sounds[i].size + 63) & ~63u;
		fprintf(stderr, "SPU %d @%x %u %08x\n", i, a, n, a ? fnv(2166136261u, spu_ram + a, n) : 0);
	}
	fprintf(stderr, "CD reads %d\n", cd_reads);
	fprintf(stderr, "CD audio plays %d\n", cd_plays);
	fprintf(stderr, "card writes %d\n", card_writes);
}

int main(void) {
	setvbuf(stdout, 0, _IOFBF, 1 << 16);
	atexit(dump_spu);
	return pf_engine_main();
}
