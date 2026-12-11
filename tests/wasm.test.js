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
