#!/usr/bin/env bash
# Builds the riscv-tests isa ELFs the emulator tests need, inside the rio
# container, and copies them (stripped but for `tohost`) to
# tests/fixtures/riscv-tests/. Clones into /tmp, not into the repo.
set -euo pipefail

SITE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${RVT_DIR:-/tmp/riscv-tests-build}"
REV=5cb0e0fb635eb5d5507850b5b7b9aaf807bc9040 # the commit the fixtures use
ENGINE="$(command -v podman || command -v docker || true)"
[ -n "$ENGINE" ] || { echo "Error: podman/docker not found" >&2; exit 1; }

if [ ! -d "$WORK/riscv-tests" ]; then
  mkdir -p "$WORK"
  git clone --recursive \
    https://github.com/riscv-software-src/riscv-tests "$WORK/riscv-tests"
fi
git -C "$WORK/riscv-tests" checkout --quiet "$REV"
git -C "$WORK/riscv-tests" submodule update --init --recursive

# The container has no libc headers; env/v only needs these declarations.
mkdir -p "$WORK/stub"
printf '%s\n' '#include <stddef.h>' \
  'void *memcpy(void *, const void *, size_t);' \
  'void *memset(void *, int, size_t);' \
  'size_t strlen(const char *);' \
  'int strcmp(const char *, const char *);' \
  'int memcmp(const void *, const void *, size_t);' \
  'char *strcpy(char *, const char *);' > "$WORK/stub/string.h"
: > "$WORK/stub/stdio.h"
: > "$WORK/stub/ctype.h"
OPTS="-static -mcmodel=medany -fvisibility=hidden -nostdlib -nostartfiles"
OPTS="$OPTS -isystem /stub -Wl,--no-warn-rwx-segments"

# unit groups: p = bare M-mode start, v = same tests under Sv39
P="rv64ui rv64um rv64ua rv64uc rv64mi rv64si"
V="rv64ui"
"$ENGINE" run --rm -e OPTS="$OPTS" -v "$WORK/riscv-tests":/work \
  -v "$WORK/stub":/stub -w /work/isa rio bash -c '
set -e
names() { # <group> <kind>: test names from the Makefrag lists
  make -s -f - <<MK
include $1/Makefrag
src_dir := .
print: ; @echo \$(\$(subst -,_,$1_$2_tests))
MK
}
for g in '"$P"'; do for t in $(names $g p); do
  make -s XLEN=64 RISCV_PREFIX=riscv64-unknown-elf- \
    RISCV_GCC_OPTS="$OPTS" $t
done; done
for g in '"$V"'; do for t in $(names $g v); do
  make -s XLEN=64 RISCV_PREFIX=riscv64-unknown-elf- \
    RISCV_GCC_OPTS="$OPTS" $t
done; done
'
out="$SITE/tests/fixtures/riscv-tests"
mkdir -p "$out"
rm -f "$out"/rv64*
for f in "$WORK"/riscv-tests/isa/rv64*-[pv]-*; do
  case "$f" in *.dump|*.out|*.hex) continue;; esac
  cp "$f" "$out/"
done
"$ENGINE" run --rm -v "$out":/out -w /out rio bash -c \
  'for f in rv64*; do riscv64-unknown-elf-strip -s -K tohost "$f"; done'
echo "$(ls "$out" | wc -l) ELFs in $out"
