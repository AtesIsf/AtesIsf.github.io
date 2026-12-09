// Sv39 address translation with a small direct-mapped TLB. Access types:
// 0 = fetch, 1 = load, 2 = store/AMO. The A and D bits are set by hardware
// while menvcfg.ADUE is 1 (its QEMU reset value) and fault otherwise.
// shortcut: no ASIDs, the whole TLB is flushed on any satp write or
// sfence.vma; upgrade only if that shows up in profiles.

export class Trap {
  constructor(cause, tval = 0) {
    this.cause = cause;
    this.tval = tval;
  }
}

const PTE_V = 1, PTE_R = 2, PTE_W = 4, PTE_X = 8, PTE_U = 16;
const PTE_A = 64, PTE_D = 128;
const PAGE_FAULT = [12, 13, 15]; // by access type
const ACCESS_FAULT = [1, 5, 7];
const TLB_SIZE = 256;

export class Mmu {
  // bus: {ram: DataView, base} for page-table reads; cpu: priv/mstatus
  constructor(cpu, bus) {
    this.cpu = cpu;
    this.bus = bus;
    this.root = 0; // physical address of the root table
    this.tag = new Float64Array(TLB_SIZE).fill(NaN);
    this.page = new Float64Array(TLB_SIZE); // physical page base
    this.flags = new Uint8Array(TLB_SIZE);
  }

  flush() {
    this.tag.fill(NaN);
    this.cpu.cva.fill(-1);
  }

  // va: Number (exact when canonical); priv: effective privilege, 0 or 1
  translate(va, type, priv) {
    const vpn = Math.floor(va / 4096);
    const i = vpn & (TLB_SIZE - 1);
    if (this.tag[i] === vpn && (type !== 2 || this.flags[i] & PTE_D)) {
      this.check(this.flags[i], type, priv, va);
    } else {
      const [f, base] = this.walk(va, type, priv);
      this.tag[i] = vpn;
      this.flags[i] = f;
      this.page[i] = base;
    }
    return this.page[i] + (va - vpn * 4096);
  }

  check(f, type, priv, va) {
    const ms = this.cpu.ms;
    let ok;
    if (type === 0) ok = f & PTE_X;
    else if (type === 1) ok = f & PTE_R || (ms & 0x80000 && f & PTE_X);
    else ok = f & PTE_W;
    if (priv === 0) ok = ok && f & PTE_U;
    else if (f & PTE_U) ok = ok && type !== 0 && ms & 0x40000; // SUM
    if (!ok) throw new Trap(PAGE_FAULT[type], va);
  }

  // Page-table walk; checks permissions, sets A/D, and returns
  // [flags, physical page base].
  walk(va, type, priv) {
    const fault = new Trap(PAGE_FAULT[type], va);
    if (!(va >= -(2 ** 38) && va < 2 ** 38)) throw fault;
    const va39 = va < 0 ? va + 2 ** 39 : va;
    const { ram, base: rbase } = this.bus;
    let table = this.root;
    for (let lvl = 2; ; lvl--) {
      const idx = Math.floor(va39 / 2 ** (12 + 9 * lvl)) & 511;
      const pa = table + idx * 8 - rbase;
      if (pa < 0 || pa + 8 > ram.byteLength) {
        throw new Trap(ACCESS_FAULT[type], va);
      }
      const lo = ram.getUint32(pa, true), hi = ram.getUint32(pa + 4, true);
      // reserved bits 54-60, PBMT and N (61-63) are unsupported -> fault
      if (!(lo & PTE_V) || (hi >>> 22) || (lo & 6) === 4) throw fault;
      const ppn = (hi & 0x3fffff) * 2 ** 22 + (lo >>> 10);
      if (!(lo & (PTE_R | PTE_X))) { // pointer to next level
        // QEMU >= 8.1: D, A and U are reserved in non-leaf PTEs
        if (lvl === 0 || lo & 0xd0) throw fault;
        table = ppn * 4096;
        continue;
      }
      const span = 2 ** (9 * lvl); // pages covered by this leaf
      if (ppn % span) throw fault; // misaligned superpage
      const need = type === 2 ? PTE_A | PTE_D : PTE_A;
      let f = lo & 0xff;
      // check permissions first so a faulting access leaves A/D alone
      this.check(f, type, priv, va);
      if ((f & need) !== need) {
        if (!(this.cpu.menvcfg & 1n << 61n)) throw fault; // ADUE off
        f |= need;
        ram.setUint32(pa, (lo | need) >>> 0, true);
      }
      const page = Math.floor(va39 / 4096) % span;
      return [f, (ppn + page) * 4096];
    }
  }
}
