"""Learn which English word each Hebrew word actually produced.

    python3 align.py <chunk-dir> <out.json> [--segments N] [--iters N] [--top K] [--min-count N]

IBM Model 1 with EM over the library's own parallel segments. The rendering
lexicon counts where a word sits in the line; this counts what the English of
the line says, word for word, with every Hebrew word of a segment allowed to
explain any English word of it and the probabilities settling that out.

Memory is the constraint on a full-library run, so the vocabulary is cut to
words seen at least --min-count times before the first iteration, and the
chunk files are streamed from disk on every pass instead of being held in
memory. The rare tail is what would blow the process up and it is also what
carries no usable evidence.
"""
import json
import os
import re
import sys
from collections import defaultdict

HEB = re.compile(r'[\u0590-\u05FF]')
NIKUD = re.compile(r'[\u0591-\u05c7]')
TAG = re.compile(r'<[^>]*>')
ENWORD = re.compile(r"[a-z]+(?:'[a-z]+)*")
NONHEB = re.compile(r'[^א-ת]')

STOP = set(
    'the a an and or of to in on for with by at from as is are was were be been being '
    'it its this that these those he she they we you i his her their our your my him them us me '
    'not if but than then while which who whom whose what where into over under upon per '
    'so even thus hence do does did have has had himself herself itself themselves shall will '
    'would thou thee thy'.split()
)


def hebrew_tokens(text):
    s = TAG.sub(' ', str(text or ''))
    s = NIKUD.sub('', s)
    s = re.sub(r'\{[^}]*\}', ' ', s)
    s = re.sub(r'[\u05be\u2010-\u2015]', ' ', s)
    s = re.sub(r'[0-9]', '', s)
    s = re.sub(r'[,.:;!?()\[\]{}"\']', ' ', s)
    out = []
    for token in s.split():
        if HEB.search(token):
            clean = NONHEB.sub('', token)
            if clean:
                out.append(clean)
    return out


def english_words(text):
    s = TAG.sub(' ', str(text or '')).lower()
    s = re.sub(r'[0-9]+', ' ', s)
    return [w for w in ENWORD.findall(s) if w not in STOP and len(w) > 1]


def parse_chunk(path):
    with open(path, encoding='utf8') as handle:
        raw = handle.read()
    start, end = raw.find('{'), raw.rfind('}')
    if start < 0 or end < 0:
        return None
    try:
        return json.loads(raw[start:end + 1])
    except ValueError:
        return None


def chunk_files(chunk_dir):
    return sorted(f for f in os.listdir(chunk_dir) if f.startswith('chunk-') and f.endswith('.js'))


def segments(chunk_dir, limit):
    seen = 0
    for name in chunk_files(chunk_dir):
        chunk = parse_chunk(os.path.join(chunk_dir, name))
        if not chunk or 'units' not in chunk:
            continue
        for unit in chunk['units']:
            he_lines = unit.get('h') or []
            en_lines = unit.get('e') or []
            for i, he in enumerate(he_lines):
                if i >= len(en_lines):
                    continue
                toks = hebrew_tokens(he)
                words = english_words(en_lines[i])
                if not toks or not words or len(toks) > 20:
                    continue
                yield toks, words
                seen += 1
                if limit and seen >= limit:
                    return


def vocabulary(chunk_dir, limit, min_count):
    heb = defaultdict(int)
    eng = defaultdict(int)
    for toks, words in segments(chunk_dir, limit):
        for t in toks:
            heb[t] += 1
        for w in words:
            eng[w] += 1
    keep_heb = set(t for t, c in heb.items() if c >= min_count)
    keep_eng = set(w for w, c in eng.items() if c >= min_count)
    print('vocabulary: %d/%d hebrew, %d/%d english' % (len(keep_heb), len(heb), len(keep_eng), len(eng)), file=sys.stderr)
    return keep_heb, keep_eng


def train(chunk_dir, limit, iters, keep, keep_heb, keep_eng):
    t = {}
    for _ in range(iters):
        count = defaultdict(lambda: defaultdict(float))
        for toks, words in segments(chunk_dir, limit):
            he = [x for x in toks if x in keep_heb]
            en = [w for w in words if w in keep_eng]
            if not he or not en:
                continue
            for e in en:
                row = t.get(e)
                if row is None:
                    share = 1.0 / len(he)
                    for h in he:
                        count[h][e] += share
                    continue
                total = 0.0
                for h in he:
                    p = row.get(h)
                    if p:
                        total += p
                if total <= 0:
                    share = 1.0 / len(he)
                    for h in he:
                        count[h][e] += share
                    continue
                for h in he:
                    p = row.get(h)
                    if p:
                        count[h][e] += p / total
        t = {}
        pairs = 0
        for h, row in count.items():
            ranked = sorted(row.items(), key=lambda kv: -kv[1])[:keep]
            total = sum(v for _, v in ranked)
            if total <= 0:
                continue
            for e, v in ranked:
                t.setdefault(e, {})[h] = v / total
                pairs += 1
        print('iteration: %d hebrew words, %d pairs' % (len(count), pairs), file=sys.stderr)
    by_he = defaultdict(list)
    for e, row in t.items():
        for h, p in row.items():
            by_he[h].append((e, p))
    return by_he


def main():
    chunk_dir = sys.argv[1]
    out_file = sys.argv[2]
    limit = 0
    iters = 3
    keep = 6
    min_count = 3
    args = sys.argv[3:]
    for i, a in enumerate(args):
        if a == '--segments':
            limit = int(args[i + 1])
        elif a == '--iters':
            iters = int(args[i + 1])
        elif a == '--top':
            keep = int(args[i + 1])
        elif a == '--min-count':
            min_count = int(args[i + 1])
    keep_heb, keep_eng = vocabulary(chunk_dir, limit, min_count)
    by_he = train(chunk_dir, limit, iters, keep, keep_heb, keep_eng)
    out = {}
    for h, row in by_he.items():
        row.sort(key=lambda kv: -kv[1])
        out[h] = ','.join('%s:%.4f' % (e, p) for e, p in row[:5])
    with open(out_file, 'w', encoding='utf8') as handle:
        json.dump(out, handle, ensure_ascii=False)
    print('words %d, bytes %d' % (len(out), os.path.getsize(out_file)), file=sys.stderr)


if __name__ == '__main__':
    main()
