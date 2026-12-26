import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Machine, instructionClock, loadWasm, realTimeClock }
  from "../assets/rio/emu/wasm.js";
import { Screen, Runner, keyBytes, textBytes } from "../assets/rio/term.js";

await loadWasm();

const E = "\x1b";
const key = (key, o = {}) => keyBytes({ key, ...o });

test("text, CR, LF and colors", () => {
  const s = new Screen();
  s.write(`a${E}[0;1;96mb${E}[0mc\r\nd`);
  assert.equal(s.text(), "abc\nd");
  assert.equal(s.html(),
    'a<span class="b c14">b</span>c\nd<span class="cur"> </span>');
});

test("escape sequences split across writes", () => {
  const s = new Screen();
  for (const ch of `${E}[91mX${E}[0mY`) s.write(ch);
  assert.match(s.html(), /^<span class="c9">X<\/span>Y/);
});

test("html is escaped", () => {
  const s = new Screen();
  s.write('<b>&"');
  assert.ok(s.html().startsWith("&lt;b&gt;&amp;&quot;"));
});

test("RIO's backspace echo erases a character", () => {
  const s = new Screen();
  s.write("fetx\b \b");
  s.write("ch");
  assert.equal(s.text(), "fetch");
});

test("clear screen and home", () => {
  const s = new Screen();
  s.write(`one\r\ntwo\r\n${E}[2J${E}[Hnew`);
  assert.equal(s.text(), "new");
  assert.equal(s.lines.length, 1);
});

test("tab advances to a multiple of 8", () => {
  const s = new Screen();
  s.write("ab\tc");
  assert.equal(s.text(), "ab      c");
});

test("scrollback is capped, newest lines kept", () => {
  const s = new Screen(5);
  for (let i = 0; i < 20; i++) s.write(`l${i}\r\n`);
  assert.equal(s.lines.length, 5);
  assert.equal(s.text(), "l16\nl17\nl18\nl19\n");
});

test("key mapping", () => {
  assert.equal(key("a"), "a");
  assert.equal(key(" "), " ");
  assert.equal(key("Enter"), "\r");
  assert.equal(key("Backspace"), "\x7f");
  assert.deepEqual(textBytes(key("Backspace")), [127]);
  assert.equal(key("@", { ctrlKey: true, altKey: true,
    getModifierState: (m) => m === "AltGraph" }), "@");
  assert.equal(key("a", { ctrlKey: true }), null);
  assert.equal(key("r", { metaKey: true }), null);
  assert.equal(key("x", { altKey: true }), null);
  for (const k of ["Tab", "Shift", "ArrowUp", "F5", "é"]) {
    assert.equal(key(k), null, k);
  }
});

test("paste bytes: newline becomes CR, non-ASCII dropped", () => {
  assert.deepEqual(textBytes("a\nb\r\né"), [97, 13, 98, 13]);
});

test("a real machine renders the fetch output", () => {
  const elf = readFileSync(
    fileURLToPath(new URL("../assets/rio/rio.elf", import.meta.url)));
  const m = new Machine({ elf, clock: instructionClock() });
  const screen = new Screen();
  const run = new Runner(m, screen, () => performance.now());
  const until = (s) => {
    for (let i = 0; i < 400 && !screen.text().includes(s); i++) run.frame();
    assert.ok(screen.text().includes(s), `never saw ${s}`);
  };
  until(">>> ");
  run.input(textBytes("fetch\r"));
  until("shell@rio");
  assert.match(screen.html(), /<span class="b c14">/);
  run.input(textBytes("shutdown\r"));
  for (let i = 0; i < 100 && m.powered; i++) run.frame();
  assert.equal(m.powered, false);
});

const fakeMachine = (calls, clock) => {
  const m = { powered: true, waiting: false, nextTimer: -1,
    onOutput(cb) { m.out = cb; }, uart: { input() {} },
    step: () => { calls.push(clock.t); clock.t += 5; return 1; } };
  return m;
};

test("runner skips wfi timer ticks up to wall time and then stops", () => {
  let wall = 0, skipped = [];
  const clock = {
    t: 0,
    skipTo(target) {
      if (target > wall) return false;
      skipped.push(target);
      return true;
    },
  };
  let ticks = 0;
  const m = {
    powered: true, waiting: true, nextTimer: 10000, clock,
    onOutput() {}, uart: { input() {} },
    step() {
      if (skipped.length > ticks) {
        ticks++;
        this.nextTimer += 10000;
        return 100;
      }
      return 0;
    },
  };
  const run = new Runner(m, new Screen(), () => wall / 10000);
  wall = 35000; // 3.5 ms elapsed: wake at 1, 2, 3 ms then stop
  run.frame(16);
  assert.deepEqual(skipped, [10000, 20000, 30000]);
});

test("the boot placeholder is replaced by RIO's first output", () => {
  const m = fakeMachine([], { t: 0 });
  const screen = new Screen();
  const run = new Runner(m, screen, () => 0);
  run.placeholder("Booting RIO…");
  assert.match(screen.html(), /Booting RIO…/);
  for (const c of "Welcome") m.out(c.charCodeAt(0));
  assert.doesNotMatch(screen.html(), /Booting/);
  assert.match(screen.html(), /Welcome/);
});

test("guest time lags between frames, then catches up, not past wall", () => {
  let wall = 0;
  const clock = realTimeClock(() => wall);
  clock(0);
  wall = 16; // a frame gap: 16 ms, no instructions ran
  assert.equal(clock(100), 50, "no jump: 2 instructions per tick");
  assert.equal(clock(100000), 50000, "catching up");
  assert.equal(clock(1e9), 160000, "never ahead of the wall clock");
  assert.equal(clock(10), 160000, "a guest reset does not go back");
  assert.equal(clock.skipTo(170000), false, "skipTo never passes wall");
  wall = 20;
  assert.equal(clock.skipTo(180000), true, "skipTo advances to stimecmp");
  assert.equal(clock(10), 180000);
});
