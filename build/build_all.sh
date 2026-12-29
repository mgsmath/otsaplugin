#!/usr/bin/env bash
# Build the bundled libraries for Full and Lite, plus a separate .otzenpack
# containing only the works that are not already bundled with Lite.
#
# Usage:
#   build/build_all.sh [path-to-Sefaria-Export-Archive] [--no-tests]
#
# The export defaults to ref/Sefaria-Export-Archive; build/fetch_export.sh
# fetches it (blobless, sparse, pinned). See docs/CODESPACES.md for the manual
# equivalent.
#
# The Sefaria commit recorded in the packs and reports is read from the export
# checkout when it is a git repo, falling back to build/sefaria-export.pin.
#
# --no-tests (or SKIP_TESTS=1) skips step 5. The release workflow uses it: the
# libraries it publishes are identical, it just does not re-run the golden suite.
set -euo pipefail
cd "$(dirname "$0")/.."

EXPORT_ROOT="ref/Sefaria-Export-Archive"
RUN_TESTS=1
if [ "${SKIP_TESTS:-0}" = "1" ]; then RUN_TESTS=0; fi

for arg in "$@"; do
  case "$arg" in
    --no-tests) RUN_TESTS=0 ;;
    --tests) RUN_TESTS=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    -*) echo "error: unknown option '$arg' (try --help)" >&2; exit 2 ;;
    *) EXPORT_ROOT="$arg" ;;
  esac
done

PIN_FILE="build/sefaria-export.pin"
PINNED_COMMIT="$(awk '!/^#/ && NF >= 1 {print $1; exit}' "$PIN_FILE" 2>/dev/null || true)"
PINNED_DATE="$(awk '!/^#/ && NF >= 2 {print $2; exit}' "$PIN_FILE" 2>/dev/null || true)"
PINNED_COMMIT="${PINNED_COMMIT:-3f1013631fdfe452e953a93a2c5f921319e394ed}"
PINNED_DATE="${PINNED_DATE:-2026-03-23}"
ALL_STAGES="tanakh,mishnah,talmud,halakhah,musar,siddur"
CORE_STAGES="tanakh,mishnah,talmud"

if [ ! -d "$EXPORT_ROOT/json" ]; then
  echo "error: no Sefaria export at '$EXPORT_ROOT' (expected a json/ directory inside)" >&2
  echo "Fetch it first — build/fetch_export.sh pulls only what the pipeline reads:" >&2
  echo "  build/fetch_export.sh $EXPORT_ROOT" >&2
  echo "or by hand (all five roots, ~4.7 GB):" >&2
  echo "  git clone --filter=blob:none --no-checkout https://github.com/Sefaria/Sefaria-Export-Archive.git $EXPORT_ROOT" >&2
  echo "  git -C $EXPORT_ROOT sparse-checkout init --cone" >&2
  echo "  git -C $EXPORT_ROOT sparse-checkout set json/Tanakh json/Mishnah json/Talmud json/Halakhah json/Musar" >&2
  echo "  git -C $EXPORT_ROOT checkout $PINNED_COMMIT" >&2
  echo "Full walkthrough: docs/CODESPACES.md" >&2
  exit 1
fi

COMMIT="$PINNED_COMMIT"
COMMIT_DATE="$PINNED_DATE"
if git -C "$EXPORT_ROOT" rev-parse HEAD >/dev/null 2>&1; then
  COMMIT="$(git -C "$EXPORT_ROOT" rev-parse HEAD)"
  COMMIT_DATE="$(git -C "$EXPORT_ROOT" log -1 --format=%cs HEAD)"
fi

# The shipped libraries use --policy include-nc with licence-tiered merging
# (see build/pipeline.py: open versions win every segment they cover;
# CC-BY-NC versions such as the William Davidson Talmud translation only fill
# the gaps). Without the NC tier most Bavli amudim have no English at all,
# because the only complete Bavli translation in the export is CC-BY-NC and
# the open versions are fragments. A strictly open build is still available
# by passing --policy open to pipeline.py directly.
echo "==> [1/6] compact library (full Tanakh, Mishnah, and Talmud)"
python3 build/pipeline.py \
  --export-root "$EXPORT_ROOT" \
  --out dist/pack --plugin-data plugin/data --reports reports \
  --stages "$CORE_STAGES" --policy include-nc \
  --commit "$COMMIT" --commit-date "$COMMIT_DATE"

echo "==> [2/6] extended library (Halakhah, Mishneh Torah, Musar, Siddur, commentaries, and all available Talmud)"
rm -rf dist/full-data
python3 build/pipeline.py \
  --export-root "$EXPORT_ROOT" \
  --out dist/extended-pack --reports dist/extended-reports \
  --plugin-data dist/full-data --no-fidelity --stages "$ALL_STAGES" --policy include-nc \
  --commit "$COMMIT" --commit-date "$COMMIT_DATE"

echo "==> [3/6] rendering lexicon (Hebrew word -> English words, counted over the whole library)"
# Built from the chunks this pack ships with, so it always describes the text
# the reader actually has. A book's own statistics cannot answer a word it uses
# twice; the library can. The plugin loads it as a fallback only.
node build/make_lexicon.js plugin/data plugin/data/lexicon.js
node build/make_lexicon.js dist/full-data dist/full-data/lexicon.js

# The aligner's table. It is learnt by eflomal (build/make_eflomal.py), which
# needs the aligner built on the machine that runs it; the learnt table is
# committed so a release build does not depend on that. Copy it into both data
# directories the two editions ship from.
cp build/eflomal-table.js plugin/data/eflomal.js
cp build/eflomal-table.js dist/full-data/eflomal.js

echo "==> [3a/6] bilingual dictionary (Jastrow + Hebrew, for words the library never rendered)"
# Public domain sources, pinned: Jastrow 1903 for the Talmudic Aramaic, the
# Wiktionary Hebrew extraction for the rest. Consulted only after the book and
# the lexicon have both failed, and only behind the settings switch.
node build/make_dictionary.js plugin/data/dictionary.js
node build/make_dictionary.js dist/full-data/dictionary.js

echo "==> [3a/6] Tanach morphology and Strong's lexicon (public domain, pinned)"
# The Open Scriptures Hebrew Bible tags every Tanach word with its Strong's lemma
# and its part of speech; Strong's glosses that lemma. A form the pack has never
# seen can then be answered from the lemma it belongs to, and only with a gloss
# the reader's own line carries. Tanach only: no other book has these tags.
# Called through bash: the file arrives from the editor without the executable
# bit, and a build must not depend on how the script was committed.
bash build/fetch_morph.sh build/.cache/morph
python3 build/make_morph.py build/.cache/morph/oshb build/.cache/morph/HebrewStrong.xml plugin/data/morph.js
cp plugin/data/morph.js dist/full-data/morph.js

echo "==> [3b/6] statistical alignment table (experimental switch, off by default)"
# IBM Model 1 with EM over the library's own parallel segments: every Hebrew word
# of a line may explain any English word of it, and the probabilities settle which
# one did. It answers words no dictionary lists, and about four in five of its
# answers are right, which is why it ships behind a switch that starts off.
python3 build/make_alignment.py dist/full-data dist/full-data/alignment.js --segments 400000 --iters 3
# The table is JSON. The plugin reads a pack's data files by injecting them as
# scripts, and a bare JSON file throws a syntax error there, so it never
# reached the matcher: write it as the assignment the loader expects.
python3 - <<'PYALIGN'
import json, shutil
# dist/full-data is what pack_plugin.py ships; plugin/data is what a local run
# reads. Wrap the source, then copy it to both places.
path = 'dist/full-data/alignment.js'
raw = json.load(open(path, encoding='utf-8'))
with open(path, 'w', encoding='utf-8') as out:
    out.write('window.__OTZ_EN = window.__OTZ_EN || {};\n')
    out.write('window.__OTZ_EN.alignmentData = ' + json.dumps(raw, ensure_ascii=False) + ';\n')
shutil.copyfile(path, 'plugin/data/alignment.js')
PYALIGN

echo "==> [3b/6] create range-readable .otzenpack for works not bundled with Lite"
python3 build/make_otzenpack.py --pack-dir dist/extended-pack \
  --exclude-manifest dist/pack/manifest.json --out dist/otsaplugin-extended.otzenpack

echo "==> [4/6] icon"
python3 build/make_icon.py

if [ "$RUN_TESTS" = "1" ]; then
  echo "==> [5/6] test suite"
  node tests/run_tests.js --export-root "$EXPORT_ROOT"
else
  echo "==> [5/6] test suite (skipped)"
fi

echo "==> [6/6] plugin archives (full = compact + extended built in, and lite = compact library only)"
python3 build/pack_plugin.py --edition full --data-dir dist/full-data --out dist/otsaplugin.otzplugin
python3 build/pack_plugin.py --edition lite --out dist/otsaplugin-lite.otzplugin

echo
echo "Done. Install dist/otsaplugin.otzplugin in Otzaria (or dist/otsaplugin-lite.otzplugin for the compact-only Lite build)."
echo "Full already includes the extended library. English Lite can add the optional"
echo "dist/otsaplugin-extended.otzenpack in Settings under Translation libraries."
