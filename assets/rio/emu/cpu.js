// RV64IMAC + Zicsr hart with M/S/U modes, Sv39 and Sstc, no FP.
//
// TRAP vs UNSUPPORTED (the one place this split is defined):
//  - Architectural traps: anything the RISC-V spec makes an exception on
//    every implementation. Reserved/invalid encodings of the instructions
//    we implement, privilege violations, read-only CSR writes, bad
//    addresses (access faults), page faults, misaligned AMOs. These
//    raise the exception exactly as hardware does.
//  - EmuUnsupported: things QEMU's virt machine really provides but this
//    emulator chose not to build: F/D and other extension opcodes, CSRs
//    we do not model, MMIO devices we do not model. They throw a JS
//    error naming the pc and the instruction / CSR / address, so a RIO
//    update that needs new hardware fails loudly instead of misbehaving.
// Not modelled (and not enforced): PMP (pmpcfg0/pmpaddr0 are stored only),
// the CLINT, hardware performance counters (read as zero), debug triggers
// (present but always "no trigger", so breakpoints never fire).

import { Trap, Mmu } from "./mmu.js";
import { expandC, RVC_FP } from "./rvc.js";

export class EmuUnsupported extends Error {
  constructor(message, info) {
    super(message);
    this.name = "EmuUnsupported";
    Object.assign(this, info);
  }
}

// mstatus bits (low 32; UXL/SXL are hardwired to 2 = 64-bit). FS is plain
// storage (no FP unit), SD reads as FS == 3.
const SIE = 2, MIE = 8, SPIE = 0x20, MPIE = 0x80, SPP = 0x100;
const MPP = 0x1800, MPRV = 0x20000, SUM = 0x40000, MXR = 0x80000;
const TVM = 0x100000, TW = 0x200000, TSR = 0x400000;
const FS = 0x6000;
const MS_WRITE = SIE | MIE | SPIE | MPIE | SPP | MPP | MPRV | SUM | MXR |
  TVM | TW | TSR | FS;
const SS_MASK = SIE | SPIE | SPP | SUM | MXR | FS;
const MISA = (2n << 62n) | 0x141105n; // A C I M S U
// QEMU's menvcfg: FIOM, CBIE, CBCFE, CBZE, CDE, ADUE, STCE; ADUE resets to 1
const MENV_MASK = 0xb0000000000000f1n;
const ADUE = 1n << 61n;
const S_INTS = 0x222; // SSIP | STIP | SEIP
const STCE = 1n << 63n;
const MASK64 = (1n << 64n) - 1n;
// no Smrnmi, RV32 mstatush, or the optional Sdtrig tcontrol
const ILLEGAL_CSRS = new Set([0x744, 0x310, 0x7a5]);
// Sdtrig with no usable triggers: tselect/tdata1-3 read 0, ignore writes
const TRIGGER_CSRS = (a) => a >= 0x7a0 && a <= 0x7a3;

const hpm = (a) => (a >= 0xb03 && a <= 0xb1f) || (a >= 0xc03 && a <= 0xc1f) ||
  (a >= 0x323 && a <= 0x33f);

export class Cpu {
  // bus: {ram: DataView, base, read(pa,size), write(pa,size,v), seip()}
  // time: () => Number of 10 MHz ticks
  constructor(bus, time) {
    this.bus = bus;
    this.ram = bus.ram;
    this.timeNow = time;
    this.mmu = new Mmu(this, bus);
    this.cva = new Float64Array(3).fill(-1);
    this.cro = new Int32Array(3); // RAM offset of the cached page
    this.va = 0; // address operand of xlate/load/store
    this.pa = 0;
    // 64-bit registers as int32 halves: no BigInt allocation per ALU op
    this.lo = new Int32Array(32);
    this.hi = new Int32Array(32);
    this.vl = 0; // value left by load()
    this.vh = 0;
    this.reset(0);
  }

  reset(pc) {
    this.lo.fill(0);
    this.hi.fill(0);
    this.pc = pc;
    this.priv = 3;
    this.ms = 0;
    this.mie = 0; this.mideleg = 0; this.medeleg = 0; this.mipSw = 0;
    this.mtvec = 0n; this.stvec = 0n; this.mepc = 0n; this.sepc = 0n;
    this.mcause = 0n; this.scause = 0n; this.mtval = 0n; this.stval = 0n;
    this.mscratch = 0n; this.sscratch = 0n;
    this.mcounteren = 0; this.scounteren = 0; this.menvcfg = ADUE;
    this.mcountinhibit = 0n;
    this.stimecmp = MASK64;
    this.satp = 0n; this.pmpcfg0 = 0n; this.pmpaddr0 = 0n;
    this.cnt = 0; this.ntrap = 0; this.cyOff = 0; this.inOff = 0;
    this.resv = -1; this.brk = false; this.stop = false; this.raw = 0;
    this.cva.fill(-1);
    this.mmu.on = false;
    this.mmu.root = 0;
    this.mmu.flush();
  }

  // ---- memory -----------------------------------------------------

  // Translates this.va and returns the RAM offset of the byte, or -1 if
  // it is not RAM (the physical address is then in this.pa). The address
  // is a field, not an argument: JS boxes double arguments and guest
  // addresses do not fit in 31 bits. The last RAM page per access type is
  // cached by callers (cva/cro); the cache is dropped whenever privilege,
  // mstatus, satp or the TLB may have changed (see run() and Mmu.flush).
  xlate(type) {
    const va = this.va, off = va & 4095, vp = va - off;
    let p = this.priv, pa;
    if (type && this.ms & MPRV) p = (this.ms >>> 11) & 3;
    if (p === 3 || !this.mmu.on) {
      if (va < 0 || va >= 2 ** 56) throw new Trap([1, 5, 7][type], va);
      pa = va;
    } else pa = this.mmu.translate(va, type, p);
    const o = pa - this.bus.base - off;
    if (o < 0 || o + 4096 > this.ram.byteLength) {
      this.pa = pa;
      return -1;
    }
    this.cva[type] = vp;
    this.cro[type] = o;
    return o + off;
  }

  // Loads leave the (sign- or zero-extended) value in this.vl / this.vh.
  load(size, signed) {
    const va = this.va;
    let l = 0, h = 0;
    if (size > 1 && (va & 4095) + size > 4096) { // crosses a page
      this.xlate(1); // page 0 first, then page 1 (a fault reports its base)
      this.va = va + 4096 - (va & 4095);
      this.xlate(1);
      for (let k = size - 1; k >= 0; k--) {
        this.va = va + k;
        this.load(1, false);
        h = (h << 8) | (l >>> 24);
        l = (l << 8) | this.vl;
      }
      return this.setV(l, h, size, signed);
    }
    const off = va & 4095, ram = this.ram;
    const o = this.cva[1] === va - off ? this.cro[1] + off : this.xlate(1);
    if (o >= 0) {
      switch (size) {
        case 1: l = ram.getUint8(o); break;
        case 2: l = ram.getUint16(o, true); break;
        case 4: l = ram.getInt32(o, true); break;
        default: l = ram.getInt32(o, true); h = ram.getInt32(o + 4, true);
      }
    } else {
      l = this.bus.read(this.pa, size);
      if (l === null) throw new Trap(5, va);
    }
    this.setV(l, h, size, signed);
  }

  setV(l, h, size, signed) {
    if (size < 4) {
      const sh = 32 - 8 * size;
      l = signed ? (l << sh) >> sh : l & (-1 >>> sh);
    }
    this.vl = l | 0;
    this.vh = size === 8 ? h : signed ? this.vl >> 31 : 0;
  }

  // The value is given as int32 halves (lo, hi).
  store(size, lo, hi) {
    const va = this.va;
    if (size > 1 && (va & 4095) + size > 4096) {
      this.xlate(2); // page 0 first, then page 1 (a fault reports its base)
      this.va = va + 4096 - (va & 4095);
      this.xlate(2);
      for (let k = 0; k < size; k++) {
        const w = k < 4 ? lo : hi;
        this.va = va + k;
        this.store(1, w >>> (8 * (k & 3)), 0);
      }
      return;
    }
    const off = va & 4095, ram = this.ram;
    const o = this.cva[2] === va - off ? this.cro[2] + off : this.xlate(2);
    if (o >= 0) {
      switch (size) {
        case 1: ram.setUint8(o, lo & 255); break;
        case 2: ram.setUint16(o, lo & 0xffff, true); break;
        case 4: ram.setInt32(o, lo, true); break;
        default: ram.setInt32(o, lo, true); ram.setInt32(o + 4, hi, true);
      }
    } else if (!this.bus.write(this.pa, size,
        size < 4 ? lo & (-1 >>> (32 - 8 * size)) : lo >>> 0)) {
      throw new Trap(7, va);
    }
  }

  // register helpers: Number address / BigInt value / write a Number
  addr(r) {
    return this.hi[r] * 4294967296 + (this.lo[r] >>> 0);
  }

  big(r) {
    return (BigInt(this.hi[r]) << 32n) | BigInt(this.lo[r] >>> 0);
  }

  setBig(r, v) {
    this.lo[r] = Number(BigInt.asIntN(32, v));
    this.hi[r] = Number(BigInt.asIntN(32, v >> 32n));
  }

  setNum(r, v) { // integer |v| < 2^53
    this.lo[r] = v | 0;
    this.hi[r] = Math.floor(v / 4294967296) | 0;
  }

  noFetch(va) { // fetching from a device, or from nothing
    this.bus.check(this.pa);
    throw new Trap(1, va);
  }

  fetch16(va) {
    this.va = va;
    const o = this.xlate(0);
    if (o < 0) this.noFetch(va);
    return this.ram.getUint16(o, true);
  }

  // ---- traps and interrupts ----------------------------------------

  trap(cause, tval, interrupt = false) {
    const bit = 1 << cause;
    const toS = this.priv <= 1 && (interrupt ? this.mideleg : this.medeleg) &
      bit;
    const c = BigInt(cause) | (interrupt ? 1n << 63n : 0n);
    const tv = BigInt(tval);
    let ms = this.ms, vec;
    this.resv = -1;
    if (toS) {
      this.sepc = BigInt(this.pc); this.scause = c; this.stval = tv;
      ms = (ms & ~(SPIE | SIE | SPP)) | (ms & SIE ? SPIE : 0) |
        (this.priv ? SPP : 0);
      this.priv = 1;
      vec = this.stvec;
    } else {
      this.mepc = BigInt(this.pc); this.mcause = c; this.mtval = tv;
      ms = (ms & ~(MPIE | MIE | MPP)) | (ms & MIE ? MPIE : 0) |
        (this.priv << 11);
      this.priv = 3;
      vec = this.mtvec;
    }
    this.ms = ms;
    let pc = vec & ~3n;
    if (interrupt && (vec & 3n) === 1n) pc += 4n * BigInt(cause);
    this.pc = Number(pc);
    this.brk = true;
  }

  mip() {
    let m = this.mipSw;
    if (this.menvcfg & STCE) {
      m &= ~32;
      if (BigInt(Math.floor(this.timeNow())) >= this.stimecmp) m |= 32;
    }
    return m | (this.bus.seip() ? 512 : 0) | (this.bus.meip() ? 2048 : 0);
  }

  checkInterrupts() {
    const pend = this.mip() & this.mie;
    if (!pend) return;
    const mEn = this.priv < 3 || this.ms & MIE;
    const sEn = this.priv < 1 || (this.priv === 1 && this.ms & SIE);
    const m = mEn ? pend & ~this.mideleg : 0;
    const s = sEn ? pend & this.mideleg : 0;
    // traps to M come before traps to S; within a level MEI > MSI > MTI >
    // SEI > SSI > STI
    for (const set of [m, s]) {
      for (const n of [11, 3, 7, 9, 1, 5]) {
        if (set & (1 << n)) return this.trap(n, 0, true);
      }
    }
  }

  // mstatus/sstatus read: masked bits, UXL (and SXL), SD
  msView(mask, xl) {
    const m = this.ms & mask;
    return BigInt(m >>> 0) | xl | ((m & FS) === FS ? 1n << 63n : 0n);
  }

  // ---- CSRs ------------------------------------------------------------

  csrRead(a) {
    const p = this.priv;
    switch (a) {
      case 0x100: return this.msView(SS_MASK, 0x200000000n);
      case 0x104: return BigInt(this.mie & this.mideleg & S_INTS);
      case 0x105: return this.stvec;
      case 0x106: return BigInt(this.scounteren);
      case 0x10a: return 0n; // senvcfg
      case 0x140: return this.sscratch;
      case 0x141: return this.sepc;
      case 0x142: return this.scause;
      case 0x143: return this.stval;
      case 0x144: return BigInt(this.mip() & this.mideleg & S_INTS);
      case 0x14d:
        if (p < 3 && (!(this.menvcfg & STCE) || !(this.mcounteren & 2))) {
          throw this.ill();
        }
        return this.stimecmp;
      case 0x180:
        if (p === 1 && this.ms & TVM) throw this.ill();
        return this.satp;
      case 0x300: return this.msView(MS_WRITE, 0xa00000000n);
      case 0x301: return MISA;
      case 0x302: return BigInt(this.medeleg);
      case 0x303: return BigInt(this.mideleg);
      case 0x304: return BigInt(this.mie);
      case 0x305: return this.mtvec;
      case 0x306: return BigInt(this.mcounteren);
      case 0x30a: return this.menvcfg;
      case 0x320: return this.mcountinhibit;
      case 0x340: return this.mscratch;
      case 0x341: return this.mepc;
      case 0x342: return this.mcause;
      case 0x343: return this.mtval;
      case 0x344: return BigInt(this.mip());
      case 0x3a0: return this.pmpcfg0;
      case 0x3b0: return this.pmpaddr0;
      case 0xb00: return BigInt(this.cnt - 1 + this.cyOff);
      case 0xb02: return BigInt(this.instret() + this.inOff);
      case 0xc00: case 0xc01: case 0xc02:
        if (p < 3 && !(this.mcounteren >> (a & 3) & 1) ||
            p < 1 && !(this.scounteren >> (a & 3) & 1)) throw this.ill();
        if (a === 0xc01) return BigInt(Math.floor(this.timeNow()));
        return BigInt(a === 0xc00 ? this.cnt - 1 + this.cyOff :
          this.instret() + this.inOff);
      case 0xf11: case 0xf12: case 0xf13: case 0xf14: case 0xf15:
        return 0n;
    }
    if (hpm(a)) {
      if (a >= 0xc03 && (p < 3 && !(this.mcounteren >> (a & 31) & 1) ||
          p < 1 && !(this.scounteren >> (a & 31) & 1))) throw this.ill();
      return 0n;
    }
    if (TRIGGER_CSRS(a)) return 0n;
    if (ILLEGAL_CSRS.has(a)) throw this.ill();
    throw new EmuUnsupported(`unsupported CSR 0x${a.toString(16)} at pc=0x` +
      this.pc.toString(16), { pc: this.pc, csr: a });
  }

  csrWrite(a, v) {
    const lo = Number(v & 0xffffffffn);
    switch (a) {
      case 0x100: this.setMs(lo, SS_MASK); break;
      case 0x300: this.setMs(lo, MS_WRITE); break;
      case 0x104: {
        const m = this.mideleg & S_INTS;
        this.mie = (this.mie & ~m) | (lo & m);
        break;
      }
      case 0x304: this.mie = lo & 0xaaa; break;
      case 0x105: if ((v & 3n) < 2n) this.stvec = v; break;
      case 0x305: if ((v & 3n) < 2n) this.mtvec = v; break;
      case 0x106: this.scounteren = lo; break;
      case 0x10a: break;
      case 0x140: this.sscratch = v; break;
      case 0x141: this.sepc = v & ~1n; break;
      case 0x142: this.scause = v; break;
      case 0x143: this.stval = v; break;
      case 0x144: {
        const m = this.mideleg & 2; // only SSIP is writable
        this.mipSw = (this.mipSw & ~m) | (lo & m);
        break;
      }
      case 0x14d: this.stimecmp = BigInt.asUintN(64, v); break;
      case 0x180: this.setSatp(BigInt.asUintN(64, v)); break;
      case 0x301: break; // misa: fixed
      case 0x302: this.medeleg = lo & 0xb7ff; break;
      case 0x303: this.mideleg = lo & S_INTS; break;
      case 0x306: this.mcounteren = lo; break;
      case 0x30a: this.menvcfg = v & MENV_MASK; break;
      case 0x320: this.mcountinhibit = v; break;
      case 0x340: this.mscratch = v; break;
      case 0x341: this.mepc = v & ~1n; break;
      case 0x342: this.mcause = v; break;
      case 0x343: this.mtval = v; break;
      case 0x344: this.mipSw = (this.mipSw & ~0x222) | (lo & 0x222); break;
      case 0x3a0: this.pmpcfg0 = v; break;
      case 0x3b0: this.pmpaddr0 = v; break;
      case 0xb00: this.cyOff = Number(BigInt.asIntN(53, v)) - this.cnt; break;
      case 0xb02: // the write itself does not count
        this.inOff = Number(BigInt.asIntN(53, v)) - this.instret() - 1;
        break;
      default:
        if (!hpm(a) && !TRIGGER_CSRS(a)) {
          throw new Error(`csrWrite 0x${a.toString(16)}`);
        }
    }
    this.brk = true; // enables or pending bits may have changed
  }

  instret() { // retired before the current instruction
    return this.cnt - 1 - this.ntrap;
  }

  setMs(lo, mask) {
    if (mask & MPP && (lo & MPP) === 0x1000) mask &= ~MPP; // WARL
    this.ms = (this.ms & ~mask) | (lo & mask);
  }

  setSatp(v) {
    const mode = v >> 60n;
    if (mode === 9n || mode === 10n) { // QEMU accepts Sv48/Sv57
      throw new EmuUnsupported(`satp mode ${mode} (Sv${mode * 9n + 3n}) ` +
        `at pc=0x${this.pc.toString(16)}`, { pc: this.pc, csr: 0x180 });
    }
    if (mode !== 0n && mode !== 8n) return; // other modes: write ignored
    this.satp = v;
    this.mmu.on = mode === 8n;
    this.mmu.root = Number(v & 0xfffffffffffn) * 4096;
    this.mmu.flush();
  }

  ill() {
    return new Trap(2, this.raw >>> 0);
  }

  csrOp(a, f3, src, rs1, rd) {
    const op = f3 & 3;
    const write = op === 1 || rs1 !== 0;
    if ((a >> 8 & 3) > this.priv || (write && a >> 10 === 3)) throw this.ill();
    const old = this.csrRead(a);
    // read-modify-write sees only the software-writable mip bits
    const base = a === 0x344 ? BigInt(this.mipSw) : old;
    if (write) {
      this.csrWrite(a, op === 1 ? src : op === 2 ? base | src : base & ~src);
    }
    this.setBig(rd, old);
  }

  // ---- execution -----------------------------------------------------

  run(n) {
    const end = this.cnt + n;
    this.brk = false;
    this.checkInterrupts();
    while (this.cnt < end) {
      try {
        while (this.cnt < end && !this.brk) {
          this.cnt++;
          this.step();
        }
        if (!this.brk || this.stop) return;
        this.brk = false;
        this.cva.fill(-1);
        this.checkInterrupts();
      } catch (e) {
        if (e instanceof EmuUnsupported && e.pc === undefined) {
          e.pc = this.pc; // thrown by a device: add where it happened
          e.message += ` (pc=0x${this.pc.toString(16)})`;
        }
        if (!(e instanceof Trap)) throw e;
        this.ntrap++; // the faulting instruction did not retire
        this.trap(e.cause, e.tval);
        this.brk = false;
        this.cva.fill(-1);
      }
    }
  }

  step() {
    const pc = this.pc, ram = this.ram, off = pc & 4095;
    this.va = pc;
    const o = this.cva[0] === pc - off ? this.cro[0] + off : this.xlate(0);
    if (o < 0) this.noFetch(pc);
    let insn = ram.getUint16(o, true), len = 2;
    this.raw = insn;
    if ((insn & 3) === 3) {
      len = 4;
      if ((pc & 4095) === 4094) insn |= this.fetch16(pc + 2) << 16;
      else insn |= ram.getUint16(o + 2, true) << 16;
      this.raw = insn;
    } else {
      insn = expandC(insn);
      if (insn === RVC_FP) throw this.unsupported(this.raw);
      if (insn === 0) throw this.ill();
    }
    this.exec(insn, len);
    this.lo[0] = this.hi[0] = 0;
  }

  unsupported(insn) {
    return new EmuUnsupported(
      `unsupported instruction 0x${(insn >>> 0).toString(16)} at pc=0x` +
      this.pc.toString(16), { pc: this.pc, insn: insn >>> 0 });
  }

  exec(i, len) {
    const lo = this.lo, hi = this.hi, pc = this.pc;
    const rd = (i >>> 7) & 31, rs1 = (i >>> 15) & 31, rs2 = (i >>> 20) & 31;
    const f3 = (i >>> 12) & 7;
    let npc = pc + len;
    switch (i & 0x7f) {
      case 0x37: lo[rd] = i & -4096; hi[rd] = i >> 31; break; // lui
      case 0x17: this.setNum(rd, pc + (i & -4096)); break; // auipc
      case 0x6f: { // jal
        const o = ((i >> 31) << 20) | (i & 0xff000) | ((i >> 9) & 0x800) |
          ((i >> 20) & 0x7fe);
        this.setNum(rd, npc);
        npc = pc + o;
        break;
      }
      case 0x67: { // jalr
        if (f3) throw this.ill();
        const t = this.addr(rs1) + (i >> 20);
        this.setNum(rd, npc);
        npc = t - (t & 1);
        break;
      }
      case 0x63: { // branch
        const al = lo[rs1], ah = hi[rs1], bl = lo[rs2], bh = hi[rs2];
        let c;
        switch (f3) {
          case 0: c = al === bl && ah === bh; break;
          case 1: c = al !== bl || ah !== bh; break;
          case 4: c = ah < bh || (ah === bh && (al >>> 0) < (bl >>> 0));
            break;
          case 5: c = !(ah < bh || (ah === bh && (al >>> 0) < (bl >>> 0)));
            break;
          case 6: c = (ah >>> 0) < (bh >>> 0) ||
            (ah === bh && (al >>> 0) < (bl >>> 0)); break;
          case 7: c = !((ah >>> 0) < (bh >>> 0) ||
            (ah === bh && (al >>> 0) < (bl >>> 0))); break;
          default: throw this.ill();
        }
        if (c) {
          npc = pc + ((i >> 31) << 12) + ((i << 4) & 0x800) +
            ((i >> 20) & 0x7e0) + ((i >> 7) & 0x1e);
        }
        break;
      }
      case 0x03: { // load
        if (f3 === 7) throw this.ill();
        this.va = hi[rs1] * 4294967296 + (lo[rs1] >>> 0) + (i >> 20);
        this.load(1 << (f3 & 3), f3 < 4);
        lo[rd] = this.vl; hi[rd] = this.vh;
        break;
      }
      case 0x23: { // store
        if (f3 > 3) throw this.ill();
        this.va = hi[rs1] * 4294967296 + (lo[rs1] >>> 0) +
          ((i >> 25) << 5) + ((i >> 7) & 31);
        this.store(1 << f3, lo[rs2], hi[rs2]);
        break;
      }
      case 0x13: this.opImm(i, rd, rs1, f3); break;
      case 0x1b: this.opImm32(i, rd, rs1, f3); break;
      case 0x33: this.op(i, rd, rs1, rs2, f3); break;
      case 0x3b: this.op32(i, rd, rs1, rs2, f3); break;
      case 0x2f: this.amo(i, rd, rs1, rs2, f3); break;
      case 0x0f: // fence, fence.i: nothing to order, no icode cache
        if (f3 > 1) {
          if (f3 === 2) throw this.unsupported(i); // Zicbom/Zicboz
          throw this.ill();
        }
        break;
      case 0x73: npc = this.system(i, rd, rs1, rs2, f3, npc); break;
      default: // F/D, vector and custom opcodes
        throw this.unsupported(i);
    }
    this.pc = npc;
  }

  // 64-bit shifts on int32 halves; n in 0..63. kind: 0 sll, 1 srl, 2 sra
  shift(rd, rs1, n, kind) {
    const l = this.lo[rs1], h = this.hi[rs1];
    let rl, rh;
    if (kind === 0) {
      if (n >= 32) { rh = l << (n - 32); rl = 0; }
      else { rh = n ? (h << n) | (l >>> (32 - n)) : h; rl = l << n; }
    } else if (n >= 32) {
      rl = kind === 1 ? h >>> (n - 32) : h >> (n - 32);
      rh = kind === 1 ? 0 : h >> 31;
    } else {
      rl = n ? (l >>> n) | (h << (32 - n)) : l;
      rh = kind === 1 ? h >>> n : h >> n;
    }
    this.lo[rd] = rl;
    this.hi[rd] = rh;
  }

  // rd = a (+|-) b on halves, with the carry/borrow between them
  add64(rd, al, ah, bl, bh, sub) {
    if (sub) {
      this.lo[rd] = al - bl | 0;
      this.hi[rd] = ah - bh - ((al >>> 0) < (bl >>> 0) ? 1 : 0) | 0;
    } else {
      const sl = al + bl | 0;
      this.hi[rd] = ah + bh + ((sl >>> 0) < (al >>> 0) ? 1 : 0) | 0;
      this.lo[rd] = sl;
    }
  }

  opImm(i, rd, rs1, f3) {
    const lo = this.lo, hi = this.hi, imm = i >> 20, al = lo[rs1];
    const ah = hi[rs1], ih = imm >> 31;
    switch (f3) {
      case 0: this.add64(rd, al, ah, imm, ih, false); break;
      case 1:
        if (i >>> 26) throw this.unsupported(i); // Zbb/Zbs/Zbkb forms
        this.shift(rd, rs1, imm & 63, 0);
        break;
      case 2:
        lo[rd] = ah < ih || (ah === ih && (al >>> 0) < (imm >>> 0)) ? 1 : 0;
        hi[rd] = 0;
        break;
      case 3:
        lo[rd] = (ah >>> 0) < (ih >>> 0) ||
          (ah === ih && (al >>> 0) < (imm >>> 0)) ? 1 : 0;
        hi[rd] = 0;
        break;
      case 4: lo[rd] = al ^ imm; hi[rd] = ah ^ ih; break;
      case 5: {
        const top = i >>> 26;
        if (top !== 0 && top !== 16) throw this.unsupported(i);
        this.shift(rd, rs1, imm & 63, top ? 2 : 1);
        break;
      }
      case 6: lo[rd] = al | imm; hi[rd] = ah | ih; break;
      default: lo[rd] = al & imm; hi[rd] = ah & ih;
    }
  }

  opImm32(i, rd, rs1, f3) {
    const a = this.lo[rs1], sh = (i >> 20) & 31, top = i >>> 25;
    let v;
    switch (f3) {
      case 0: v = a + (i >> 20); break;
      case 1:
        if (top === 1) throw this.ill(); // shamt[5] is reserved
        if (top) throw this.unsupported(i); // Zba/Zbb forms
        v = a << sh;
        break;
      case 5:
        if (top === 1 || top === 33) throw this.ill();
        if (top === 0) v = a >>> sh;
        else if (top === 32) v = a >> sh;
        else throw this.unsupported(i);
        break;
      default: throw this.ill();
    }
    this.lo[rd] = v | 0;
    this.hi[rd] = this.lo[rd] >> 31;
  }

  op(i, rd, rs1, rs2, f3) {
    const lo = this.lo, hi = this.hi, f7 = i >>> 25;
    const al = lo[rs1], ah = hi[rs1], bl = lo[rs2], bh = hi[rs2];
    if (f7 === 1) { // M, through BigInt: rare enough
      const a = this.big(rs1), b = this.big(rs2);
      const ua = BigInt.asUintN(64, a), ub = BigInt.asUintN(64, b);
      let v;
      switch (f3) {
        case 0: v = a * b; break;
        case 1: v = (a * b) >> 64n; break;
        case 2: v = (a * ub) >> 64n; break;
        case 3: v = (ua * ub) >> 64n; break;
        case 4: v = b === 0n ? -1n : a / b; break; // MIN/-1 wraps
        case 5: v = b === 0n ? -1n : ua / ub; break;
        case 6: v = b === 0n ? a : a % b; break;
        default: v = b === 0n ? a : ua % ub;
      }
      return this.setBig(rd, v);
    }
    if (f7 !== 0 && !(f7 === 32 && (f3 === 0 || f3 === 5))) {
      throw this.unsupported(i); // Zba/Zbb/Zbc/Zbs/Zicond
    }
    const n = bl & 63;
    switch (f3) {
      case 0: this.add64(rd, al, ah, bl, bh, f7 !== 0); break;
      case 1: this.shift(rd, rs1, n, 0); break;
      case 2:
        lo[rd] = ah < bh || (ah === bh && (al >>> 0) < (bl >>> 0)) ? 1 : 0;
        hi[rd] = 0;
        break;
      case 3:
        lo[rd] = (ah >>> 0) < (bh >>> 0) ||
          (ah === bh && (al >>> 0) < (bl >>> 0)) ? 1 : 0;
        hi[rd] = 0;
        break;
      case 4: lo[rd] = al ^ bl; hi[rd] = ah ^ bh; break;
      case 5: this.shift(rd, rs1, n, f7 ? 2 : 1); break;
      case 6: lo[rd] = al | bl; hi[rd] = ah | bh; break;
      default: lo[rd] = al & bl; hi[rd] = ah & bh;
    }
  }

  op32(i, rd, rs1, rs2, f3) {
    const f7 = i >>> 25, a = this.lo[rs1], b = this.lo[rs2];
    let v;
    if (f7 === 1) {
      switch (f3) {
        case 0: v = Math.imul(a, b); break;
        case 4: v = b === 0 ? -1 : a / b | 0; break; // MIN/-1 wraps
        case 5: v = b === 0 ? -1 : ((a >>> 0) / (b >>> 0)) | 0; break;
        case 6: v = b === 0 ? a : a % b | 0; break;
        case 7: v = b === 0 ? a : (a >>> 0) % (b >>> 0) | 0; break;
        default: throw this.ill();
      }
    } else if (f7 === 0 || f7 === 32) {
      switch (f3) {
        case 0: v = f7 ? a - b : a + b; break;
        case 1:
          if (f7) throw this.ill();
          v = a << b;
          break;
        case 5: v = f7 ? a >> b : a >>> b; break;
        default: throw this.ill();
      }
    } else throw this.unsupported(i); // Zba forms
    this.lo[rd] = v | 0;
    this.hi[rd] = this.lo[rd] >> 31;
  }

  amo(i, rd, rs1, rs2, f3) {
    if (f3 !== 2 && f3 !== 3) throw this.unsupported(i); // Zabha
    const size = 1 << f3, f5 = i >>> 27, va = this.addr(rs1);
    if (f5 === 2 || f5 === 3) { // lr / sc
      if (va & (size - 1)) throw new Trap(f5 === 2 ? 4 : 6, va);
      if (f5 === 2) {
        if (rs2) throw this.ill();
        this.va = va;
        this.load(size, true);
        this.lo[rd] = this.vl; this.hi[rd] = this.vh;
        this.resv = va;
      } else {
        const ok = this.resv === va;
        this.resv = -1;
        this.va = va;
        if (ok) this.store(size, this.lo[rs2], this.hi[rs2]);
        this.setNum(rd, ok ? 0 : 1);
      }
      return;
    }
    if (![0, 1, 4, 8, 12, 16, 20, 24, 28].includes(f5)) {
      throw this.unsupported(i); // Zacas, Zalasr
    }
    if (va & (size - 1)) throw new Trap(6, va);
    this.va = va;
    if (this.xlate(2) < 0) throw new Trap(7, va); // AMOs only touch RAM
    this.load(size, true);
    const old = (BigInt(this.vh) << 32n) | BigInt(this.vl >>> 0);
    const b = BigInt.asIntN(size * 8, this.big(rs2));
    const ub = BigInt.asUintN(size * 8, b), uo = BigInt.asUintN(size * 8, old);
    let v;
    switch (f5) {
      case 0: v = old + b; break;
      case 1: v = b; break;
      case 4: v = old ^ b; break;
      case 8: v = old | b; break;
      case 12: v = old & b; break;
      case 16: v = old < b ? old : b; break;
      case 20: v = old > b ? old : b; break;
      case 24: v = uo < ub ? old : b; break;
      default: v = uo > ub ? old : b;
    }
    const lo = Number(BigInt.asIntN(32, v));
    this.va = va;
    this.store(size, lo, Number(BigInt.asIntN(32, v >> 32n)));
    this.lo[rd] = this.vl; this.hi[rd] = this.vh; // `old`, as loaded
  }

  system(i, rd, rs1, rs2, f3, npc) {
    const ms = this.ms, p = this.priv;
    if (f3 === 4) throw this.ill();
    if (f3) { // Zicsr
      const src = f3 & 4 ? BigInt(rs1) : this.big(rs1);
      this.csrOp(i >>> 20, f3, src, rs1, rd);
      return npc;
    }
    const f12 = i >>> 20;
    if (rd || (rs1 && (i >>> 25) !== 9)) throw this.ill();
    if (f12 === 0) throw new Trap([8, 9, 0, 11][p]);
    if (f12 === 1) throw new Trap(3, this.pc);
    if (f12 === 0x302 && p === 3) { // mret
      const mpp = (ms >>> 11) & 3;
      this.ms = (ms & ~(MIE | MPIE | MPP | (mpp < 3 ? MPRV : 0))) |
        (ms & MPIE ? MIE : 0) | MPIE;
      this.priv = mpp;
      return this.xret(this.mepc);
    }
    if (f12 === 0x102 && p >= 1 && !(p === 1 && ms & TSR)) { // sret
      this.ms = (ms & ~(SIE | SPIE | SPP | MPRV)) |
        (ms & SPIE ? SIE : 0) | SPIE;
      this.priv = ms & SPP ? 1 : 0;
      return this.xret(this.sepc);
    }
    if (f12 === 0x105 && (p === 3 || (p === 1 && !(ms & TW)))) {
      return npc; // wfi: waking is the caller's business, nop is legal
    }
    if ((i >>> 25) === 9 && p >= 1 && !(p === 1 && ms & TVM)) {
      this.mmu.flush(); // sfence.vma
      return npc;
    }
    throw this.ill();
  }

  xret(epc) {
    this.resv = -1;
    this.brk = true;
    return Number(epc);
  }
}
