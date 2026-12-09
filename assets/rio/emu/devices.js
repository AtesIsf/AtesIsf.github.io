// The QEMU virt devices RIO talks to. Each device has read(off, size) and
// write(off, size, value) on plain Numbers (accesses are 1-4 bytes).

import { EmuUnsupported } from "./cpu.js";

export class Uart { // NS16550A at 0x10000000
  constructor(onOutput) {
    this.onOutput = onOutput;
    this.rx = [];
    this.ier = this.lcr = this.mcr = this.scr = this.dll = this.dlm = 0;
    this.fcr = 0; // bit 0: 16-byte FIFOs, else a single holding byte
  }

  input(bytes) {
    for (const b of bytes) this.rx.push(b);
  }

  loop(b) { // loopback: TX goes straight to RX, bounded like the chip
    if (this.fcr & 1 ? this.rx.length < 16 : true) {
      if (!(this.fcr & 1)) this.rx.length = 0;
      this.rx.push(b);
    }
  }

  irq() { // level-triggered: data ready and enabled
    return (this.ier & 1) !== 0 && this.rx.length > 0;
  }

  read(off) {
    const dlab = this.lcr & 0x80;
    switch (off) {
      case 0: return dlab ? this.dll : this.rx.shift() ?? 0;
      case 1: return dlab ? this.dlm : this.ier;
      case 2: return (this.fcr & 1 ? 0xc0 : 0) | (this.irq() ? 4 : 1); // IIR
      case 3: return this.lcr;
      case 4: return this.mcr;
      case 5: return 0x60 | (this.rx.length ? 1 : 0); // THR always empty
      case 6: return 0xb0; // MSR: CTS, DSR, DCD
      default: return this.scr;
    }
  }

  write(off, size, v) {
    const dlab = this.lcr & 0x80;
    switch (off) {
      case 0:
        if (dlab) this.dll = v & 255;
        else if (this.mcr & 16) this.loop(v & 255); // loopback mode
        else this.onOutput(v & 255);
        break;
      case 1:
        if (dlab) this.dlm = v & 255;
        else if (v & 2) throw new EmuUnsupported(
          "UART THRE interrupt not modelled", { addr: 0x10000001 });
        else this.ier = v & 15;
        break;
      case 2: // FCR: toggling FIFO enable, or RFR, flushes the RX FIFO
        if ((v ^ this.fcr) & 1 || v & 2) this.rx.length = 0;
        this.fcr = v & 1;
        break;
      case 3: this.lcr = v & 255; break;
      case 4: this.mcr = v & 31; break;
      case 7: this.scr = v & 255; break;
    }
  }
}

// PLIC, hart 0 only: context 0 = M-mode, context 1 = S-mode. 31 sources.
export class Plic {
  constructor(lines) { // lines: [[source number, () => asserted]]
    this.lines = lines;
    this.prio = new Uint32Array(32);
    this.enable = [0, 0];
    this.thresh = [0, 0];
    this.claimed = 0;
  }

  pending() {
    let p = 0;
    for (const [n, asserted] of this.lines) if (asserted()) p |= 1 << n;
    return (p & ~this.claimed) >>> 0;
  }

  best(ctx) {
    const p = this.pending() & this.enable[ctx];
    let id = 0;
    for (let n = 1; n < 32; n++) {
      if (p >>> n & 1 && this.prio[n] > this.thresh[ctx] &&
          (!id || this.prio[n] > this.prio[id])) id = n;
    }
    return id;
  }

  seip() {
    return this.best(1) !== 0;
  }

  meip() {
    return this.best(0) !== 0;
  }

  // returns [kind, ctx] for the offset, or null if not implemented
  decode(off) {
    if (off < 0x80) return ["prio", off >> 2];
    if (off === 0x1000) return ["pending", 0];
    if (off >= 0x2000 && off < 0x2100 && !(off & 0x7f)) {
      return ["enable", off >> 7 & 1];
    }
    if (off >= 0x200000 && off <= 0x201004 && !(off & 0xff8)) {
      return [off & 4 ? "claim" : "thresh", off >> 12 & 1];
    }
    return null;
  }

  read(off) {
    const d = this.decode(off);
    if (!d) return 0;
    switch (d[0]) {
      case "prio": return this.prio[d[1]];
      case "pending": return this.pending();
      case "enable": return this.enable[d[1]];
      case "thresh": return this.thresh[d[1]];
      default: {
        const id = this.best(d[1]);
        if (id) this.claimed |= 1 << id;
        return id;
      }
    }
  }

  write(off, size, v) {
    const d = this.decode(off);
    if (!d) return;
    switch (d[0]) {
      case "prio": this.prio[d[1]] = v & 7; break;
      case "enable": this.enable[d[1]] = (v & ~1) >>> 0; break;
      case "thresh": this.thresh[d[1]] = v & 7; break;
      case "claim": this.claimed &= ~(1 << v); break; // complete
    }
  }
}

export class Finisher { // sifive_test at 0x100000
  constructor(onPower, onReset) {
    this.onPower = onPower;
    this.onReset = onReset;
  }

  read() { return 0; }

  write(off, size, v) {
    const code = v & 0xffff;
    if (code === 0x5555) this.onPower(0);
    else if (code === 0x3333) this.onPower(v >>> 16);
    else if (code === 0x7777) this.onReset();
  }
}

// virtio-mmio slots with no device: only the identification registers
// answer, like QEMU ("virt", version 1, vendor "QEMU").
export class Absent {
  read(off) {
    return { 0: 0x74726976, 4: 1, 12: 0x554d4551 }[off] ?? 0;
  }

  write() {}
}

// QEMU virt regions we do not model: touching them is EmuUnsupported.
export const UNBUILT = [
  ["debug", 0x0, 0x100], ["mrom", 0x1000, 0xf000],
  ["rtc", 0x101000, 0x1000], ["clint", 0x2000000, 0x10000],
  ["aclint-sswi", 0x2f00000, 0x4000], ["pcie-pio", 0x3000000, 0x10000],
  ["platform-bus", 0x4000000, 0x2000000], ["fw-cfg", 0x10100000, 0x18],
  ["flash", 0x20000000, 0x4000000], ["pcie-ecam", 0x30000000, 0x10000000],
  ["pcie-mmio", 0x40000000, 0x40000000],
];
