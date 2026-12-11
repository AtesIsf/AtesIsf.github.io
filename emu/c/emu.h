// Shared state of the RIO emulator (see assets/rio/emu/wasm.js).
#include <stdint.h>

#define EXPORT(n) __attribute__((export_name(n)))
#define IMPORT(n) __attribute__((import_module("env"), import_name(n)))

#define RAM_BASE 0x80000000u

extern uint8_t *ram;
extern uint32_t ram_size;
