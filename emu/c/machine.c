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

// ---- EmuUnsupported details, read by JS after run() returns -1 --------

static char msg[160];
static uint32_t msg_len, has, e_insn, e_csr;
static uint64_t e_pc, e_addr;

void err_begin(void) { msg_len = has = 0; }

void err_s(const char *s) {
  while (*s && msg_len < sizeof msg) msg[msg_len++] = *s++;
}

static void digits(uint64_t v, unsigned base) {
  char b[20];
  int n = 0;
  do b[n++] = "0123456789abcdef"[v % base]; while (v /= base);
  while (n && msg_len < sizeof msg) msg[msg_len++] = b[--n];
}

void err_x(uint64_t v) { err_s("0x"); digits(v, 16); }
void err_d(uint64_t v) { digits(v, 10); }

void err_info(int kind, uint64_t v) {
  has |= kind;
  if (kind == HAS_PC) e_pc = v;
  else if (kind == HAS_INSN) e_insn = (uint32_t)v;
  else if (kind == HAS_CSR) e_csr = (uint32_t)v;
  else e_addr = v;
}

EXPORT("err_msg") uint32_t err_msg(void) { return (uint32_t)(uintptr_t)msg; }
EXPORT("err_len") uint32_t err_len(void) { return msg_len; }
EXPORT("err_has") uint32_t err_has(void) { return has; }
EXPORT("err_pc") double err_pc(void) { return (double)(int64_t)e_pc; }
EXPORT("err_insn") uint32_t err_insn(void) { return e_insn; }
EXPORT("err_csr") uint32_t err_csr(void) { return e_csr; }
EXPORT("err_addr") double err_addr(void) { return (double)e_addr; }

// ---- machine -------------------------------------------------------

// Power-on state (RAM is loaded by JS first); also the sifive_test reset.
EXPORT("restart") void restart(double entry) {
  powered = true;
  resetting = false;
  devices_reset();
  cpu_reset((uint64_t)entry);
}

void power_off(uint32_t code) {
  powered = false;
  stop = brk = true;
  power_off_cb(code);
}

// Runs up to n instructions in chunks; returns how many ran, or -1 for an
// EmuUnsupported. Stops early on power-off or a reset request (JS reloads
// RAM and calls restart).
EXPORT("run") int32_t run(int32_t n) {
  int32_t done = 0;
  while (powered && !resetting && done < n) {
    uint64_t before = cnt;
    stop = false;
    int r = cpu_run(n - done < CHUNK ? (uint32_t)(n - done) : CHUNK);
    done += (int32_t)(cnt - before);
    if (r == UNSUP) {
      if (!(has & HAS_PC)) { // raised by a device: add where it happened
        err_s(" (pc=");
        err_x(pc);
        err_s(")");
        err_info(HAS_PC, pc);
      }
      return -1;
    }
    if (waiting) break;
  }
  return done;
}

EXPORT("regs") uint32_t regs(void) { return (uint32_t)(uintptr_t)x; }
// signed: high-half addresses are negative
EXPORT("pc") double get_pc(void) { return (double)(int64_t)pc; }
EXPORT("priv") int32_t get_priv(void) { return priv; }
EXPORT("csr") uint64_t peek(uint32_t a) { return csr_peek(a); }
EXPORT("powered") int32_t get_powered(void) { return powered; }
EXPORT("resetting") int32_t get_resetting(void) { return resetting; }
EXPORT("waiting") int32_t get_waiting(void) { return waiting; }
EXPORT("next_timer") double get_next_timer(void) {
  uint64_t t = next_timer();
  return t == ~0ull ? -1 : (double)t;
}
