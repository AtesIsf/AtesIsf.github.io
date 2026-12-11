// Shared state of the RIO emulator; the JS side is assets/rio/emu/wasm.js.
#include <stdbool.h>
#include <stdint.h>

#define EXPORT(n) __attribute__((export_name(n)))
#define IMPORT(n) __attribute__((import_module("env"), import_name(n)))

#define RAM_BASE 0x80000000u

// What the execute path returns: TRAP leaves exc_cause/exc_tval set,
// UNSUP leaves the err_* fields set (see machine.c).
enum { OK, TRAP, UNSUP };
#define TRY(e) do { int t_ = (e); if (t_) return t_; } while (0)

extern uint8_t *ram;
extern uint32_t ram_size;

// cpu.c
extern uint64_t x[32], pc, cnt;
extern int priv;
extern bool brk, stop;
void cpu_reset(uint64_t entry);
void cpu_run(uint32_t n);
uint64_t csr_peek(uint32_t a);

// machine.c
extern bool powered, resetting;
IMPORT("clock") double clock_ticks(double cnt);
IMPORT("uart_tx") void uart_tx(uint32_t b);
IMPORT("power_off") void power_off_cb(uint32_t code);
