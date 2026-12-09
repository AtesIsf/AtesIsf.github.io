// QEMU "virt" machine as RIO sees it: 128 MiB RAM at 0x80000000, NS16550
// UART, PLIC, sifive_test finisher, one hart started in M-mode at the ELF
// entry (like `-bios none -kernel`). a0 = hartid 0; a1 (dtb) is left 0.

import { parseElf } from "./elf.js";
import { Cpu, EmuUnsupported } from "./cpu.js";
import { Uart, Plic, Finisher, Absent, UNBUILT } from "./devices.js";

export { EmuUnsupported };

const RAM_BASE = 0x80000000;
const CHUNK = 128; // instructions between interrupt/device checks

// Deterministic clock for tests: one 10 MHz tick per `perTick` instructions.
// 10 models a 100 MIPS machine: RIO's 1 ms tick (10000 ticks) is 100k
// instructions. 1 per tick makes rio-test report a timing defect.
export const instructionClock = (perTick = 10) => (cnt) =>
  Math.floor(cnt / perTick);
// Wall clock at 10 MHz for the browser.
// Never runs faster than one tick per 2 instructions: below that RIO's own
// timing checks fail, which is what a slow phone would otherwise cause.
export const realTimeClock = () => {
  const t0 = performance.now();
  return (cnt) => Math.min((performance.now() - t0) * 10000, cnt / 2);
};

export class Machine {
  // elf: bytes; clock: (instructionsRetired) => ticks of a 10 MHz timer
  constructor({ elf, clock = instructionClock(), ramSize = 128 << 20 }) {
    this.image = parseElf(elf);
    this.symbols = this.image.symbols;
    this.clock = clock;
    this.outputCb = () => {};
    this.powerCb = () => {};
    this.powered = true;
    this.resetting = false;
    this.loaded = false;

    const ram = new DataView(new ArrayBuffer(ramSize));
    this.uart = new Uart((b) => this.outputCb(b));
    this.plic = new Plic([[10, () => this.uart.irq()]]);
    this.finisher = new Finisher((c) => this.powerOff(c), () => {
      this.resetting = true;
      this.cpu.stop = this.cpu.brk = true;
    });
    this.devices = [
      [0x100000, 0x1000, this.finisher],
      [0x0c000000, 0x600000, this.plic],
      [0x10000000, 0x100, this.uart],
      [0x10001000, 0x8000, new Absent()],
    ];
    this.bus = {
      ram, base: RAM_BASE,
      seip: () => this.plic.seip(),
      meip: () => this.plic.meip(),
      check: (pa) => this.unbuilt(pa, "fetch from"),
      read: (pa, size) => this.mmio(pa, size, null),
      write: (pa, size, v) => this.mmio(pa, size, v) !== null,
    };
    this.cpu = new Cpu(this.bus, () => this.clock(this.cpu.cnt));
    this.restart();
  }

  // Returns the value read (write: 0), or null if nothing is mapped there.
  mmio(pa, size, wval) {
    for (const [base, len, dev] of this.devices) {
      if (pa >= base && pa + size <= base + len) {
        if (wval === null) return dev.read(pa - base, size);
        dev.write(pa - base, size, wval);
        return 0;
      }
    }
    this.unbuilt(pa, wval === null ? "read of" : "write to");
    return null;
  }

  unbuilt(pa, what) { // throws if pa lies in a region we do not model
    for (const [name, base, len] of UNBUILT) {
      if (pa >= base && pa < base + len) {
        throw new EmuUnsupported(
          `${what} unmodelled ${name} at 0x${pa.toString(16)}`,
          { addr: pa });
      }
    }
  }

  load() {
    const ram = this.bus.ram;
    // a fresh buffer is already zero; filling would commit all 128 MiB
    if (this.loaded) new Uint8Array(ram.buffer).fill(0);
    this.loaded = true;
    for (const s of this.image.segments) {
      const o = s.paddr - RAM_BASE;
      if (o < 0 || o + s.memsz > ram.byteLength) {
        throw new Error(`ELF segment at 0x${s.paddr.toString(16)} not in RAM`);
      }
      new Uint8Array(ram.buffer, o, s.data.length).set(s.data);
    }
  }

  restart() { // power-on state; also used for sifive_test reset
    this.powered = true;
    this.load();
    this.uart.rx.length = 0;
    this.uart.ier = this.uart.lcr = this.uart.mcr = this.uart.fcr = 0;
    this.plic.claimed = 0;
    this.cpu.reset(this.image.entry);
  }

  powerOff(code) {
    this.powered = false;
    this.cpu.stop = this.cpu.brk = true;
    this.powerCb(code);
  }

  onOutput(cb) { this.outputCb = cb; }
  onPowerOff(cb) { this.powerCb = cb; }

  // Runs up to n instructions; returns how many were executed.
  step(n) {
    let done = 0;
    while (this.powered && done < n) {
      this.cpu.stop = false;
      const before = this.cpu.cnt;
      this.cpu.run(Math.min(n - done, CHUNK));
      done += this.cpu.cnt - before;
      if (this.resetting) {
        this.resetting = false;
        this.restart();
      }
    }
    return done;
  }
}
