/*
 * hostsim - runs the PSXForge runtime's game logic on a PC (or under
 * qemu-mipsel) with rendering, sound and the pad stubbed out.
 *
 * Input (stdin): one line per frame, the pad button mask (PSXScript bit
 * layout: CROSS = 1<<14 ...). Output (stdout): print() output from scripts,
 * plus one "F ..." state line per frame. tools/hostsim/parity.mjs runs the
 * editor's game.js on the same input and compares the two.
 */
#define main pf_engine_main
#include "../../runtime/engine.c"
#undef main

uint8_t hw_fake[0x10000];
static long vm_ops_total;

/* ---- stubs ---- */
void ResetGraph(int mode) { (void)mode; }
int DrawSync(int mode) { (void)mode; return 0; }
int LoadImage(const RECT *rect, const uint32_t *data) { (void)rect; (void)data; return 0; }
void ClearOTagR(uint32_t *ot, size_t length) { (void)ot; (void)length; }
int DrawOTag(const uint32_t *ot) { (void)ot; return 0; }
void PutDrawEnv(DRAWENV *env) { (void)env; }
void PutDispEnv(const DISPENV *env) { (void)env; }
DRAWENV *SetDefDrawEnv(DRAWENV *env, int x, int y, int w, int h) { (void)x; (void)y; (void)w; (void)h; return env; }
DISPENV *SetDefDispEnv(DISPENV *env, int x, int y, int w, int h) { (void)x; (void)y; (void)w; (void)h; return env; }
void SetDispMask(int mask) { (void)mask; }
void FntLoad(int x, int y) { (void)x; (void)y; }
static char hud_log[2048];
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
size_t SpuWrite(const uint32_t *data, size_t size) { (void)data; return size; }
uint32_t SpuSetTransferStartAddr(uint32_t addr) { return addr; }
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
	unsigned mask = (unsigned)strtoul(line, 0, 10);
	pad->stat = 0;
	pad->type = PAD_ID_DIGITAL;
	pad->btn = (uint16_t)~mask;
}
void InitPAD(uint8_t *buff1, int len1, uint8_t *buff2, int len2) {
	(void)buff1; (void)len1; (void)buff2; (void)len2;
	next_pad();
}
int VSync(int mode) {
	(void)mode;
	if (state == ST_TITLE && frame == 0) return 0;   /* video_init's VSync */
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

int main(void) {
	setvbuf(stdout, 0, _IOFBF, 1 << 16);
	return pf_engine_main();
}
