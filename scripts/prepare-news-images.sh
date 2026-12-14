#!/bin/bash
# Prepares the images in public/images/news/ for the web. Run it (on macOS) after adding a
# news post with new pictures, then commit what it changed:
#
#   scripts/prepare-news-images.sh
#
# 1. Shrinks any picture whose longer side is over MAX_EDGE pixels, in place. Post pages show
#    the originals, and camera files of 10-20 MB make them slow to load.
# 2. Makes a small JPEG thumbnail in public/images/news/thumb/ for every picture used as a
#    post's `image:`. The news cards load these instead of the originals.
#    scripts/compile-content.ts warns when a thumbnail is missing.
#
# Uses sips, which comes with macOS, so no extra install is needed.
set -eu

cd "$(dirname "$0")/.."

MAX_EDGE=2560
THUMB_EDGE=800
NEWS=public/images/news
THUMBS=$NEWS/thumb

if ! command -v sips >/dev/null 2>&1; then
  echo "sips not found: this script needs macOS." >&2
  exit 1
fi

long_edge() {
  sips -g pixelWidth -g pixelHeight "$1" | awk '/pixel(Width|Height)/ { if ($2 > m) m = $2 } END { print m }'
}

# 1. Cap the originals.
for f in "$NEWS"/*; do
  [ -f "$f" ] || continue
  case "$f" in
    *.jpg|*.jpeg|*.JPG|*.JPEG|*.png|*.PNG) ;;
    *) continue ;;
  esac
  edge=$(long_edge "$f")
  if [ "$edge" -gt "$MAX_EDGE" ]; then
    before=$(du -k "$f" | cut -f1)
    sips -Z "$MAX_EDGE" -s formatOptions 82 "$f" >/dev/null
    after=$(du -k "$f" | cut -f1)
    echo "resized  $f  (${edge}px, ${before} KB -> ${MAX_EDGE}px, ${after} KB)"
  fi
done

# 2. Thumbnails for the card images named in the posts' front matter.
mkdir -p "$THUMBS"
grep -h '^image:' content/news/*.md | sed -e 's/^image:[[:space:]]*//' -e "s/[\"']//g" | sort -u |
  while read -r img; do
    case "$img" in
      /images/news/*) ;;
      *) continue ;;
    esac
    src="public$img"
    [ -f "$src" ] || continue
    name=$(basename "$src")
    out="$THUMBS/${name%.*}.jpg"
    if [ ! -f "$out" ] || [ "$src" -nt "$out" ]; then
      sips -s format jpeg -s formatOptions 65 -Z "$THUMB_EDGE" "$src" --out "$out" >/dev/null
      echo "thumb    $out  ($(du -k "$out" | cut -f1) KB)"
    fi
  done
