#!/usr/bin/env bash
# Rebuilds RIO, replays a scripted session, and splices the transcript
# into index.html between the rio:begin / rio:end markers.
set -euo pipefail

SITE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RIO_DIR="$(cd "${RIO_DIR:-$SITE/../rio}" && pwd)"
ENGINE="$(command -v podman || command -v docker || true)"
[ -n "$ENGINE" ] || { echo "Error: podman/docker not found" >&2; exit 1; }

"$ENGINE" run --rm -v "$RIO_DIR":/rio rio make build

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
node "$SITE/scripts/drive.js" "$RIO_DIR" "$(basename "$ENGINE")" \
  > "$tmp/raw.txt"
{
  echo '<!-- rio:begin -->'
  echo '<figure>'
  echo '<pre class="term" tabindex="0">'
  node "$SITE/scripts/ansi2html.js" < "$tmp/raw.txt"
  echo '</pre>'
  echo '<figcaption class="caption">Captured from RIO commit'
  echo "<a href=\"https://github.com/AtesIsf/Rio/commit/$hash\">$desc</a>,"
  echo "$date. Even this terminal uses my foot colour scheme (Kanagawa"
  echo 'Dragon), like the rest of the site.</figcaption>'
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
printf '{"commit": "%s", "date": "%s"}\n' "$desc" "$date" \
  > "$SITE/assets/rio/version.json"

cd "$SITE" && node --test tests/
