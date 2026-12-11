// Runs a riscv-tests style ELF in the emulator and reports the result the
// way the test environment does: a write to `tohost` (1 = pass, n = test
// case n>>1 failed).
import { readFileSync } from "node:fs";

// EMU=wasm runs every test on rio.wasm instead of the JS emulator.
const emu = await import(process.env.EMU === "wasm" ?
  "../assets/rio/emu/wasm.js" : "../assets/rio/emu/machine.js");
await emu.loadWasm?.();
export const { Machine, instructionClock, EmuUnsupported } = emu;

export function runElf(path, { maxInsns = 5e6 } = {}) {
  const m = new Machine({ elf: readFileSync(path), ramSize: 16 << 20 });
  const addr = m.symbols.get("tohost");
  if (addr === undefined) throw new Error(`${path}: no tohost symbol`);
  const peek = () => m.bus.ram.getUint32(addr - m.bus.base, true);
  let done = 0;
  while (done < maxInsns && !peek() && m.powered) done += m.step(10000);
  const v = peek();
  return { pass: v === 1, tohost: v, insns: done, pc: m.cpu.pc, m };
}

// Boots an ELF with a console: waits for each ">>> " prompt and types the
// next command (like scripts/drive.js does for QEMU), until power-off or
// until `until` shows up in the output. CRLF is folded to LF, as in drive.js.
export function drive(path, cmds = [], { until, maxInsns = 2e9 } = {}) {
  const m = new Machine({ elf: readFileSync(path),
    clock: instructionClock() });
  const bytes = [];
  let code, answered = 0, insns = 0;
  m.onOutput((b) => bytes.push(b));
  m.onPowerOff((c) => { code = c; });
  const text = () => Buffer.from(bytes).toString("utf8")
    .replace(/\r\n?/g, "\n");
  cmds = [...cmds];
  while (m.powered && insns < maxInsns && !(until && text().includes(until))) {
    insns += m.step(100000);
    if (cmds.length && text().split(">>> ").length - 1 > answered) {
      m.uart.input(Buffer.from(cmds.shift() + "\r"));
      answered++;
    }
  }
  return { text: text(), code, insns, m };
}
