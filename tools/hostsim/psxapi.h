/* hostsim: BIOS API not needed */
#pragma once

/* memory card: BIOS file calls, backed by the file named in $HOST_CARD
   (host_main.c). Renamed so they don't clash with the C library. */
#include <stddef.h>
void InitCARD(int pad_enable);
void StartCARD(void);
void _bu_init(void);
int card_open(const char *path, int mode);
int card_read(int fd, void *buf, size_t len);
int card_write(int fd, const void *buf, size_t len);
int card_close(int fd);
int card_lseek(int fd, unsigned offset, int mode);
#define open card_open
#define read card_read
#define write card_write
#define close card_close
#define lseek card_lseek
