// The WASM emulator against the JS one, while both exist.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pair, lockstep } from "./lockstep.js";

const elf = (f) => readFileSync(fileURLToPath(new URL(f, import.meta.url)));
const rio = elf("../assets/rio/rio.elf");
const add = elf("./fixtures/riscv-tests/rv64ui-p-add");
const ramOf = (m) => new Uint8Array(m.bus.ram.buffer, m.bus.ram.byteOffset,
  m.bus.ram.byteLength);

test("both machines load the same RAM image", () => {
  for (const e of [rio, add]) {
    const [a, b] = pair({ elf: e, ramSize: 16 << 20 });
    assert.ok(Buffer.from(ramOf(a)).equals(Buffer.from(ramOf(b))));
    assert.equal(a.cpu.pc, b.cpu.pc);
  }
});

test("lockstep names a register that differs", () => {
  const [a, b] = pair({ elf: add, ramSize: 16 << 20 });
  b.cpu.x[5] = 1n;
  assert.deepEqual(lockstep(a, b), { at: 0, what: "x5", js: 0n, wasm: 1n });
});

test("expand_c equals expandC for every 16-bit instruction", async () => {
  const { expandC } = await import("../assets/rio/emu/rvc.js");
  const [, b] = pair({ elf: add, ramSize: 1 << 20 });
  for (let h = 0; h < 0x10000; h++) {
    if ((h & 3) === 3) continue;
    const want = expandC(h) >>> 0;
    assert.equal(b.w.expand_c(h) >>> 0, want, `0x${h.toString(16)}`);
  }
});

test("lockstep agrees on every riscv-tests ELF until tohost", () => {
  const dir = new URL("./fixtures/riscv-tests/", import.meta.url);
  for (const f of readdirSync(dir).sort()) {
    const [a, b] = pair({ elf: elf(`./fixtures/riscv-tests/${f}`),
      ramSize: 16 << 20 });
    const tohost = a.symbols.get("tohost") - a.bus.base;
    const done = (m) => m.bus.ram.getUint32(tohost, true) !== 0;
    assert.equal(lockstep(a, b, { every: 1, max: 2e5, done }), null, f);
  }
});

test("lockstep agrees across the RIO boot to its prompt", () => {
  const [a, b] = pair({ elf: rio });
  const prompt = (m, out) => Buffer.from(out).includes(">>> ");
  assert.equal(lockstep(a, b, { every: 100000, max: 2e7, done: prompt }),
    null);
});

test("EmuUnsupported says the same on both machines", () => {
  const cases = {
    csr: [0x74702573], // csrr a0, 0x747
    fp: [0x02007053], // fadd.d
    clint: [0x020002b7, 0x0002a503], // lui t0, 0x2000; lw a0, 0(t0)
    thre: [0x100002b7, 0x00200313, 0x006280a3], // UART IER = THRE
  };
  for (const [name, words] of Object.entries(cases)) {
    const errs = pair({ elf: add, ramSize: 16 << 20 }).map((m) => {
      words.forEach((w, i) => m.bus.ram.setUint32(i * 4, w, true));
      try { m.step(100); } catch (e) { return e; }
      return null;
    });
    assert.ok(errs[0], name);
    assert.equal(errs[1]?.message, errs[0].message, name);
    for (const k of ["pc", "insn", "csr", "addr"]) {
      assert.equal(errs[1][k], errs[0][k], `${name}.${k}`);
    }
  }
});

test("WASM boots RIO at least 2.5 times as fast as JS", async () => {
  const js = await import("../assets/rio/emu/machine.js");
  const wasm = await import("../assets/rio/emu/wasm.js");
  const boot = (emu) => { // best of 3, in ms
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const m = new emu.Machine({ elf: rio, clock: emu.instructionClock() });
      const out = [];
      m.onOutput((c) => out.push(c));
      const t0 = performance.now();
      while (!Buffer.from(out).includes(">>> ")) m.step(100000);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };
  const [a, b] = [boot(js), boot(wasm)];
  console.log(`# boot: JS ${a.toFixed(0)} ms, WASM ${b.toFixed(0)} ms`);
  assert.ok(a / b >= 2.5, `only ${(a / b).toFixed(1)}x`);
});
