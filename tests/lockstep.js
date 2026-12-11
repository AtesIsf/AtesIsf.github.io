// Runs the JS and the WASM emulator side by side, `every` instructions at a
// time, and returns the first point where pc, privilege, a register or the
// console output differ (null if none within `max` instructions).
import * as js from "../assets/rio/emu/machine.js";
import * as wasm from "../assets/rio/emu/wasm.js";

await wasm.loadWasm();

export const pair = (opts) => [new js.Machine(opts), new wasm.Machine(opts)];

const big = (m, i) =>
  BigInt.asIntN(64, (BigInt(m.cpu.hi[i]) << 32n) | BigInt(m.cpu.lo[i] >>> 0));

function diff(a, b, outA, outB) {
  if (a.cpu.pc !== b.cpu.pc) return ["pc", a.cpu.pc, b.cpu.pc];
  if (a.cpu.priv !== b.cpu.priv) return ["priv", a.cpu.priv, b.cpu.priv];
  for (let i = 1; i < 32; i++) {
    if (big(a, i) !== b.cpu.x[i]) return [`x${i}`, big(a, i), b.cpu.x[i]];
  }
  if (outA.join() !== outB.join()) return ["output", outA, outB];
  if (a.powered !== b.powered) return ["powered", a.powered, b.powered];
  return null;
}

// done(a, output): stop early, e.g. when riscv-tests' tohost is written
export function lockstep(a, b, { every = 1000, max = 1e6, done } = {}) {
  const outA = [], outB = [];
  a.onOutput((c) => outA.push(c));
  b.onOutput((c) => outB.push(c));
  let n = 0;
  for (;;) {
    const d = diff(a, b, outA, outB);
    if (d) return { at: n, what: d[0], js: d[1], wasm: d[2] };
    if (n >= max || !a.powered || done?.(a, outA)) return null;
    n += a.step(every);
    b.step(every);
  }
}
