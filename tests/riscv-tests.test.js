import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runElf } from "./run-elf.js";
import skip from "./riscv-skip.js";

const dir = fileURLToPath(new URL("./fixtures/riscv-tests/", import.meta.url));
const groups = ["rv64ui-p", "rv64um-p", "rv64ua-p", "rv64uc-p", "rv64mi-p",
  "rv64si-p", "rv64ui-v"];
const files = readdirSync(dir).sort();

for (const g of groups) {
  test(`riscv-tests ${g}`, async (t) => {
    for (const f of files.filter((f) => f.startsWith(g + "-"))) {
      await t.test(f, { skip: skip[f] }, () => {
        const r = runElf(dir + f);
        assert.ok(r.pass, `tohost=${r.tohost} pc=0x${r.pc.toString(16)} ` +
          `after ${r.insns} instructions`);
      });
    }
  });
}
