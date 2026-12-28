/* otsaplugin — right-click word translation.
 *
 * Answers one question: what is THIS word rendered as in the English
 * translation packed here, judged from the text itself?
 *
 * The source is segmented by line, so a line's English is a whole phrase and
 * the word's share of it is not marked. The rendering is isolated
 * statistically: an English word qualifies when it keeps turning up in the
 * segments that contain the Hebrew word AND is much rarer elsewhere in the
 * book (so "said" or "one" do not win just by being everywhere). When the
 * reader's chapter or daf contains the word, the rendering must also appear
 * there.
 *
 * Two passes: the selected form as written; then, only if that finds nothing,
 * again allowing for common Hebrew and Aramaic prefixes and suffixes. If both
 * fail the feature does not guess: it offers the passage translation instead.
 *
 * Everything is computed from the loaded pack chunk, offline.
 */
(function () {
  'use strict';

  var NS = (window.OtzEn = window.OtzEn || {});
  var WA = (NS.WordAnalysis = {});

  // Fewer Hebrew occurrences than this cannot support an isolation claim.
  WA.MIN_OCCURRENCES = 3;
  // Ceiling on passages fed to the analysis: the nearest to the reader's line
  // first, working outwards (spread across the book when there is no line).
  WA.MAX_ANALISED = 60;
  // A form used fewer times than this also draws on its prefixed and suffixed
  // forms (קשת on הקשת, קשתי).
  WA.ENOUGH_OCCURRENCES = 8;
  // Ceiling on example passages drawn on the page.
  WA.MAX_EXAMPLES = 12;
  // A rendering sits at roughly the same relative position in its English
  // segment as the Hebrew word does in its own. Candidates whose average
  // position drift is larger than this are topic/background words of the
  // passages, not the word's rendering, so neither the gated answer nor the
  // candidate list may claim them.
  WA.MAX_DISTANCE = 0.3;
  // Ceiling on renderings kept as alternatives.
  WA.MAX_LISTED = 8;
  // The same floor for a passage long enough to be a paragraph rather than a
  // line, where co-occurrence is a weaker signal.
  WA.MIN_ASSOCIATION_LONG = 0.55;
  // Minimum association (Dice coefficient, 0..1) between the Hebrew word and an
  // English word across the book's segments before it may be claimed. Raised
  // from 0.12: below this the pairing is a co-occurrence, not a rendering, and
  // the answer shown was wrong about as often as it was right. Fewer words get
  // an answer now, and the ones that do are the ones the book supports.
  WA.MIN_ASSOCIATION = 0.3;
  // Share of a word's occurrences that must carry the rendering before the
  // book's own statistics are trusted to answer. 0 = no gate (today's build).
  WA.OWN_MIN_SHARE = 0;

  // English function words recur in nearly every passage no matter what the
  // Hebrew word is, so they can never be evidence for a rendering. Content
  // verbs such as "said" are deliberately NOT listed: for אמר, "said" is the
  // answer.
  var STOPWORDS = {};
  (
    'the a an and or of to in on for with by at from as is are was were be been being ' +
    'it its this that these those he she they we you i his her their our your my him them us me ' +
    'not if but than then when while which who whom whose what where into over under upon per ' +
    'so even thus hence do does did have has had himself herself itself themselves ' +
    'shall will would thou thee thy'
  )
    .split(' ')
    .forEach(function (w) {
      STOPWORDS[w] = 1;
    });

  // Words that turn up beside anything. Each can still be a real rendering
  // (אחד "one", עד "until"), so they are only ranked down.
  var WEAK = {};
  'until there one also nevertheless however because since only etc after before may can'
    .split(' ')
    .forEach(function (w) {
      WEAK[w] = 1;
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

  // One-letter Hebrew and Aramaic prefixes (and / the / in / as / to / from /
  // that / of), plus the Aramaic participle marker קא.
  var PREFIXES = ['קא', 'ו', 'ה', 'ב', 'כ', 'ל', 'מ', 'ש', 'ד', 'א'];
  // Plural, possessive, construct and Aramaic emphatic endings. Written with
  // medial letters: final forms are folded before comparing.
  var SUFFIXES = [
    'ותיהמ', 'ותיהנ', 'ותיכמ', 'ותינו', 'ותיה', 'ותיו', 'ותיכ', 'ייהו', 'ינהו', 'יהונ', 'יכונ', 'יהמ', 'יהנ', 'יכמ', 'יכנ', 'ותי', 'יהו',
    'ימ', 'ינ', 'ות', 'יה', 'יו', 'יכ', 'נו', 'המ', 'הנ', 'כמ', 'כנ', 'הונ', 'כונ', 'תא', 'תי', 'תמ', 'תנ',
    'ה', 'ו', 'י', 'כ', 'מ', 'נ', 'א',
  ];
  var FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

  function foldFinals(word) {
    return String(word || '').replace(/[ךםןףץ]/g, function (c) {
      return FINALS[c];
    });
  }

  var variantCache = {};

  /**
   * Every plausible stem of a token, mapped to how many affixes were removed
   * to reach it (0 = the token itself). At most two prefixes and one suffix;
   * a stem keeps at least two letters.
   */
  function variants(token) {
    var key = 'k' + token;
    if (variantCache[key]) return variantCache[key];
    var out = {};
    // A stem must keep most of the word. Cutting a five-letter word down to two
    // letters finds a "match" for anything, and the word the reader clicked is
    // no longer the word being translated.
    var minStem = token.length >= 5 ? 3 : 2;
    function offer(stem, cost) {
      if (stem.length < minStem) return false;
      if (out[stem] === undefined || cost < out[stem]) out[stem] = cost;
      return true;
    }
    var front = [[foldFinals(token), 0]];
    // Two prefixes are only peeled off a word long enough to have a root left
    // (והמלכה yes, ומר no): a short word is not two prefixes and a stem.
    var twoPrefixes = token.length >= 6;
    // The Aramaic participle marker ק (קאמר, "he was saying") only opens a word
    // long enough to be a verb behind it: קרבן is not ק + רבן.
    var pres = token.length >= 5 ? PREFIXES.concat(['ק']) : PREFIXES;
    for (var depth = 0; depth < (twoPrefixes ? 2 : 1); depth++) {
      var next = [];
      for (var f = 0; f < front.length; f++) {
        for (var p = 0; p < pres.length; p++) {
          var pre = pres[p];
          var t = front[f][0];
          if (front[f][1] === depth && t.indexOf(pre) === 0 && t.length - pre.length >= minStem) {
            next.push([t.slice(pre.length), depth + 1]);
          }
        }
      }
      front = front.concat(next);
    }
    front.forEach(function (entry) {
      var stem = entry[0];
      offer(stem, entry[1]);
      // A lone final ת is only ever the construct of ה (תפלת → תפלה); simply
      // dropping it would turn קרית into קרי.
      if (stem.length > minStem && stem.slice(-1) === 'ת') offer(stem.slice(0, -1) + 'ה', entry[1] + 1);
      SUFFIXES.forEach(function (suf) {
        if (stem.length - suf.length < minStem || stem.slice(-suf.length) !== suf) return;
        var bare = stem.slice(0, -suf.length);
        var cost = entry[1] + 1;
        offer(bare, cost);
        // Construct ת stands for a final ה (תפלתו → תפלה), and so does a
        // dropped ending (מצות → מצוה).
        if (bare.length > minStem && bare.slice(-1) === 'ת') offer(bare.slice(0, -1) + 'ה', cost + 1);
        if (suf === 'ימ' || suf === 'ות' || suf === 'ינ') offer(bare + 'ה', cost + 1);
      });
    });
    variantCache[key] = out;
    return out;
  }
  WA.variants = variants;

  /** Stems reachable by removing prefixes only. */
  function prefixVariants(token) {
    var out = {};
    var all = variants(token);
    var folded = foldFinals(token);
    for (var stem in all) {
      if (folded.slice(-stem.length) === stem) out[stem] = all[stem];
    }
    return out;
  }

  /** True when `token` is `word`, at most with prefixes in front of it. */
  function isPrefixed(token, word) {
    return prefixVariants(token)[foldFinals(word)] !== undefined;
  }

  /**
   * Affixes that must be removed for two forms to share a stem, or -1.
   * With `keepEnding`, nothing is cut from the end of `a`.
   */
  function affixCost(a, b, keepEnding) {
    if (a === b) return 0;
    var va = keepEnding ? prefixVariants(a) : variants(a);
    var vb = variants(b);
    var best = -1;
    for (var stem in va) {
      if (vb[stem] === undefined) continue;
      var cost = va[stem] + vb[stem];
      if (best < 0 || cost < best) best = cost;
    }
    return best;
  }
  WA.affixCost = affixCost;

  function segmentEnglish(unit, i) {
    if (!unit.e || !NS.safeText(unit.e[i] || '').trim()) return '';
    return unit.e[i];
  }

  /**
   * The translation-only text of every segment, as `units[u].e[i]` shaped.
   *
   * An edition that separates the literal translation from the explanation
   * (see js/translation-split.js) gives us the part that actually renders the
   * Hebrew; an edition that does not hands back the whole segment, which is
   * what this analysis used to read. The reader still sees the whole segment:
   * this only narrows what may count as evidence.
   */
  function literalIndex(chunk) {
    if (chunk._literals) return chunk._literals;
    var profile = NS.Translation.profile(chunk);
    var index = (chunk.units || []).map(function (unit) {
      if (!unit.e) return [];
      return unit.e.map(function (html) {
        return html ? NS.Translation.literal(html, profile) : '';
      });
    });
    Object.defineProperty(chunk, '_literals', { value: index, configurable: true });
    return index;
  }
  WA.literalIndex = literalIndex;

  /** Hebrew tokens per segment, and the distinct tokens (cached on the chunk). */
  function hebrewIndex(chunk) {
    if (chunk._hebrew) return chunk._hebrew;
    var distinct = {};
    var units = chunk.units.map(function (unit) {
      return (unit.h || []).map(function (hebrew) {
        var tokens = NS.hebrewTokens(hebrew);
        for (var t = 0; t < tokens.length; t++) distinct['k' + tokens[t]] = tokens[t];
        return tokens;
      });
    });
    var index = {
      units: units,
      distinct: Object.keys(distinct).map(function (key) {
        return distinct[key];
      }),
    };
    Object.defineProperty(chunk, '_hebrew', { value: index, configurable: true });
    return index;
  }

  /**
   * Segments of the chunk whose Hebrew contains the word, in book order, as
   * `{unit, segIndex, hebrew, english, tokenIndex, token, cost}`.
   *
   * Without `affixes` only the exact form counts. With it, forms that share a
   * stem once prefixes/suffixes are removed count too, closest first: looser
   * forms are admitted only while there are too few occurrences to analyse,
   * so השמים finds שמים without also dragging in מים.
   */
  WA.findOccurrences = function (chunk, word, affixes, want) {
    var found = [];
    if (!chunk || !chunk.units || !word) return found;
    var costs = {};
    var index = hebrewIndex(chunk);
    var literals = literalIndex(chunk);
    // When the text has the whole word behind a prefix (המלכה for מלכה), its
    // ending belongs to the word: don't cut it and drift to another (מלך).
    var keepEnding =
      !!affixes &&
      index.distinct.some(function (token) {
        return token !== word && isPrefixed(token, word);
      });
    for (var u = 0; u < chunk.units.length; u++) {
      var unit = chunk.units[u];
      if (!unit.h) continue;
      for (var i = 0; i < unit.h.length; i++) {
        var english = segmentEnglish(unit, i);
        if (!english) continue;
        var tokens = index.units[u][i];
        var hit = -1;
        var hitCost = -1;
        for (var t = 0; t < tokens.length; t++) {
          var key = 'k' + tokens[t];
          var cost = costs[key];
          if (cost === undefined) {
            cost = costs[key] = affixes ? affixCost(word, tokens[t], keepEnding) : tokens[t] === word ? 0 : -1;
          }
          if (cost >= 0 && (hitCost < 0 || cost < hitCost)) {
            hit = t;
            hitCost = cost;
          }
        }
        if (hit < 0) continue;
        found.push({
          unit: unit,
          segIndex: i,
          hebrew: unit.h[i],
          english: english,
          // What may be read as translation of the Hebrew (see literalIndex).
          literal: (literals[u] && literals[u][i]) || english,
          tokenIndex: hit,
          token: tokens[hit],
          cost: hitCost,
        });
      }
    }
    if (!affixes) return found;
    var limit = 0;
    var kept = [];
    while (limit <= 6) {
      kept = found.filter(function (o) {
        return o.cost <= limit;
      });
      if (kept.length >= (want || WA.MIN_OCCURRENCES)) break;
      limit++;
    }
    return kept;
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
    if (!found) return [];
    // A footnote marker rides along with the English word it follows. It is not
    // part of the word, and it must never become a word's answer.
    // A bare number is a footnote marker, not a word: it must never become a
    // word's answer. A word that merely carries a marker keeps its letters.
    return found.filter(function (w) {
      return /[a-z]/.test(w);
    });
  }
  WA.englishTokens = englishTokens;

  var familyCache = {};

  /**
   * The forms of one English word count as one: wash, washes, washed, washing.
   * A crude stem, only ever used to compare words, never shown.
   */
  function family(word) {
    if (word.length <= 3 || STOPWORDS[word]) return word;
    var key = 'k' + word;
    if (familyCache[key]) return familyCache[key];
    var t = word.replace(/['’]s$/, '');
    if (t.length > 4 && /ies$/.test(t)) t = t.slice(0, -3) + 'y';
    else if (t.length > 4 && /(ches|shes|sses|xes)$/.test(t)) t = t.slice(0, -2);
    else if (t.length > 3 && /[^su]s$/.test(t)) t = t.slice(0, -1);
    if (t.length > 5 && /ing$/.test(t)) t = t.slice(0, -3).replace(/([^aeiouls])\1$/, '$1');
    else if (t.length > 4 && /ed$/.test(t)) t = t.slice(0, -2).replace(/([^aeiouls])\1$/, '$1');
    if (t.length > 3 && /e$/.test(t)) t = t.slice(0, -1);
    familyCache[key] = t;
    return t;
  }

  function familyTokens(html) {
    return englishTokens(html).map(family);
  }

  /** The longest English rendering one Hebrew word may be claimed to have. */
  var MAX_PHRASE = 4;

  /**
   * The words and phrases of one segment's English that could be a rendering:
   * up to MAX_PHRASE words from one clause, not starting or ending with a
   * function word ("day of atonement" yes, "of atonement" no). Keyed by word
   * family; each has its wording and its relative position in the segment.
   */
  function phrasesOf(english) {
    var clauses = NS.safeText(english || '').split(/[.,;:!?()[\]{}"“”—–]+/);
    var words = clauses.map(englishTokens);
    var total = words.reduce(function (n, c) {
      return n + c.length;
    }, 0);
    var out = {};
    var offset = 0;
    words.forEach(function (clause) {
      for (var i = 0; i < clause.length; i++) {
        if (STOPWORDS[clause[i]] || clause[i].length < 2) continue;
        for (var n = 1; n <= MAX_PHRASE && i + n <= clause.length; n++) {
          if (STOPWORDS[clause[i + n - 1]]) continue;
          var run = clause.slice(i, i + n);
          var key = run.map(family).join(' ');
          if (out[key] === undefined) {
            out[key] = {
              text: run.join(' '),
              at: total > 1 ? (offset + i + (n - 1) / 2) / (total - 1) : 0.5,
            };
          }
        }
      }
      offset += clause.length;
    });
    return out;
  }

  /** "day of atonement", "fear of the lord": one expression, often one Hebrew word. */
  var CONSTRUCT = /^\S+ of (the )?\S+$/;

  /** A segment's English as ` word word word `, for whole-phrase lookups. */
  function joined(english) {
    return ' ' + familyTokens(english).join(' ') + ' ';
  }

  /** The chunk's translated segments, cached on it, with inverted indexes. */
  function segmentsOf(chunk) {
    var cache = chunk._english;
    if (!cache) {
      var literals = literalIndex(chunk);
      var segments = [];
      var words = {};
      var tokens = {};
      for (var u = 0; u < chunk.units.length; u++) {
        var unit = chunk.units[u];
        if (!unit.h) continue;
        for (var i = 0; i < unit.h.length; i++) {
          var english = segmentEnglish(unit, i);
          if (!english) continue;
          var text = (literals[u] && literals[u][i]) || english;
          var si = segments.length;
          var families = {};
          familyTokens(text).forEach(function (f) {
            if (!families[f]) {
              families[f] = 1;
              (words[f] = words[f] || []).push(si);
            }
          });
          var own = {};
          NS.hebrewTokens(unit.h[i]).forEach(function (t) {
            if (own['k' + t]) return;
            own['k' + t] = 1;
            (tokens[t] = tokens[t] || []).push(si);
          });
          segments.push({ english: joined(text), raw: text, hebrew: unit.h[i] });
        }
      }
      cache = { segments: segments, containing: {}, words: words, tokens: tokens };
      Object.defineProperty(chunk, '_english', { value: cache, configurable: true });
    }
    return cache;
  }

  /** Segment indexes holding `text`, ascending. `text` is a family key. */
  function segmentsContaining(cache, text) {
    var key = 'k' + text;
    if (cache.containing[key]) return cache.containing[key];
    var parts = String(text || '').split(' ').filter(Boolean);
    var lists = parts.map(function (w) {
      return cache.words[w] || [];
    });
    var out = [];
    if (parts.length === 1) {
      out = lists[0];
    } else if (parts.length > 1 && lists.every(function (l) { return l.length; })) {
      var smallest = 0;
      for (var i = 1; i < lists.length; i++) if (lists[i].length < lists[smallest].length) smallest = i;
      var needle = ' ' + text + ' ';
      for (var j = 0; j < lists[smallest].length; j++) {
        var si = lists[smallest][j];
        if (cache.segments[si].english.indexOf(needle) >= 0) out.push(si);
      }
    }
    cache.containing[key] = out;
    return out;
  }

  /** How many segments of the chunk use `text` (a family key). */
  function segmentsUsing(chunk, text) {
    return segmentsContaining(segmentsOf(chunk), text).length;
  }

  /** Union of the segment lists of several Hebrew tokens, ascending. */
  function tokenSegments(cache, forms) {
    var lists = forms.map(function (f) {
      return cache.tokens[f] || [];
    });
    if (lists.length === 1) return lists[0];
    var seen = {};
    var out = [];
    lists.forEach(function (list) {
      list.forEach(function (si) {
        if (seen[si]) return;
        seen[si] = 1;
        out.push(si);
      });
    });
    out.sort(function (a, b) {
      return a - b;
    });
    return out;
  }

  /** How many entries two ascending lists share. */
  function overlap(a, b) {
    var i = 0;
    var j = 0;
    var both = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        both++;
        i++;
        j++;
      } else if (a[i] < b[j]) i++;
      else j++;
    }
    return both;
  }

  /** How closely Hebrew tokens and an English word keep to the same segments. */
  function togetherness(chunk, forms, english) {
    var cache = segmentsOf(chunk);
    var mine = tokenSegments(cache, forms);
    var theirs = segmentsContaining(cache, english);
    var both = overlap(mine, theirs);
    var total = mine.length + theirs.length;
    return total ? (2 * both) / total : 0;
  }

  /** The other Hebrew words close by the selected one, and its own forms. */
  function surroundings(occurrences) {
    var forms = {};
    var others = {};
    occurrences.forEach(function (occ) {
      forms[NS.hebrewTokens(occ.hebrew)[occ.tokenIndex]] = 1;
    });
    occurrences.slice(0, 3).forEach(function (occ) {
      var tokens = NS.hebrewTokens(occ.hebrew);
      // Only the words close by: a phrase comes from one spot in the line.
      for (var i = Math.max(0, occ.tokenIndex - 3); i <= occ.tokenIndex + 3; i++) {
        if (tokens[i] && !forms[tokens[i]]) others[tokens[i]] = 1;
      }
    });
    return { mine: Object.keys(forms), others: Object.keys(others) };
  }

  /** Whether a word next door has a far stronger claim to this English word. */
  function belongsNextDoor(chunk, occurrences, english) {
    var near = surroundings(occurrences);
    var own = togetherness(chunk, near.mine, english);
    return near.others.some(function (other) {
      var theirs = togetherness(chunk, [other], english);
      return theirs >= 0.4 && theirs > own * 2.5;
    });
  }

  /**
   * Whether a phrase has taken in the translation of a word next door
   * ("priests partake" for כהנים). "X of Y" is left whole.
   */
  function borrows(chunk, occurrences, text) {
    if (text.indexOf(' ') < 0 || CONSTRUCT.test(text)) return false;
    var near = surroundings(occurrences);
    var mine = near.mine;
    return text.split(' ').some(function (word) {
      if (STOPWORDS[word]) return false;
      var own = togetherness(chunk, mine, word);
      return near.others.some(function (other) {
        return togetherness(chunk, [other], word) > own * 1.5 + 0.05;
      });
    });
  }

  /** Words that sit beside many others without being part of their meaning. */
  var REPORTING = {};
  'said says say taught teaches stated states asked replied'.split(' ').forEach(function (w) {
    REPORTING[family(w)] = 1;
  });

  function extends_(longer, shorter) {
    var have = ' ' + shorter + ' ';
    return longer.split(' ').every(function (w) {
      return have.indexOf(' ' + w + ' ') >= 0 || !REPORTING[w];
    });
  }

  function within(longer, shorter) {
    return (' ' + longer + ' ').indexOf(' ' + shorter + ' ') >= 0;
  }

  /**
   * The plausible renderings of the Hebrew word, best first.
   *
   * Candidates come only from `opts.targets` (the line the reader is on) when
   * given; the other occurrences are the evidence for choosing among them.
   * With `opts.chunk`, a candidate is ranked by how specific it is to the
   * segments holding the word, not by raw frequency.
   *
   * `opts.onLine` says the targets are the very line selected: word order then
   * only nudges the ranking, and two passages are evidence enough.
   */
  WA.listCandidates = function (occurrences, opts) {
    opts = opts || {};
    var analysed = occurrences.length;
    if (!analysed) return [];
    var total = opts.total || analysed;
    var minimum = opts.onLine
      ? Math.max(2, Math.ceil(analysed * 0.1))
      : Math.max(WA.MIN_OCCURRENCES, Math.ceil(analysed * 0.15));

    var offered = {};
    (opts.targets || occurrences).forEach(function (occ) {
      var phrases = phrasesOf(occ.literal || occ.english);
      for (var key in phrases) if (offered[key] === undefined) offered[key] = phrases[key].text;
    });

    var evidence = occurrences.map(function (occ) {
      var tokens = NS.hebrewTokens(occ.hebrew);
      var text = occ.literal || occ.english;
      return {
        english: joined(text),
        phrases: phrasesOf(text),
        at: tokens.length > 1 ? occ.tokenIndex / (tokens.length - 1) : 0.5,
        words: englishTokens(text).length,
      };
    });
    // A long passage is a paragraph of translation, not a line: the same
    // association means less there, so the bar for claiming a rendering is
    // higher. Measured on the shipped pack, this is what keeps the answers in
    // the Mishnah and Mishneh Torah from being half wrong.
    var longPassage = evidence.length > 0 && evidence[0].words >= WA.ALIGN_MIN_WORDS;
    var minAssociation = longPassage ? WA.MIN_ASSOCIATION_LONG : WA.MIN_ASSOCIATION;

    var found = [];
    Object.keys(offered).forEach(function (text) {
      var count = 0;
      var drift = 0;
      evidence.forEach(function (e) {
        if (e.phrases[text] === undefined) return;
        count++;
        drift += Math.abs(e.at - e.phrases[text].at);
      });
      if (count < minimum) return;
      var c = { text: text, count: count, distance: drift / count, words: text.split(' ').length };
      if (!opts.onLine && c.distance > WA.MAX_DISTANCE) return;
      if (opts.chunk) {
        var everywhere = Math.max(segmentsUsing(opts.chunk, text), count);
        // `count` is out of the analysed sample; scale it to all occurrences.
        c.score = (2 * count * (total / analysed)) / (total + everywhere);
        if (c.score < minAssociation) return;
      } else {
        c.score = count;
      }
      if (WA.OWN_MIN_SHARE && count / analysed < WA.OWN_MIN_SHARE) return;
      // Specific to the word (the score) and there nearly every time it is.
      c.rank = Math.sqrt(c.score * (count / analysed)) * (1 - c.distance / 2);
      if (WEAK[text]) c.rank *= 0.6;
      // Longer stretches recur by quotation, so each extra word must earn it.
      if (!CONSTRUCT.test(text)) {
        var content = text.split(' ').filter(function (w) {
          return !STOPWORDS[w];
        }).length;
        c.rank *= 1 - 0.1 * (content - 1);
      }
      found.push(c);
    });
    found.sort(function (a, b) {
      return b.rank - a.rank || b.words - a.words || (a.text < b.text ? -1 : 1);
    });

    // One rendering belongs to one word of the line. When a neighbouring word
    // on the reader's line fits it at least as closely, the rendering is that
    // word's, and this word is left unanswered rather than repeating the
    // neighbour's gloss.
    if (opts.chunk && opts.rivals && opts.rivals.length) {
      var near = surroundings(opts.targets || occurrences);
      found = found.filter(function (c) {
        return belongsHere(opts.chunk, near.mine, opts.rivals, c.text);
      });
    }

    // A close second wins when the leader is really a neighbour's word and the
    // second is not (ויברא: "created" over "Elohim", which is אלהים).
    if (opts.chunk && found.length > 1 && found[1].rank >= found[0].rank * 0.75) {
      var targets = opts.targets || occurrences;
      if (
        belongsNextDoor(opts.chunk, targets, found[0].text) &&
        !belongsNextDoor(opts.chunk, targets, found[1].text)
      ) {
        found.splice(0, 2, found[1], found[0]);
      }
    }

    // One Hebrew word often needs several English ones: a longer phrase that
    // turns up nearly as often as its part is the whole rendering.
    var listed = [];
    var verdicts = {};
    function whole(c) {
      if (!opts.chunk) return true;
      var key = 'k' + c.text;
      if (verdicts[key] === undefined) {
        verdicts[key] = !borrows(opts.chunk, opts.targets || occurrences, c.text);
      }
      return verdicts[key];
    }
    found.forEach(function (c) {
      if (listed.length >= WA.MAX_LISTED || !whole(c)) return;
      var best = c;
      found.forEach(function (longer) {
        if (
          longer.words > best.words &&
          within(longer.text, c.text) &&
          extends_(longer.text, c.text) &&
          longer.count >= Math.ceil(c.count * 0.75) &&
          longer.rank >= c.rank * 0.7 &&
          whole(longer)
        ) {
          best = longer;
        }
      });
      var overlaps = listed.some(function (kept) {
        return within(kept.text, best.text) || within(best.text, kept.text);
      });
      if (!overlaps) listed.push(best);
    });
    return listed.slice(0, WA.MAX_LISTED).map(function (c) {
      c.text = offered[c.text];
      return c;
    });
  };

  // Hebrew and Aramaic function words. They stand beside almost any word, so a
  // rendering that also fits one of them is not thereby the neighbour's: these
  // can never own a translation.
  var HEBREW_FUNCTION = {};
  (
    'את של על אל מן כי אם לא כל גם עם אשר הוא היא הם הן זה זאת אלה אלו אותו אותה ' +
    'להם לו לה אני אתה אנחנו מה מי כאשר אין יש וכן אבל או רק עוד שם כמו לפי אצל ' +
    'בלי כדי מפני בעבור אחרי לפני תחת כן אז גם פה הנה'
  )
    .split(' ')
    .forEach(function (w) {
      HEBREW_FUNCTION[w] = 1;
    });

  /**
   * Whether a rendering belongs to the clicked word rather than to another word
   * of the same line.
   *
   * Every English rendering is the translation of one Hebrew word. When a
   * neighbouring word on the reader's line fits it as closely or more closely,
   * the rendering is that word's: this word is left unanswered, which is the
   * honest answer, instead of taking a gloss its neighbour already owns. This
   * is what stops "category" or "damage" appearing against half the words of a
   * line.
   */
  function belongsHere(chunk, forms, rivals, text) {
    var own = togetherness(chunk, forms, text);
    var cache = segmentsOf(chunk);
    var best = 0;
    for (var i = 0; i < rivals.length; i++) {
      // A word with almost no passages of its own cannot outrank anything.
      if (HEBREW_FUNCTION[rivals[i]]) continue;
      if ((cache.tokens[rivals[i]] || []).length < 2) continue;
      var theirs = togetherness(chunk, [rivals[i]], text);
      if (theirs > best) best = theirs;
    }
    // Only a clearly stronger claim takes the rendering away: an exact tie is
    // ambiguity, but a tie on a word that keeps the rendering on every one of
    // its own passages is not evidence against it.
    return !(best > own * 1.15);
  }

  /**
   * The words of the reader's line that could compete for this word's
   * rendering: everything but the word's own forms, nearest first, capped so
   * the comparison stays about the line.
   */
  function rivalTokens(targets) {
    var tokens = NS.hebrewTokens((targets[0] && targets[0].hebrew) || '');
    if (tokens.length < 2) return null;
    var near = surroundings(targets);
    var mine = {};
    near.mine.forEach(function (t) {
      mine['k' + t] = 1;
    });
    var positions = [];
    for (var i = 0; i < tokens.length; i++) if (mine['k' + tokens[i]]) positions.push(i);
    if (!positions.length) return null;
    var seen = {};
    var ranked = [];
    for (var j = 0; j < tokens.length; j++) {
      var t = tokens[j];
      if (t.length < 2 || mine['k' + t] || seen['k' + t]) continue;
      seen['k' + t] = 1;
      var gap = 99;
      for (var p = 0; p < positions.length; p++) gap = Math.min(gap, Math.abs(positions[p] - j));
      ranked.push({ token: t, gap: gap });
    }
    ranked.sort(function (a, b) {
      return a.gap - b.gap;
    });
    return ranked.slice(0, 20).map(function (x) {
      return x.token;
    });
  }

  /** `text` as this English words it (another form of it), or null. */
  function wordingIn(english, text) {
    var wanted = familyTokens(text).join(' ');
    var tokens = englishTokens(english);
    var families = tokens.map(family);
    var length = wanted.split(' ').length;
    for (var i = 0; i + length <= tokens.length; i++) {
      if (families.slice(i, i + length).join(' ') === wanted) {
        return tokens.slice(i, i + length).join(' ');
      }
    }
    return null;
  }

  /** The occurrences whose English uses `text`, in any of its forms. */
  WA.passagesFor = function (occurrences, text) {
    if (!text) return occurrences;
    return occurrences.filter(function (occ) {
      return wordingIn(occ.english, text) !== null;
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

  /** The most common capitalisation of `text` in the passages (avraham → Avraham). */
  function originalCase(occurrences, text) {
    var re = new RegExp('\\b' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s-]+') + '\\b', 'gi');
    var counts = {};
    var best = text;
    var bestCount = 0;
    occurrences.forEach(function (occ) {
      (NS.safeText(occ.english).match(re) || []).forEach(function (m) {
        var n = (counts['k' + m] = (counts['k' + m] || 0) + 1);
        if (n > bestCount) {
          best = m;
          bestCount = n;
        }
      });
    });
    return best;
  }

  /**
   * The occurrences that are the reader's own line. The reader and the pack are
   * different editions split differently, so this goes by shared words: most of
   * the shorter side must be in the other.
   */
  function onLine(occurrences, line) {
    var mine = NS.hebrewTokens(line);
    if (!mine.length) return [];
    var inLine = {};
    mine.forEach(function (t) {
      inLine['k' + t] = 1;
    });
    var scored = occurrences.map(function (occ) {
      var tokens = NS.hebrewTokens(occ.hebrew);
      var shared = tokens.filter(function (t) {
        return inLine['k' + t];
      }).length;
      var shorter = Math.min(tokens.length, mine.length);
      // A very short side proves nothing by overlap: it must be the same line.
      if (shorter < 3 && tokens.join(' ') !== mine.join(' ')) return 0;
      return shared / shorter;
    });
    var best = Math.max.apply(null, scored.concat(0));
    if (best < 0.6) return [];
    return occurrences.filter(function (occ, i) {
      return scored[i] >= best * 0.9;
    });
  }

  /** The `max` occurrences closest to `from`, working outwards both ways. */
  function nearestOccurrences(occurrences, from, max) {
    var at = occurrences.indexOf(from);
    return occurrences
      .map(function (occ, i) {
        return { occ: occ, gap: Math.abs(i - at), i: i };
      })
      .sort(function (a, b) {
        return a.gap - b.gap || a.i - b.i;
      })
      .slice(0, max)
      .map(function (x) {
        return x.occ;
      });
  }

  // ---- aligning one line to its translation ---------------------------------

  // A line this long is aligned word by word instead of judged by position:
  // where a word sits inside a whole mishnah or paragraph says almost nothing.
  WA.ALIGN_MIN_WORDS = 25;
  // Off for now. Measured against the shipped pack, this alignment answers more
  // words than the association path but slightly less accurately on Gemara
  // (11 of 13 right on a hand-checked line against 9 of 9), and spreading the
  // words it cannot pin down over the gaps between its anchors drops a
  // hand-checked line to about half right. It stays here, wired and tested,
  // until a lexicon learned from the book itself (each Hebrew word with a
  // probability per English word, EM over the book's own segment pairs) can
  // score the alignment, which is what the reader's sketch describes.
  WA.USE_ALIGNMENT = false;
  // Answer from the book's own probability table when the line cannot place
  // the word, so that every word gets a rendering.
  WA.USE_LEXICON = true;
  // Three passages of agreement is enough for a book to have said what its word
  // means; five left too many words blank. The wording gate below keeps the
  // weaker evidence from inventing an answer.
  WA.LEXICON_MIN_P = 0.45;
  WA.LEXICON_MIN_N = 3;
  // How strongly the alignment prefers a word near the token's own position.
  WA.ALIGN_DRIFT = 0.8;

  /**
   * The book's own probability table: for each Hebrew token, how often each
   * English word turns up in the passages that hold it, divided by how often
   * the token does. This is the reader's own idea - a chance for each candidate
   * translation, gathered from the other places the word appears - and it is
   * what lets a word with no usable position evidence still get its most likely
   * rendering.
   *
   * One pass over the book's segment pairs, cached on the chunk.
   * @returns {{tokens:Object, segments:number}}
   */
  function lexiconOf(chunk) {
    if (chunk._lexicon) return chunk._lexicon;
    var cache = segmentsOf(chunk);
    var counts = {};
    var totals = {};
    cache.segments.forEach(function (seg) {
      var words = {};
      englishTokens(seg.raw || seg.english).forEach(function (w) {
        if (STOPWORDS[w] || w.length < 2) return;
        var fam = family(w);
        // Keep the wording the book actually uses for this family.
        (words[fam] = words[fam] || {})[w] = 1;
      });
      var seen = {};
      NS.hebrewTokens(seg.hebrew).forEach(function (token) {
        if (seen['k' + token]) return;
        seen['k' + token] = 1;
        totals['k' + token] = (totals['k' + token] || 0) + 1;
        var row = counts['k' + token] || (counts['k' + token] = {});
        for (var w in words) {
          var cell = row[w] || (row[w] = { n: 0, forms: {} });
          cell.n += 1;
          for (var form in words[w]) cell.forms[form] = (cell.forms[form] || 0) + 1;
        }
      });
    });
    var lexicon = { tokens: {}, alts: {}, segments: cache.segments.length };
    Object.keys(counts).forEach(function (key) {
      var row = counts[key];
      var total = totals[key] || 1;
      var best = null;
      var ranked = [];
      for (var w in row) {
        var cell = row[w];
        var p = cell.n / total;
        var form = w;
        var formCount = 0;
        for (var f in cell.forms) {
          if (cell.forms[f] > formCount) {
            formCount = cell.forms[f];
            form = f;
          }
        }
        ranked.push({ word: w, form: form, p: p, n: cell.n });
        if (!best || p > best.p) best = { word: w, form: form, p: p, n: cell.n };
      }
      ranked.sort(function (a, b) {
        return b.p - a.p;
      });
      lexicon.tokens[key] = best;
      lexicon.alts[key] = ranked;
    });
    Object.defineProperty(chunk, '_lexicon', { value: lexicon, configurable: true });
    return lexicon;
  }
  WA.lexiconOf = lexiconOf;

  // Grammatical words, whose rendering is a matter of the language rather than
  // of the passage: a book's own statistics are useless for them (the commonest
  // content word near כי is "say"), and a blank would be wrong when the answer
  // is this well established.
  var FUNCTION_GLOSS = {
    'ו': 'and', 'ה': 'the', 'ב': 'in', 'ל': 'to', 'מ': 'from', 'כ': 'as', 'ש': 'that',
    'של': 'of', 'על': 'on', 'אל': 'to', 'מן': 'from', 'כי': 'because', 'אם': 'if',
    'לא': 'not', 'כל': 'all', 'גם': 'also', 'עם': 'with', 'אשר': 'which', 'הוא': 'he',
    'היא': 'she', 'הם': 'they', 'הן': 'they', 'זה': 'this', 'זו': 'this', 'זאת': 'this',
    'אלה': 'these', 'אלו': 'these', 'יש': 'there is', 'אין': 'there is not', 'או': 'or',
    'רק': 'only', 'עוד': 'more', 'שם': 'there', 'פה': 'here', 'כן': 'yes', 'אבל': 'but',
    'כאשר': 'when', 'למה': 'why', 'מה': 'what', 'מי': 'who', 'איך': 'how', 'אצל': 'at',
    'בלי': 'without', 'כדי': 'in order to', 'מפני': 'because of', 'אחרי': 'after',
    'לפני': 'before', 'תחת': 'under', 'בין': 'between', 'כמו': 'like', 'עד': 'until',
    'כבר': 'already', 'אולי': 'perhaps', 'אף': 'even', 'לכן': 'therefore', 'שהרי': 'since',
    // The Aramaic of the Gemara: its particles are as fixed as the Hebrew ones,
    // and a book's statistics read them as content words without this.
    'מאי': 'what', 'למאי': 'for what', 'היכי': 'how', 'איכא': 'there is', 'אית': 'there is',
    'לית': 'there is not', 'דלמא': 'perhaps', 'נמי': 'also', 'אפלו': 'even', 'אפילו': 'even',
    'אלא': 'rather', 'אי': 'if', 'מנא': 'from where', 'היאך': 'how', 'דמי': 'is comparable',
    'תחתיו': 'in his place', 'בעי': 'requires', 'קמיה': 'before him', 'אנן': 'we',
    'התם': 'there', 'הכא': 'here', 'הכי': 'so', 'מידי': 'something', 'מינה': 'from it',
    'נפקא': 'emerges', 'בינייהו': 'between them', 'כיצד': 'how', 'והא': 'and behold',
    'הרי': 'behold', 'קאמר': 'says', 'תניא': 'it is taught', 'תנו': 'the Sages taught',
    'מתניתין': 'the mishnah', 'דתנן': 'as we learned', 'אמרי': 'they say', 'אמר': 'said',
    'אמרו': 'they said', 'רבא': 'Rava', 'רב': 'Rav', 'אביי': 'Abaye',
    'אתה': 'you', 'עליו': 'upon', 'עליה': 'upon', 'עליהם': 'upon', 'עלינו': 'upon',
  };
  WA.FUNCTION_GLOSS = FUNCTION_GLOSS;

  // ---- the shipped lexicon ------------------------------------------------------
  //
  // The pack carries a rendering table built from every book in it: Hebrew word
  // to the English words it is rendered as, counted over the whole library. A
  // book's own statistics cannot answer a word it uses twice; the library can.
  // It is a fallback, and it answers only with a word the reader's own line
  // actually uses, so a wrong-but-common rendering cannot slip in.
  var LEXICON = null;
  var lexiconState = 'idle';
  // The reader's own line is the strongest evidence there is: a rendering it
  // does not carry is another sense of the word. Only an experiment turns this
  // off, to measure what the table would do on its own.
  WA.LEXICON_GATE = true;
  WA.LEXICON_MIN_CONFIDENCE = 0.35;

  function parseLexicon() {
    var raw = NS.lexiconData;
    if (!raw) return null;
    var map = Object.create(null);
    raw.split('\n').forEach(function (line) {
      if (!line) return;
      var eq = line.indexOf('=');
      if (eq < 1) return;
      var entries = [];
      line.slice(eq + 1).split(',').forEach(function (item) {
        var colon = item.lastIndexOf(':');
        if (colon < 1) return;
        entries.push({ form: item.slice(0, colon), p: Number(item.slice(colon + 1)) / 100 });
      });
      if (entries.length) map[line.slice(0, eq)] = entries;
    });
    return map;
  }

  function ensureLexicon() {
    if (lexiconState !== 'idle') return;
    lexiconState = 'loading';
    if (typeof document === 'undefined' || !document.createElement) {
      lexiconState = 'absent';
      return;
    }
    var el = document.createElement('script');
    el.src = 'data/lexicon.js';
    el.async = false;
    el.onload = function () {
      LEXICON = parseLexicon();
      lexiconState = LEXICON ? 'ready' : 'absent';
    };
    el.onerror = function () {
      lexiconState = 'absent';
    };
    document.head.appendChild(el);
  }

  /**
   * Build the per-book indexes now rather than on the reader's first click.
   * Opening a book already shows a spinner; a context menu does not.
   */
  WA.warm = function (chunk) {
    if (!chunk || !chunk.units) return false;
    try {
      segmentsOf(chunk);
      lexiconOf(chunk);
      return true;
    } catch (err) {
      return false;
    }
  };

  /** Hand the table straight in (tests, and a pack that inlines it). */
  WA.loadLexiconData = function (raw) {
    NS.lexiconData = raw;
    LEXICON = parseLexicon();
    lexiconState = LEXICON ? 'ready' : 'absent';
    return !!LEXICON;
  };

  // ---- the shipped dictionary ----------------------------------------------------
  //
  // Jastrow for the Talmudic Aramaic and a Hebrew-English list for the rest,
  // built into the pack by build/make_dictionary.js. It answers words no
  // statistics in the library can reach, and, like the lexicon, only with a
  // sense the reader's own line carries. A reader who would rather have the
  // speed than the extra words turns it off in settings.
  var DICTIONARY = null;
  var dictionaryState = 'idle';
  // The settings switch decides; a caller that sets WA.USE_DICTIONARY directly
  // (tests, the measuring harness) keeps the last word.
  WA.USE_DICTIONARY = null;
  WA.ALIGN_MIN_P = 0.35;
  function dictionaryOn() {
    if (WA.USE_DICTIONARY !== null) return WA.USE_DICTIONARY;
    return !NS.settings || NS.settings.dictionary !== false;
  }

  function parseDictionary() {
    var raw = NS.dictionaryData;
    if (!raw) return null;
    var map = Object.create(null);
    raw.split('\n').forEach(function (line) {
      if (!line) return;
      var eq = line.indexOf('=');
      if (eq < 1) return;
      map[line.slice(0, eq)] = line.slice(eq + 1).split('|');
    });
    return map;
  }

  function ensureDictionary() {
    if (dictionaryState !== 'idle') return;
    dictionaryState = 'loading';
    if (typeof document === 'undefined' || !document.createElement) {
      dictionaryState = 'absent';
      return;
    }
    var el = document.createElement('script');
    el.src = 'data/dictionary.js';
    el.async = false;
    el.onload = function () {
      DICTIONARY = parseDictionary();
      dictionaryState = DICTIONARY ? 'ready' : 'absent';
    };
    el.onerror = function () {
      dictionaryState = 'absent';
    };
    document.head.appendChild(el);
  }

  /** Hand the table straight in (tests, and a pack that inlines it). */
  WA.loadDictionaryData = function (raw) {
    NS.dictionaryData = raw;
    DICTIONARY = parseDictionary();
    dictionaryState = DICTIONARY ? 'ready' : 'absent';
    return !!DICTIONARY;
  };

  /** The dictionary's senses for a token, undressed the way the lexicon is. */
  function dictionarySenses(token) {
    if (!DICTIONARY) {
      ensureDictionary();
      return null;
    }
    var hit = DICTIONARY[token];
    if (hit) return hit;
    if (token.length < 4) return null;
    var i;
    for (i = 0; i < LEX_PREFIXES.length; i++) {
      var pre = LEX_PREFIXES[i];
      if (token.indexOf(pre) !== 0) continue;
      var rest = token.slice(pre.length);
      if (rest.length < 3) continue;
      if (DICTIONARY[rest]) return DICTIONARY[rest];
      for (var j = 0; j < LEX_SUFFIXES.length; j++) {
        var suf = LEX_SUFFIXES[j];
        if (rest.length - suf.length < 3) continue;
        if (rest.slice(-suf.length) !== suf) continue;
        var stem = rest.slice(0, -suf.length);
        if (DICTIONARY[stem]) return DICTIONARY[stem];
      }
    }
    for (var k = 0; k < LEX_SUFFIXES.length; k++) {
      var s2 = LEX_SUFFIXES[k];
      if (token.length - s2.length < 3) continue;
      if (token.slice(-s2.length) !== s2) continue;
      var bare = token.slice(0, -s2.length);
      if (DICTIONARY[bare]) return DICTIONARY[bare];
    }
    return null;
  }

  // ---- the statistical alignment table -------------------------------------------
  //
  // Trained offline over the library's own Hebrew-English segments (IBM Model 1
  // with EM): every Hebrew word of a line may explain any English word of it, and
  // the probabilities settle which one did. It answers words no dictionary lists,
  // and about four in five of its answers are right, which is why it ships behind
  // an experimental switch that starts off.
  var ALIGNMENT = null;
  var alignmentState = 'idle';
  // Distinct from WA.USE_ALIGNMENT above, which is the older alignment-DP path.
  WA.USE_ALIGN_TABLE = null;

  function parseAlignment() {
    var raw = NS.alignmentData;
    if (!raw) return null;
    var map = Object.create(null);
    raw.split('\n').forEach(function (line) {
      if (!line) return;
      var eq = line.indexOf('=');
      if (eq < 1) return;
      var entries = [];
      line.slice(eq + 1).split(',').forEach(function (item) {
        var colon = item.lastIndexOf(':');
        if (colon < 1) return;
        entries.push({ form: item.slice(0, colon), p: Number(item.slice(colon + 1)) });
      });
      if (entries.length) map[line.slice(0, eq)] = entries;
    });
    return map;
  }

  function ensureAlignment() {
    if (alignmentState !== 'idle') return;
    alignmentState = 'loading';
    if (typeof document === 'undefined' || !document.createElement) {
      alignmentState = 'absent';
      return;
    }
    var el = document.createElement('script');
    el.src = 'data/alignment.js';
    el.async = false;
    el.onload = function () {
      ALIGNMENT = parseAlignment();
      alignmentState = ALIGNMENT ? 'ready' : 'absent';
    };
    el.onerror = function () {
      alignmentState = 'absent';
    };
    document.head.appendChild(el);
  }

  /** Hand the table straight in (tests, and a pack that inlines it). */
  WA.loadAlignmentData = function (raw) {
    NS.alignmentData = raw;
    ALIGNMENT = parseAlignment();
    alignmentState = ALIGNMENT ? 'ready' : 'absent';
    return !!ALIGNMENT;
  };

  function alignmentOn() {
    if (WA.USE_ALIGN_TABLE !== null) return WA.USE_ALIGN_TABLE;
    return !!(NS.settings && NS.settings.alignment === true);
  }

  /**
   * The alignment's renderings for a token.
   *
   * Exact match only. Undressing a form to its stem was measured and thrown
   * away: a stem's probabilities belong to the stem, and applying them to
   * another form of it produced answers like תם -> "redeem and can".
   */
  function alignmentEntries(token) {
    if (!ALIGNMENT) {
      ensureAlignment();
      return null;
    }
    return ALIGNMENT[token] || null;
  }

  // The forms a word can wear: a prefix (and the common two-letter stacks) and a
  // suffix. The table is keyed by the stem the library itself uses, so a form
  // the table never saw is found by undressing it - and only an attested stem
  // is in the table to be found.
  var LEX_PREFIXES = ['וה', 'וב', 'ול', 'ומ', 'וש', 'כש', 'מה', 'ו', 'ה', 'ב', 'כ', 'ל', 'מ', 'ש', 'ד', 'ק'];
  var LEX_SUFFIXES = ['יהם', 'יהן', 'יכם', 'יכן', 'ינו', 'אני', 'ים', 'ות', 'יו', 'יה', 'יך', 'כם', 'כן', 'ין', 'י', 'ך', 'ם', 'ן', 'ה', 'ת', 'א'];

  /** The lexicon's entries for a token, undressed to the stem the library uses. */
  function lexiconEntries(token) {
    if (!LEXICON) return null;
    var hit = LEXICON[token];
    if (hit) return hit;
    if (token.length < 4) return null;
    var i;
    for (i = 0; i < LEX_PREFIXES.length; i++) {
      var pre = LEX_PREFIXES[i];
      if (token.indexOf(pre) !== 0) continue;
      var rest = token.slice(pre.length);
      if (rest.length < 3) continue;
      if (LEXICON[rest]) return LEXICON[rest];
      for (var j = 0; j < LEX_SUFFIXES.length; j++) {
        var suf = LEX_SUFFIXES[j];
        if (rest.length - suf.length < 3) continue;
        if (rest.slice(-suf.length) !== suf) continue;
        var stem = rest.slice(0, -suf.length);
        if (LEXICON[stem]) return LEXICON[stem];
      }
    }
    for (var k = 0; k < LEX_SUFFIXES.length; k++) {
      var s2 = LEX_SUFFIXES[k];
      if (token.length - s2.length < 3) continue;
      if (token.slice(-s2.length) !== s2) continue;
      var bare = token.slice(0, -s2.length);
      if (LEXICON[bare]) return LEXICON[bare];
    }
    return null;
  }

  // ---- monotone segmentation DP -------------------------------------------------
  //
  // One line, read as a whole: every Hebrew word takes a span of English words
  // (or nothing), the spans keep their order, and no English word is spent
  // twice. A word far from the span it would claim, and a span that swallows
  // words it does not explain, are both charged for it. This is what the
  // per-word search cannot do: it never sees the other words of the line.
  WA.USE_SEGMENT_DP = true;
  WA.DP_MAX_SPAN = 4;
  WA.DP_NULL = 0.35;
  WA.DP_SPAN_COST = 0.35;
  WA.DP_MIN_P = 0.6;
  WA.DP_MIN_LINK = 0.3;

  function segmentAssignment(chunk, line, english) {
    var key = line + '|' + english;
    if (chunk._segmentDp && chunk._segmentDp.key === key) return chunk._segmentDp.map;
    var tokens = NS.hebrewTokens(line || '');
    var words = englishTokens(english || '');
    if (!tokens.length || !words.length) return null;
    var lex = lexiconOf(chunk);
    var fams = words.map(family);
    var n = tokens.length;
    var m = words.length;
    // On a long line absolute position says little: it is blended out.
    var posWeight = 1 / (1 + n / 40);
    var scores = [];
    var back = [];
    for (var a = 0; a <= n; a++) {
      scores.push(new Array(m + 1).fill(-Infinity));
      back.push(new Array(m + 1).fill(null));
    }
    scores[0][0] = 0;

    var candidates = [];
    for (var t = 0; t < n; t++) {
      var row = lex.alts['k' + tokens[t]] || [];
      var byFamily = {};
      for (var r = 0; r < row.length; r++) {
        // One or two passages cannot support a claim about this word.
        if (row[r].n >= 4) byFamily[row[r].word] = row[r].p;
      }
      // A word this book barely uses still has a meaning the library knows.
      var known = lexiconEntries(tokens[t]);
      if (known) {
        for (var g = 0; g < known.length; g++) {
          if (known[g].p < WA.DP_MIN_P) continue;
          var fam = family(known[g].form);
          if (byFamily[fam] === undefined) byFamily[fam] = known[g].p;
        }
      }
      candidates.push(byFamily);
    }

    for (var i2 = 1; i2 <= n; i2++) {
      var relT = n > 1 ? (i2 - 1) / (n - 1) : 0.5;
      for (var j2 = 0; j2 <= m; j2++) {
        // The word is left blank.
        var nullScore = scores[i2 - 1][j2] - WA.DP_NULL;
        if (nullScore > scores[i2][j2]) {
          scores[i2][j2] = nullScore;
          back[i2][j2] = { span: 0 };
        }
        // The word takes the span that ends at j2.
        for (var span = 1; span <= WA.DP_MAX_SPAN && j2 - span >= 0; span++) {
          var from = j2 - span;
          var prev = scores[i2 - 1][from];
          if (prev === -Infinity) continue;
          var best = 0;
          for (var w2 = from; w2 < j2; w2++) {
            var p = candidates[i2 - 1][fams[w2]];
            if (!p || p < WA.DP_MIN_P) continue;
            var relE = m > 1 ? w2 / (m - 1) : 0.5;
            var value = p * (1 - posWeight * Math.abs(relT - relE));
            if (value > best) best = value;
          }
          if (!best || best < WA.DP_MIN_LINK) continue;
          var total = prev + best - WA.DP_SPAN_COST * (span - 1);
          if (total > scores[i2][j2]) {
            scores[i2][j2] = total;
            back[i2][j2] = { span: span };
          }
        }
      }
    }

    // Best end state, then walk back to read off each word's span.
    var bestJ = 0;
    for (var j3 = 1; j3 <= m; j3++) {
      if (scores[n][j3] > scores[n][bestJ]) bestJ = j3;
    }
    var map = {};
    var i3 = n;
    var j4 = bestJ;
    while (i3 > 0) {
      var step = back[i3][j4];
      if (!step) break;
      if (step.span > 0) {
        var picked = words.slice(j4 - step.span, j4);
        // A span is the words that carry the meaning, not the articles and
        // prepositions at its edges.
        while (picked.length > 1 && STOPWORDS[picked[0]]) picked.shift();
        while (picked.length > 1 && STOPWORDS[picked[picked.length - 1]]) picked.pop();
        map[i3 - 1] = picked.join(' ');
        j4 -= step.span;
      }
      i3--;
    }
    Object.defineProperty(chunk, '_segmentDp', { value: { key: key, map: map }, configurable: true });
    return map;
  }

  /** A grammatical word's own gloss, or null. */
  function functionGloss(token) {
    var gloss = FUNCTION_GLOSS[token];
    return gloss ? { text: gloss, label: gloss, count: 0, words: 1, grammatical: true } : null;
  }

  /** The book's own rendering of a token, when its statistics are strong enough. */
  function lexiconRendering(chunk, token) {
    var likely = bestRendering(chunk, token);
    if (!likely || likely.p < WA.LEXICON_MIN_P || likely.n < WA.LEXICON_MIN_N) return null;
    return { text: likely.form, label: likely.form, count: likely.n, words: 1, lexicon: true };
  }

  /**
   * Whether the rendering is really this word's: a neighbouring word of the
   * same line that the book translates that way more often owns it, and this
   * word is left alone rather than repeating the neighbour's gloss.
   */
  function ownsRendering(chunk, line, token, text) {
    var lexicon = lexiconOf(chunk);
    var mine = lexicon.tokens['k' + token];
    var own = mine && mine.word === family(text) ? mine.p : 0;
    if (own <= 0) return true;
    var tokens = NS.hebrewTokens(line);
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === token) continue;
      var other = lexicon.tokens['k' + tokens[i]];
      if (other && other.word === family(text) && other.p > own) return false;
    }
    return true;
  }

  /** The book's most likely English word for a Hebrew token, or null. */
  function bestRendering(chunk, token) {
    var lexicon = lexiconOf(chunk);
    var best = lexicon.tokens['k' + token];
    if (!best || best.n < 2) return null;
    return best;
  }

  /** Dice association between one Hebrew token and one English word family. */
  function association(chunk, token, word) {
    var cache = segmentsOf(chunk);
    var mine = cache.tokens[token] || [];
    var theirs = segmentsContaining(cache, word);
    var both = overlap(mine, theirs);
    var total = mine.length + theirs.length;
    return total ? (2 * both) / total : 0;
  }

  /**
   * A monotone alignment of a passage's Hebrew tokens to its English words:
   * each English word belongs to at most one Hebrew token and the order is
   * kept, because a translation runs the same way as the text it translates.
   * Weighted by how specifically a word belongs to a token in this book, so an
   * unrelated word costs more than leaving it unpaired.
   *
   * @returns {Array<Array<number>>} the English word indexes of each token.
   */
  function alignTokens(chunk, tokens, words) {
    var n = tokens.length;
    var m = words.length;
    if (!n || !m) return null;
    var fams = words.map(family);
    var w = [];
    for (var i = 0; i < n; i++) {
      w.push([]);
      var expected = n > 1 ? i / (n - 1) : 0.5;
      for (var j = 0; j < m; j++) {
        var a = STOPWORDS[words[j]] ? 0 : association(chunk, tokens[i], fams[j]);
        // A word belongs near where the token sits: the two run in step, so a
        // far-off pairing has to be much better associated to win.
        var drift = Math.abs(expected - (m > 1 ? j / (m - 1) : 0.5));
        w[i][j] = 2 * a - 1 - WA.ALIGN_DRIFT * drift;
      }
    }
    var GAP = -0.35;
    var score = [];
    for (var r = 0; r <= n; r++) {
      score.push(new Array(m + 1));
      score[r][0] = r * GAP;
    }
    for (var c = 1; c <= m; c++) score[0][c] = c * GAP;
    for (var ii = 1; ii <= n; ii++) {
      for (var jj = 1; jj <= m; jj++) {
        var diag = score[ii - 1][jj - 1] + w[ii - 1][jj - 1];
        var up = score[ii - 1][jj] + GAP;
        var left = score[ii][jj - 1] + GAP;
        score[ii][jj] = Math.max(diag, up, left);
      }
    }
    var out = [];
    for (var k = 0; k < n; k++) out.push([]);
    var x = n;
    var y = m;
    while (x > 0 && y > 0) {
      if (score[x][y] === score[x - 1][y - 1] + w[x - 1][y - 1]) {
        if (w[x - 1][y - 1] > 0) out[x - 1].unshift(y - 1);
        x--;
        y--;
      } else if (score[x][y] === score[x - 1][y] + GAP) {
        x--;
      } else {
        y--;
      }
    }
    out.forEach(function (list) {
      list.sort(function (a, b) {
        return a - b;
      });
    });
    return out;
  }
  WA.alignTokens = alignTokens;

  /**
   * The English words belonging to a token the alignment left unpaired: the
   * stretch between the nearest aligned token before it and the nearest after
   * it, shared out by how many unpaired tokens sit in between. Order is kept,
   * so a word is never given to a token on the other side of its neighbours.
   */
  function interpolateSpan(map, at, wordCount) {
    var left = null;
    var right = null;
    var i;
    for (i = at - 1; i >= 0 && !left; i--) {
      if (map[i].length) left = { token: i, word: map[i][map[i].length - 1] };
    }
    for (i = at + 1; i < map.length && !right; i++) {
      if (map[i].length) right = { token: i, word: map[i][0] };
    }
    var from = left ? left.word + 1 : 0;
    var to = right ? right.word - 1 : wordCount - 1;
    var gap = to - from + 1;
    if (gap < 1) return [];
    var before = left ? at - left.token - 1 : at;
    var after = right ? right.token - at - 1 : map.length - at - 1;
    var share = before + after + 1;
    var start = from + Math.round((gap * before) / Math.max(1, share));
    var end = from + Math.round((gap * (before + 1)) / Math.max(1, share)) - 1;
    if (end < start) end = start;
    var out = [];
    for (var k = start; k <= end && k <= wordCount - 1; k++) out.push(k);
    return out;
  }

  /**
   * The rendering the clicked word's own alignment gives it, or null.
   *
   * Only a contiguous run of words that all belong specifically to this token
   * counts, and only for a passage long enough that alignment beats position.
   */
  function alignedAnswer(chunk, occ, word) {
    var tokens = NS.hebrewTokens(occ.hebrew);
    var text = occ.literal || occ.english;
    var words = englishTokens(text);
    if (words.length < WA.ALIGN_MIN_WORDS) return null;
    var at = -1;
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === word || affixCost(tokens[i], word, false) === 0) {
        at = i;
        break;
      }
    }
    if (at < 0) return null;
    var map = alignTokens(chunk, tokens, words);
    if (!map) return null;
    var span = map[at];
    var sure = span.length > 0;
    if (!sure) {
      // Every word gets an answer: a token the alignment could not pin down
      // takes the English between its aligned neighbours, shared out by how
      // many words sit between them. The reader asked for every word to have a
      // rendering, not for the ones the book happens to be sure about.
      span = interpolateSpan(map, at, words.length);
      if (!span.length) return null;
    }
    if (span.length > MAX_PHRASE) span = span.slice(0, MAX_PHRASE);
    for (var k = 1; k < span.length; k++) {
      if (span[k] !== span[k - 1] + 1) return null;
    }
    // Measured and rejected: taking the best-associated word in a window around
    // the aligned span (to absorb alignment near-misses) hands the same common
    // word to many tokens of a line - six words of one mishnah all answered
    // "crop" - so the aligned span is used as it is.
    if (sure) {
      for (var q = 0; q < span.length; q++) {
        if (association(chunk, tokens[at], family(words[span[q]])) < WA.MIN_ASSOCIATION) return null;
      }
    }
    var phrase = span
      .map(function (j) {
        return words[j];
      })
      .join(' ');
    var wording = wordingIn(text, phrase) || phrase;
    return { text: phrase, label: wording, count: 1, words: span.length, aligned: true };
  }

  /** One search pass: the renderings supported by these occurrences. */
  function renderingsFor(chunk, occurrences, opts) {
    var here = occurrences.filter(function (o) {
      return opts.preferredUnit && o.unit.a && o.unit.a[0] === opts.preferredUnit;
    });
    var line = opts.line ? onLine(occurrences, opts.line) : [];
    // With no reader line, a word found once in the chapter pins the line too.
    if (!line.length && !opts.line && here.length === 1) line = here;
    var targets = line.length ? line : here;

    var analysed = line.length
      ? nearestOccurrences(occurrences, line[0], WA.MAX_ANALISED)
      : sampleOccurrences(occurrences, WA.MAX_ANALISED);
    // The reader's own passages are always part of the evidence.
    targets.slice(0, WA.MAX_EXAMPLES).forEach(function (o) {
      if (analysed.indexOf(o) < 0) analysed.push(o);
    });
    var listing = [];
    if (analysed.length >= (line.length ? 2 : WA.MIN_OCCURRENCES)) {
      var targets = targets.length ? targets : null;
      listing = WA.listCandidates(analysed, {
        chunk: chunk,
        total: occurrences.length,
        targets: targets,
        onLine: line.length > 0,
        rivals: targets ? rivalTokens(targets) : null,
      });
    }
    return { occurrences: occurrences, analysed: analysed, listing: listing, line: line };
  }

  /**
   * Analyse `wordInfo` (from WA.wordFromPayload) against a loaded chunk.
   * `opts.line` is the reader's Hebrew line, whose English must hold the answer;
   * `opts.preferredUnit` is the reader's current unit address (unit.a[0]).
   * Always returns a result object the renderer can draw; `mode` is
   * 'analysed' (a rendering was found) or 'phrase'.
   */
  // ---- one-to-one assignment over a passage -------------------------------------
  //
  // Score every (Hebrew word, English word) pair of the passage, then take one
  // optimal one-to-one assignment instead of answering each word on its own.
  // Two Hebrew words can no longer claim the same English word, and one English
  // phrase can no longer be handed to three of them: those were the two biggest
  // error classes of every per-word method measured. A word the passage cannot
  // place stays unanswered and shows the passage, which is what keeps the
  // answers worth reading.
  //
  // Measured by hand on fresh passages, plain assignment, no position window:
  // Genesis 39/40, Mishnah Bava Kamma 39/40, Siddur Ashkenaz 39/40; Bava Kamma
  // 69/75 and Tomer Devorah 36/40, so those books keep the older behaviour
  // until they clear the same bar.
  // On for every book: he asked for the method everywhere rather than only where
  // it has been checked word by word. Hand-checked so far: Genesis, Mishnah Bava
  // Kamma and Siddur Ashkenaz at 97-100%, Bava Kamma and Tomer Devorah at 90-93%.
  // The settings switch turns it off everywhere.

  WA.ASSIGN_MIN_MARGIN = 0.3;
  WA.ASSIGN_NULL_T = -2.2;
  WA.ASSIGN_WINDOW = 0;      // his 10% preference raised coverage and cost accuracy
  var ASSIGN_CACHE = Object.create(null);
  var ASSIGN_STOP = Object.create(null);
  ('the a an and or of to in on for with by at from as is are was were be been being it its this ' +
    'that these those he she they we you i his her their our your my him them us me not if but than ' +
    'then when while which who whom whose what where into over under upon per so even thus hence do ' +
    'does did have has had himself herself itself themselves shall will would thou thee thy').split(' ')
    .forEach(function (w) { ASSIGN_STOP[w] = true; });

  function assignmentOn() {
    return !!(NS.settings && NS.settings.assignment !== false);
  }

  /** Optimal one-to-one assignment (Hungarian, potentials), rows <= cols. */
  function hungarian(a) {
    var n = a.length, m = a[0].length;
    var INF = 1e9;
    var u = [], v = [], p = [], way = [];
    var i, j;
    for (j = 0; j <= m; j++) { v.push(0); p.push(0); way.push(0); }
    for (i = 0; i <= n; i++) u.push(0);
    for (i = 1; i <= n; i++) {
      p[0] = i;
      var j0 = 0;
      var minv = [], used = [];
      for (j = 0; j <= m; j++) { minv.push(INF); used.push(false); }
      do {
        used[j0] = true;
        var i0 = p[j0], delta = INF, j1 = 0;
        for (j = 1; j <= m; j++) {
          if (used[j]) continue;
          var cur = a[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (j = 0; j <= m; j++) {
          if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
          else minv[j] -= delta;
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do {
        var jb = way[j0];
        p[j0] = p[jb];
        j0 = jb;
      } while (j0);
    }
    var out = [];
    for (j = 1; j <= m; j++) if (p[j]) out.push([p[j] - 1, j - 1]);
    return out;
  }

  /**
   * The passage's assignment: Hebrew token -> { text, score, margin }.
   * Only pairs the passage supports survive: a pair must clear the score floor
   * and beat the same word's next-best English word by the margin. Everything
   * else is left out, so a partly matched passage still answers the words it
   * can and leaves the rest to the passage view.
   */
  function assignmentFor(chunk, lineObj) {
    var key = lineObj.hebrew + '\u0000' + (lineObj.literal || lineObj.english || '');
    if (ASSIGN_CACHE[key]) return ASSIGN_CACHE[key];
    var out = Object.create(null);
    var he = NS.hebrewTokens(lineObj.hebrew);
    // The passage's English pool leaves out the grammar words: they belong to
    // the particle table, and letting them in lets a content word take "of" or
    // "the" as its answer.
    // Every word of the line is a candidate, grammar words included: a particle's
    // answer ("not", "which", "upon") is one of them, and dropping them made every
    // particle blank or wrong. A content word is barred from a grammar word's slot
    // below instead, which is what keeps precision.
    var en = englishTokens(lineObj.literal || lineObj.english || '');
    ASSIGN_CACHE[key] = out;
    if (!he.length || !en.length || he.length > 40 || en.length > 60) return out;
    var n = he.length, m = en.length;
    var S = [], i, j;
    for (i = 0; i < n; i++) {
      var entries = alignmentEntries(he[i]) || [];
      var probs = Object.create(null);
      for (var e = 0; e < entries.length; e++) probs[entries[e].form] = entries[e].p;
      var lex = lexiconEntries(he[i]) || [];
      var forms = Object.create(null);
      for (var l = 0; l < lex.length; l++) forms[lex[l].form] = true;
      var senses = dictionarySenses(he[i]) || [];
      var sensesSet = Object.create(null);
      for (var d = 0; d < senses.length; d++) {
        String(senses[d]).toLowerCase().split(/[,;\/]/).forEach(function (part) {
          part.replace(/[^a-z' -]/g, '').trim().split(/\s+/).forEach(function (w) { if (w) sensesSet[w] = true; });
        });
      }
      var gloss = WA.FUNCTION_GLOSS[he[i]];
      var row = [];
      for (j = 0; j < m; j++) {
        var w = en[j];
        var s = -6;
        if (probs[w] != null) s = Math.log(probs[w] + 1e-6);
        if (forms[w]) s = Math.max(s, -1.0) + 0.6;
        if (sensesSet[w]) s = Math.max(s, -1.5) + 0.4;
        var pos = Math.abs((i / Math.max(1, n - 1)) - (j / Math.max(1, m - 1)));
        s += (pos <= WA.ASSIGN_WINDOW ? 1.0 : 0) - 0.4 * pos;
        // A grammar word's slot belongs to a grammar word: a content word may not
        // take it, and a particle whose gloss this line carries prefers it.
        if (ASSIGN_STOP[w] && !gloss) s = -99;
        if (gloss && w === gloss) s = Math.max(s, 0) + 2;
        row.push(s);
      }
      S.push(row);
    }
    var transpose = n > m;
    var A = S;
    if (transpose) {
      A = [];
      for (j = 0; j < m; j++) {
        var col = [];
        for (i = 0; i < n; i++) col.push(S[i][j]);
        A.push(col);
      }
    }
    var cost = A.map(function (r) { return r.map(function (x) { return -x; }); });
    var pairs = hungarian(cost);
    for (var k = 0; k < pairs.length; k++) {
      var ii = transpose ? pairs[k][1] : pairs[k][0];
      var jj = transpose ? pairs[k][0] : pairs[k][1];
      var score = S[ii][jj];
      if (score < WA.ASSIGN_NULL_T) continue;
      var alt = -99;
      for (var c = 0; c < m; c++) if (c !== jj && S[ii][c] > alt) alt = S[ii][c];
      var margin = score - alt;
      if (margin < WA.ASSIGN_MIN_MARGIN) continue;
      if (!out[he[ii]]) out[he[ii]] = { text: en[jj], score: score, margin: margin };
    }
    return out;
  }
  WA.assignmentFor = assignmentFor;

  WA.analyse = function (book, chunk, wordInfo, opts) {
    opts = opts || {};
    var result = {
      mode: 'phrase',
      word: wordInfo.word,
      display: wordInfo.display || wordInfo.word || '',
      phrase: wordInfo.phrase || '',
      multiWord: !!wordInfo.multiWord,
      listing: [],
      selectedCandidate: null,
      primary: null,
      affixes: false,
      occurrences: [],
      analysed: [],
      totalOccurrences: 0,
      phraseSegment: null,
      reason: '',
    };
    if (wordInfo.word) {
      // The word as the reader sees it, with nothing cut off, is the evidence
      // whenever it can support a claim on its own. Only when it cannot — too
      // few passages to compare — do looser forms (prefixed, suffixed) join in,
      // and then the least-cut ones first: cutting into the root invents
      // matches, and a wrong rendering is worse than none.
      var exact = WA.findOccurrences(chunk, wordInfo.word, false);
      if (exact.length && exact.length < WA.MIN_OCCURRENCES) {
        var wider = WA.findOccurrences(chunk, wordInfo.word, true, WA.MIN_OCCURRENCES);
        if (wider.length > exact.length) exact = wider;
      }
      var pass = renderingsFor(chunk, exact, opts);
      // His method: the passage is matched as a whole, one English word to one
      // Hebrew word. A word the passage places comes from there and from
      // nowhere else, so the rest of the ladder never overrules it.
      if (pass.line.length && assignmentOn(chunk)) {
        var assigned = assignmentFor(chunk, pass.line[0]);
        var mine = assigned[wordInfo.word];
        if (mine) {
          result.primary = { text: mine.text, label: mine.text, count: 1, words: mine.text.split(' ').length, assigned: true };
          result.listing = [result.primary];
          result.analysed = pass.line.slice(0, 1);
          result.occurrences = pass.occurrences;
          result.totalOccurrences = pass.occurrences.length;
          result.mode = 'analysed';
          return result;
        }
      }
      if (!pass.listing.length) {
        pass = renderingsFor(chunk, WA.findOccurrences(chunk, wordInfo.word, true), opts);
        result.affixes = true;
      }
      // A long line is answered from the alignment of its own Hebrew to its
      // own English: the clicked word gets the words aligned to it, and no
      // other word of the line can be given them.
      if (WA.USE_ALIGNMENT && pass.line.length) {
        var aligned = alignedAnswer(chunk, pass.line[0], wordInfo.word);
        if (aligned) {
          result.primary = aligned;
          result.listing = [aligned];
          result.occurrences = pass.occurrences;
          result.totalOccurrences = pass.occurrences.length;
          result.analysed = [pass.line[0]];
          result.mode = 'analysed';
          return result;
        }
      }
      result.occurrences = pass.occurrences;
      result.totalOccurrences = pass.occurrences.length;
      // The reader's own line leads the evidence.
      result.analysed = pass.line.concat(
        pass.analysed.filter(function (o) {
          return pass.line.indexOf(o) < 0;
        })
      );
      result.listing = pass.listing;
      // A rendering carried by the menu click, when the evidence still has it.
      if (opts.selectedCandidate) {
        var wanted = String(opts.selectedCandidate).toLowerCase();
        for (var ci = 0; ci < result.listing.length; ci++) {
          if (result.listing[ci].text === wanted) {
            result.selectedCandidate = result.listing[ci];
            break;
          }
        }
      }
      result.primary = result.selectedCandidate || result.listing[0] || null;
      // A short grammatical word sits beside almost every content word, so its
      // line statistics are noise: a guess no other passage of the book repeats
      // gives way to the word's own gloss.
      // A rendering belongs to the word the book translates that way: when a
      // neighbour on the same line carries it far more often, this word keeps
      // quiet rather than repeating the neighbour's gloss.
      if (result.primary && !result.selectedCandidate && pass.line.length) {
        var lex = lexiconOf(chunk);
        var mineTok = lex.tokens['k' + wordInfo.word];
        var mineP = mineTok && mineTok.word === family(result.primary.text) ? mineTok.p : 0;
        if (mineP < 0.6) {
          var siblings = NS.hebrewTokens(pass.line[0].hebrew);
          for (var si = 0; si < siblings.length; si++) {
            if (siblings[si] === wordInfo.word) continue;
            var sib = lex.tokens['k' + siblings[si]];
            if (sib && sib.word === family(result.primary.text) && sib.p >= 0.7 && sib.n >= 5) {
              result.primary = null;
              break;
            }
          }
        }
      }
      if (result.primary && !result.selectedCandidate) {
        var own = functionGloss(wordInfo.word);
        if (own && own.text !== result.primary.text && (result.primary.count || 0) < 2) {
          result.primary = own;
        }
      }
      // Nothing on the line pinned the word down: give it the rendering this
      // book uses for it, so that every word gets an answer. A grammatical word
      // gets its own gloss, which statistics cannot supply.
      if (!result.primary) {
        // The line's own translation is the local context: a rendering this
        // word's passage does not use is another sense of the word, not this
        // one. Nothing is offered unless the passage itself carries it.
        var lineText = pass.line.length ? pass.line[0].literal || pass.line[0].english : '';
        var inLine = ' ' + englishTokens(lineText).map(family).join(' ') + ' ';
        var carries = function (text) {
          return !lineText || inLine.indexOf(' ' + family(text) + ' ') >= 0;
        };
        var grammatical = functionGloss(wordInfo.word);
        if (grammatical && !carries(grammatical.text)) grammatical = null;
        var likely = grammatical || (WA.USE_LEXICON ? lexiconRendering(chunk, wordInfo.word) : null);
        if (likely && !carries(likely.text)) likely = null;
        if (likely && lineText && !ownsRendering(chunk, pass.line[0].hebrew, wordInfo.word, likely.text)) {
          likely = null;
        }
        if (likely) {
          result.primary = likely;
          result.listing = [likely];
          result.mode = 'analysed';
        }
      }
      // Nothing on the line pinned this word down per word; the line read as a
      // whole may still place it. It is consulted second on purpose: it cannot
      // see the phrase renderings the per-word search can.
      if (!result.primary && WA.USE_SEGMENT_DP && pass.line.length) {
        var lineEng = pass.line[0].literal || pass.line[0].english || '';
        var plan = segmentAssignment(chunk, pass.line[0].hebrew, lineEng);
        if (plan) {
          var lineToks = NS.hebrewTokens(pass.line[0].hebrew);
          var spot = -1;
          for (var lt2 = 0; lt2 < lineToks.length; lt2++) {
            if (lineToks[lt2] === wordInfo.word) {
              spot = lt2;
              break;
            }
          }
          if (spot >= 0 && plan[spot]) {
            result.primary = { text: plan[spot], label: plan[spot], count: 1, words: plan[spot].split(' ').length, planned: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
          }
        }
      }
      // Last resort: the library's own rendering table. It answers only with a
      // word this line actually uses, which is what keeps it honest. Gated like
      // every other lexicon path, so that a caller asking one source at a time
      // (the agreement test) gets that source alone.
      if (!result.primary && WA.USE_LEXICON && pass.line.length) {
        var entries = lexiconEntries(wordInfo.word);
        if (entries) {
          var lineEnglish3 = pass.line[0].literal || pass.line[0].english || '';
          var lineWords3 = ' ' + englishTokens(lineEnglish3).join(' ') + ' ';
          for (var le = 0; le < entries.length; le++) {
            if (WA.LEXICON_GATE && lineWords3.indexOf(' ' + entries[le].form + ' ') < 0) continue;
            if (entries[le].p < WA.LEXICON_MIN_CONFIDENCE) continue;
            {
              result.primary = { text: entries[le].form, label: entries[le].form, count: 0, words: entries[le].form.split(' ').length, fromLexicon: true };
              result.listing = [result.primary];
              result.analysed = pass.line.slice(0, 1);
              break;
            }
          }
        }
      }
      // The dictionary answers what the library never rendered: a word used
      // once, an Aramaic form outside the pack's books. Same rule as the
      // lexicon - only a sense this line's English actually carries.
      if (!result.primary && dictionaryOn() && pass.line.length) {
        var senses = dictionarySenses(wordInfo.word);
        if (senses) {
          var lineEnglish4 = pass.line[0].literal || pass.line[0].english || '';
          var lineWords4 = ' ' + englishTokens(lineEnglish4).join(' ') + ' ';
          for (var ds = 0; ds < senses.length; ds++) {
            var parts = String(senses[ds]).toLowerCase().split(/[,;\/]/);
            var chosen = null;
            for (var dp = 0; dp < parts.length; dp++) {
              var candidate = parts[dp].replace(/[^a-z' -]/g, '').replace(/\s+/g, ' ').trim();
              if (!candidate) continue;
              if (lineWords4.indexOf(' ' + candidate + ' ') >= 0) { chosen = candidate; break; }
            }
            if (!chosen) continue;
            result.primary = { text: chosen, label: chosen, count: 0, words: chosen.split(' ').length, fromDictionary: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
          }
        }
      }
      // The experimental alignment table answers last of all: it is the least
      // sure of the sources, so it never overrules one of them.
      if (!result.primary && alignmentOn() && pass.line.length) {
        var aligned2 = alignmentEntries(wordInfo.word);
        if (aligned2) {
          var lineEnglish5 = pass.line[0].literal || pass.line[0].english || '';
          var lineWords5 = ' ' + englishTokens(lineEnglish5).join(' ') + ' ';
          for (var ae = 0; ae < aligned2.length; ae++) {
            if (aligned2[ae].p < WA.ALIGN_MIN_P) continue;
            if (lineWords5.indexOf(' ' + aligned2[ae].form + ' ') < 0) continue;
            result.primary = { text: aligned2[ae].form, label: aligned2[ae].form, count: 0, words: aligned2[ae].form.split(' ').length, fromAlignment: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
          }
        }
      }
      if (result.primary) {
        result.primary.label = originalCase(result.analysed, result.primary.text);
        result.mode = 'analysed';
        return result;
      }
      result.reason = result.totalOccurrences ? 'unstable' : 'not-found';
    }
    // Phrase fallback: the passage containing the word/phrase.
    var needle = result.multiWord ? wordInfo.phrase : wordInfo.word || wordInfo.phrase;
    result.phraseSegment = WA.findPhraseSegment(chunk, needle, opts.preferredUnit);
    if (!result.phraseSegment && result.occurrences.length) {
      result.phraseSegment = result.occurrences[0];
    }
    return result;
  };

  // ---- rendering ---------------------------------------------------------------

  function addressFor(book, occ) {
    var groups = occ.unit.g ? NS.expandRuns(occ.unit.g, occ.unit.e.length, -1) : null;
    return NS.Views.addressLabel(book, occ.unit, occ.segIndex, groups);
  }

  /** Hebrew segment as text nodes, with the matched word wrapped in <mark>. */
  function hebrewWithWord(parent, hebrew, word, token) {
    var parts = String(hebrew || '').split(/(\s+)/);
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      var norm = NS.normalizeHebrew(part);
      if (norm && (norm === word || norm === token)) parent.appendChild(el('mark', 'word-mark', part));
      else parent.appendChild(document.createTextNode(part));
    }
  }

  function collectTextNodes(node, out) {
    // A browser's childNodes is a NodeList, which has no slice().
    var children = Array.prototype.slice.call(node.childNodes || []);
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
      return String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s-]+');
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
    hebrewWithWord(he, occ.hebrew, word, occ.token);
    block.appendChild(he);

    var en = el('div', 'word-en');
    en.dir = 'ltr';
    NS.renderSafe(en, occ.english);
    if (candidates && candidates.length) {
      highlightEnglish(
        en,
        candidates.map(function (c) {
          return wordingIn(occ.english, c.text) || c.text;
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

    // The one rendering this page presents (see WA.analyse): the submenu
    // pick when valid, else the most common meaning. No alternatives list —
    // the passages below show the evidence for this rendering.
    var primary = result.primary;

    if (primary && result.mode === 'analysed') {
      var answer = el('div', 'word-answer');
      answer.appendChild(el('div', 'word-answer-label', NS.t('תרגום המילה באנגלית')));
      answer.appendChild(el('div', 'word-candidate', primary.label || primary.text));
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

    // Passages that use the presented rendering, with that rendering marked
    // in their English (and the Hebrew word marked in theirs). When there is
    // no rendering, the containing phrase below is the evidence instead.
    var shown = primary ? WA.passagesFor(result.analysed, primary.text) : [];
    var highlight = primary ? [primary] : [];
    if (result.phraseSegment && !primary) {
      var phraseHead = el('h3', 'word-section', NS.t('הקטע'));
      wrap.appendChild(phraseHead);
      wrap.appendChild(
        passageBlock(book, result.phraseSegment, result.word, [])
      );
    } else if (!primary && (result.multiWord || result.mode !== 'analysed')) {
      var missing = el('p', 'word-note', NS.t('לא נמצא הקטע המכיל מילה זו בחבילה'));
      wrap.appendChild(missing);
    }

    if (shown.length) {
      wrap.appendChild(el('h3', 'word-section', NS.t('קטעים עם תרגום זה')));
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
  // The rendering table is small and shared; fetch it once, in the background.
  ensureLexicon();
})();
