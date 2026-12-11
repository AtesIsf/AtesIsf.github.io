// QEMU "virt" as RIO sees it, compiled to WebAssembly. The JS shim
// (assets/rio/emu/wasm.js) owns ELF loading and the Machine API.
#include "emu.h"

#define CHUNK 128 // instructions between interrupt/device checks

uint8_t *ram;
uint32_t ram_size;
bool powered, resetting;

// Grows memory by `bytes` of zeroed guest RAM; returns its offset.
EXPORT("init") uint32_t init(uint32_t bytes) {
  int old = __builtin_wasm_memory_grow(0, bytes >> 16);
  if (old < 0) return 0;
  ram = (uint8_t *)((uintptr_t)old << 16);
  ram_size = bytes;
  return (uint32_t)(uintptr_t)ram;
}

// Power-on state (RAM is loaded by JS first); also the sifive_test reset.
EXPORT("restart") void restart(double entry) {
  powered = true;
  resetting = false;
  cpu_reset((uint64_t)entry);
}

// Runs up to n instructions in chunks; returns how many ran. Stops early
// on power-off or a reset request (JS reloads RAM and calls restart).
EXPORT("run") int32_t run(int32_t n) {
  int32_t done = 0;
  while (powered && !resetting && done < n) {
    uint64_t before = cnt;
    stop = false;
    cpu_run(n - done < CHUNK ? n - done : CHUNK);
    done += (int32_t)(cnt - before);
    if (cnt == before) break; // shortcut: remove when cpu_run exists
  }
  return done;
}

EXPORT("regs") uint32_t regs(void) { return (uint32_t)(uintptr_t)x; }
EXPORT("pc") double get_pc(void) { return (double)pc; }
EXPORT("priv") int32_t get_priv(void) { return priv; }
EXPORT("csr") uint64_t peek(uint32_t a) { return csr_peek(a); }
EXPORT("powered") int32_t get_powered(void) { return powered; }
EXPORT("resetting") int32_t get_resetting(void) { return resetting; }
