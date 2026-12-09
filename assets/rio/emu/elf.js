// Minimal ELF64 little-endian loader: PT_LOAD segments (by physical
// address, like QEMU's -kernel) and the symbol table.

const utf8 = new TextDecoder();

export function parseElf(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, false) !== 0x7f454c46 || u8[4] !== 2 || u8[5] !== 1) {
    throw new Error("not a little-endian ELF64 file");
  }
  if (dv.getUint16(18, true) !== 243) throw new Error("not a RISC-V ELF");
  const u64 = (o) => Number(dv.getBigUint64(o, true));
  const entry = u64(24);
  const phoff = u64(32), shoff = u64(40);
  const phentsize = dv.getUint16(54, true), phnum = dv.getUint16(56, true);
  const shentsize = dv.getUint16(58, true), shnum = dv.getUint16(60, true);

  const segments = [];
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    if (dv.getUint32(p, true) !== 1) continue; // PT_LOAD
    const off = u64(p + 8), filesz = u64(p + 32);
    segments.push({
      paddr: u64(p + 24),
      memsz: u64(p + 40),
      data: u8.subarray(off, off + filesz),
    });
  }

  const symbols = new Map();
  for (let i = 0; i < shnum; i++) {
    const s = shoff + i * shentsize;
    if (dv.getUint32(s + 4, true) !== 2) continue; // SHT_SYMTAB
    const off = u64(s + 24), size = u64(s + 32), ent = u64(s + 56);
    const strSec = shoff + dv.getUint32(s + 40, true) * shentsize;
    const strOff = u64(strSec + 24);
    for (let o = off; o < off + size; o += ent) {
      let n = strOff + dv.getUint32(o, true), e = n;
      while (u8[e]) e++;
      const name = utf8.decode(u8.subarray(n, e));
      if (name) symbols.set(name, u64(o + 8));
    }
  }
  return { entry, segments, symbols };
}
