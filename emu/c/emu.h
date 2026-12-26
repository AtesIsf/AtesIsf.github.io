// Shared state of the RIO emulator; the JS side is assets/rio/emu/wasm.js.
#include <stdbool.h>
#include <stdint.h>

#define EXPORT(n) __attribute__((export_name(n)))
#define IMPORT(n) __attribute__((import_module("env"), import_name(n)))

#define RAM_BASE 0x80000000u

// What the execute path returns: TRAP leaves exc_cause/exc_tval set,
// UNSUP leaves an EmuUnsupported message (err_*), NONE = no device there.
enum { OK, TRAP, UNSUP, NONE };
#define TRY(e) do { int t_ = (e); if (t_) return t_; } while (0)

extern uint8_t *ram;
extern uint32_t ram_size;

// cpu.c
extern uint64_t x[32], pc, cnt, menvcfg;
extern uint32_t ms;
extern int priv;
extern bool brk, stop, waiting;
int raise(uint64_t cause, uint64_t tval);
void cache_flush(void);
void cpu_reset(uint64_t entry);
int cpu_run(uint32_t n);
uint64_t csr_peek(uint32_t a);
uint64_t next_timer(void);

// mmu.c: access types 0 = fetch, 1 = load, 2 = store/AMO
extern bool mmu_on;
extern uint64_t mmu_root;
void mmu_flush(void);
int mmu_translate(uint64_t va, int type, int p, uint64_t *pa);

// rvc.c
#define RVC_FP 0xffffffffu // c.fld/c.fsd and friends
uint32_t expand_c(uint32_t h);

// devices.c: accesses of 1-8 bytes, values of up to 32 bits
int mmio_read(uint64_t pa, int size, uint32_t *v);
int mmio_write(uint64_t pa, int size, uint32_t v);
int bus_check(uint64_t pa); // UNSUP if a fetch hits an unmodelled region
bool plic_seip(void);
bool plic_meip(void);
void devices_reset(void);

// machine.c
enum { HAS_PC = 1, HAS_INSN = 2, HAS_CSR = 4, HAS_ADDR = 8 };
extern bool powered, resetting;
void err_begin(void);
void err_s(const char *s);
void err_x(uint64_t v);
void err_d(uint64_t v);
void err_info(int kind, uint64_t v);
void power_off(uint32_t code);
IMPORT("clock") double clock_ticks(double cnt);
IMPORT("uart_tx") void uart_tx(uint32_t b);
IMPORT("power_off") void power_off_cb(uint32_t code);
