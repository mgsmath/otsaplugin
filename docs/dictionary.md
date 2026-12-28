# The shipped dictionary

The pack carries a bilingual dictionary, built at build time by
`build/make_dictionary.js` from two public-domain sources:

- **Jastrow (1903)**, *A Dictionary of the Targumim, Talmud Babli, Yerushalmi
  and Midrashic Literature* - the register the Talmud actually uses. Read from
  the pinned JSONL transcription at `UniquePixels/jastrow`; the gloss of an
  entry is the first italic run inside it, which is where Jastrow sets the
  rendering, with grammatical labels and cross references skipped.
- **Wiktionary's Hebrew entries**, extracted by wiktextract (kaikki.org) - the
  modern Hebrew side, weaker for Tanakh but the only free list of its size.

The result is 22,528 headwords in about 716 KB, parsed once in roughly 40 ms.

## How it is used

It is a fallback, and the last one: a word is looked up only after the book's
own statistics and the library-wide rendering lexicon have both failed. A sense
is used only when the English of the line in front of the reader carries that
word, so the dictionary cannot hand a reader a rendering their page does not
show. Measured over the sampled books it answers 1 to 7 more points of coverage
than the lexicon alone, with about 3 in 4 of the added words right by
hand-check.

## The switch

**Settings -> Use the dictionary for words the library never translated** turns
it off again. Off is exactly the previous behaviour and the fastest clicking.
On is the default.

## Build note

Both sources are fetched during the release build. If a source host is down the
build retries, then writes an empty table and finishes: a dictionary source
being unreachable must never block a release.

## Why it is last

A rendering the reader cannot see on their own page is not an answer. The
dictionary is consulted only after the book and the lexicon have both failed,
and a sense is used only when the line carries it, so switching it on cannot
replace an answer the book already gives.
