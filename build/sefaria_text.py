"""Text-level helpers for the Sefaria -> Otzaria English translation pipeline.

Pure functions only: no I/O, no globals. Everything here is unit-tested from
``tests/run_tests.js`` through ``tests/py_bridge.py`` so the shipped pack and the
test suite exercise the same code.
"""

from __future__ import annotations

import re
import html as _html
from typing import Iterable, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Hebrew normalisation
# ---------------------------------------------------------------------------

# Cantillation marks (teamim), nikud points, and the Hebrew punctuation marks
# that carry no lexical meaning. Ranges follow Unicode "Hebrew" block.
_HE_MARKS = "".join(
    [
        "\u0591-\u05af",  # cantillation + meteg + rafe
        "\u05b0-\u05bd",  # points (sheva..meteg)
        "\u05bf",         # rafe
        "\u05c1\u05c2",   # shin/sin dot
        "\u05c4\u05c5",   # upper/lower dot
        "\u05c7",         # qamats qatan
        "\u05c3",         # sof pasuq
        "\u05be",         # maqaf
        "\u05f3\u05f4",   # geresh / gershayim
        '"\'\u201c\u201d\u2018\u2019\u00ab\u00bb',
    ]
)
_HE_STRIP_RE = re.compile("[" + _HE_MARKS + "]")
_WS_RE = re.compile(r"\s+")

# Punctuation that Sefaria's Hebrew text uses as a delimiter but that adds no
# information for alignment purposes.
_PUNCT_TAIL_RE = re.compile(r"[,.:;!?\u05c3\u05be\u05f3\u05f4()\[\]{}\u201c\u201d\u2018\u2019\"\u00b6]+$")


def normalize_hebrew(text: str) -> str:
    """Strip nikud, teamim, punctuation and collapse whitespace.

    Used for (a) the fallback Hebrew source shipped in the pack and (b) the
    alignment check between Otzaria's own text and Sefaria's segments.
    """
    if not text:
        return ""
    # Drop inline HTML first (Sefaria wraps the parasha opening in <big>, etc.).
    # A line break separates words (Shulchan Arukh's heading ends in one).
    out = strip_tags(_BREAK_RE.sub(" ", text))
    out = _html.unescape(out)
    # A maqaf joins two words on the page but not in the language: the reader
    # must be able to click either half, and the word tables know the halves,
    # not the joined string. It separates, it does not disappear.
    out = out.replace("\u05be", " ")
    out = _HE_STRIP_RE.sub("", out)
    out = _PUNCT_TAIL_RE.sub("", out)
    out = _WS_RE.sub(" ", out)
    return out.strip()


_TAG_RE = re.compile(r"<[^>]*>")
_BREAK_RE = re.compile(r"<br\s*/?>", re.IGNORECASE)


def strip_tags(text: str) -> str:
    return _TAG_RE.sub("", text or "")


def hebrew_similarity(a: str, b: str) -> float:
    """Cheap token-level Jaccard similarity over normalised Hebrew.

    Returns 0.0..1.0. Deliberately not an edit distance: sections are long and
    we only need a threshold decision ("is this the same passage?").
    """
    ta = set(normalize_hebrew(a).split())
    tb = set(normalize_hebrew(b).split())
    if not ta and not tb:
        return 1.0
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


# ---------------------------------------------------------------------------
# Hebrew numerals <-> integers
# ---------------------------------------------------------------------------

_LETTERS = {
    "\u05d0": 1, "\u05d1": 2, "\u05d2": 3, "\u05d3": 4, "\u05d4": 5, "\u05d5": 6,
    "\u05d6": 7, "\u05d7": 8, "\u05d8": 9, "\u05d9": 10, "\u05db": 20, "\u05dc": 30,
    "\u05de": 40, "\u05e0": 50, "\u05e1": 60, "\u05e2": 70, "\u05e4": 80, "\u05e6": 90,
    "\u05e7": 100, "\u05e8": 200, "\u05e9": 300, "\u05ea": 400,
    "\u05da": 20, "\u05dd": 40, "\u05df": 50, "\u05e3": 80, "\u05e5": 90,
}


def hebrew_numeral_to_int(raw: str) -> Optional[int]:
    """Parse a Hebrew numeral, including the 15/16 exceptions and final letters.

    ``"ט״ו" -> 15`` (not 11), ``"ט״ז" -> 16``, ``"קכ״ג" -> 123``.
    Returns ``None`` when the string is not a Hebrew numeral.
    """
    if raw is None:
        return None
    s = raw.strip()
    # Tolerate gershayim / geresh / apostrophe / quote anywhere.
    s = re.sub(r"[\u05f3\u05f4'\u2019\u2018\"]", "", s)
    if not s:
        return None
    # Plain digits are accepted too: Otzaria TOCs sometimes use them.
    if s.isdigit():
        return int(s)
    total = 0
    for ch in s:
        if ch in _LETTERS:
            total += _LETTERS[ch]
        else:
            return None
    if total == 0:
        return None
    return total


# ---------------------------------------------------------------------------
# Run-length encoding of per-segment provenance
# ---------------------------------------------------------------------------


def rle_encode(values: Iterable[int]) -> List[List[int]]:
    """``[0,0,0,2,2] -> [[3,0],[2,2]]`` (``[count, value]`` pairs)."""
    out: List[List[int]] = []
    for v in values:
        if out and out[-1][1] == v:
            out[-1][0] += 1
        else:
            out.append([1, v])
    return out


def rle_decode(pairs: Iterable[Iterable[int]]) -> List[int]:
    out: List[int] = []
    for count, value in pairs:
        out.extend([value] * count)
    return out


# ---------------------------------------------------------------------------
# Sefaria addresses
# ---------------------------------------------------------------------------

def daf_from_section(section: int) -> str:
    """Sefaria 1-based Bavli section -> daf label (``3 -> '2a'``).

    Verified against Sefaria-Export: ``json/Talmud/Bavli/Seder Zeraim/Berakhot``
    has 127 chapters, the first non-empty one is index 2 (i.e. section 3) and its
    first Hebrew segment is the opening of Berakhot 2a (``מֵאֵימָתַי קוֹרִין``).
    """
    n = (section + 1) // 2
    return f"{n}{'a' if section % 2 == 1 else 'b'}"


def daf_to_section(label: str) -> Optional[int]:
    """``'2a' -> 3``, ``'64a' -> 127``. ``None`` when the label is not a daf."""
    m = re.fullmatch(r"\s*(\d+)\s*([abAB])\s*", label or "")
    if not m:
        return None
    n = int(m.group(1))
    if n < 1:
        return None
    return 2 * (n - 1) + (1 if m.group(2).lower() == "a" else 2)


def _text_has_content(value) -> bool:
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, list):
        return any(_text_has_content(v) for v in value)
    if isinstance(value, dict):
        return any(_text_has_content(v) for v in value.values())
    return False


def _text_root(text):
    """Unwrap named schema nodes while retaining their text-array structure."""
    if not isinstance(text, dict):
        return text
    populated = [(key, value) for key, value in text.items() if _text_has_content(value)]
    if len(populated) == 1:
        return populated[0][1]
    if populated:
        # Complex indexes can expose multiple named nodes. Preserve node order;
        # each becomes a top-level unit when no single main node is available.
        return [value for _key, value in populated]
    return []


def flatten_text(text) -> List[List[str]]:
    """Normalize Sefaria text to rows of leaf strings, preserving top-level units.

    Standard chapter/segment arrays keep their old shape. Deeper commentary text
    is flattened within each chapter, while named-node objects (for example
    Mishnah Berurah's schema export) are unwrapped without discarding content.
    """
    return [[segment for _path, segment in row] for row in flatten_text_with_paths(text)]


def content_nodes(text) -> List[str]:
    """Keys of the named schema nodes that hold text (none for a plain array)."""
    if not isinstance(text, dict):
        return []
    return [key for key, value in text.items() if _text_has_content(value)]


def select_nodes(text, keys: List[str]):
    """Narrow named-node ``text`` to ``keys``, shaped as ``_text_root`` would
    shape a version holding exactly those nodes. Used to read the Hebrew from the
    same nodes as the English: an extra Hebrew introduction must not shift every
    row against its translation."""
    if not isinstance(text, dict) or not keys:
        return text
    if len(keys) == 1:
        return text.get(keys[0], [])
    return [text.get(key, []) for key in keys]


def flatten_text_with_paths(text) -> List[List[Tuple[Tuple[int, ...], str]]]:
    """Return each leaf string with its 1-based path inside its top-level unit."""
    root = _text_root(text)
    out: List[List[Tuple[Tuple[int, ...], str]]] = []
    if not isinstance(root, list):
        return out

    def walk(value, prefix: Tuple[int, ...], found: List[Tuple[Tuple[int, ...], str]]) -> None:
        if isinstance(value, str):
            found.append((prefix or (1,), value))
        elif isinstance(value, list):
            for index, child in enumerate(value, 1):
                walk(child, prefix + (index,), found)
        elif isinstance(value, dict):
            for index, child in enumerate(value.values(), 1):
                walk(child, prefix + (index,), found)

    for row in root:
        found: List[Tuple[Tuple[int, ...], str]] = []
        if isinstance(row, str):
            if row.strip():
                found.append(((1,), row))
        else:
            walk(row, (), found)
        out.append(found)
    return out


def tup(value) -> Tuple[int, ...]:
    """Coerce a Sefaria 'sections' style address to a tuple of ints."""
    if value is None:
        return ()
    if isinstance(value, (int, float)):
        return (int(value),)
    if isinstance(value, (list, tuple)):
        return tuple(int(v) for v in value if isinstance(v, (int, float)))
    return ()
