import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const wasm = here("../assets/rio/emu/rio.wasm");
const clang = spawnSync("clang", ["--version"]).status === 0;

test("committed rio.wasm is a fresh build of emu/c", { skip: !clang &&
  "no clang" }, () => {
  const dir = mkdtempSync(tmpdir() + "/rio-wasm-");
  try {
    const out = dir + "/rio.wasm";
    const r = spawnSync(here("../scripts/build-wasm.sh"), [out],
      { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(readFileSync(out).equals(readFileSync(wasm)),
      "stale: run scripts/build-wasm.sh");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("rio.wasm instantiates and gives 128 MiB of zeroed RAM", async () => {
  const { instance } = await WebAssembly.instantiate(readFileSync(wasm), {
    env: { uart_tx() {}, clock: () => 0, power_off() {} } });
  const { init, memory } = instance.exports;
  const ram = init(128 << 20);
  assert.ok(ram > 0);
  assert.ok(memory.buffer.byteLength >= ram + (128 << 20));
  const u8 = new Uint8Array(memory.buffer, ram, 128 << 20);
  assert.equal(u8[0] | u8[(128 << 20) - 1], 0);
});
