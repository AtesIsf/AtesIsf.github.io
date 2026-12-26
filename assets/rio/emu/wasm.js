// QEMU "virt" machine as RIO sees it, run by rio.wasm (built from emu/c by
// scripts/build-wasm.sh): 128 MiB RAM at 0x80000000, NS16550 UART, PLIC,
// sifive_test finisher, one hart started in M-mode at the ELF entry (like
// `-bios none -kernel`). This file loads the ELF and is the Machine API.

import { parseElf } from "./elf.js";

const RAM_BASE = 0x80000000;

// Something QEMU's virt machine has that the emulator does not build: an
// extension opcode, a CSR or a device. Carries pc and insn/csr/addr.
export class EmuUnsupported extends Error {
  constructor(message, info) {
    super(message);
    this.name = "EmuUnsupported";
    Object.assign(this, info);
  }
}

// Deterministic clock for tests: one 10 MHz tick per `perTick` instructions.
// 10 models a 100 MIPS machine: RIO's 1 ms tick (10000 ticks) is 100k
// instructions. 1 per tick makes rio-test report a timing defect.
export const instructionClock = (perTick = 10) => {
  let off = 0, last = 0;
  const clock = (cnt) => {
    last = cnt;
    return Math.floor(cnt / perTick) + off;
  };
  clock.skipTo = (target) => {
    const cur = Math.floor(last / perTick) + off;
    if (target > cur) off += target - cur;
    return true;
  };
  return clock;
};
// Wall clock at 10 MHz for the browser. Guest time never advances faster
// than one tick per 2 instructions while running: below that RIO's own
// timing checks fail (a slow phone). When the guest waits in wfi, skipTo
// jumps straight to stimecmp (never past wall time) so sleeps stay accurate.
export const realTimeClock = (now = () => performance.now()) => {
  const t0 = now();
  let t = 0, last = 0; // guest ticks and instructions at the previous call
  const wall = () => (now() - t0) * 10000;
  const clock = (cnt) => { // cnt restarts at 0 after a guest reset
    t = Math.min(wall(), t + Math.max(0, cnt - last) / 2);
    last = cnt;
    return t;
  };
  clock.skipTo = (target) => {
    const w = wall();
    if (target > w) return false;
    if (target > t) t = target;
    return true;
  };
  return clock;
};

let module, loading;
// Compiles rio.wasm once; await it before the first `new Machine`.
export function loadWasm() {
  loading ??= (async () => {
    const url = new URL("rio.wasm", import.meta.url);
    let bytes;
    if (url.protocol === "file:") {
      bytes = (await import("node:fs")).readFileSync(url);
    } else {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`rio.wasm: HTTP ${res.status}`);
      bytes = await res.arrayBuffer();
    }
    module = await WebAssembly.compile(bytes);
  })();
  return loading;
}

const utf8 = new TextDecoder();

export class Machine {
  // elf: bytes; clock: (instructionsRetired) => ticks of a 10 MHz timer
  constructor({ elf, clock = instructionClock(), ramSize = 128 << 20 }) {
    if (!module) throw new Error("await loadWasm() before new Machine");
    this.image = parseElf(elf);
    this.symbols = this.image.symbols;
    this.clock = clock;
    this.outputCb = () => {};
    this.powerCb = () => {};
    const w = this.w = new WebAssembly.Instance(module, { env: {
      uart_tx: (b) => this.outputCb(b),
      clock: (cnt) => this.clock(cnt),
      power_off: (code) => this.powerCb(code),
    } }).exports;
    const base = w.init(ramSize);
    if (!base) throw new Error(`no memory for ${ramSize >> 20} MiB of RAM`);
    // memory never grows again, so these views stay valid
    const buf = w.memory.buffer;
    this.bus = { ram: new DataView(buf, base, ramSize), base: RAM_BASE };
    this.uart = { input: (bytes) => { for (const b of bytes) w.uart_in(b); } };
    this.plic = { seip: () => !!w.plic_seip(), meip: () => !!w.plic_meip() };
    const x = new BigInt64Array(buf, w.regs(), 32);
    const half = (h) => () => Int32Array.from({ length: 32 }, (_, i) =>
      Number(BigInt.asIntN(32, x[i] >> (h ? 32n : 0n))));
    this.cpu = {
      x, // registers, as BigInt
      get pc() { return w.pc(); },
      get priv() { return w.priv(); },
      get lo() { return half(0)(); },
      get hi() { return half(1)(); },
      csr: (a) => w.csr(a),
      get mcause() { return BigInt.asUintN(64, w.csr(0x342)); },
      get mtval() { return BigInt.asUintN(64, w.csr(0x343)); },
    };
    this.loaded = false;
    this.restart();
  }

  get powered() { return !!this.w.powered(); }
  get waiting() { return !!this.w.waiting(); }
  get nextTimer() { return this.w.next_timer(); }

  load() {
    const ram = this.bus.ram;
    const u8 = new Uint8Array(ram.buffer, ram.byteOffset, ram.byteLength);
    // fresh wasm memory is already zero; filling would commit all of it
    if (this.loaded) u8.fill(0);
    this.loaded = true;
    for (const s of this.image.segments) {
      const o = s.paddr - RAM_BASE;
      if (o < 0 || o + s.memsz > ram.byteLength) {
        throw new Error(`ELF segment at 0x${s.paddr.toString(16)} not in RAM`);
      }
      u8.set(s.data, o);
    }
  }

  restart() { // power-on state; also used for sifive_test reset
    this.load();
    this.w.restart(this.image.entry);
  }

  onOutput(cb) { this.outputCb = cb; }
  onPowerOff(cb) { this.powerCb = cb; }

  // Runs up to n instructions; returns how many were executed.
  step(n) {
    let done = 0;
    while (done < n && this.powered) {
      const d = this.w.run(n - done);
      if (d < 0) throw this.error();
      done += d;
      if (!this.w.resetting()) break;
      this.restart();
    }
    return done;
  }

  error() {
    const w = this.w, has = w.err_has(), info = {};
    const msg = utf8.decode(new Uint8Array(w.memory.buffer, w.err_msg(),
      w.err_len()));
    if (has & 1) info.pc = w.err_pc();
    if (has & 2) info.insn = w.err_insn() >>> 0;
    if (has & 4) info.csr = w.err_csr();
    if (has & 8) info.addr = w.err_addr();
    return new EmuUnsupported(msg, info);
  }
}
