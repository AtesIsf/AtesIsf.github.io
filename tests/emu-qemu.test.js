// Differential test: the same ELFs under live QEMU (in the rio container)
// and in the emulator. Skipped when no container engine / image exists.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { drive } from "./run-elf.js";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const engine = ["podman", "docker"].find((e) =>
  spawnSync(e, ["image", "exists", "rio"]).status === 0 ||
  (e === "docker" && spawnSync(e, ["image", "inspect", "rio"]).status === 0));
const norm = (s) => s.replace(/(UPTIME:.*?)\d+h \d+m \d+s/g, "$1<t>");

function qemu(elf, cmds) {
  const dir = mkdtempSync(tmpdir() + "/rio-diff-");
  try {
    copyFileSync(elf, dir + "/x.elf");
    const r = spawnSync("node", [here("../scripts/drive.js"), dir, engine,
      "x.elf", ...cmds], { encoding: "utf8", timeout: 90000 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const skip = engine ? false : "no podman/docker with a `rio` image";
const cmds = readFileSync(here("./fixtures/session.cmds"), "utf8")
  .split("\n").filter(Boolean);

test("rio-test.elf: live QEMU and emulator agree", { skip }, () => {
  const elf = here("./fixtures/rio-test.elf");
  assert.equal(norm(drive(elf).text), norm(qemu(elf, [])));
});

test("rio.elf shell session: live QEMU and emulator agree", { skip }, () => {
  const elf = here("../assets/rio/rio.elf");
  assert.equal(norm(drive(elf, cmds).text), norm(qemu(elf, cmds)));
});
