/* otsaplugin — right-click word analysis.
 *
 * The reader's other context-menu action shows a whole passage. This one
 * answers a narrower question: what is THIS word rendered as in the English
 * translation packed here?
 *
 * The source is segmented by line, so a line's English is a whole phrase and
 * the word's share of it is not marked. The isolation is statistical across
 * the book: find every segment (in the current text) whose Hebrew contains
 * the word, then look for English words that recur across those segments.
 * The word's own rendering is the one that keeps coming back in passage after
 * passage while the surrounding vocabulary changes; function words are
 * excluded because they recur everywhere regardless of the Hebrew word.
 * Occurrences are spread across the whole text (a stride sample when there
 * are very many) so later contexts count too.
 *
 * When there are too few occurrences, or no English word recurs in at least
 * half of the analysed passages, the feature does not guess: it falls back
 * to showing the passage the word sits in, exactly as the phrase-level
 * translation would.
 *
 * Everything here is computed from the loaded pack chunk, offline. The pack
 * must carry per-segment Hebrew (`unit.h`) for the search to work; older
 * packs that only ship Hebrew for aligned units simply yield fewer
 * occurrences, and the phrase fallback takes over.
 */
(function () {
  'use strict';

  var NS = (window.OtzEn = window.OtzEn || {});
  var WA = (NS.WordAnalysis = {});

  // Fewer Hebrew occurrences than this cannot support an isolation claim.
  WA.MIN_OCCURRENCES = 3;
  // Ceiling on passages fed to the analysis (spread across the whole text).
  WA.MAX_ANALISED = 40;
  // Ceiling on example passages drawn on the page.
  WA.MAX_EXAMPLES = 12;
  // A rendering sits at roughly the same relative position in its English
  // segment as the Hebrew word does in its own. Candidates whose average
  // position drift is larger than this are topic/background words of the
  // passages, not the word's rendering, so neither the gated answer nor the
  // candidate list may claim them.
  WA.MAX_DISTANCE = 0.3;
  // Ceiling on renderings listed as alternatives (page buttons, word submenu).
  WA.MAX_LISTED = 8;

  // English function words recur in nearly every passage no matter what the
  // Hebrew word is, so they can never be evidence for a rendering. Content
  // verbs such as "said" are deliberately NOT listed: for אמר, "said" is the
  // answer.
  var STOPWORDS = {};
  (
    'the a an and or of to in on for with by at from as is are was were be been being ' +
    'it its this that these those he she they we you i his her their our your my him them us me ' +
    'not if but than then when while which who whom whose what where into over under upon per ' +
    'so even thus hence do does did have has had himself herself itself themselves'
  )
    .split(' ')
    .forEach(function (w) {
      STOPWORDS[w] = 1;
    });

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.appendChild(document.createTextNode(text));
    return node;
  }

  // ---- deriving the word from the context-menu payload --------------------

  function selectionTextOf(payload, req) {
    payload = payload || {};
    var fields = [payload.word, payload.selectedWord, payload.clickedWord];
    for (var i = 0; i < fields.length; i++) {
      if (typeof fields[i] === 'string' && fields[i].trim()) return fields[i];
    }
    var sel = payload.selectedText || payload.selection || (req && req.selection) || '';
    if (sel && typeof sel === 'object') {
      sel = sel.text || sel.selectedText || sel.word || '';
    }
    return typeof sel === 'string' ? sel : String(sel || '');
  }

  /**
   * The word (or phrase) the user pointed at.
   * @returns {{word:?string, display:string, phrase:string, multiWord:boolean}}
   *   `word` is the normalised single word, or null when the selection is a
   *   phrase (`multiWord`) or empty.
   */
  WA.wordFromPayload = function (payload, req) {
    var raw = selectionTextOf(payload, req).trim();
    var tokens = raw ? raw.split(/\s+/).filter(function (t) { return NS.normalizeHebrew(t); }) : [];
    if (!tokens.length) return { word: null, display: '', phrase: raw, multiWord: false };
    if (tokens.length > 1) {
      return { word: null, display: tokens[0], phrase: raw, multiWord: true };
    }
    return {
      word: NS.normalizeHebrew(tokens[0]),
      display: tokens[0],
      phrase: raw,
      multiWord: false,
    };
  };

  // ---- Hebrew token matching ------------------------------------------------

  var PREFIX_LETTERS = 'וכלבמשה';

  /** Strip up to two common one-letter Hebrew prefixes (ו/ב/ל/מ/כ/ש/ה). */
  function stripPrefixes(token) {
    var t = String(token || '');
    var stripped = 0;
    while (t.length > 2 && stripped < 2 && PREFIX_LETTERS.indexOf(t.charAt(0)) >= 0) {
      t = t.slice(1);
      stripped++;
    }
    return t;
  }
  WA.stripPrefixes = stripPrefixes;

  function segmentEnglish(unit, i) {
    if (!unit.e || !NS.safeText(unit.e[i] || '').trim()) return '';
    return unit.e[i];
  }

  /**
   * Every segment of the chunk whose Hebrew contains the word.
   *
   * Matching is tiered because the reader's text and the pack's Hebrew are
   * different editions of the same words: exact token first, then tokens
   * equal once common prefixes are stripped, then substring. A looser tier
   * is only consulted when the exact tier found too few occurrences to
   * analyse, so edition differences degrade gracefully instead of matching
   * the wrong word. Returns occurrences in book order; each is
   * `{unit, segIndex, hebrew, english, tokenIndex, tier}`.
   */
  WA.findOccurrences = function (chunk, word) {
    var exact = [];
    var loose = [];
    var substring = [];
    if (!chunk || !chunk.units || !word) return exact;
    var bare = stripPrefixes(word);
    for (var u = 0; u < chunk.units.length; u++) {
      var unit = chunk.units[u];
      if (!unit.h) continue;
      for (var i = 0; i < unit.h.length; i++) {
        var english = segmentEnglish(unit, i);
        if (!english) continue;
        var tokens = NS.hebrewTokens(unit.h[i]);
        if (!tokens.length) continue;
        var hit = null;
        var hitTier = 0;
        for (var t = 0; t < tokens.length; t++) {
          if (tokens[t] === word) {
            hit = t;
            hitTier = 1;
            break;
          }
        }
        if (hit === null) {
          for (var t2 = 0; t2 < tokens.length; t2++) {
            if (stripPrefixes(tokens[t2]) === bare) {
              hit = t2;
              hitTier = 2;
              break;
            }
          }
        }
        if (hit === null) {
          for (var t3 = 0; t3 < tokens.length; t3++) {
            if (tokens[t3].length > word.length && tokens[t3].indexOf(word) >= 0) {
              hit = t3;
              hitTier = 3;
              break;
            }
          }
        }
        if (hit === null) continue;
        var occ = {
          unit: unit,
          segIndex: i,
          hebrew: unit.h[i],
          english: english,
          tokenIndex: hit,
          tier: hitTier,
        };
        if (hitTier === 1) exact.push(occ);
        else if (hitTier === 2) loose.push(occ);
        else substring.push(occ);
      }
    }
    if (exact.length >= WA.MIN_OCCURRENCES) return exact;
    var merged = exact.concat(loose);
    if (merged.length >= WA.MIN_OCCURRENCES) return merged;
    return merged.concat(substring);
  };

  /** Spread `occurrences` across the book when there are more than `max`. */
  function sampleOccurrences(occurrences, max) {
    if (occurrences.length <= max) return occurrences.slice();
    var out = [];
    var step = occurrences.length / max;
    for (var i = 0; i < max; i++) out.push(occurrences[Math.floor(i * step)]);
    return out;
  }
  WA.sampleOccurrences = sampleOccurrences;

  // ---- isolating the English rendering -------------------------------------

  function englishTokens(html) {
    var text = NS.safeText(html || '').toLowerCase();
    var found = text.match(/[a-z0-9]+(?:['’][a-z0-9]+)*/g);
    return found || [];
  }
  WA.englishTokens = englishTokens;

  /**
   * Every English word/bigram's evidence across the passages, ungated:
   * how many passages contain it (`count`) and its average relative-position
   * drift from the Hebrew word (`distance`). Sorted most-common first; ties
   * break on smaller drift, then bigrams, then alphabetically.
   */
  function candidateStats(occurrences) {
    var analysed = occurrences.length;
    if (!analysed) return [];
    var stats = {}; // key -> {text, count, distanceSum, isBigram}
    for (var o = 0; o < occurrences.length; o++) {
      var occ = occurrences[o];
      var heTokens = NS.hebrewTokens(occ.hebrew);
      var heRatio = heTokens.length > 1 ? occ.tokenIndex / (heTokens.length - 1) : 0.5;
      var enTokens = englishTokens(occ.english);
      if (!enTokens.length) continue;
      var seen = {};
      function offer(key, text, enIndex) {
        if (seen[key]) return;
        seen[key] = 1;
        var enRatio = enTokens.length > 1 ? enIndex / (enTokens.length - 1) : 0.5;
        var s = stats[key];
        if (!s) s = stats[key] = { text: text, count: 0, distanceSum: 0, isBigram: key.indexOf(' ') >= 0 };
        s.count++;
        s.distanceSum += Math.abs(heRatio - enRatio);
      }
      for (var i = 0; i < enTokens.length; i++) {
        var tok = enTokens[i];
        if (tok.length < 2 || STOPWORDS[tok]) continue;
        offer(tok, tok, i);
      }
      for (var j = 0; j + 1 < enTokens.length; j++) {
        if (STOPWORDS[enTokens[j]] && STOPWORDS[enTokens[j + 1]]) continue;
        var bigram = enTokens[j] + ' ' + enTokens[j + 1];
        if (STOPWORDS[enTokens[j]] || STOPWORDS[enTokens[j + 1]]) continue;
        offer(bigram, bigram, j);
      }
    }
    var out = [];
    Object.keys(stats).forEach(function (key) {
      var s = stats[key];
      out.push({
        text: s.text,
        count: s.count,
        distance: s.distanceSum / s.count,
        isBigram: s.isBigram,
      });
    });
    out.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      if (a.distance !== b.distance) return a.distance - b.distance;
      if (a.isBigram !== b.isBigram) return a.isBigram ? -1 : 1;
      return a.text < b.text ? -1 : a.text > b.text ? 1 : 0;
    });
    return out;
  }

  /**
   * Rank English words/bigrams by how many analysed passages contain them.
   *
   * Ties are broken by relative position: the Hebrew word sits at some
   * fraction of its segment, so a candidate sitting at a similar fraction of
   * the English segments is likelier to be its rendering than a topic word
   * that merely recurs.
   *
   * A candidate is gated in only when it appears in at least half of the
   * analysed passages AND sits at a matching relative position
   * (`distance <= WA.MAX_DISTANCE`): the half alone admits background words
   * that merely follow the Hebrew word ("said" after a name, say).
   *
   * @returns {Array<{text:string, count:number, distance:number}>} candidates
   *   meeting the frequency gate, best first (possibly empty).
   */
  WA.rankCandidates = function (occurrences) {
    var analysed = occurrences.length;
    if (!analysed) return [];
    var minimum = Math.max(WA.MIN_OCCURRENCES, Math.ceil(analysed / 2));
    return candidateStats(occurrences).filter(function (c) {
      return c.count >= minimum && c.distance <= WA.MAX_DISTANCE;
    });
  };

  /**
   * The ordered list of plausible renderings to offer the user: the dominant
   * one first, then context variants and phrase renderings, most common
   * first. A word is listed only on multiple hits — at least
   * `WA.MIN_OCCURRENCES` passages and 15% of those analysed — and only when
   * it sits at the Hebrew word's relative position, so one-offs and
   * background vocabulary never appear.
   *
   * A bigram and its constituent words usually evidence the same rendering
   * ("torah scholar" vs "scholar"): when a bigram is listed, its words are
   * dropped if the bigram is about as common; when a constituent word is far
   * commoner than the bigram, the bigram is dropped instead ("shmuel" over
   * "shmuel said").
   */
  WA.listCandidates = function (occurrences) {
    var analysed = occurrences.length;
    if (!analysed) return [];
    var minimum = Math.max(WA.MIN_OCCURRENCES, Math.ceil(analysed * 0.15));
    var kept = candidateStats(occurrences).filter(function (c) {
      return c.count >= minimum && c.distance <= WA.MAX_DISTANCE;
    });
    var byText = {};
    kept.forEach(function (c) {
      byText[c.text] = c;
    });
    function constituents(bigram) {
      return bigram.text.split(' ');
    }
    // A constituent far commoner than the bigram is the rendering; drop the bigram.
    kept = kept.filter(function (c) {
      if (!c.isBigram) return true;
      return !constituents(c).some(function (w) {
        var u = byText[w];
        return u && u.count >= c.count + 5;
      });
    });
    var keptBigrams = kept.filter(function (c) {
      return c.isBigram;
    });
    // A bigram about as common as its constituent word replaces that word.
    kept = kept.filter(function (c) {
      if (c.isBigram) return true;
      return !keptBigrams.some(function (b) {
        return constituents(b).indexOf(c.text) >= 0 && b.count >= c.count - 2;
      });
    });
    return kept.slice(0, WA.MAX_LISTED);
  };

  /** The occurrences whose English actually uses `text` (word or bigram). */
  WA.passagesFor = function (occurrences, text) {
    if (!text) return occurrences;
    var parts = String(text).toLowerCase().split(/\s+/).filter(Boolean);
    return occurrences.filter(function (occ) {
      var tokens = englishTokens(occ.english);
      for (var i = 0; i + parts.length <= tokens.length; i++) {
        var ok = true;
        for (var j = 0; j < parts.length; j++) {
          if (tokens[i + j] !== parts[j]) {
            ok = false;
            break;
          }
        }
        if (ok) return true;
      }
      return false;
    });
  };

  // ---- the passage fallback ---------------------------------------------------

  /**
   * The segment containing `text` (a word or a selected phrase), searching the
   * whole chunk. Exact containment wins; otherwise the segment sharing the
   * most distinctive tokens. Among equal matches the segment in
   * `preferredUnit` (the unit the reader was on) wins.
   */
  WA.findPhraseSegment = function (chunk, text, preferredUnit) {
    if (!chunk || !chunk.units) return null;
    var needle = NS.normalizeHebrew(text);
    var needleTokens = needle ? needle.split(' ') : [];
    if (!needleTokens.length) return null;
    var best = null;
    for (var u = 0; u < chunk.units.length; u++) {
      var unit = chunk.units[u];
      if (!unit.h) continue;
      for (var i = 0; i < unit.h.length; i++) {
        var english = segmentEnglish(unit, i);
        if (!english) continue;
        var hay = NS.normalizeHebrew(unit.h[i]);
        if (!hay) continue;
        var score;
        if (hay.indexOf(needle) >= 0) {
          score = 1;
        } else {
          var hits = 0;
          var hayTokens = hay.split(' ');
          for (var t = 0; t < needleTokens.length; t++) {
            if (hayTokens.indexOf(needleTokens[t]) >= 0) hits++;
          }
          score = needleTokens.length ? hits / needleTokens.length : 0;
        }
        if (!score) continue;
        var occ = {
          unit: unit,
          segIndex: i,
          hebrew: unit.h[i],
          english: english,
          tokenIndex: hay.split(' ').indexOf(needleTokens[0]),
          tier: 1,
          score: score,
        };
        if (!best) {
          best = occ;
          continue;
        }
        var preferred =
          preferredUnit && unit.a && unit.a[0] === preferredUnit &&
          !(best.unit.a && best.unit.a[0] === preferredUnit);
        if (score > best.score || (score === best.score && preferred)) best = occ;
        if (best.score === 1 && preferredUnit && best.unit.a && best.unit.a[0] === preferredUnit) {
          return best;
        }
      }
    }
    return best && best.score >= 0.6 ? best : null;
  };

  // ---- analysis entry point ---------------------------------------------------

  /**
   * Analyse `wordInfo` (from WA.wordFromPayload) against a loaded chunk.
   * `opts.preferredUnit` is the reader's current unit address (unit.a[0]),
   * used only to pick the fallback passage. Always returns a result object
   * the renderer can draw; `mode` is 'analysed' or 'phrase'.
   */
  WA.analyse = function (book, chunk, wordInfo, opts) {
    opts = opts || {};
    var result = {
      mode: 'phrase',
      word: wordInfo.word,
      display: wordInfo.display || wordInfo.word || '',
      phrase: wordInfo.phrase || '',
      multiWord: !!wordInfo.multiWord,
      candidates: [],
      listing: [],
      selectedCandidate: null,
      occurrences: [],
      analysed: [],
      totalOccurrences: 0,
      phraseSegment: null,
      reason: '',
    };
    if (wordInfo.word) {
      var occurrences = WA.findOccurrences(chunk, wordInfo.word);
      result.occurrences = occurrences;
      result.totalOccurrences = occurrences.length;
      result.analysed = sampleOccurrences(occurrences, WA.MAX_ANALISED);
      if (result.analysed.length >= WA.MIN_OCCURRENCES) {
        result.candidates = WA.rankCandidates(result.analysed);
        result.listing = WA.listCandidates(result.analysed);
      }
      // A rendering the user picked (from the word submenu) is a claim the
      // listing rules already vetted, so it counts as the answer even when
      // no single rendering reaches the stricter half-of-passages gate.
      if (opts.selectedCandidate && result.listing.length) {
        var wanted = String(opts.selectedCandidate).toLowerCase();
        for (var ci = 0; ci < result.listing.length; ci++) {
          if (result.listing[ci].text === wanted) {
            result.selectedCandidate = result.listing[ci];
            break;
          }
        }
      }
      if (result.candidates.length || result.selectedCandidate) {
        result.mode = 'analysed';
        return result;
      }
      result.reason = occurrences.length
        ? 'unstable'
        : 'not-found';
    }
    // Phrase fallback: the passage containing the word/phrase.
    var needle = result.multiWord ? wordInfo.phrase : wordInfo.word || wordInfo.phrase;
    result.phraseSegment = WA.findPhraseSegment(chunk, needle, opts.preferredUnit);
    if (!result.phraseSegment && wordInfo.word) {
      // No segment matched under this spelling; the first looser occurrence
      // (prefix-stripped/substring tiers) is still the passage to show.
      var first = result.analysed[0] || result.occurrences[0];
      if (first) {
        result.phraseSegment = {
          unit: first.unit,
          segIndex: first.segIndex,
          hebrew: first.hebrew,
          english: first.english,
          tokenIndex: first.tokenIndex,
          tier: first.tier,
          score: 1,
        };
      }
    }
    return result;
  };

  // ---- rendering ---------------------------------------------------------------

  function addressFor(book, occ) {
    var groups = occ.unit.g ? NS.expandRuns(occ.unit.g, occ.unit.e.length, -1) : null;
    return NS.Views.addressLabel(book, occ.unit, occ.segIndex, groups);
  }

  /** Hebrew segment as text nodes, with matching word tokens wrapped in <mark>. */
  function hebrewWithWord(parent, hebrew, word) {
    var parts = String(hebrew || '').split(/(\s+)/);
    var bare = word ? stripPrefixes(word) : '';
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      var norm = NS.normalizeHebrew(part);
      var isWord =
        !!word && norm && (norm === word || (bare && stripPrefixes(norm) === bare));
      if (isWord) parent.appendChild(el('mark', 'word-mark', part));
      else parent.appendChild(document.createTextNode(part));
    }
  }

  function collectTextNodes(node, out) {
    var children = node.childNodes ? node.childNodes.slice() : [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType === 3 || !child.tagName) {
        if (child.textContent) out.push(child);
      } else if (child.childNodes) {
        collectTextNodes(child, out);
      }
    }
  }

  /** Wrap whole-word matches of `patterns` (strings) in <mark>, in place. */
  function highlightEnglish(root, patterns) {
    if (!patterns || !patterns.length) return;
    var escaped = patterns.map(function (p) {
      return String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    });
    var re = new RegExp('\\b(' + escaped.join('|') + ')\\b', 'gi');
    var nodes = [];
    collectTextNodes(root, nodes);
    nodes.forEach(function (node) {
      var text = node.textContent;
      if (!text || !re.test(text)) {
        re.lastIndex = 0;
        return;
      }
      re.lastIndex = 0;
      var parent = node.parentNode;
      if (!parent || !parent.insertBefore) return;
      var last = 0;
      var m;
      var marks = [];
      while ((m = re.exec(text))) {
        if (m.index > last) marks.push(document.createTextNode(text.slice(last, m.index)));
        marks.push(el('mark', 'word-mark', m[0]));
        last = m.index + m[0].length;
        if (!m[0].length) re.lastIndex++;
      }
      if (last < text.length) marks.push(document.createTextNode(text.slice(last)));
      for (var i = marks.length - 1; i >= 0; i--) parent.insertBefore(marks[i], node);
      node.textContent = '';
    });
  }

  function passageBlock(book, occ, word, candidates) {
    var block = el('div', 'word-passage');
    var addr = el('div', 'word-occ-addr', addressFor(book, occ));
    block.appendChild(addr);

    var he = el('div', 'word-he');
    he.dir = 'rtl';
    he.lang = 'he';
    hebrewWithWord(he, occ.hebrew, word);
    block.appendChild(he);

    var en = el('div', 'word-en');
    en.dir = 'ltr';
    NS.renderSafe(en, occ.english);
    if (candidates && candidates.length) {
      highlightEnglish(
        en,
        candidates.map(function (c) {
          return c.text;
        })
      );
    }
    block.appendChild(en);
    return block;
  }

  /**
   * Draw a word-analysis result into the render host. `page.wordReq` is read
   * for the "full passage" button. Returns false (no scroll-to-segment).
   */
  WA.renderPage = function (page, result, book) {
    var host = NS.renderHost();
    if (!host) return false;
    host.textContent = '';

    var wrap = el('div', 'word-analysis');

    var head = el('div', 'word-head');
    var title = el('h2', 'word-title');
    title.appendChild(document.createTextNode(NS.t('ניתוח מילה') + ' — '));
    var wordSpan = el('span', 'word-display', result.display || result.word || '');
    wordSpan.dir = 'rtl';
    wordSpan.lang = 'he';
    title.appendChild(wordSpan);
    head.appendChild(title);
    if (book) {
      var sub = el('p', 'word-book');
      sub.appendChild(document.createTextNode(book.he + ' · '));
      var strong = el('span', 'word-count-num', String(result.totalOccurrences));
      sub.appendChild(strong);
      sub.appendChild(
        document.createTextNode(
          ' ' +
            (result.totalOccurrences === 1
              ? NS.t('קטע בספר זה מכיל מילה זו')
              : NS.t('קטעים בספר זה מכילים מילה זו')) +
            (result.analysed.length !== result.totalOccurrences
              ? ' · ' + result.analysed.length + ' ' + NS.t('קטעים נותחו')
              : '')
        )
      );
      head.appendChild(sub);
    }
    wrap.appendChild(head);

    // The rendering the user picked (submenu entry or a button below), if any.
    var listing = result.listing || [];
    var selectedText = page._wordSelected ||
      (result.selectedCandidate && result.selectedCandidate.text) || null;
    var selectedEntry = null;
    listing.forEach(function (c) {
      if (c.text === selectedText) selectedEntry = c;
    });
    if (!selectedEntry) selectedText = null;
    var primary = selectedEntry || result.candidates[0] || null;

    if (primary && (result.mode === 'analysed' || selectedText)) {
      var answer = el('div', 'word-answer');
      answer.appendChild(el('div', 'word-answer-label', NS.t('תרגום המילה באנגלית')));
      answer.appendChild(el('div', 'word-candidate', primary.text));
      var countLine = el('div', 'word-candidate-count');
      countLine.appendChild(
        document.createTextNode(
          primary.text +
            ' — ' +
            primary.count +
            '/' +
            result.analysed.length +
            ' ' +
            NS.t('מהקטעים שנותחו מכילים אותו')
        )
      );
      answer.appendChild(countLine);
      wrap.appendChild(answer);
    } else {
      var note = el('div', 'word-note');
      var noteText;
      if (result.multiWord) {
        noteText = NS.t('הבחירה מכילה כמה מילים, ולכן מוצג הקטע כולו');
      } else if (result.reason === 'not-found') {
        noteText = NS.t('מילה זו לא נמצאה בחבילה');
      } else if (result.totalOccurrences > 0 && result.totalOccurrences < WA.MIN_OCCURRENCES) {
        noteText =
          NS.t('המילה מופיעה רק') +
          ' ' +
          result.totalOccurrences +
          ' ' +
          (result.totalOccurrences === 1 ? NS.t('פעם בספר זה') : NS.t('פעמים בספר זה')) +
          ' — ' +
          NS.t('מוצג הקטע שבו היא מופיעה');
      } else {
        noteText =
          NS.t('לא ניתן לבודד תרגום אחד') + ' — ' + NS.t('מוצג הקטע שבו היא מופיעה');
      }
      note.appendChild(document.createTextNode(noteText));
      wrap.appendChild(note);
    }

    // Every plausible rendering, most common first. Picking one filters the
    // passages below to those that use that rendering; picking it again
    // clears the filter. Each entry cleared the multiple-hits listing rules.
    if (listing.length) {
      var candHead = el('h3', 'word-section', NS.t('אפשרויות נוספות'));
      wrap.appendChild(candHead);
      var candRow = el('div', 'word-candidates');
      listing.forEach(function (c) {
        var isActive =
          c.text === selectedText || (!selectedText && primary && c.text === primary.text);
        var btn = el(
          'button',
          'word-candidate-btn' + (isActive ? ' active' : ''),
          c.text + ' · ' + c.count + '/' + result.analysed.length
        );
        btn.type = 'button';
        btn.addEventListener('click', function () {
          page._wordSelected = c.text === selectedText ? null : c.text;
          WA.renderPage(page, result, book);
        });
        candRow.appendChild(btn);
      });
      wrap.appendChild(candRow);
    }

    var shown = selectedText
      ? WA.passagesFor(result.analysed, selectedText)
      : result.mode === 'analysed'
        ? result.analysed
        : [];
    var highlight = selectedText
      ? [{ text: selectedText }]
      : result.candidates;
    if (result.phraseSegment && !selectedText) {
      var phraseHead = el('h3', 'word-section', NS.t('הקטע'));
      wrap.appendChild(phraseHead);
      wrap.appendChild(
        passageBlock(book, result.phraseSegment, result.word, result.candidates)
      );
    } else if (!selectedText && (result.multiWord || result.mode !== 'analysed')) {
      var missing = el('p', 'word-note', NS.t('לא נמצא הקטע המכיל מילה זו בחבילה'));
      wrap.appendChild(missing);
    }

    if (shown.length) {
      wrap.appendChild(
        el(
          'h3',
          'word-section',
          selectedText ? NS.t('קטעים עם תרגום זה') : NS.t('מופעים שנותחו')
        )
      );
      var list = el('div', 'word-occurrences');
      var limit = Math.min(shown.length, WA.MAX_EXAMPLES);
      for (var i = 0; i < limit; i++) {
        list.appendChild(passageBlock(book, shown[i], result.word, highlight));
      }
      wrap.appendChild(list);
      if (shown.length > limit) {
        wrap.appendChild(
          el(
            'p',
            'word-more',
            '+' +
              (shown.length - limit) +
              ' ' +
              NS.t('עוד קטעים נותחו') +
              ' (' +
              shown.length +
              ' ' +
              NS.t('סך הכל') +
              ')'
          )
        );
      }
    }

    var btnRow = el('div', 'word-actions');
    var btn = el('button', 'btn', NS.t('פתח את כל הקטע באנגלית'));
    btn.type = 'button';
    btn.addEventListener('click', function () {
      if (NS.App && NS.App.openPhrasePage && page.wordReq) NS.App.openPhrasePage(page.wordReq);
    });
    btnRow.appendChild(btn);
    wrap.appendChild(btnRow);

    host.appendChild(wrap);
    if (book) {
      NS.setHeader(NS.t('ניתוח מילה') + ': ' + (result.display || ''), book.he);
    }
    return false;
  };
})();
