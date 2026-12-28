# Redistribution policy (maintainer notes)

The plugin no longer displays a Credits/Licences panel or source list in the
reader UI. The build policy and per-segment provenance remain in place: removing
required attribution or redistributing a version whose terms do not allow it would
not be an appropriate way to simplify the interface.

## Included versions

Shipped builds use `--policy include-nc` with licence tiering. Versions are
merged segment by segment, preferring Public Domain, CC0, CC-BY or CC-BY-SA
text wherever an open version supplies the segment, and using CC-BY-NC
versions only to fill segments no open version covers. That tiering matters
most for Bavli Talmud, where the only complete English translation in the
export is CC-BY-NC while the open versions are fragments — under a strictly
open policy most amudim shipped almost empty. `--policy open` remains
available and excludes CC-BY-NC entirely. Versions with unknown licences,
missing licence data, or a non-English `actualLanguage` are excluded under
both policies.

The source files in Sefaria's `English/` directories can mix languages and
licences; the pipeline reads each version's metadata rather than trusting
`merged.json`. When no included version supplies a segment, that segment stays
empty and the reader reports that the translation is unavailable.

## Word-level sources shipped in the pack

Three small tables beside the text are built from separate sources and are
distributed inside the pack:

- **Jastrow (1903)**, *Dictionary of the Targumim, Talmud Babli, Yerushalmi and
  Midrashic Literature* — public domain. Fetched as JSONL from a pinned revision
  of the UniquePixels/jastrow transcription by `build/make_dictionary.js`.
- **Wiktionary Hebrew entries** (wiktextract, kaikki.org) — CC BY-SA. Extracted
  by the same script for the modern Hebrew side.
- **Open Scriptures Hebrew Bible (morphhb)** — CC BY 4.0, credit: *Open
  Scriptures Hebrew Bible*. Tanach morphology and Strong's lemma per word,
  fetched at a pinned commit by `build/fetch_morph.sh`.
- **Strong's Hebrew dictionary (1890)**, from openscriptures/HebrewLexicon —
  public domain. The glosses of each lemma, read by `build/make_morph.py`.

The morphology and Strong's tables are consulted only for a word the book, the
library lexicon and the Jastrow dictionary could not answer, only inside the
thirty-nine books of the Tanach, and only with a gloss the reader's own line
uses. Removing the credit for the Open Scriptures Hebrew Bible while
redistributing a pack that carries those tags is not permitted by CC BY 4.0.

## Internal provenance

The pack keeps the contributing version, licence and source URL as data metadata.
`reports/licenses.*` and coverage reports are for maintainers and are not shown by
the reader UI. Keep this provenance in generated packs when changing the data
format or importer. Sources with terms that prohibit redistribution must not be
added to downloadable builds.

This document describes the build's selection policy, not legal advice. Review
the original version metadata and applicable terms before distributing a build.
