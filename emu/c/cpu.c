// RV64IMAC + Zicsr hart with M/S/U modes, Sv39 and Sstc, no FP.
//
// TRAP vs UNSUP (the one place this split is defined):
//  - Architectural traps: anything the RISC-V spec makes an exception on
//    every implementation. Reserved/invalid encodings of the instructions
//    we implement, privilege violations, read-only CSR writes, bad
//    addresses (access faults), page faults, misaligned AMOs. These
//    raise the exception exactly as hardware does.
//  - UNSUP (EmuUnsupported in JS): things QEMU's virt machine really
//    provides but this emulator chose not to build: F/D and other
//    extension opcodes, CSRs we do not model, MMIO devices we do not
//    model. They stop the machine with a message naming the pc and the
//    instruction / CSR / address, so a RIO update that needs new hardware
//    fails loudly instead of misbehaving.
// Not modelled (and not enforced): PMP (pmpcfg0/pmpaddr0 are stored only),
// the CLINT, hardware performance counters (read as zero), debug triggers
// (present but always "no trigger", so breakpoints never fire).
#include "emu.h"

// mstatus bits (low 32; UXL/SXL are hardwired to 2 = 64-bit). FS is plain
// storage (no FP unit), SD reads as FS == 3.
#define SIE 2u
#define MIE 8u
#define SPIE 0x20u
#define MPIE 0x80u
#define SPP 0x100u
#define MPP 0x1800u
#define MPRV 0x20000u
#define SUM 0x40000u
#define MXR 0x80000u
#define TVM 0x100000u
#define TW 0x200000u
#define TSR 0x400000u
#define FS 0x6000u
#define MS_WRITE (SIE | MIE | SPIE | MPIE | SPP | MPP | MPRV | SUM | MXR | \
  TVM | TW | TSR | FS)
#define SS_MASK (SIE | SPIE | SPP | SUM | MXR | FS)
#define MISA ((2ull << 62) | 0x141105) // A C I M S U
// QEMU's menvcfg: FIOM, CBIE, CBCFE, CBZE, CDE, ADUE, STCE; ADUE resets to 1
#define MENV_MASK 0xb0000000000000f1ull
#define ADUE (1ull << 61)
#define STCE (1ull << 63)
#define S_INTS 0x222u // SSIP | STIP | SEIP
#define NO_RESV 1ull // never a valid (aligned) reservation address
#define NO_PAGE 1ull // never a page base: an empty page-cache entry

uint64_t x[32], pc, cnt, menvcfg;
uint32_t ms;
int priv;
bool brk, stop, waiting;

static uint32_t mie, mideleg, medeleg, mip_sw, mcounteren, scounteren;
static uint64_t mtvec, stvec, mepc, sepc, mcause, scause, mtval, stval;
static uint64_t mscratch, sscratch, mcountinhibit, stimecmp, satp;
static uint64_t pmpcfg0, pmpaddr0, resv, exc_cause, exc_tval;
static int64_t ntrap, cy_off, in_off;
static uint32_t raw; // the instruction being executed, as fetched

// The last RAM page per access type: guest page base -> host pointer.
// Dropped whenever privilege, mstatus, satp or the TLB may have changed.
static uint64_t cva[3];
static uint8_t *chost[3];

void cache_flush(void) { cva[0] = cva[1] = cva[2] = NO_PAGE; }

int raise(uint64_t cause, uint64_t tval) {
  exc_cause = cause;
  exc_tval = tval;
  return TRAP;
}

static int ill(void) { return raise(2, raw); }

static int unsup_insn(uint32_t i) {
  err_begin();
  err_s("unsupported instruction ");
  err_x(i);
  err_s(" at pc=");
  err_x(pc);
  err_info(HAS_PC, pc);
  err_info(HAS_INSN, i);
  return UNSUP;
}

static int unsup_csr(uint32_t a) {
  err_begin();
  err_s("unsupported CSR ");
  err_x(a);
  err_s(" at pc=");
  err_x(pc);
  err_info(HAS_PC, pc);
  err_info(HAS_CSR, a);
  return UNSUP;
}

void cpu_reset(uint64_t entry) {
  for (int i = 0; i < 32; i++) x[i] = 0;
  pc = entry;
  priv = 3;
  ms = mie = mideleg = medeleg = mip_sw = mcounteren = scounteren = 0;
  mtvec = stvec = mepc = sepc = mcause = scause = mtval = stval = 0;
  mscratch = sscratch = mcountinhibit = satp = pmpcfg0 = pmpaddr0 = 0;
  menvcfg = ADUE;
  stimecmp = ~0ull;
  cnt = 0;
  ntrap = cy_off = in_off = 0;
  resv = NO_RESV;
  brk = stop = waiting = false;
  raw = 0;
  mmu_on = false;
  mmu_root = 0;
  mmu_flush();
}

// ---- memory ---------------------------------------------------------

static uint64_t get(const uint8_t *h, int size) {
  switch (size) {
    case 1: return *h;
    case 2: { uint16_t v; __builtin_memcpy(&v, h, 2); return v; }
    case 4: { uint32_t v; __builtin_memcpy(&v, h, 4); return v; }
    default: { uint64_t v; __builtin_memcpy(&v, h, 8); return v; }
  }
}

static void put(uint8_t *h, int size, uint64_t v) {
  switch (size) {
    case 1: *h = (uint8_t)v; break;
    case 2: { uint16_t t = (uint16_t)v; __builtin_memcpy(h, &t, 2); break; }
    case 4: { uint32_t t = (uint32_t)v; __builtin_memcpy(h, &t, 4); break; }
    default: __builtin_memcpy(h, &v, 8);
  }
}

// Translates va for an access of type t. Sets *h to the host byte if it
// is RAM (and caches the page), else *h = 0 and *pa = physical address.
static int xlate(uint64_t va, int t, uint8_t **h, uint64_t *pa) {
  static const uint8_t access_fault[3] = { 1, 5, 7 };
  int p = priv;
  uint64_t a;
  if (t && ms & MPRV) p = (ms >> 11) & 3;
  if (p == 3 || !mmu_on) {
    if (va >> 56) return raise(access_fault[t], va);
    a = va;
  } else {
    TRY(mmu_translate(va, t, p, &a));
  }
  uint64_t o = (a & ~4095ull) - RAM_BASE;
  if (o >= ram_size) {
    *h = 0;
    *pa = a;
    return OK;
  }
  cva[t] = va & ~4095ull;
  chost[t] = ram + o;
  *h = ram + o + (va & 4095);
  return OK;
}

static uint64_t extend(uint64_t v, int size, bool sgn) {
  if (size == 8) return v;
  int sh = 64 - 8 * size;
  return sgn ? (uint64_t)((int64_t)(v << sh) >> sh) : v << sh >> sh;
}

static int load(uint64_t va, int size, bool sgn, uint64_t *out) {
  uint8_t *h;
  uint64_t pa, v = 0;
  if (size > 1 && (va & 4095) + size > 4096) { // crosses a page
    // page 0 first, then page 1 (a fault reports its base)
    TRY(xlate(va, 1, &h, &pa));
    TRY(xlate(va + 4096 - (va & 4095), 1, &h, &pa));
    for (int k = size - 1; k >= 0; k--) {
      uint64_t b;
      TRY(load(va + k, 1, false, &b));
      v = v << 8 | b;
    }
  } else {
    if (cva[1] == (va & ~4095ull)) h = chost[1] + (va & 4095);
    else TRY(xlate(va, 1, &h, &pa));
    if (h) {
      v = get(h, size);
    } else {
      uint32_t w;
      int r = mmio_read(pa, size, &w);
      if (r == NONE) return raise(5, va);
      TRY(r);
      v = w;
    }
  }
  *out = extend(v, size, sgn);
  return OK;
}

static int store(uint64_t va, int size, uint64_t v) {
  uint8_t *h;
  uint64_t pa;
  if (size > 1 && (va & 4095) + size > 4096) {
    TRY(xlate(va, 2, &h, &pa)); // page 0 first, then page 1
    TRY(xlate(va + 4096 - (va & 4095), 2, &h, &pa));
    for (int k = 0; k < size; k++) TRY(store(va + k, 1, v >> 8 * k));
    return OK;
  }
  if (cva[2] == (va & ~4095ull)) h = chost[2] + (va & 4095);
  else TRY(xlate(va, 2, &h, &pa));
  if (h) {
    put(h, size, v);
    return OK;
  }
  uint32_t w = size < 4 ? (uint32_t)extend(v, size, false) : (uint32_t)v;
  int r = mmio_write(pa, size, w);
  if (r == NONE) return raise(7, va);
  return r;
}

// A fetch that is not from RAM: from a device, or from nothing.
static int no_fetch(uint64_t va, uint64_t pa) {
  TRY(bus_check(pa));
  return raise(1, va);
}

static int fetch16(uint64_t va, uint32_t *out) {
  uint8_t *h;
  uint64_t pa;
  TRY(xlate(va, 0, &h, &pa));
  if (!h) return no_fetch(va, pa);
  *out = (uint32_t)get(h, 2);
  return OK;
}

// ---- traps and interrupts ------------------------------------------

static uint64_t time_now(void) {
  return (uint64_t)clock_ticks((double)cnt);
}

static void trap(uint64_t cause, uint64_t tval, bool interrupt) {
  uint32_t bit = 1u << cause;
  bool to_s = priv <= 1 && (interrupt ? mideleg : medeleg) & bit;
  uint64_t c = cause | (interrupt ? 1ull << 63 : 0);
  uint64_t vec;
  resv = NO_RESV;
  if (to_s) {
    sepc = pc; scause = c; stval = tval;
    ms = (ms & ~(SPIE | SIE | SPP)) | (ms & SIE ? SPIE : 0) |
      (priv ? SPP : 0);
    priv = 1;
    vec = stvec;
  } else {
    mepc = pc; mcause = c; mtval = tval;
    ms = (ms & ~(MPIE | MIE | MPP)) | (ms & MIE ? MPIE : 0) |
      ((uint32_t)priv << 11);
    priv = 3;
    vec = mtvec;
  }
  pc = vec & ~3ull;
  if (interrupt && (vec & 3) == 1) pc += 4 * cause;
  brk = true;
  waiting = false;
}

// Next Sstc timer tick that can wake the hart, or ~0 if disabled.
uint64_t next_timer(void) {
  return (menvcfg & STCE) && (mie & 32u) ? stimecmp : ~0ull;
}

static uint32_t mip(void) {
  uint32_t m = mip_sw;
  if (menvcfg & STCE) {
    m &= ~32u;
    if (time_now() >= stimecmp) m |= 32;
  }
  return m | (plic_seip() ? 512 : 0) | (plic_meip() ? 2048 : 0);
}

static void check_interrupts(void) {
  // traps to M come before traps to S; within a level MEI > MSI > MTI >
  // SEI > SSI > STI
  static const uint8_t order[6] = { 11, 3, 7, 9, 1, 5 };
  uint32_t pend = mip() & mie;
  if (!pend) return;
  bool m_en = priv < 3 || ms & MIE;
  bool s_en = priv < 1 || (priv == 1 && ms & SIE);
  uint32_t set[2] = { m_en ? pend & ~mideleg : 0, s_en ? pend & mideleg : 0 };
  for (int k = 0; k < 2; k++) {
    for (int j = 0; j < 6; j++) {
      if (set[k] & 1u << order[j]) {
        trap(order[j], 0, true);
        return;
      }
    }
  }
}

// mstatus/sstatus read: masked bits, UXL (and SXL), SD
static uint64_t ms_view(uint32_t mask, uint64_t xl) {
  uint32_t m = ms & mask;
  return m | xl | ((m & FS) == FS ? 1ull << 63 : 0);
}

// ---- CSRs -----------------------------------------------------------

static bool hpm(uint32_t a) {
  return (a >= 0xb03 && a <= 0xb1f) || (a >= 0xc03 && a <= 0xc1f) ||
    (a >= 0x323 && a <= 0x33f);
}

// Sdtrig with no usable triggers: tselect/tdata1-3 read 0, ignore writes
static bool trigger(uint32_t a) { return a >= 0x7a0 && a <= 0x7a3; }

static int64_t instret(void) { // retired before the current instruction
  return (int64_t)cnt - 1 - ntrap;
}

// counter enable for privilege below M (and below S)
static bool counter_ok(uint32_t bit) {
  return !(priv < 3 && !(mcounteren >> bit & 1)) &&
    !(priv < 1 && !(scounteren >> bit & 1));
}

static int csr_read(uint32_t a, uint64_t *v) {
  switch (a) {
    case 0x100: *v = ms_view(SS_MASK, 0x200000000ull); return OK;
    case 0x104: *v = mie & mideleg & S_INTS; return OK;
    case 0x105: *v = stvec; return OK;
    case 0x106: *v = scounteren; return OK;
    case 0x10a: *v = 0; return OK; // senvcfg
    case 0x140: *v = sscratch; return OK;
    case 0x141: *v = sepc; return OK;
    case 0x142: *v = scause; return OK;
    case 0x143: *v = stval; return OK;
    case 0x144: *v = mip() & mideleg & S_INTS; return OK;
    case 0x14d:
      if (priv < 3 && (!(menvcfg & STCE) || !(mcounteren & 2))) return ill();
      *v = stimecmp;
      return OK;
    case 0x180:
      if (priv == 1 && ms & TVM) return ill();
      *v = satp;
      return OK;
    case 0x300: *v = ms_view(MS_WRITE, 0xa00000000ull); return OK;
    case 0x301: *v = MISA; return OK;
    case 0x302: *v = medeleg; return OK;
    case 0x303: *v = mideleg; return OK;
    case 0x304: *v = mie; return OK;
    case 0x305: *v = mtvec; return OK;
    case 0x306: *v = mcounteren; return OK;
    case 0x30a: *v = menvcfg; return OK;
    case 0x320: *v = mcountinhibit; return OK;
    case 0x340: *v = mscratch; return OK;
    case 0x341: *v = mepc; return OK;
    case 0x342: *v = mcause; return OK;
    case 0x343: *v = mtval; return OK;
    case 0x344: *v = mip(); return OK;
    case 0x3a0: *v = pmpcfg0; return OK;
    case 0x3b0: *v = pmpaddr0; return OK;
    case 0xb00: *v = cnt - 1 + cy_off; return OK;
    case 0xb02: *v = instret() + in_off; return OK;
    case 0xc00: case 0xc01: case 0xc02:
      if (!counter_ok(a & 3)) return ill();
      if (a == 0xc01) *v = time_now();
      else *v = a == 0xc00 ? cnt - 1 + cy_off : instret() + in_off;
      return OK;
    case 0xf11: case 0xf12: case 0xf13: case 0xf14: case 0xf15:
      *v = 0;
      return OK;
    // no Smrnmi, RV32 mstatush, or the optional Sdtrig tcontrol
    case 0x744: case 0x310: case 0x7a5:
      return ill();
  }
  if (hpm(a)) {
    if (a >= 0xc03 && !counter_ok(a & 31)) return ill();
    *v = 0;
    return OK;
  }
  if (trigger(a)) {
    *v = 0;
    return OK;
  }
  return unsup_csr(a);
}

uint64_t csr_peek(uint32_t a) {
  uint64_t v = 0;
  csr_read(a, &v);
  return v;
}

static void set_ms(uint32_t lo, uint32_t mask) {
  if (mask & MPP && (lo & MPP) == 0x1000) mask &= ~MPP; // WARL
  ms = (ms & ~mask) | (lo & mask);
}

static int set_satp(uint64_t v) {
  uint64_t mode = v >> 60;
  if (mode == 9 || mode == 10) { // QEMU accepts Sv48/Sv57
    err_begin();
    err_s("satp mode ");
    err_d(mode);
    err_s(" (Sv");
    err_d(39 + 9 * (mode - 8));
    err_s(") at pc=");
    err_x(pc);
    err_info(HAS_PC, pc);
    err_info(HAS_CSR, 0x180);
    return UNSUP;
  }
  if (mode != 0 && mode != 8) return OK; // other modes: write ignored
  satp = v;
  mmu_on = mode == 8;
  mmu_root = (v & 0xfffffffffffull) << 12;
  mmu_flush();
  return OK;
}

static int64_t sx53(uint64_t v) { return (int64_t)(v << 11) >> 11; }

static int csr_write(uint32_t a, uint64_t v) {
  uint32_t lo = (uint32_t)v;
  switch (a) {
    case 0x100: set_ms(lo, SS_MASK); break;
    case 0x300: set_ms(lo, MS_WRITE); break;
    case 0x104: {
      uint32_t m = mideleg & S_INTS;
      mie = (mie & ~m) | (lo & m);
      break;
    }
    case 0x304: mie = lo & 0xaaa; break;
    case 0x105: if ((v & 3) < 2) stvec = v; break;
    case 0x305: if ((v & 3) < 2) mtvec = v; break;
    case 0x106: scounteren = lo; break;
    case 0x140: sscratch = v; break;
    case 0x141: sepc = v & ~1ull; break;
    case 0x142: scause = v; break;
    case 0x143: stval = v; break;
    case 0x144: {
      uint32_t m = mideleg & 2; // only SSIP is writable
      mip_sw = (mip_sw & ~m) | (lo & m);
      break;
    }
    case 0x14d: stimecmp = v; break;
    case 0x180: TRY(set_satp(v)); break;
    case 0x302: medeleg = lo & 0xb7ff; break;
    case 0x303: mideleg = lo & S_INTS; break;
    case 0x306: mcounteren = lo; break;
    case 0x30a: menvcfg = v & MENV_MASK; break;
    case 0x320: mcountinhibit = v; break;
    case 0x340: mscratch = v; break;
    case 0x341: mepc = v & ~1ull; break;
    case 0x342: mcause = v; break;
    case 0x343: mtval = v; break;
    case 0x344: mip_sw = (mip_sw & ~0x222u) | (lo & 0x222); break;
    case 0x3a0: pmpcfg0 = v; break;
    case 0x3b0: pmpaddr0 = v; break;
    case 0xb00: cy_off = sx53(v) - (int64_t)cnt; break;
    case 0xb02: in_off = sx53(v) - instret() - 1; break; // not counted
    default: break; // senvcfg, misa, hpm counters, triggers: fixed
  }
  brk = true; // enables or pending bits may have changed
  return OK;
}

static int csr_op(uint32_t a, uint32_t f3, uint64_t src, uint32_t rs1,
    uint32_t rd) {
  uint32_t op = f3 & 3;
  bool write = op == 1 || rs1 != 0;
  if ((int)(a >> 8 & 3) > priv || (write && a >> 10 == 3)) return ill();
  uint64_t old;
  TRY(csr_read(a, &old));
  // read-modify-write sees only the software-writable mip bits
  uint64_t base = a == 0x344 ? mip_sw : old;
  if (write) {
    TRY(csr_write(a, op == 1 ? src : op == 2 ? base | src : base & ~src));
  }
  x[rd] = old;
  return OK;
}

// ---- execution ------------------------------------------------------

// High 64 bits of the unsigned 128-bit product. There is no compiler-rt
// for wasm32 here: the empty asm keeps LLVM from turning this back into a
// 128-bit multiply, which would call the missing __multi3.
static uint64_t mulhu(uint64_t a, uint64_t b) {
  uint64_t al = (uint32_t)a, ah = a >> 32, bl = (uint32_t)b, bh = b >> 32;
  __asm__("" : "+r"(al));
  uint64_t ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
  uint64_t mid = (ll >> 32) + (uint32_t)lh + (uint32_t)hl;
  return hh + (lh >> 32) + (hl >> 32) + (mid >> 32);
}

static uint64_t sext32(uint32_t v) { return (uint64_t)(int64_t)(int32_t)v; }

static int op_m(uint32_t f3, uint64_t a, uint64_t b, uint64_t *v) {
  int64_t sa = (int64_t)a, sb = (int64_t)b;
  switch (f3) {
    case 0: *v = a * b; break;
    case 1: *v = mulhu(a, b) - (sa < 0 ? b : 0) - (sb < 0 ? a : 0); break;
    case 2: *v = mulhu(a, b) - (sa < 0 ? b : 0); break;
    case 3: *v = mulhu(a, b); break;
    case 4: // MIN / -1 wraps
      *v = !b ? ~0ull : sb == -1 ? -a : (uint64_t)(sa / sb);
      break;
    case 5: *v = !b ? ~0ull : a / b; break;
    case 6: *v = !b ? a : sb == -1 ? 0 : (uint64_t)(sa % sb); break;
    default: *v = !b ? a : a % b;
  }
  return OK;
}

static int op(uint32_t i, uint32_t rd, uint64_t a, uint64_t b, uint32_t f3) {
  uint32_t f7 = i >> 25;
  if (f7 == 1) return op_m(f3, a, b, &x[rd]);
  if (f7 != 0 && !(f7 == 32 && (f3 == 0 || f3 == 5))) {
    return unsup_insn(i); // Zba/Zbb/Zbc/Zbs/Zicond
  }
  uint32_t n = b & 63;
  switch (f3) {
    case 0: x[rd] = f7 ? a - b : a + b; break;
    case 1: x[rd] = a << n; break;
    case 2: x[rd] = (int64_t)a < (int64_t)b; break;
    case 3: x[rd] = a < b; break;
    case 4: x[rd] = a ^ b; break;
    case 5: x[rd] = f7 ? (uint64_t)((int64_t)a >> n) : a >> n; break;
    case 6: x[rd] = a | b; break;
    default: x[rd] = a & b;
  }
  return OK;
}

static int op_imm(uint32_t i, uint32_t rd, uint64_t a, uint32_t f3) {
  uint64_t imm = (uint64_t)(int64_t)((int32_t)i >> 20);
  uint32_t top = i >> 26, n = (i >> 20) & 63;
  switch (f3) {
    case 0: x[rd] = a + imm; break;
    case 1:
      if (top) return unsup_insn(i); // Zbb/Zbs/Zbkb forms
      x[rd] = a << n;
      break;
    case 2: x[rd] = (int64_t)a < (int64_t)imm; break;
    case 3: x[rd] = a < imm; break;
    case 4: x[rd] = a ^ imm; break;
    case 5:
      if (top != 0 && top != 16) return unsup_insn(i);
      x[rd] = top ? (uint64_t)((int64_t)a >> n) : a >> n;
      break;
    case 6: x[rd] = a | imm; break;
    default: x[rd] = a & imm;
  }
  return OK;
}

static int op_imm32(uint32_t i, uint32_t rd, uint32_t a, uint32_t f3) {
  uint32_t sh = (i >> 20) & 31, top = i >> 25, v;
  switch (f3) {
    case 0: v = a + (uint32_t)((int32_t)i >> 20); break;
    case 1:
      if (top == 1) return ill(); // shamt[5] is reserved
      if (top) return unsup_insn(i); // Zba/Zbb forms
      v = a << sh;
      break;
    case 5:
      if (top == 1 || top == 33) return ill();
      if (top == 0) v = a >> sh;
      else if (top == 32) v = (uint32_t)((int32_t)a >> sh);
      else return unsup_insn(i);
      break;
    default: return ill();
  }
  x[rd] = sext32(v);
  return OK;
}

static int op32(uint32_t i, uint32_t rd, uint32_t a, uint32_t b,
    uint32_t f3) {
  uint32_t f7 = i >> 25, v;
  int32_t sa = (int32_t)a, sb = (int32_t)b;
  if (f7 == 1) {
    switch (f3) {
      case 0: v = a * b; break;
      case 4: v = !b ? ~0u : sb == -1 ? -a : (uint32_t)(sa / sb); break;
      case 5: v = !b ? ~0u : a / b; break;
      case 6: v = !b ? a : sb == -1 ? 0 : (uint32_t)(sa % sb); break;
      case 7: v = !b ? a : a % b; break;
      default: return ill();
    }
  } else if (f7 == 0 || f7 == 32) {
    switch (f3) {
      case 0: v = f7 ? a - b : a + b; break;
      case 1:
        if (f7) return ill();
        v = a << (b & 31);
        break;
      case 5: v = f7 ? (uint32_t)(sa >> (b & 31)) : a >> (b & 31); break;
      default: return ill();
    }
  } else {
    return unsup_insn(i); // Zba forms
  }
  x[rd] = sext32(v);
  return OK;
}

static int amo(uint32_t i, uint32_t rd, uint32_t rs1, uint32_t rs2,
    uint32_t f3) {
  if (f3 != 2 && f3 != 3) return unsup_insn(i); // Zabha
  int size = 1 << f3;
  uint32_t f5 = i >> 27;
  uint64_t va = x[rs1], old;
  if (f5 == 2 || f5 == 3) { // lr / sc
    if (va & (size - 1)) return raise(f5 == 2 ? 4 : 6, va);
    if (f5 == 2) {
      if (rs2) return ill();
      TRY(load(va, size, true, &old));
      x[rd] = old;
      resv = va;
    } else {
      bool ok = resv == va;
      resv = NO_RESV;
      if (ok) TRY(store(va, size, x[rs2]));
      x[rd] = !ok;
    }
    return OK;
  }
  if (f5 != 1 && (f5 & 3 || f5 > 28)) return unsup_insn(i); // Zacas...
  if (va & (size - 1)) return raise(6, va);
  uint8_t *h;
  uint64_t pa;
  TRY(xlate(va, 2, &h, &pa));
  if (!h) return raise(7, va); // AMOs only touch RAM
  TRY(load(va, size, true, &old));
  uint64_t b = extend(x[rs2], size, true), v;
  uint64_t ub = extend(b, size, false), uo = extend(old, size, false);
  switch (f5) {
    case 0: v = old + b; break;
    case 1: v = b; break;
    case 4: v = old ^ b; break;
    case 8: v = old | b; break;
    case 12: v = old & b; break;
    case 16: v = (int64_t)old < (int64_t)b ? old : b; break;
    case 20: v = (int64_t)old > (int64_t)b ? old : b; break;
    case 24: v = uo < ub ? old : b; break;
    default: v = uo > ub ? old : b;
  }
  TRY(store(va, size, v));
  x[rd] = old;
  return OK;
}

static uint64_t xret(uint64_t epc) {
  resv = NO_RESV;
  brk = true;
  return epc;
}

static int sys(uint32_t i, uint32_t rd, uint32_t rs1, uint32_t f3,
    uint64_t *npc) {
  static const uint8_t ecall[4] = { 8, 9, 0, 11 };
  uint32_t m = ms;
  if (f3 == 4) return ill();
  if (f3) { // Zicsr
    return csr_op(i >> 20, f3, f3 & 4 ? rs1 : x[rs1], rs1, rd);
  }
  uint32_t f12 = i >> 20;
  if (rd || (rs1 && i >> 25 != 9)) return ill();
  if (f12 == 0) return raise(ecall[priv], 0);
  if (f12 == 1) return raise(3, pc);
  if (f12 == 0x302 && priv == 3) { // mret
    uint32_t mpp = (m >> 11) & 3;
    ms = (m & ~(MIE | MPIE | MPP | (mpp < 3 ? MPRV : 0))) |
      (m & MPIE ? MIE : 0) | MPIE;
    priv = (int)mpp;
    *npc = xret(mepc);
    return OK;
  }
  if (f12 == 0x102 && priv >= 1 && !(priv == 1 && m & TSR)) { // sret
    ms = (m & ~(SIE | SPIE | SPP | MPRV)) | (m & SPIE ? SIE : 0) | SPIE;
    priv = m & SPP ? 1 : 0;
    *npc = xret(sepc);
    return OK;
  }
  if (f12 == 0x105 && (priv == 3 || (priv == 1 && !(m & TW)))) {
    waiting = true;
    brk = true;
    return OK; // wfi: paused until an enabled interrupt is pending
  }
  if (i >> 25 == 9 && priv >= 1 && !(priv == 1 && m & TVM)) {
    mmu_flush(); // sfence.vma
    return OK;
  }
  return ill();
}

static int exec(uint32_t i, int len) {
  uint32_t rd = (i >> 7) & 31, rs1 = (i >> 15) & 31, rs2 = (i >> 20) & 31;
  uint32_t f3 = (i >> 12) & 7;
  int32_t si = (int32_t)i;
  uint64_t npc = pc + len;
  switch (i & 0x7f) {
    case 0x37: x[rd] = sext32(i & 0xfffff000); break; // lui
    case 0x17: x[rd] = pc + sext32(i & 0xfffff000); break; // auipc
    case 0x6f: { // jal
      int32_t o = (int32_t)(((uint32_t)(si >> 31) << 20) | (i & 0xff000) |
        ((i >> 9) & 0x800) | ((i >> 20) & 0x7fe));
      x[rd] = npc;
      npc = pc + (int64_t)o;
      break;
    }
    case 0x67: { // jalr
      if (f3) return ill();
      uint64_t t = x[rs1] + (int64_t)(si >> 20);
      x[rd] = npc;
      npc = t & ~1ull;
      break;
    }
    case 0x63: { // branch
      uint64_t a = x[rs1], b = x[rs2];
      bool c;
      switch (f3) {
        case 0: c = a == b; break;
        case 1: c = a != b; break;
        case 4: c = (int64_t)a < (int64_t)b; break;
        case 5: c = (int64_t)a >= (int64_t)b; break;
        case 6: c = a < b; break;
        case 7: c = a >= b; break;
        default: return ill();
      }
      if (c) {
        int32_t o = (int32_t)((uint32_t)(si >> 31) << 12) |
          (int32_t)((i << 4) & 0x800) | (int32_t)((i >> 20) & 0x7e0) |
          (int32_t)((i >> 7) & 0x1e);
        npc = pc + (int64_t)o;
      }
      break;
    }
    case 0x03: { // load
      if (f3 == 7) return ill();
      uint64_t v;
      TRY(load(x[rs1] + (int64_t)(si >> 20), 1 << (f3 & 3), f3 < 4, &v));
      x[rd] = v;
      break;
    }
    case 0x23: { // store
      if (f3 > 3) return ill();
      int64_t o = (int64_t)((si >> 25) * 32) + ((i >> 7) & 31);
      TRY(store(x[rs1] + o, 1 << f3, x[rs2]));
      break;
    }
    case 0x13: TRY(op_imm(i, rd, x[rs1], f3)); break;
    case 0x1b: TRY(op_imm32(i, rd, (uint32_t)x[rs1], f3)); break;
    case 0x33: TRY(op(i, rd, x[rs1], x[rs2], f3)); break;
    case 0x3b:
      TRY(op32(i, rd, (uint32_t)x[rs1], (uint32_t)x[rs2], f3));
      break;
    case 0x2f: TRY(amo(i, rd, rs1, rs2, f3)); break;
    case 0x0f: // fence, fence.i: nothing to order, no icode cache
      if (f3 > 1) return f3 == 2 ? unsup_insn(i) : ill(); // Zicbo*
      break;
    case 0x73: TRY(sys(i, rd, rs1, f3, &npc)); break;
    default: return unsup_insn(i); // F/D, vector and custom opcodes
  }
  pc = npc;
  return OK;
}

static int step(void) {
  uint8_t *h;
  uint64_t pa;
  if (cva[0] == (pc & ~4095ull)) {
    h = chost[0] + (pc & 4095);
  } else {
    TRY(xlate(pc, 0, &h, &pa));
    if (!h) return no_fetch(pc, pa);
  }
  uint32_t i = (uint32_t)get(h, 2);
  int len = 2;
  raw = i;
  if ((i & 3) == 3) {
    uint32_t hi;
    len = 4;
    if ((pc & 4095) == 4094) TRY(fetch16(pc + 2, &hi));
    else hi = (uint32_t)get(h + 2, 2);
    raw = i |= hi << 16;
  } else {
    i = expand_c(i);
    if (i == RVC_FP) return unsup_insn(raw);
    if (!i) return ill();
  }
  int r = exec(i, len);
  x[0] = 0;
  return r;
}

// Runs n instructions, taking traps and interrupts on the way. Returns
// OK, or UNSUP with the error set (the instruction did not complete).
int cpu_run(uint32_t n) {
  uint64_t end = cnt + n;
  brk = false;
  if (waiting) {
    if (!(mip() & mie)) return OK;
    waiting = false;
  }
  check_interrupts();
  while (cnt < end) {
    int r = OK;
    while (cnt < end && !brk) {
      cnt++;
      if ((r = step())) break;
    }
    if (r == UNSUP) return UNSUP;
    if (r == TRAP) {
      ntrap++; // the faulting instruction did not retire
      trap(exc_cause, exc_tval, false);
      brk = false;
      cache_flush();
      continue;
    }
    if (!brk || stop) return OK;
    brk = false;
    cache_flush();
    if (waiting) {
      if (!(mip() & mie)) return OK;
      waiting = false;
    }
    check_interrupts();
  }
  return OK;
}
