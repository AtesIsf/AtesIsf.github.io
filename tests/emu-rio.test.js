import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drive } from "./run-elf.js";

const fx = (f) => fileURLToPath(new URL("./fixtures/" + f, import.meta.url));
const site = (f) => fileURLToPath(new URL("../" + f, import.meta.url));
const golden = (f) => readFileSync(fx(f), "utf8");
// the only value that legitimately differs between runs
const norm = (s) => s.replace(/(UPTIME:.*?)\d+h \d+m \d+s/g, "$1<t>");

test("rio.elf prints the QEMU boot banner, reaching the prompt in <1 s", () => {
  const t0 = performance.now();
  const r = drive(site("assets/rio/rio.elf"), [], { until: ">>> " });
  const ms = performance.now() - t0;
  console.log(`# boot: ${r.insns} instructions, ${ms.toFixed(0)} ms, ` +
    `${(r.insns / ms / 1000).toFixed(1)} MIPS`);
  const boot = golden("session.qemu.txt").split(/(?<=>>> )/)[0];
  assert.equal(r.text, boot);
  // loose: a shared CI runner took 418 ms for what takes ~100 ms here
  assert.ok(ms < 1000, `boot took ${ms.toFixed(0)} ms`);
});

test("rio-test.elf output equals QEMU's, exit status 0", () => {
  const r = drive(fx("rio-test.elf"));
  assert.equal(r.code, 0);
  assert.equal(norm(r.text), norm(golden("rio-test.qemu.txt")));
});

test("scripted session equals QEMU's", () => {
  const cmds = golden("session.cmds").split("\n").filter(Boolean);
  const r = drive(site("assets/rio/rio.elf"), cmds);
  assert.equal(r.code, 0);
  assert.equal(norm(r.text), norm(golden("session.qemu.txt")));
});
