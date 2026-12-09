// Expands a 16-bit RVC instruction (RV64) into its 32-bit equivalent.
// Returns 0 for illegal encodings; FP forms are reported via `fp`.

const bits = (x, hi, lo) => (x >>> lo) & ((1 << (hi - lo + 1)) - 1);
const sext = (x, n) => (x << (32 - n)) >> (32 - n);

const encR = (op, f3, f7, rd, rs1, rs2) =>
  (f7 << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op;
const encI = (op, f3, rd, rs1, imm) =>
  ((imm & 0xfff) << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op;
const encS = (f3, rs1, rs2, imm) =>
  (bits(imm, 11, 5) << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) |
  (bits(imm, 4, 0) << 7) | 0x23;
const encB = (f3, rs1, rs2, i) =>
  (bits(i, 12, 12) << 31) | (bits(i, 10, 5) << 25) | (rs2 << 20) |
  (rs1 << 15) | (f3 << 12) | (bits(i, 4, 1) << 8) |
  (bits(i, 11, 11) << 7) | 0x63;
const encJ = (rd, i) =>
  (bits(i, 20, 20) << 31) | (bits(i, 10, 1) << 21) |
  (bits(i, 11, 11) << 20) | (bits(i, 19, 12) << 12) | (rd << 7) | 0x6f;

export const RVC_FP = -1; // c.fld/c.fsd and friends

export function expandC(h) {
  const op = h & 3, f3 = bits(h, 15, 13);
  const rdp = 8 + bits(h, 4, 2), rs1p = 8 + bits(h, 9, 7);
  const rd = bits(h, 11, 7), rs2 = bits(h, 6, 2);
  const imm6 = sext((bits(h, 12, 12) << 5) | rs2, 6);
  const sh = (bits(h, 12, 12) << 5) | rs2;
  if (h === 0) return 0;
  if (op === 0) {
    const w = (bits(h, 12, 10) << 3) | (bits(h, 6, 6) << 2) |
      (bits(h, 5, 5) << 6); // lw/sw offset
    const d = (bits(h, 12, 10) << 3) | (bits(h, 6, 5) << 6); // ld/sd
    switch (f3) {
      case 0: {
        const n = (bits(h, 12, 11) << 4) | (bits(h, 10, 7) << 6) |
          (bits(h, 6, 6) << 2) | (bits(h, 5, 5) << 3);
        return n ? encI(0x13, 0, rdp, 2, n) : 0;
      }
      case 1: case 5: return RVC_FP;
      case 2: return encI(0x03, 2, rdp, rs1p, w);
      case 3: return encI(0x03, 3, rdp, rs1p, d);
      case 6: return encS(2, rs1p, rdp, w);
      case 7: return encS(3, rs1p, rdp, d);
      default: return 0;
    }
  }
  if (op === 1) {
    switch (f3) {
      case 0: return encI(0x13, 0, rd, rd, imm6);
      case 1: return rd ? encI(0x1b, 0, rd, rd, imm6) : 0;
      case 2: return encI(0x13, 0, rd, 0, imm6);
      case 3: {
        if (rd === 2) {
          const n = sext((bits(h, 12, 12) << 9) | (bits(h, 4, 3) << 7) |
            (bits(h, 5, 5) << 6) | (bits(h, 2, 2) << 5) |
            (bits(h, 6, 6) << 4), 10);
          return n ? encI(0x13, 0, 2, 2, n) : 0;
        }
        if (!imm6) return 0;
        return ((imm6 << 12) & 0xfffff000) | (rd << 7) | 0x37;
      }
      case 4: {
        const k = bits(h, 11, 10), r = rs1p;
        if (k === 0) return encI(0x13, 5, r, r, sh);
        if (k === 1) return encI(0x13, 5, r, r, sh | 0x400);
        if (k === 2) return encI(0x13, 7, r, r, imm6);
        const s = bits(h, 6, 5);
        if (bits(h, 12, 12)) {
          if (s > 1) return 0;
          return encR(0x3b, 0, s ? 0 : 0x20, r, r, rdp);
        }
        return encR(0x33, [0, 4, 6, 7][s], s ? 0 : 0x20, r, r, rdp);
      }
      case 5: {
        const o = sext((bits(h, 12, 12) << 11) | (bits(h, 11, 11) << 4) |
          (bits(h, 10, 9) << 8) | (bits(h, 8, 8) << 10) |
          (bits(h, 7, 7) << 6) | (bits(h, 6, 6) << 7) |
          (bits(h, 5, 3) << 1) | (bits(h, 2, 2) << 5), 12);
        return encJ(0, o);
      }
      default: {
        const o = sext((bits(h, 12, 12) << 8) | (bits(h, 11, 10) << 3) |
          (bits(h, 6, 5) << 6) | (bits(h, 4, 3) << 1) |
          (bits(h, 2, 2) << 5), 9);
        return encB(f3 === 6 ? 0 : 1, rs1p, 0, o);
      }
    }
  }
  switch (f3) { // op === 2
    case 0: return encI(0x13, 1, rd, rd, sh);
    case 1: case 5: return RVC_FP;
    case 2: {
      const n = (bits(h, 12, 12) << 5) | (bits(h, 6, 4) << 2) |
        (bits(h, 3, 2) << 6);
      return rd ? encI(0x03, 2, rd, 2, n) : 0;
    }
    case 3: {
      const n = (bits(h, 12, 12) << 5) | (bits(h, 6, 5) << 3) |
        (bits(h, 4, 2) << 6);
      return rd ? encI(0x03, 3, rd, 2, n) : 0;
    }
    case 4:
      if (!bits(h, 12, 12)) {
        if (rs2) return encR(0x33, 0, 0, rd, 0, rs2); // c.mv
        return rd ? encI(0x67, 0, 0, rd, 0) : 0; // c.jr
      }
      if (rs2) return encR(0x33, 0, 0, rd, rd, rs2); // c.add
      return rd ? encI(0x67, 0, 1, rd, 0) : 0x00100073; // c.jalr, c.ebreak
    case 6: return encS(2, 2, rs2, (bits(h, 12, 9) << 2) |
      (bits(h, 8, 7) << 6));
    default: return encS(3, 2, rs2, (bits(h, 12, 10) << 3) |
      (bits(h, 9, 7) << 6));
  }
}
