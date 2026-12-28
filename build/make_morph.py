#!/usr/bin/env python3
"""Build the Tanach morphology and lexicon tables that ship with the plugin.

    python3 build/make_morph.py <os hb dir> <HebrewStrong.xml> <out-file>

Two public-domain sources, both fetched by build/fetch_morph.sh at a pinned
commit:

  * the Open Scriptures Hebrew Bible (morphhb), one OSIS XML per book: every
    word carries its Strong's lemma and its morphology, so a form the pack has
    never seen can still be tied to the lemma it belongs to;
  * Strong's (1890) Hebrew dictionary from openscriptures/HebrewLexicon: the
    glosses of that lemma.

The output is two tables the plugin parses on first use:

    morphData   surface form (unpointed) = H<strongs>:<pos letter>
    strongData  H<strongs> = gloss|gloss|gloss

Nothing is translated here: the glosses are Strong's own, and the plugin shows
one only when the reader's line carries it, exactly as it treats the Jastrow
dictionary it already ships.
"""
import json
import os
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET

OSIS = '{http://www.bibletechnologies.net/2003/OSIS/namespace}'
LEX = '{http://openscriptures.github.com/morphhb/namespace}'
NIKUD = re.compile('[\u0591-\u05bd\u05bf-\u05c7]')

# The last code of an OSHB morph string is the word itself; the ones before it
# are its prefixes. One letter is enough for the plugin.
POS = {'N': 'n', 'V': 'v', 'A': 'a', 'P': 'p', 'R': 'r', 'T': 't',
       'C': 'c', 'D': 'd', 'S': 's', 'M': 'm'}


def unpoint(text):
    text = unicodedata.normalize('NFC', text or '')
    text = NIKUD.sub('', text)
    return text.replace('/', '').replace('\u05be', ' ').strip()


def pos_of(morph):
    kinds = [c for c in (morph or '').split('/') if c]
    if not kinds:
        return ''
    code = kinds[-1]
    if code[:1] == 'H':
        code = code[1:]
    return POS.get(code[:1], '')


def glosses_of(entry):
    out = []
    for tag in ('meaning', 'usage'):
        for node in entry.iter(LEX + tag):
            text = ' '.join(''.join(node.itertext()).split())
            for part in re.split('[,;]', text):
                part = re.sub(r'\([^)]*\)', ' ', part)
                part = re.sub(r'[^A-Za-z\' -]', ' ', part)
                part = ' '.join(part.split()).strip().lower()
                if not part or len(part) > 40:
                    continue
                if part in out:
                    continue
                out.append(part)
    return out[:6]


def main():
    books, strong_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
    morph = {}
    for name in sorted(os.listdir(books)):
        if not name.endswith('.xml'):
            continue
        try:
            tree = ET.parse(os.path.join(books, name))
        except ET.ParseError:
            continue
        for w in tree.iter(OSIS + 'w'):
            surface = unpoint(''.join(w.itertext()))
            lemma = (w.get('lemma') or '').split('/')[-1]
            pos = pos_of(w.get('morph'))
            if not surface or not lemma or not pos:
                continue
            key = 'H' + lemma
            if surface in morph and morph[surface].startswith(key):
                continue
            morph[surface] = key + ':' + pos
    strong = {}
    for entry in ET.parse(strong_path).iter(LEX + 'entry'):
        key = (entry.get('id') or '').upper()
        if not key.startswith('H'):
            continue
        glosses = glosses_of(entry)
        if glosses:
            strong[key] = glosses
    lines = ['%s=%s' % (k, v) for k, v in sorted(morph.items())]
    gloss = ['%s=%s' % (k, '|'.join(v)) for k, v in sorted(strong.items())]
    with open(out_path, 'w', encoding='utf-8') as fh:
        fh.write('/* Built by build/make_morph.py from the Open Scriptures Hebrew\n')
        fh.write(' * Bible (morphhb) and Strong\'s Hebrew dictionary, both public\n')
        fh.write(' * domain. One word per line, unpointed. */\n')
        fh.write('window.__OTZ_EN = window.__OTZ_EN || {};\n')
        fh.write('window.__OTZ_EN.morphData = %s;\n' % json.dumps('\n'.join(lines), ensure_ascii=False))
        fh.write('window.__OTZ_EN.strongData = %s;\n' % json.dumps('\n'.join(gloss), ensure_ascii=False))
    print('morph surfaces %d, strong entries %d, %d bytes' % (
        len(lines), len(gloss), os.path.getsize(out_path)))


if __name__ == '__main__':
    main()
