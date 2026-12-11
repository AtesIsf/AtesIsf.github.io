// Sv39 address translation with a small direct-mapped TLB. The A and D
// bits are set by hardware while menvcfg.ADUE is 1 (its QEMU reset value)
// and fault otherwise.
// shortcut: no ASIDs, the whole TLB is flushed on any satp write or
// sfence.vma; upgrade only if that shows up in profiles.
#include "emu.h"

#define PTE_V 1u
#define PTE_R 2u
#define PTE_W 4u
#define PTE_X 8u
#define PTE_U 16u
#define PTE_A 64u
#define PTE_D 128u
#define TLB_SIZE 256
#define NO_TAG ~0ull // above any vpn

bool mmu_on;
uint64_t mmu_root; // physical address of the root table

static uint64_t tag[TLB_SIZE], page[TLB_SIZE]; // vpn -> physical page base
static uint8_t flags[TLB_SIZE];
static const uint8_t page_fault[3] = { 12, 13, 15 }; // by access type
static const uint8_t access_fault[3] = { 1, 5, 7 };

void mmu_flush(void) {
  for (int i = 0; i < TLB_SIZE; i++) tag[i] = NO_TAG;
  cache_flush();
}

static int check(uint32_t f, int type, int p, uint64_t va) {
  bool ok;
  if (type == 0) ok = f & PTE_X;
  else if (type == 1) ok = f & PTE_R || (ms & 0x80000 && f & PTE_X); // MXR
  else ok = f & PTE_W;
  if (p == 0) ok = ok && f & PTE_U;
  else if (f & PTE_U) ok = ok && type != 0 && ms & 0x40000; // SUM
  return ok ? OK : raise(page_fault[type], va);
}

// Page-table walk: checks permissions, sets A/D, returns flags and base.
static int walk(uint64_t va, int type, int p, uint8_t *fl, uint64_t *base) {
  int64_t top = (int64_t)va >> 38;
  if (top != 0 && top != -1) return raise(page_fault[type], va);
  uint64_t va39 = va & ((1ull << 39) - 1), table = mmu_root;
  for (int lvl = 2;; lvl--) {
    uint64_t idx = (va39 >> (12 + 9 * lvl)) & 511;
    uint64_t o = table + idx * 8 - RAM_BASE;
    if (o + 8 > ram_size) return raise(access_fault[type], va);
    uint32_t lo, hi;
    __builtin_memcpy(&lo, ram + o, 4);
    __builtin_memcpy(&hi, ram + o + 4, 4);
    // reserved bits 54-60, PBMT and N (61-63) are unsupported -> fault
    if (!(lo & PTE_V) || hi >> 22 || (lo & 6) == 4) {
      return raise(page_fault[type], va);
    }
    uint64_t ppn = (uint64_t)(hi & 0x3fffff) << 22 | lo >> 10;
    if (!(lo & (PTE_R | PTE_X))) { // pointer to next level
      // QEMU >= 8.1: D, A and U are reserved in non-leaf PTEs
      if (lvl == 0 || lo & 0xd0) return raise(page_fault[type], va);
      table = ppn << 12;
      continue;
    }
    uint64_t span = 1ull << (9 * lvl); // pages covered by this leaf
    if (ppn & (span - 1)) return raise(page_fault[type], va); // misaligned
    uint32_t need = type == 2 ? PTE_A | PTE_D : PTE_A, f = lo & 0xff;
    // check permissions first so a faulting access leaves A/D alone
    TRY(check(f, type, p, va));
    if ((f & need) != need) {
      if (!(menvcfg & 1ull << 61)) return raise(page_fault[type], va);
      f |= need;
      lo |= need;
      __builtin_memcpy(ram + o, &lo, 4);
    }
    *fl = (uint8_t)f;
    *base = (ppn + ((va39 >> 12) & (span - 1))) << 12;
    return OK;
  }
}

// p: effective privilege, 0 or 1
int mmu_translate(uint64_t va, int type, int p, uint64_t *pa) {
  uint64_t vpn = va >> 12;
  int i = vpn & (TLB_SIZE - 1);
  if (tag[i] == vpn && (type != 2 || flags[i] & PTE_D)) {
    TRY(check(flags[i], type, p, va));
  } else {
    TRY(walk(va, type, p, &flags[i], &page[i]));
    tag[i] = vpn;
  }
  *pa = page[i] + (va & 4095);
  return OK;
}
