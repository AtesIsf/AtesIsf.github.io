// The WASM emulator against the JS one, while both exist.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
