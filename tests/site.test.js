const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const pages = ["index", "projects", "research", "setup", "writing"]
  .map((n) => n + ".html");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const side = (h) => h.match(/<header class="side">[\s\S]*?<\/header>/)[0];

test("sidebar is identical except aria-current, once, on own link", () => {
  const strip = (s) => s.replace(' aria-current="page"', "");
  const base = strip(side(read(pages[0])));
  for (const p of pages) {
    const s = side(read(p));
    assert.equal(strip(s), base, p);
    const cur = s.match(/aria-current/g) || [];
    assert.equal(cur.length, 1, p);
    assert.ok(s.includes(`<a href="${p}" aria-current="page">`), p);
  }
});

test("local href/src resolve", () => {
  for (const p of pages) {
    const h = read(p);
    for (const m of h.matchAll(/(?:href|src)\s*=\s*"([^"]*)"/g)) {
      const u = m[1];
      if (/^(https?:|mailto:|#)/.test(u)) continue;
      assert.ok(fs.existsSync(path.join(root, u.split("#")[0])), `${p}: ${u}`);
    }
  }
});

test("no ' · ' or ' | ' in visible text", () => {
  for (const p of pages) {
    const text = read(p).replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
      .replace(/<[^>]*>/g, "");
    assert.ok(!/ [·|] /.test(text), p);
  }
});

test("touched files have no line over 80 columns", () => {
  const files = [...pages, "assets/css/palette.css", "assets/css/style.css",
    "scripts/update-rio.sh", "scripts/drive.js", "scripts/ansi2html.js",
    "scripts/build-riscv-tests.sh", "tests/site.test.js",
    "tests/ansi2html.test.js", "tests/rio.test.js", "tests/run-elf.js",
    "tests/riscv-skip.js", "tests/riscv-tests.test.js",
    "tests/emu-rio.test.js", "tests/emu-units.test.js",
    "tests/emu-qemu.test.js", "tests/wasm-build.test.js",
    "tests/wasm.test.js", "tests/lockstep.js",
    "scripts/build-wasm.sh",
    "tests/term.test.js", "assets/rio/term.js", "assets/rio/ansi.js",
    ...fs.readdirSync(path.join(root, "assets/rio/emu"))
      .filter((f) => f.endsWith(".js")).map((f) => "assets/rio/emu/" + f),
    ...fs.readdirSync(path.join(root, "emu/c")).map((f) => "emu/c/" + f)];
  for (const f of files) {
    read(f).split("\n").forEach((l, i) =>
      assert.ok([...l].length <= 80, `${f}:${i + 1} is ${[...l].length}`));
  }
});

test("home: boot script is inline, loads nothing before the click", () => {
  const h = read("index.html");
  assert.equal((h.match(/<script/g) || []).length, 1);
  assert.ok(!/<script[^>]*src=/.test(h));
  assert.ok(h.includes('import("./assets/rio/term.js")'));
  assert.ok(h.indexOf("<script") > h.indexOf("<!-- rio:end -->"));
});

test("the terminal runs rio.wasm", () => {
  assert.ok(fs.existsSync(path.join(root, "assets/rio/emu/rio.wasm")));
  assert.ok(read("assets/rio/emu/wasm.js").includes('"rio.wasm"'));
  assert.ok(read("assets/rio/term.js").includes('from "./emu/wasm.js"'));
});
