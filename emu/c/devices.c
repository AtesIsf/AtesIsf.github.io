// The QEMU virt devices RIO talks to, and the regions we do not model.
// Device registers take and return plain 32-bit values.
#include "emu.h"

// ---- NS16550A UART at 0x10000000 ------------------------------------

// shortcut: input beyond 64 KiB not yet read is dropped (a huge paste);
// grow RX_SIZE if that ever matters.
#define RX_SIZE 65536
static uint8_t rx[RX_SIZE];
static uint32_t rx_head, rx_len;
static uint32_t ier, lcr, mcr, scr, dll, dlm;
static uint32_t fcr; // bit 0: 16-byte FIFOs, else a single holding byte

static void rx_push(uint32_t b) {
  if (rx_len < RX_SIZE) rx[(rx_head + rx_len++) % RX_SIZE] = (uint8_t)b;
}

static uint32_t rx_pop(void) {
  if (!rx_len) return 0;
  uint32_t b = rx[rx_head];
  rx_head = (rx_head + 1) % RX_SIZE;
  rx_len--;
  return b;
}

EXPORT("uart_in") void uart_in(uint32_t b) { rx_push(b & 255); }

static void loop(uint32_t b) { // loopback: TX goes straight to RX
  if (fcr & 1 ? rx_len < 16 : true) { // bounded like the chip
    if (!(fcr & 1)) rx_len = 0;
    rx_push(b);
  }
}

static bool uart_irq(void) { // level-triggered: data ready and enabled
  return ier & 1 && rx_len;
}

static uint32_t uart_read(uint32_t off) {
  bool dlab = lcr & 0x80;
  switch (off) {
    case 0: return dlab ? dll : rx_pop();
    case 1: return dlab ? dlm : ier;
    case 2: return (fcr & 1 ? 0xc0 : 0) | (uart_irq() ? 4 : 1); // IIR
    case 3: return lcr;
    case 4: return mcr;
    case 5: return 0x60 | (rx_len ? 1 : 0); // THR always empty
    case 6: return 0xb0; // MSR: CTS, DSR, DCD
    default: return scr;
  }
}

static int uart_write(uint32_t off, uint32_t v) {
  bool dlab = lcr & 0x80;
  switch (off) {
    case 0:
      if (dlab) dll = v & 255;
      else if (mcr & 16) loop(v & 255); // loopback mode
      else uart_tx(v & 255);
      break;
    case 1:
      if (dlab) {
        dlm = v & 255;
      } else if (v & 2) {
        err_begin();
        err_s("UART THRE interrupt not modelled");
        err_info(HAS_ADDR, 0x10000001);
        return UNSUP;
      } else {
        ier = v & 15;
      }
      break;
    case 2: // FCR: toggling FIFO enable, or RFR, flushes the RX FIFO
      if ((v ^ fcr) & 1 || v & 2) rx_len = 0;
      fcr = v & 1;
      break;
    case 3: lcr = v & 255; break;
    case 4: mcr = v & 31; break;
    case 7: scr = v & 255; break;
  }
  return OK;
}

// ---- PLIC, hart 0 only: context 0 = M-mode, 1 = S-mode, 31 sources ----

static uint32_t prio[32], enable[2], thresh[2], claimed;

static uint32_t pending(void) {
  return (uart_irq() ? 1u << 10 : 0) & ~claimed;
}

static uint32_t best(int ctx) {
  uint32_t p = pending() & enable[ctx], id = 0;
  for (uint32_t n = 1; n < 32; n++) {
    if (p >> n & 1 && prio[n] > thresh[ctx] && (!id || prio[n] > prio[id])) {
      id = n;
    }
  }
  return id;
}

bool plic_seip(void) { return best(1) != 0; }
bool plic_meip(void) { return best(0) != 0; }
EXPORT("plic_seip") int32_t seip(void) { return plic_seip(); }
EXPORT("plic_meip") int32_t meip(void) { return plic_meip(); }

enum { PRIO, PENDING, ENABLE, THRESH, CLAIM, NOREG };

// kind of register at off, and its index or context in *n
static int decode(uint32_t off, uint32_t *n) {
  if (off < 0x80) { *n = off >> 2; return PRIO; }
  if (off == 0x1000) return PENDING;
  if (off >= 0x2000 && off < 0x2100 && !(off & 0x7f)) {
    *n = off >> 7 & 1;
    return ENABLE;
  }
  if (off >= 0x200000 && off <= 0x201004 && !(off & 0xff8)) {
    *n = off >> 12 & 1;
    return off & 4 ? CLAIM : THRESH;
  }
  return NOREG;
}

static uint32_t plic_read(uint32_t off) {
  uint32_t n = 0, id;
  switch (decode(off, &n)) {
    case PRIO: return prio[n];
    case PENDING: return pending();
    case ENABLE: return enable[n];
    case THRESH: return thresh[n];
    case CLAIM:
      if ((id = best((int)n))) claimed |= 1u << id;
      return id;
    default: return 0;
  }
}

static void plic_write(uint32_t off, uint32_t v) {
  uint32_t n = 0;
  switch (decode(off, &n)) {
    case PRIO: prio[n] = v & 7; break;
    case ENABLE: enable[n] = v & ~1u; break;
    case THRESH: thresh[n] = v & 7; break;
    case CLAIM: claimed &= ~(1u << (v & 31)); break; // complete
    default: break;
  }
}

// ---- sifive_test finisher at 0x100000 -------------------------------

static void finisher_write(uint32_t v) {
  uint32_t code = v & 0xffff;
  if (code == 0x5555) {
    power_off(0);
  } else if (code == 0x3333) {
    power_off(v >> 16);
  } else if (code == 0x7777) {
    resetting = true;
    stop = brk = true;
  }
}

// virtio-mmio slots with no device: only the identification registers
// answer, like QEMU ("virt", version 1, vendor "QEMU").
static uint32_t absent_read(uint32_t off) {
  return off == 0 ? 0x74726976 : off == 4 ? 1 : off == 12 ? 0x554d4551 : 0;
}

// ---- the bus --------------------------------------------------------

enum { FINISHER, PLIC, UART, ABSENT };
static const struct { uint32_t base, len, dev; } devices[] = {
  { 0x100000, 0x1000, FINISHER }, { 0x0c000000, 0x600000, PLIC },
  { 0x10000000, 0x100, UART }, { 0x10001000, 0x8000, ABSENT },
};

// QEMU virt regions we do not model: touching them is UNSUP.
static const struct { const char *name; uint32_t base, len; } unbuilt[] = {
  { "debug", 0x0, 0x100 }, { "mrom", 0x1000, 0xf000 },
  { "rtc", 0x101000, 0x1000 }, { "clint", 0x2000000, 0x10000 },
  { "aclint-sswi", 0x2f00000, 0x4000 }, { "pcie-pio", 0x3000000, 0x10000 },
  { "platform-bus", 0x4000000, 0x2000000 },
  { "fw-cfg", 0x10100000, 0x18 }, { "flash", 0x20000000, 0x4000000 },
  { "pcie-ecam", 0x30000000, 0x10000000 },
  { "pcie-mmio", 0x40000000, 0x40000000 },
};

// UNSUP if pa lies in a region we do not model, else NONE
static int nothing(uint64_t pa, const char *what) {
  for (unsigned k = 0; k < sizeof unbuilt / sizeof *unbuilt; k++) {
    if (pa >= unbuilt[k].base && pa < (uint64_t)unbuilt[k].base +
        unbuilt[k].len) {
      err_begin();
      err_s(what);
      err_s(" unmodelled ");
      err_s(unbuilt[k].name);
      err_s(" at ");
      err_x(pa);
      err_info(HAS_ADDR, pa);
      return UNSUP;
    }
  }
  return NONE;
}

int bus_check(uint64_t pa) {
  return nothing(pa, "fetch from") == UNSUP ? UNSUP : OK;
}

// index of the device that holds [pa, pa + size), or -1
static int find(uint64_t pa, int size) {
  for (int k = 0; k < (int)(sizeof devices / sizeof *devices); k++) {
    if (pa >= devices[k].base &&
        pa + size <= (uint64_t)devices[k].base + devices[k].len) return k;
  }
  return -1;
}

int mmio_read(uint64_t pa, int size, uint32_t *v) {
  int k = find(pa, size);
  if (k < 0) return nothing(pa, "read of");
  uint32_t off = (uint32_t)(pa - devices[k].base);
  switch (devices[k].dev) {
    case FINISHER: *v = 0; break;
    case PLIC: *v = plic_read(off); break;
    case UART: *v = uart_read(off); break;
    default: *v = absent_read(off);
  }
  return OK;
}

int mmio_write(uint64_t pa, int size, uint32_t v) {
  int k = find(pa, size);
  if (k < 0) return nothing(pa, "write to");
  uint32_t off = (uint32_t)(pa - devices[k].base);
  switch (devices[k].dev) {
    case FINISHER: finisher_write(v); break;
    case PLIC: plic_write(off, v); break;
    case UART: return uart_write(off, v);
    default: break;
  }
  return OK;
}

// what Machine.restart resets (QEMU keeps the rest across a reset)
void devices_reset(void) {
  rx_len = 0;
  ier = lcr = mcr = fcr = 0;
  claimed = 0;
}
