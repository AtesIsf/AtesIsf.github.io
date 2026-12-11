// QEMU "virt" as RIO sees it, compiled to WebAssembly. The JS shim
// (assets/rio/emu/wasm.js) owns ELF loading and the Machine API.
#include "emu.h"

uint8_t *ram;
uint32_t ram_size;

// Grows memory by `bytes` of zeroed guest RAM; returns its offset.
EXPORT("init") uint32_t init(uint32_t bytes) {
  int old = __builtin_wasm_memory_grow(0, bytes >> 16);
  if (old < 0) return 0;
  ram = (uint8_t *)((uintptr_t)old << 16);
  ram_size = bytes;
  return (uint32_t)(uintptr_t)ram;
}
