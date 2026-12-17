// Live RIO terminal: Screen (console bytes -> HTML), keyBytes (key event ->
// UART bytes), Runner (machine + screen + CPU budget) and boot (the DOM
// glue). Only boot touches the DOM, so the rest runs under Node tests.
import { Machine, loadWasm, realTimeClock } from "./emu/wasm.js";
import { esc, sgr, cls } from "./ansi.js";

const SCROLLBACK = 500;
const ESC = "\x1b";

// Console model: lines of cells {c: char, k: css classes}. The cursor is
// always on the last line. shortcut: only SGR, ESC[2J and ESC[H are
// understood (all RIO sends); add cursor movement if RIO starts using it.
export class Screen {
  constructor(maxLines = SCROLLBACK) {
    this.maxLines = maxLines;
    this.clear();
  }

  clear() {
    this.lines = [[]];
    this.col = 0;
    this.state = { bold: false, fg: null };
    this.mode = 0; // 0 text, 1 after ESC, 2 inside ESC [
    this.params = "";
  }

  put(c) {
    const line = this.lines[this.lines.length - 1];
    while (line.length < this.col) line.push({ c: " ", k: "" });
    line[this.col++] = { c, k: cls(this.state) };
  }

  csi(final) {
    if (final === "m") sgr(this.state, this.params);
    else if (final === "J" && /^[23]?$/.test(this.params)) {
      this.lines = [[]];
      this.col = 0;
    } else if (final === "H") this.col = 0;
  }

  write(text) {
    for (const ch of text) {
      if (this.mode === 1) {
        this.mode = ch === "[" ? 2 : 0;
        this.params = "";
      } else if (this.mode === 2) {
        if (/[0-9;?]/.test(ch)) this.params += ch;
        else { this.mode = 0; this.csi(ch); }
      } else if (ch === ESC) this.mode = 1;
      else if (ch === "\r") this.col = 0;
      else if (ch === "\n") {
        this.lines.push([]);
        this.col = 0;
        if (this.lines.length > this.maxLines) this.lines.shift();
      } else if (ch === "\b") {
        this.col = Math.max(0, this.col - 1);
      } else if (ch === "\t") {
        do this.put(" "); while (this.col % 8);
      } else if (ch >= " ") this.put(ch);
    }
  }

  // Cells are grouped into spans of equal class; the cursor is its own span.
  html() {
    const first = Math.max(0, this.lines.findIndex((l) => l.length));
    return this.lines.slice(first).map((line, j) => {
      const i = first + j;
      const cells = line.slice();
      const last = i === this.lines.length - 1;
      if (last) {
        while (cells.length <= this.col) cells.push({ c: " ", k: "" });
        cells[this.col] = { c: cells[this.col].c, k: "cur" };
      }
      let out = "", k = null, run = "";
      const flush = () => {
        if (run) out += k ? `<span class="${k}">${esc(run)}</span>` : esc(run);
      };
      for (const cell of cells) {
        if (cell.k !== k) { flush(); k = cell.k; run = ""; }
        run += cell.c;
      }
      flush();
      return out;
    }).join("\n");
  }

  text() {
    return this.lines.map((l) => l.map((x) => x.c).join("")).join("\n");
  }
}

// What QEMU's -nographic would send for a key; null = not ours (modifier
// shortcuts, Tab, arrows, ... stay with the browser).
export function keyBytes(e) {
  // Windows reports AltGr as Ctrl+Alt; its characters (@ # [ ] ...) are ours
  const altGr = e.getModifierState?.("AltGraph");
  if ((e.ctrlKey || e.altKey || e.metaKey) && !altGr) return null;
  if (e.key === "Enter") return "\r";
  if (e.key === "Backspace") return "\x7f";
  return e.key.length === 1 && e.key >= " " && e.key <= "~" ? e.key : null;
}

// Pasted/typed text to UART bytes: newlines become Enter, non-ASCII dropped.
export const textBytes = (s) =>
  Array.from(s.replace(/\r?\n/g, "\r"), (c) => c.charCodeAt(0))
    .filter((b) => b === 9 || b === 13 || (b >= 32 && b <= 127));

// Drives a machine into a screen. RIO busy-polls (no wfi), so once it
// waits at its prompt and the console has been quiet for 3 s, it runs only
// every 8th frame at a 2 ms budget. It never idles before RIO's first
// output (a slow phone in Low Power Mode needs more than 3 s to boot) or
// while a command runs, from Enter to the next prompt (`sleep 5000`;
// `exit` gets one too: RIO starts a fresh shell).
// shortcut: LibreWolf's resist-fingerprinting rounds performance.now() to
// 16.7 ms, so a budget really runs up to the next tick (~10 ms measured);
// upgrade to counting instructions per frame if that load matters.
export class Runner {
  constructor(machine, screen, now = () => performance.now()) {
    this.machine = machine;
    this.screen = screen;
    this.now = now;
    this.dirty = true;
    this.active = Infinity; // set by the first output or input
    this.prev = null; // previous frame timestamp
    this.n = 0;
    this.waiting = false; // a placeholder is on screen until RIO prints
    this.busy = false; // a command runs: from Enter to the next prompt
    this.tail = ""; // the last 4 characters RIO printed
    machine.onOutput((b) => {
      if (this.waiting) { screen.clear(); this.waiting = false; }
      const c = String.fromCharCode(b);
      this.tail = (this.tail + c).slice(-4);
      if (this.tail === ">>> ") this.busy = false;
      screen.write(c);
      this.dirty = true;
      this.active = now();
    });
  }

  input(bytes) {
    if (bytes.includes(13)) this.busy = true;
    this.machine.uart.input(bytes);
    this.active = this.now();
  }

  // Shown until RIO's first output replaces it (boot can take seconds).
  placeholder(text) {
    this.screen.write(text);
    this.waiting = this.dirty = true;
  }

  idle() { return !this.busy && this.now() - this.active > 3000; }

  // One animation frame of work; throws what the emulator throws. ts is the
  // rAF timestamp: the budget stays under half the frame interval (120 Hz).
  frame(ts) {
    const dt = this.prev === null ? 0 : ts - this.prev;
    if (ts !== undefined) this.prev = ts;
    const idle = this.idle();
    if (idle && ++this.n % 8) return;
    const end = this.now() +
      (idle ? 2 : Math.min(8, dt > 0 ? dt / 2 : 8));
    while (this.machine.powered && this.now() < end) this.machine.step(20000);
  }
}

export async function boot(pre, btn) {
  const [res] = await Promise.all([
    fetch(new URL("rio.elf", import.meta.url)), loadWasm()]);
  if (!res.ok) throw new Error(`rio.elf: HTTP ${res.status}`);
  const elf = new Uint8Array(await res.arrayBuffer());
  const screen = new Screen();
  let run, raf = 0, running = false;

  const ta = document.createElement("textarea");
  ta.className = "kbd";
  ta.tabIndex = -1;
  ta.setAttribute("aria-label", "RIO terminal input");
  ta.setAttribute("autocapitalize", "off");
  ta.setAttribute("autocorrect", "off");
  ta.setAttribute("autocomplete", "off");
  ta.spellcheck = false;
  pre.after(ta);
  pre.className = "live";
  pre.setAttribute("aria-label", "RIO terminal");
  pre.setAttribute("role", "textbox");
  pre.setAttribute("aria-multiline", "true");

  const send = (s) => running && run.input(textBytes(s));
  for (const el of [pre, ta]) {
    el.addEventListener("keydown", (e) => {
      const b = running && keyBytes(e);
      if (b) { e.preventDefault(); send(b); }
    });
    el.addEventListener("paste", (e) => {
      e.preventDefault();
      send(e.clipboardData.getData("text"));
    });
  }
  // Mobile keyboards report text, not keys; desktop keys never reach here.
  // Composition (Android) cannot be cancelled and repeats the whole word,
  // so only its final text is sent.
  ta.addEventListener("beforeinput", (e) => {
    if (e.isComposing || e.inputType === "insertCompositionText") return;
    e.preventDefault();
    if (e.inputType === "deleteContentBackward") send("\x7f");
    else if (e.inputType === "insertLineBreak") send("\r");
    else if (e.data) send(e.data);
  });
  ta.addEventListener("compositionend", (e) => {
    send(e.data);
    ta.value = "";
  });
  pre.addEventListener("click", () => {
    if (!getSelection().toString()) ta.focus({ preventScroll: true });
  });

  const draw = () => {
    if (!run.dirty) return;
    run.dirty = false;
    pre.innerHTML = screen.html();
    pre.scrollTop = pre.scrollHeight;
    // follow the cursor sideways too, for long lines on narrow screens
    const cur = pre.querySelector(".cur");
    if (cur) {
      const x = cur.getBoundingClientRect().right
        - pre.getBoundingClientRect().left + pre.scrollLeft;
      pre.scrollLeft = Math.max(0, x + 32 - pre.clientWidth);
    }
  };
  // clean: wipe the screen first, like `clear && echo msg`
  const stop = (msg, clean = false) => {
    running = false;
    pre.classList.add("off"); // no input any more: no cursor
    if (clean) screen.clear();
    screen.write(`${clean ? "" : "\r\n"}${msg}\r\n`);
    run.dirty = true;
    draw();
    btn.textContent = "Boot again";
  };
  const tick = (ts) => {
    raf = 0;
    if (document.hidden || !running) return;
    try { run.frame(ts); } catch (e) {
      return stop(`The emulator stopped: ${e.message}`);
    }
    draw();
    raf = requestAnimationFrame(tick);
  };
  const go = () => { if (running && !raf) raf = requestAnimationFrame(tick); };
  // A new Machine gets fresh RAM and a fresh clock (restart() would re-zero
  // 128 MiB and keep counting from the first boot).
  const start = () => {
    const machine = new Machine({ elf, clock: realTimeClock() });
    run = new Runner(machine, screen);
    run.placeholder("Booting RIO…");
    machine.onPowerOff(() => stop("RIO powered off.", true));
    running = true;
    pre.classList.remove("off");
    btn.textContent = "Reset";
    draw();
    pre.scrollIntoView({ block: "nearest" });
    pre.focus({ preventScroll: true });
    go();
  };
  document.addEventListener("visibilitychange", go);
  btn.onclick = (e) => {
    screen.clear();
    start();
    // a tap moved focus to the button: give the phone keyboard back
    if (e.pointerType === "touch") ta.focus({ preventScroll: true });
  };
  start();
}
