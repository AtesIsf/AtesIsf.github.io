import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Machine, EmuUnsupported } from "../assets/rio/emu/machine.js";

// Hosts hand-assembled code in a real ELF's RAM (the ELF is only a vehicle:
// its first words at 0x80000000 are overwritten).
const vehicle = readFileSync(fileURLToPath(
  new URL("./fixtures/riscv-tests/rv64ui-p-add", import.meta.url)));
const lui = (rd, imm) => (imm << 12) | (rd << 7) | 0x37;
const auipc = (rd, imm) => (imm << 12) | (rd << 7) | 0x17;
const addi = (rd, rs, imm) => (imm << 20) | (rs << 15) | (rd << 7) | 0x13;
const csr = (f3, rd, c, rs) => (c << 20) | (rs << 15) | (f3 << 12) |
  (rd << 7) | 0x73;
const load = (f3, rd, rs, off) => (off << 20) | (rs << 15) | (f3 << 12) |
  (rd << 7) | 0x03;
const store = (f3, rs2, rs, off) => ((off >> 5) << 25) | (rs2 << 20) |
  (rs << 15) | (f3 << 12) | ((off & 31) << 7) | 0x23;
const lw = (rd, rs, off) => load(2, rd, rs, off);
const lbu = (rd, rs, off) => load(4, rd, rs, off);
const sw = (rs2, rs, off) => store(2, rs2, rs, off);
const sb = (rs2, rs, off) => store(0, rs2, rs, off);
const JUMP_SELF = 0x0000006f;

function run(words, n = 2000) {
  const m = new Machine({ elf: vehicle, ramSize: 16 << 20 });
  words.forEach((w, i) => m.bus.ram.setUint32(i * 4, w, true));
  m.step(n);
  return m;
}

test("an unmodelled CSR is EmuUnsupported with pc and csr", () => {
  assert.throws(() => run([csr(2, 10, 0x747, 0)]), (e) =>
    e instanceof EmuUnsupported && e.csr === 0x747 && e.pc === 0x80000000 &&
    /0x747/.test(e.message));
});

test("a floating-point instruction is EmuUnsupported", () => {
  assert.throws(() => run([0x02007053]), (e) => // fadd.d
    e instanceof EmuUnsupported && e.insn === 0x02007053);
});

test("an unmodelled device (CLINT) is EmuUnsupported with address", () => {
  assert.throws(() => run([lui(5, 0x2000), lw(10, 5, 0)]), (e) =>
    e instanceof EmuUnsupported && e.addr === 0x2000000 && e.pc === 0x80000004);
});

test("empty virtio slots answer magic, version and vendor like QEMU", () => {
  const m = run([lui(5, 0x10001), lw(10, 5, 0), lw(11, 5, 4), lw(12, 5, 8),
    lw(13, 5, 12), JUMP_SELF]);
  const r = [10, 11, 12, 13].map((i) => m.cpu.lo[i]);
  assert.deepEqual(r, [0x74726976, 1, 0, 0x554d4551]);
});

test("an unmapped address is an access fault, not EmuUnsupported", () => {
  const m = run([lui(5, 0x8000), lw(10, 5, 0)], 2);
  assert.equal(m.cpu.mcause, 5n);
  assert.equal(m.cpu.mtval, 0x8000000n);
});

// UART RX -> PLIC -> external interrupt for context `ctx` (0 = M, 1 = S)
for (const [ctx, bit, cause] of [[1, 9, 9], [0, 11, 11]]) {
  test(`UART RX interrupts through PLIC context ${ctx} (cause ${cause})`,
    () => {
      const T0 = 5, T1 = 6, T2 = 7, T3 = 28, T4 = 29, T5 = 30, T6 = 31;
      const code = [
        lui(T0, 0x0c000), addi(T1, 0, 1), sw(T1, T0, 40), // priority[10]
        lui(T2, 0x0c002), addi(T2, T2, 0x80 * ctx), // context enable word
        addi(T3, 0, 1 << 10), sw(T3, T2, 0), // enable source 10
        lui(T4, 0x10000), addi(T5, 0, 1), sb(T5, T4, 1), // UART IER = RDA
        auipc(T6, 0), addi(T6, T6, 0x80 - 4 * 10), csr(1, 0, 0x305, T6),
        addi(T6, 0, (1 << bit) >> 1), addi(T6, T6, (1 << bit) >> 1),
        csr(1, 0, 0x304, T6), // mie
        addi(T6, 0, 8), csr(2, 0, 0x300, T6), // mstatus.MIE
        JUMP_SELF,
      ];
      const handler = [
        csr(2, 10, 0x342, 0), // a0 = mcause
        lui(T0, 0x0c200 + ctx), lw(11, T0, 4), // a1 = claimed source
        lui(T4, 0x10000), lbu(12, T4, 0), // a2 = received byte
        sw(11, T0, 4), // complete
        JUMP_SELF,
      ];
      const m = new Machine({ elf: vehicle, ramSize: 16 << 20 });
      const put = (at, ws) => ws.forEach((w, i) =>
        m.bus.ram.setUint32(at + i * 4, w, true));
      put(0, code);
      put(0x80, handler);
      m.step(100);
      assert.equal(m.cpu.lo[10], 0, "no interrupt before input");
      m.uart.input([65]);
      m.step(1000);
      assert.equal(m.cpu.lo[10], cause);
      assert.equal(m.cpu.hi[10], -(2 ** 31)); // interrupt bit
      assert.equal(m.cpu.lo[11], 10, "claimed the UART source");
      assert.equal(m.cpu.lo[12], 65);
      assert.equal(ctx ? m.plic.seip() : m.plic.meip(), false, "drained");
    });
}

test("CSR reset values and WARL fields match QEMU's", () => {
  const m = run([
    csr(2, 10, 0x301, 0), csr(2, 11, 0x100, 0), csr(2, 12, 0x300, 0),
    csr(2, 13, 0x30a, 0), lui(5, 6), csr(2, 0, 0x300, 5), // mstatus.FS = 3
    csr(2, 14, 0x300, 0), csr(2, 15, 0x100, 0), JUMP_SELF]);
  const v = (i) => [m.cpu.hi[i] >>> 0, m.cpu.lo[i] >>> 0];
  assert.deepEqual(v(10), [0x80000000, 0x141105], "misa: A C I M S U");
  assert.deepEqual(v(11), [0x2, 0], "sstatus has UXL only");
  assert.deepEqual(v(12), [0xa, 0], "mstatus: UXL and SXL");
  assert.deepEqual(v(13), [0x20000000, 0], "menvcfg.ADUE resets to 1");
  assert.deepEqual(v(14), [0x8000000a, 0x6000], "FS is kept, SD set");
  assert.deepEqual(v(15), [0x80000002, 0x6000]);
});

test("mip read-modify-write ignores live hardware bits", () => {
  const m = run([
    addi(5, 0, 1), (63 << 20) | (5 << 15) | (1 << 12) | (5 << 7) | 0x13,
    csr(1, 0, 0x30a, 5), // menvcfg.STCE
    csr(1, 0, 0x14d, 0), // stimecmp = 0: STIP is now asserted
    addi(6, 0, 2), csr(2, 0, 0x344, 6), // csrs mip, SSIP
    csr(1, 0, 0x30a, 0), // STCE off again: STIP must be gone
    csr(2, 10, 0x344, 0), JUMP_SELF]);
  assert.equal(m.cpu.lo[10], 2);
});

test("a trap to M beats a delegated S interrupt; MEI > ... > STI", () => {
  const code = [];
  const put = (...w) => code.push(...w);
  put(addi(5, 0, 0x200), csr(1, 0, 0x303, 5)); // mideleg = SEI
  put(addi(5, 0, 0x220), csr(1, 0, 0x304, 5)); // mie = SEIE | STIE
  put(addi(5, 0, 1), (63 << 20) | (5 << 15) | (1 << 12) | (5 << 7) | 0x13);
  put(csr(1, 0, 0x30a, 5), csr(1, 0, 0x14d, 0)); // STCE, stimecmp = 0
  put(addi(5, 0, 0x200), csr(2, 0, 0x344, 5)); // SEIP, software
  put(auipc(6, 0), addi(6, 6, 0x80 - 4 * code.length), csr(1, 0, 0x305, 6));
  put(addi(5, 0, 0x400), addi(5, 5, 0x402), csr(2, 0, 0x300, 5)); // S, SIE
  const at = code.length;
  put(auipc(6, 0), addi(6, 6, 4 * (at + 5) - 4 * at), csr(1, 0, 0x341, 6));
  put(0x30200073, 0, JUMP_SELF); // mret; padding; S-mode loop
  const m = new Machine({ elf: vehicle, ramSize: 16 << 20 });
  code.forEach((w, i) => m.bus.ram.setUint32(i * 4, w, true));
  m.bus.ram.setUint32(0x80, csr(2, 10, 0x342, 0), true);
  m.bus.ram.setUint32(0x84, JUMP_SELF, true);
  m.step(500);
  assert.equal(m.cpu.lo[10], 5, "STI (to M) first");
  assert.equal(m.cpu.priv, 3);
});

test("writing an Sv48 satp is EmuUnsupported, not ignored", () => {
  assert.throws(() => run([addi(5, 0, 9), (60 << 20) | (5 << 15) |
    (1 << 12) | (5 << 7) | 0x13, csr(1, 0, 0x180, 5)]), (e) =>
    e instanceof EmuUnsupported && e.csr === 0x180);
});
