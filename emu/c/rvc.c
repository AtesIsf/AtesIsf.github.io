// Expands a 16-bit RVC instruction (RV64) into its 32-bit equivalent.
// Returns 0 for illegal encodings and RVC_FP for the FP forms.
#include "emu.h"

static uint32_t bits(uint32_t x, int hi, int lo) {
  return (x >> lo) & ((1u << (hi - lo + 1)) - 1);
}

static uint32_t sext(uint32_t x, int n) {
  return (uint32_t)((int32_t)(x << (32 - n)) >> (32 - n));
}

static uint32_t enc_r(uint32_t op, uint32_t f3, uint32_t f7, uint32_t rd,
    uint32_t rs1, uint32_t rs2) {
  return f7 << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | rd << 7 | op;
}

static uint32_t enc_i(uint32_t op, uint32_t f3, uint32_t rd, uint32_t rs1,
    uint32_t imm) {
  return (imm & 0xfff) << 20 | rs1 << 15 | f3 << 12 | rd << 7 | op;
}

static uint32_t enc_s(uint32_t f3, uint32_t rs1, uint32_t rs2, uint32_t imm) {
  return bits(imm, 11, 5) << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 |
    bits(imm, 4, 0) << 7 | 0x23;
}

static uint32_t enc_b(uint32_t f3, uint32_t rs1, uint32_t rs2, uint32_t i) {
  return bits(i, 12, 12) << 31 | bits(i, 10, 5) << 25 | rs2 << 20 |
    rs1 << 15 | f3 << 12 | bits(i, 4, 1) << 8 | bits(i, 11, 11) << 7 | 0x63;
}

static uint32_t enc_j(uint32_t rd, uint32_t i) {
  return bits(i, 20, 20) << 31 | bits(i, 10, 1) << 21 |
    bits(i, 11, 11) << 20 | bits(i, 19, 12) << 12 | rd << 7 | 0x6f;
}

static uint32_t quadrant0(uint32_t h, uint32_t f3, uint32_t rdp,
    uint32_t rs1p) {
  uint32_t w = bits(h, 12, 10) << 3 | bits(h, 6, 6) << 2 |
    bits(h, 5, 5) << 6; // lw/sw offset
  uint32_t d = bits(h, 12, 10) << 3 | bits(h, 6, 5) << 6; // ld/sd
  switch (f3) {
    case 0: {
      uint32_t n = bits(h, 12, 11) << 4 | bits(h, 10, 7) << 6 |
        bits(h, 6, 6) << 2 | bits(h, 5, 5) << 3;
      return n ? enc_i(0x13, 0, rdp, 2, n) : 0;
    }
    case 1: case 5: return RVC_FP;
    case 2: return enc_i(0x03, 2, rdp, rs1p, w);
    case 3: return enc_i(0x03, 3, rdp, rs1p, d);
    case 6: return enc_s(2, rs1p, rdp, w);
    case 7: return enc_s(3, rs1p, rdp, d);
    default: return 0;
  }
}

static uint32_t quadrant1(uint32_t h, uint32_t f3, uint32_t rd,
    uint32_t rdp, uint32_t rs1p, uint32_t imm6, uint32_t sh) {
  static const uint32_t alu[4] = { 0, 4, 6, 7 };
  switch (f3) {
    case 0: return enc_i(0x13, 0, rd, rd, imm6);
    case 1: return rd ? enc_i(0x1b, 0, rd, rd, imm6) : 0;
    case 2: return enc_i(0x13, 0, rd, 0, imm6);
    case 3: {
      if (rd == 2) {
        uint32_t n = sext(bits(h, 12, 12) << 9 | bits(h, 4, 3) << 7 |
          bits(h, 5, 5) << 6 | bits(h, 2, 2) << 5 | bits(h, 6, 6) << 4, 10);
        return n ? enc_i(0x13, 0, 2, 2, n) : 0;
      }
      if (!imm6) return 0;
      return (imm6 << 12 & 0xfffff000) | rd << 7 | 0x37;
    }
    case 4: {
      uint32_t k = bits(h, 11, 10), r = rs1p, s = bits(h, 6, 5);
      if (k == 0) return enc_i(0x13, 5, r, r, sh);
      if (k == 1) return enc_i(0x13, 5, r, r, sh | 0x400);
      if (k == 2) return enc_i(0x13, 7, r, r, imm6);
      if (bits(h, 12, 12)) {
        if (s > 1) return 0;
        return enc_r(0x3b, 0, s ? 0 : 0x20, r, r, rdp);
      }
      return enc_r(0x33, alu[s], s ? 0 : 0x20, r, r, rdp);
    }
    case 5: {
      uint32_t o = sext(bits(h, 12, 12) << 11 | bits(h, 11, 11) << 4 |
        bits(h, 10, 9) << 8 | bits(h, 8, 8) << 10 | bits(h, 7, 7) << 6 |
        bits(h, 6, 6) << 7 | bits(h, 5, 3) << 1 | bits(h, 2, 2) << 5, 12);
      return enc_j(0, o);
    }
    default: {
      uint32_t o = sext(bits(h, 12, 12) << 8 | bits(h, 11, 10) << 3 |
        bits(h, 6, 5) << 6 | bits(h, 4, 3) << 1 | bits(h, 2, 2) << 5, 9);
      return enc_b(f3 == 6 ? 0 : 1, rs1p, 0, o);
    }
  }
}

static uint32_t quadrant2(uint32_t h, uint32_t f3, uint32_t rd,
    uint32_t rs2, uint32_t sh) {
  switch (f3) {
    case 0: return enc_i(0x13, 1, rd, rd, sh);
    case 1: case 5: return RVC_FP;
    case 2: {
      uint32_t n = bits(h, 12, 12) << 5 | bits(h, 6, 4) << 2 |
        bits(h, 3, 2) << 6;
      return rd ? enc_i(0x03, 2, rd, 2, n) : 0;
    }
    case 3: {
      uint32_t n = bits(h, 12, 12) << 5 | bits(h, 6, 5) << 3 |
        bits(h, 4, 2) << 6;
      return rd ? enc_i(0x03, 3, rd, 2, n) : 0;
    }
    case 4:
      if (!bits(h, 12, 12)) {
        if (rs2) return enc_r(0x33, 0, 0, rd, 0, rs2); // c.mv
        return rd ? enc_i(0x67, 0, 0, rd, 0) : 0; // c.jr
      }
      if (rs2) return enc_r(0x33, 0, 0, rd, rd, rs2); // c.add
      return rd ? enc_i(0x67, 0, 1, rd, 0) : 0x00100073; // c.jalr/ebreak
    case 6:
      return enc_s(2, 2, rs2, bits(h, 12, 9) << 2 | bits(h, 8, 7) << 6);
    default:
      return enc_s(3, 2, rs2, bits(h, 12, 10) << 3 | bits(h, 9, 7) << 6);
  }
}

EXPORT("expand_c") uint32_t expand_c(uint32_t h) {
  uint32_t f3 = bits(h, 15, 13), rd = bits(h, 11, 7), rs2 = bits(h, 6, 2);
  uint32_t rdp = 8 + bits(h, 4, 2), rs1p = 8 + bits(h, 9, 7);
  uint32_t imm6 = sext(bits(h, 12, 12) << 5 | rs2, 6);
  uint32_t sh = bits(h, 12, 12) << 5 | rs2;
  if (h == 0) return 0;
  switch (h & 3) {
    case 0: return quadrant0(h, f3, rdp, rs1p);
    case 1: return quadrant1(h, f3, rd, rdp, rs1p, imm6, sh);
    default: return quadrant2(h, f3, rd, rs2, sh);
  }
}
