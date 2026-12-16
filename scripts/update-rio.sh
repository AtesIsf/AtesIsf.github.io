#!/usr/bin/env bash
# Rebuilds RIO, copies the ELFs to where the site and tests read them,
# regenerates the QEMU golden files, splices the transcript into index.html
# between the rio:begin / rio:end markers, and runs the tests.
#   assets/rio/rio.elf                   served to the browser emulator
#   tests/fixtures/rio-test.elf          the kernel's own test suite
#   tests/fixtures/*.qemu.txt            console bytes from real QEMU
set -euo pipefail

SITE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RIO_DIR="$(cd "${RIO_DIR:-$SITE/../rio}" && pwd)"
ENGINE="$(command -v podman || command -v docker || true)"
[ -n "$ENGINE" ] || { echo "Error: podman/docker not found" >&2; exit 1; }

"$ENGINE" run --rm -v "$RIO_DIR":/rio rio make build test-build

desc="$(git -C "$RIO_DIR" describe --always --dirty --exclude='*')"
hash="${desc%-dirty}"
if [ "$desc" != "$hash" ] && [ "${ALLOW_DIRTY:-}" != 1 ]; then
  echo "Error: RIO tree is dirty (ALLOW_DIRTY=1 to override)" >&2; exit 1
fi
date="$(git -C "$RIO_DIR" log -1 --format=%cs)"
for m in begin end; do
  [ "$(grep -c "<!-- rio:$m -->" "$SITE/index.html")" = 1 ] ||
    { echo "Error: need exactly one rio:$m marker" >&2; exit 1; }
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
engine="$(basename "$ENGINE")"
drive() { node "$SITE/scripts/drive.js" "$RIO_DIR" "$engine" "$@"; }
mapfile -t cmds < "$SITE/tests/fixtures/session.cmds"
drive rio.elf "${cmds[@]}" > "$tmp/session.txt" ||
  { echo "Error: rio.elf session failed under QEMU" >&2; exit 1; }
# the home page shows a shorter session than the tests use
drive rio.elf fetch shutdown > "$tmp/home.txt" ||
  { echo "Error: rio.elf home session failed under QEMU" >&2; exit 1; }
drive rio-test.elf > "$tmp/rio-test.txt" ||
  { echo "Error: rio-test.elf failed under QEMU (see its output)" >&2
    cat "$tmp/rio-test.txt" >&2; exit 1; }
# boot golden: everything up to and including the first prompt
node -e 'const s = require("fs").readFileSync(0, "utf8");
  process.stdout.write(s.slice(0, s.indexOf(">>> ") + 4))' \
  < "$tmp/session.txt" > "$tmp/boot.txt"
sed '/./,$!d' "$tmp/home.txt" > "$tmp/raw.txt" # drop leading blank lines
{
  echo '<!-- rio:begin -->'
  echo '<figure>'
  echo '<pre class="term" tabindex="0">'
  node "$SITE/scripts/ansi2html.js" < "$tmp/raw.txt"
  echo '</pre>'
  echo '<figcaption class="caption">Captured from RIO commit'
  echo "<a href=\"https://github.com/AtesIsf/Rio/commit/$hash\">$desc</a>,"
  echo "$date. Just like the site itself, even this terminal uses my"
  echo 'colorscheme! (see <a href="setup.html">Setup</a> for more'
  echo 'info)</figcaption>'
  echo '</figure>'
  echo '<!-- rio:end -->'
} > "$tmp/block.html"

awk -v blk="$tmp/block.html" '
  /<!-- rio:begin -->/ { while ((getline l < blk) > 0) print l; skip = 1 }
  !skip { print }
  /<!-- rio:end -->/ { skip = 0 }
' "$SITE/index.html" > "$tmp/index.html"
cat "$tmp/index.html" > "$SITE/index.html"

mkdir -p "$SITE/assets/rio"
cp "$RIO_DIR/rio.elf" "$SITE/assets/rio/rio.elf"
cp "$RIO_DIR/rio-test.elf" "$SITE/tests/fixtures/rio-test.elf"
cp "$tmp/session.txt" "$SITE/tests/fixtures/session.qemu.txt"
cp "$tmp/rio-test.txt" "$SITE/tests/fixtures/rio-test.qemu.txt"
cp "$tmp/boot.txt" "$SITE/tests/fixtures/rio-boot.qemu.txt"
printf '{"commit": "%s", "date": "%s"}\n' "$desc" "$date" \
  > "$SITE/assets/rio/version.json"

cd "$SITE" && node --test tests/
