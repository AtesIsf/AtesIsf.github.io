#!/usr/bin/env bash
# Builds assets/rio/emu/rio.wasm from emu/c/*.c with plain clang + wasm-ld:
# no libc, no Emscripten. The output is committed (the site is static);
# tests/wasm-build.test.js fails if it is stale.
set -euo pipefail

SITE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$SITE/assets/rio/emu/rio.wasm}"
clang --target=wasm32 -O2 -flto -nostdlib -ffreestanding -mbulk-memory \
  -Wall -Wextra -Werror -std=c11 \
  -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=65536 \
  -o "$OUT" "$SITE"/emu/c/*.c
chmod -x "$OUT"
