#!/usr/bin/env bash
# Fetch the Tanach morphology and Strong's lexicon the build reads.
#
#   ./build/fetch_morph.sh <cache-dir>
#
# Two public-domain sources, each pinned to a commit so a build reproduces:
#
#   Open Scriptures Hebrew Bible (morphhb) - one OSIS XML per Tanach book, every
#   word tagged with its Strong's lemma and its morphology. CC BY 4.0: the pack
#   credits the Open Scriptures Hebrew Bible in docs/LICENSING.md.
#   Strong's Hebrew dictionary (openscriptures/HebrewLexicon), 1890, public
#   domain: the glosses of each lemma.
#
# Nothing is fetched twice: a file already in the cache at the pinned revision
# is kept. ~30 MB the first time.
set -euo pipefail

MORPHHB_PIN="db6c5c9b46b8f39346f10915ddb1a70dcd429901"
LEXICON_PIN="21c9add13bc727d3a951361778e97e3ff7afd1ce"
BOOKS="Gen Exod Lev Num Deut Josh Judg 1Sam 2Sam 1Kgs 2Kgs Isa Jer Ezek Hos Joel Amos Obad Jonah Mic Nah Hab Zeph Hag Zech Mal Ps Prov Job Song Ruth Lam Eccl Esth Dan Ezra Neh 1Chr 2Chr"

CACHE="${1:-build/.cache/morph}"
mkdir -p "$CACHE/oshb"

# One file at a time, retried, and a failure does not abandon the rest: a build
# that cannot fetch a book must say which one at the end rather than stop at the
# first hiccup in the middle of thirty-nine downloads.
fetch() {
  local url="$1" out="$2"
  if [ -s "$out" ]; then return 0; fi
  local attempt
  for attempt in 1 2 3 4; do
    if curl -fsSL --retry 2 --retry-delay 2 -o "$out.part" "$url"; then
      mv "$out.part" "$out"
      return 0
    fi
    sleep $((attempt * 2))
  done
  echo "could not fetch $url" >&2
  rm -f "$out.part"
  return 1
}

missed=""
for b in $BOOKS; do
  fetch "https://raw.githubusercontent.com/openscriptures/morphhb/$MORPHHB_PIN/wlc/$b.xml" "$CACHE/oshb/$b.xml" || missed="$missed $b"
done
fetch "https://raw.githubusercontent.com/openscriptures/HebrewLexicon/$LEXICON_PIN/HebrewStrong.xml" "$CACHE/HebrewStrong.xml" || missed="$missed HebrewStrong"
if [ -n "$missed" ]; then echo "missing:$missed" >&2; exit 1; fi

count=$(ls "$CACHE/oshb" | wc -l)
[ "$count" -ge 39 ] || { echo "only $count of 39 books fetched" >&2; exit 1; }
echo "morphology cache ready: $count books, $(du -sh "$CACHE" | cut -f1)"
