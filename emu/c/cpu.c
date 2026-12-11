// RV64IMAC + Zicsr hart with M/S/U modes, Sv39 and Sstc, no FP: a port of
// the former cpu.js. TRAP vs UNSUP: architectural exceptions trap as
// hardware does; things QEMU's virt has but this emulator does not build
// (F/D and other extensions, unmodelled CSRs and devices) stop the machine
// with an EmuUnsupported error naming the pc and what was hit.
#include "emu.h"

uint64_t x[32], pc, cnt;
int priv;
bool brk, stop;

void cpu_reset(uint64_t entry) {
  for (int i = 0; i < 32; i++) x[i] = 0;
  pc = entry;
  priv = 3;
  cnt = 0;
  brk = stop = false;
}

void cpu_run(uint32_t n) { (void)n; }

uint64_t csr_peek(uint32_t a) { (void)a; return 0; }
