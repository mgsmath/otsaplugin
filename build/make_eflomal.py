#!/usr/bin/env python3
"""Learn the aligner table (build/eflomal-table.js) from the pack's own pairs.

    python3 build/make_eflomal.py <data-dir> <out-file> [eflomal-binary]

Needs the eflomal aligner built on the machine that runs it:

    git clone https://github.com/robertostling/eflomal /tmp/eflomal
    make -C /tmp/eflomal/src
    python3 build/make_eflomal.py dist/full-data build/eflomal-table.js /tmp/eflomal/src/eflomal

The output is one line per Hebrew token, "token=english:p,english:p", holding
only the English words that token was aligned to at least twice. The plugin
answers from it only with a word the reader's line already uses, and only when
the reader has turned the aligner's answers on (it marks them as guesses).

The table is committed because a release build has no aligner; regenerate it
here when the pack's translations change.
"""
import json, os, re, subprocess, sys
from collections import defaultdict

HEB = re.compile(r'[\u0590-\u05FF]')
NIKUD = re.compile(r'[\u0591-\u05c7]')
TAG = re.compile(r'<[^>]*>')
NONHEB = re.compile(r'[^\u0590-\u05FF]')
ENWORD = re.compile(r"[a-z]+(?:'[a-z]+)*")


def heb_tokens(t):
    s = TAG.sub(' ', str(t or ''))
    s = NIKUD.sub('', s)
    s = re.sub(r'\{[^}]*\}', ' ', s)
    s = re.sub(r'[\u05be\u2010-\u2015]', ' ', s)
    s = re.sub(r'[0-9]', '', s)
    s = re.sub(r'[,.:;!?()\[\]{}"\']', ' ', s)
    out = []
    for tok in s.split():
        if HEB.search(tok):
            c = NONHEB.sub('', tok)
            if c:
                out.append(c)
    return out


def en_tokens(t):
    s = TAG.sub(' ', str(t or '')).lower()
    s = re.sub(r'[0-9]+', ' ', s)
    return ENWORD.findall(s)


def main():
    data_dir = sys.argv[1]
    out_file = sys.argv[2]
    binary = sys.argv[3] if len(sys.argv) > 3 else 'eflomal'
    work = os.path.join(os.path.dirname(os.path.abspath(out_file)), '.eflomal-work')
    os.makedirs(work, exist_ok=True)

    heb, eng = [], []
    for name in sorted(os.listdir(data_dir)):
        if not name.startswith('chunk-') or not name.endswith('.js'):
            continue
        raw = open(os.path.join(data_dir, name), encoding='utf-8').read()
        try:
            cx = json.loads(raw[raw.index('{'):raw.rindex('}') + 1])
        except ValueError:
            continue
        for u in cx.get('units', []):
            h = u.get('h') or []
            e = u.get('e') or []
            for i in range(min(len(h), len(e))):
                fh, fe = heb_tokens(h[i]), en_tokens(e[i])
                if not fh or not fe or len(fh) > 60 or len(fe) > 90:
                    continue
                heb.append(fh)
                eng.append(fe)

    hv, ev = {}, {}
    for toks in heb:
        for t in toks:
            if t not in hv:
                hv[t] = len(hv)
    for toks in eng:
        for t in toks:
            if t not in ev:
                ev[t] = len(ev)
    with open(os.path.join(work, 'heb.int'), 'w', encoding='utf-8') as f:
        f.write('%d %d\n' % (len(heb), len(hv) + 1))
        for toks in heb:
            ids = [hv[t] for t in toks]
            f.write('%d %s\n' % (len(ids), ' '.join(str(i) for i in ids)))
    with open(os.path.join(work, 'eng.int'), 'w', encoding='utf-8') as f:
        f.write('%d %d\n' % (len(eng), len(ev) + 1))
        for toks in eng:
            ids = [ev[t] for t in toks]
            f.write('%d %s\n' % (len(ids), ' '.join(str(i) for i in ids)))

    fwd = os.path.join(work, 'fwd.txt')
    rev = os.path.join(work, 'rev.txt')
    subprocess.check_call([binary, '-s', os.path.join(work, 'heb.int'),
                           '-t', os.path.join(work, 'eng.int'),
                           '-f', fwd, '-r', rev, '-m', '3', '-n', '2', '-q'])

    counts = defaultdict(lambda: defaultdict(int))
    for path in (fwd, rev):
        with open(path, encoding='utf-8') as f:
            for i, line in enumerate(f):
                if i >= len(heb):
                    break
                hs, es = heb[i], eng[i]
                for pair in line.split():
                    a, _, b = pair.partition('-')
                    hi, ei = int(a), int(b)
                    if hi >= len(hs) or ei >= len(es):
                        continue
                    counts[hs[hi]][es[ei]] += 1

    lines = []
    for h, d in counts.items():
        items = sorted(((e, c) for e, c in d.items() if c >= 2), key=lambda x: -x[1])[:3]
        tot = sum(d.values())
        parts = ['%s:%.2f' % (e, c / tot) for e, c in items if c / tot >= 0.05]
        if parts:
            lines.append(h + '=' + ','.join(parts))

    with open(out_file, 'w', encoding='utf-8') as f:
        f.write('/* Built by build/make_eflomal.py: eflomal alignments over the pack, per Hebrew token.\n')
        f.write(' * token=english:p,english:p - only words this token was aligned to at least twice.\n')
        f.write(" * The plugin answers only with a word the reader's line carries, and only when the\n")
        f.write(' * reader has turned the aligner answers on. */\n')
        f.write('window.__OTZ_EN = window.__OTZ_EN || {};\n')
        f.write('window.__OTZ_EN.eflomalData = ' + json.dumps('\n'.join(lines)) + ';\n')
    print('tokens', len(lines), '->', out_file)


if __name__ == '__main__':
    main()
