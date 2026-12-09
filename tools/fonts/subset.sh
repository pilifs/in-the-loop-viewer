#!/usr/bin/env bash
# Subset IBM Plex (OFL) to the glyphs the site uses, keeping kerning and tabular figures.
# Input: the latin woff2 files from @fontsource/ibm-plex-{sans,mono,serif}. Needs fonttools + brotli.
#   tools/fonts/subset.sh <dir-with-fontsource-latin-woff2> [pyftsubset]
set -euo pipefail
SRC=${1:?folder with the fontsource latin woff2 files}
PYFT=${2:-pyftsubset}
OUT=$(cd "$(dirname "$0")/../../apps/site/src/fonts" && pwd)
# Basic Latin, Latin-1, dashes, quotes, bullets, ellipsis, primes, arrows, ×, −, ≠, ‹ ›, ·
UNICODES="U+0020-007E,U+00A0-00FF,U+2010-2027,U+2032-2033,U+2039-203A,U+2190-2193,U+2212,U+2260,U+20AC"
for f in "$SRC"/*.woff2; do
  name=$(basename "$f")
  "$PYFT" "$f" --unicodes="$UNICODES" --layout-features='kern,liga,tnum,case,pnum' \
    --flavor=woff2 --output-file="$OUT/$name" --no-hinting --desubroutinize
  printf '%-40s %6d → %6d bytes\n' "$name" "$(stat -c%s "$f")" "$(stat -c%s "$OUT/$name")"
done
