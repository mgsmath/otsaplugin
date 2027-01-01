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

  // The reader's one switch: "more accurate" (the default) or "more answers".
  // Precision keeps every gate that blanks a word the passage cannot place;
  // answers turns those gates off. Both modes carry the closed synonym list
  // and the elimination pass, which were measured as safe either way.
  WA.PRECISION = true;
  WA.FUNCTION_MISMATCH = true;
  WA.DEFINITE_VERB_GATE = true;
  WA.SYNONYMS = true;
  WA.ISLAND = true;
  WA.CLITIC_BACKOFF = true;
  WA.CLITIC_MIN_P = 0.5;
  WA.ELIMINATION = true;
  WA.ELIM_MIN_P = 0.5;
  WA.ELIM_USE_DICT = false;
  WA.ELIM_MIN_SCORE = 0.62;

  /** Whether the precision gates are on: the default, unless the reader asked
   *  for more answers in the settings. */
  function precisionOn() {
    if (WA.PRECISION === false) return false;
    return !(NS.settings && NS.settings.answers === true);
  }
  WA.precisionOn = precisionOn;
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
  // Irregular English forms, so the line's own wording can be matched by the
  // word it belongs to: the gate compares families, and suffix stripping alone
  // leaves "went" in a family of its own, far from "go". Inflection only.
  var IRREGULAR = {
    went: 'go', gone: 'go', goes: 'go', did: 'do', done: 'do', does: 'do',
    said: 'say', says: 'say', made: 'make', took: 'take', taken: 'take', came: 'come',
    saw: 'see', seen: 'see', gave: 'give', given: 'give', knew: 'know', known: 'know',
    thought: 'think', brought: 'bring', bought: 'buy', found: 'find', told: 'tell', became: 'become',
    left: 'leave', felt: 'feel', kept: 'keep', held: 'hold', stood: 'stand', sent: 'send',
    built: 'build', spent: 'spend', sold: 'sell', taught: 'teach', caught: 'catch', fought: 'fight',
    sought: 'seek', began: 'begin', begun: 'begin', drank: 'drink', drunk: 'drink', ate: 'eat',
    eaten: 'eat', fell: 'fall', fallen: 'fall', flew: 'fly', flown: 'fly', forgot: 'forget',
    forgotten: 'forget', got: 'get', gotten: 'get', grew: 'grow', grown: 'grow', heard: 'hear',
    hid: 'hide', hidden: 'hide', laid: 'lay', led: 'lead', lent: 'lend', lay: 'lie',
    lain: 'lie', lost: 'lose', meant: 'mean', met: 'meet', paid: 'pay', rode: 'ride',
    ridden: 'ride', rose: 'rise', risen: 'rise', ran: 'run', sank: 'sink', sunk: 'sink',
    sat: 'sit', slept: 'sleep', spoke: 'speak', spoken: 'speak', stole: 'steal', stolen: 'steal',
    struck: 'strike', swore: 'swear', sworn: 'swear', swam: 'swim', threw: 'throw', thrown: 'throw',
    understood: 'understand', woke: 'wake', woken: 'wake', wore: 'wear', worn: 'wear', won: 'win',
    wrote: 'write', written: 'write', burned: 'burn', burnt: 'burn', dwelt: 'dwell', slew: 'slay',
    slain: 'slay', smote: 'smite', smitten: 'smite', beheld: 'behold', forbade: 'forbid', forbidden: 'forbid',
    arose: 'arise', arisen: 'arise', bore: 'bear', borne: 'bear', born: 'bear', begot: 'beget',
    begotten: 'beget', drew: 'draw', drawn: 'draw', fled: 'flee', fed: 'feed', wept: 'weep',
    swept: 'sweep', hung: 'hang', dug: 'dig', clung: 'cling', stung: 'sting', sang: 'sing',
    sung: 'sing', shrank: 'shrink', trod: 'tread', trodden: 'tread', wove: 'weave', woven: 'weave',
    ground: 'grind', bound: 'bind', wound: 'wind', clave: 'cleave', clove: 'cleave', cleft: 'cleave',
    shore: 'shear', shorn: 'shear', is: 'be', are: 'be', was: 'be', were: 'be',
    been: 'be', am: 'be', has: 'have', had: 'have', having: 'have', men: 'man',
    women: 'woman', children: 'child', feet: 'foot', teeth: 'tooth', mice: 'mouse', geese: 'goose',
    oxen: 'ox', brethren: 'brother', brothers: 'brother', lives: 'life', wives: 'wife', knives: 'knife',
    leaves: 'leaf', thieves: 'thief', loaves: 'loaf', calves: 'calf', halves: 'half', sheaves: 'sheaf',
    staves: 'staff', selves: 'self', elders: 'elder',
  };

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

  /** The English line that belongs to this Hebrew line, from the occurrences. */
  function englishForLine(occurrences, hebrewLine) {
    for (var i = 0; i < (occurrences || []).length; i++) {
      var u = occurrences[i].unit || {};
      var H = u.h || [], E = u.e || [];
      for (var j = 0; j < H.length; j++) if (H[j] === hebrewLine) return E[j] || '';
    }
    return '';
  }

  /**
   * Fill a blank by elimination: only the English words of the reader's line
   * that no other Hebrew word has claimed are considered, and only against the
   * candidates this word already has from the tables. Each free word is scored
   * on meaning (1 for the candidate itself, less for each step out along the
   * relation list) and on position (how near it sits to where this Hebrew word
   * sits in its line); one hit above the bar, or nothing.
   */
  /**
   * A blank word between translated neighbours: the English that is surrounded
   * by the words those neighbours already took, and that this word is known to
   * render with at nearly its best rank. The reader can see the word in the
   * line, between the words around it, which is the evidence a blank lacks.
   */
  function islandAnswer(word, hebrewLine, englishLine, chunk) {
    if (!word || !hebrewLine || !englishLine) return null;
    var he = NS.hebrewTokens(hebrewLine);
    var en = englishTokens(englishLine);
    if (!he.length || !en.length) return null;
    var h = -1;
    for (var i = 0; i < he.length; i++) { if (he[i] === word) { h = i; break; } }
    if (h < 0) return null;
    var assigned = assignmentFor(null, { hebrew: hebrewLine, english: englishLine }) || {};
    var leftPos = -1;
    var rightPos = en.length;
    for (var k = Math.max(0, h - 2); k <= Math.min(he.length - 1, h + 2); k++) {
      if (k === h) continue;
      var a = assigned[he[k]];
      if (!a || a.pos == null) continue;
      if (k < h && a.pos > leftPos) leftPos = a.pos;
      if (k > h && a.pos < rightPos) rightPos = a.pos;
    }
    var claimed = {};
    for (var t in assigned) { if (assigned[t] && assigned[t].pos != null) claimed[assigned[t].pos] = true; }
    var mine = alignmentEntries(word) || [];
    var rank = {};
    for (var m = 0; m < mine.length; m++) {
      if (mine[m].p < WA.ELIM_MIN_P) continue;
      var f = String(mine[m].form).toLowerCase();
      if (rank[f] === undefined) rank[f] = m;
    }
    var best = null;
    for (var j = leftPos + 1; j < rightPos && j < en.length; j++) {
      if (claimed[j]) continue;
      var w = en[j].toLowerCase();
      var r = rank[w];
      if (r === undefined) r = rank[family(w)];
      if (r === undefined || r > 1) continue;
      if (!best || r < best.r) best = { r: r, text: en[j] };
    }
    if (!best) return null;
    return { text: best.text, label: best.text, count: 1, words: 1, fromIsland: true };
  }

  // A word the tables never place may be a stem they do place with a clitic in
  // front of it: the reader's line has to carry both halves - the stem's
  // rendering and the prefix's own word - or nothing is shown.
  var CLITIC_WORD = {
    '\u05d5': ['and'],
    '\u05d4': ['the'],
    '\u05d1': ['in', 'with'],
    '\u05db': ['as', 'like'],
    '\u05dc': ['to', 'for'],
    '\u05de': ['from'],
    '\u05e9': ['that', 'which'],
    '\u05d3': ['that', 'which']
  };
  /** Whether the line's own assignment already places another token on this word. */
  function claimedInLine(form, englishLine, hebrewLine) {
    if (!hebrewLine) return false;
    var assigned = assignmentFor(null, { hebrew: hebrewLine, english: englishLine }) || {};
    var target = String(form).toLowerCase();
    for (var tok in assigned) {
      var a = assigned[tok];
      if (!a || !a.text) continue;
      if (String(a.text).toLowerCase() === target) return true;
    }
    return false;
  }

  function cliticBackoff(word, englishLine, chunk, hebrewLine) {
    if (!word || !englishLine) return null;
    var w = String(word);
    if (w.length < 3) return null;
    var words = englishTokens(englishLine);
    if (!words.length) return null;
    var lineWords = ' ' + words.join(' ') + ' ';
    var cuts = [];
    var head = w.charAt(0);
    if (CLITIC_WORD[head]) cuts.push({ stem: w.slice(1), need: CLITIC_WORD[head] });
    if (w.charAt(0) === '\u05d5' && CLITIC_WORD[w.charAt(1)] && w.length > 3) {
      cuts.push({ stem: w.slice(2), need: ['and'].concat(CLITIC_WORD[w.charAt(1)]) });
    }
    for (var c = 0; c < cuts.length; c++) {
      var cut = cuts[c];
      if (!cut.stem || cut.stem.length < 2) continue;
      var ok = false;
      for (var n = 0; n < cut.need.length; n++) {
        if (lineWords.indexOf(' ' + cut.need[n] + ' ') >= 0) { ok = true; break; }
      }
      if (!ok) continue;
      var entries = lexiconEntries(cut.stem) || [];
      for (var e = 0; e < entries.length; e++) {
        if (entries[e].p < WA.CLITIC_MIN_P) continue;
        var form = String(entries[e].form);
        // The line's own form: a plural the stem is rendered with ("Gods" for
        // אלהים) is the word the reader sees; the singular elsewhere in the line
        // belongs to another token.
        var pick = null;
        var plural = /(\u05d9\u05dd|\u05d5\u05ea|\u05d9\u05df|\u05dd)$/.test(w);
        var shapes = plural ? [form + 's', form] : [form, form + 's'];
        for (var sh = 0; sh < shapes.length; sh++) {
          var cand = shapes[sh];
          if (lineWords.indexOf(' ' + cand + ' ') < 0) continue;
          if (!pick) pick = cand;
          if (!claimedInLine(cand, englishLine, hebrewLine)) { pick = cand; break; }
        }
        if (!pick) continue;
        return { text: pick, label: pick, count: 0, words: 1, fromClitic: true };
      }
    }
    return null;
  }

  function eliminationAnswer(word, hebrewLine, englishLine, chunk) {
    if (!word || !hebrewLine || !englishLine) return null;
    var hebTokens = NS.hebrewTokens(hebrewLine);
    var engTokens = englishTokens(englishLine);
    if (!engTokens.length) return null;
    var claimed = {};
    var claim = function (form) {
      var parts = String(form || '').toLowerCase().split(' ').filter(Boolean);
      if (!parts.length) return;
      for (var i = 0; i + parts.length <= engTokens.length; i++) {
        var ok = true;
        for (var j = 0; j < parts.length; j++) {
          if (engTokens[i + j].toLowerCase() !== parts[j]) { ok = false; break; }
        }
        if (ok) { claimed[i] = true; return; }
      }
    };
    for (var t = 0; t < hebTokens.length; t++) {
      if (hebTokens[t] === word) continue;
      var entries = alignmentEntries(hebTokens[t]) || [];
      for (var e = 0; e < entries.length; e++) {
        if (entries[e].p < WA.ALIGN_MIN_P) continue;
        claim(entries[e].form);
      }
    }
    var free = [];
    for (var f0 = 0; f0 < engTokens.length; f0++) if (!claimed[f0]) free.push(f0);
    if (!free.length) return null;
    var candidates = [];
    var mine = alignmentEntries(word) || [];
    for (var m = 0; m < mine.length; m++) if (mine[m].p >= WA.ELIM_MIN_P) candidates.push(mine[m].form);
    var gloss = null;
    try { if (typeof glossFor === 'function') gloss = glossFor(word); } catch (e) { gloss = null; }
    if (gloss) String(gloss).split(/[,;\/]/).forEach(function (g) {
      var g2 = g.replace(/[^a-z' -]/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (g2) candidates.push(g2);
    });
    var senses = [];
    try { if (typeof dictionarySenses === 'function') senses = dictionarySenses(word) || []; } catch (e) { senses = []; }
    if (WA.ELIM_USE_DICT) for (var d = 0; d < senses.length; d++) {
      String(senses[d]).split(/[,;\/]/).forEach(function (g) {
        var g2 = g.replace(/[^a-z' -]/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (g2 && g2.split(' ').length <= 2) candidates.push(g2);
      });
    }
    if (!candidates.length) return null;
    var hebIndex = -1;
    for (var h = 0; h < hebTokens.length; h++) if (hebTokens[h] === word) { hebIndex = h; break; }
    var hebRel = hebTokens.length > 1 && hebIndex >= 0 ? hebIndex / (hebTokens.length - 1) : 0.5;
    var hits = [];
    for (var c = 0; c < candidates.length; c++) {
      var cand = candidates[c].toLowerCase();
      var candFam = family(cand), candFlat = comparativeStem(cand);
      var group = WA.SYNONYMS ? synonymGroupWide(cand) : null;
      for (var f = 0; f < free.length; f++) {
        var w5 = engTokens[free[f]].toLowerCase();
        var wFam = family(w5), wFlat = comparativeStem(w5);
        var meaning = 0;
        if (w5 === cand) meaning = 1;
        else if (wFam === candFam || wFlat === candFlat) meaning = 0.9;
        else if (group) {
          for (var g3 = 0; g3 < group.length; g3++) {
            if (family(group[g3]) === wFam || comparativeStem(group[g3]) === wFlat) { meaning = Math.max(0.3, 0.85 - 0.1 * g3); break; }
          }
        }
        if (!meaning) continue;
        var engRel = engTokens.length > 1 ? free[f] / (engTokens.length - 1) : 0.5;
        var position = 1 - Math.abs(engRel - hebRel);
        var score = 0.6 * meaning + 0.4 * position;
        if (score >= WA.ELIM_MIN_SCORE) hits.push({ index: free[f], text: engTokens[free[f]], candidate: cand, score: score });
      }
    }
    hits.sort(function (a, b) { return b.score - a.score; });
    var seen = {};
    var unique = hits.filter(function (h) {
      if (seen[h.index]) return false;
      seen[h.index] = true;
      return true;
    });
    if (unique.length !== 1) return null;
    var chosen = unique[0];
    // The same rule as every other rung: a bare function word is not the
    // rendering of a content word.
    if (functionWordMismatch(word, { text: chosen.text })) return null;
    if (definiteParticipleVerbMismatch(word, { text: chosen.text })) return null;
    return { text: chosen.text, label: chosen.text, count: 0, words: 1, fromElimination: true };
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
    // A few plain particles the table above missed, Hebrew and Aramaic alike.
    // Each gloss is the one rendering a translation actually uses for the word
    // standing alone; a word whose rendering depends on its neighbours (היינו,
    // בזמן) is left to the statistics rather than guessed here.
    'אך': 'only', 'פן': 'lest', 'שמא': 'perhaps', 'יען': 'because', 'טרם': 'before',
    'קודם': 'before', 'ביני': 'between', 'ביניהם': 'between', 'עליך': 'upon', 'עליכם': 'upon',
    'איהו': 'he', 'איהי': 'she', 'אינון': 'they', 'אתון': 'you', 'היכא': 'where',
    'אייכא': 'there is', 'השתא': 'now', 'לבתר': 'after', 'בתר': 'after', 'מכדי': 'since',
    'כיון': 'since', 'הואיל': 'since', 'דהיינו': 'namely', 'כלומר': 'namely',
    'דוקא': 'precisely', 'דילמא': 'perhaps',
    // Pronouns and the prepositional pronouns, which the table above left to
    // the statistics. Standing alone each has one rendering a translation uses,
    // and without the gloss the pairing hands it the nearest grammar word
    // (לו took "and", ההם took "they").
    'לו': 'to him', 'לה': 'to her', 'ההם': 'those', 'המה': 'those',
    'בהם': 'in them', 'להם': 'to them', 'כמוהו': 'like him',
  };
  /**
   * Titles are not content words. A Gemara line puts "said" beside רבי and the
   * statistics hand the title the verb; elsewhere they hand it the plural
   * ("rabbis") or a neighbouring name ("name"). The word means the title and
   * nothing else, so it answers with the title - the form the reader's own line
   * uses when it carries one, its own gloss otherwise. Tanach is left alone:
   * there רבי is "my master", not the rabbi of the academy.
   */
  var TITLE_FORMS = {
    'רבי': ['rabbi', 'r.', 'r', 'rebbe', 'rebbi'],
    'רבן': ['rabban'],
    'רבנן': ['sages', 'rabbis', 'rabbi'],
    'מר': ['master', 'mar']
  };
  var TITLE_GLOSS = {
    'רבי': 'Rabbi', 'רבן': 'Rabban', 'רבנן': 'the Sages', 'מר': 'Master'
  };

  function titleFor(token) {
    return TITLE_FORMS[token] ? token : null;
  }

  /**
   * What a title token must answer, or undefined when the primary already is
   * the title. The line's own form wins, so the reader sees "R." where the
   * translator wrote "R." and "Rabbi" where he wrote "Rabbi".
   */
  function titleAnswer(token, lineEnglish, primaryText) {
    var key = titleFor(token);
    if (!key) return undefined;
    var accepted = TITLE_FORMS[key];
    var have = String(primaryText || '').toLowerCase().trim();
    if (accepted.indexOf(have) >= 0) return undefined;
    var words = String(lineEnglish || '').toLowerCase().split(/[^a-z.]+/).filter(Boolean);
    for (var i = 0; i < accepted.length; i++) {
      if (words.indexOf(accepted[i]) < 0) continue;
      var form = accepted[i];
      if (form === 'r' || form === 'r.') return 'R.';
      return form.charAt(0).toUpperCase() + form.slice(1);
    }
    return TITLE_GLOSS[key];
  }

  WA.FUNCTION_GLOSS = FUNCTION_GLOSS;

  /**
   * A token's own grammatical gloss, or null. A leading ו (and) does not stop
   * a particle being itself: ומאי is מאי with "and" in front of it, and the
   * one word it can answer in this line is still "what". Only ו is undressed
   * this way, because every other one-letter prefix is a particle in its own
   * right whose meaning a stripped gloss would silently drop.
   */
  function glossFor(token) {
    var gloss = FUNCTION_GLOSS[token];
    if (gloss) return gloss;
    if (token && token.length > 2 && token.charAt(0) === 'ו') {
      gloss = FUNCTION_GLOSS[token.slice(1)];
      if (gloss) return gloss;
    }
    return null;
  }
  WA.glossFor = glossFor;

  /**
   * Every grammar word this particle is honestly rendered by: its own gloss
   * first, then the checked alternatives. The single gloss is not enough - the
   * line that says "upon" is missed where the gloss is "on", and a particle is
   * the one class of word whose whole meaning is that short list.
   */
  function particleCandidates(word) {
    var out = [];
    var own = glossFor(word);
    if (own) out.push(own);
    var alts = PARTICLE_ALTS[word];
    if (alts) {
      for (var i = 0; i < alts.length; i++) {
        if (out.indexOf(alts[i]) < 0) out.push(alts[i]);
      }
    }
    return out;
  }
  WA.particleCandidates = particleCandidates;

  // Other grammar words a particle is honestly rendered by, beside its own
  // gloss above. A particle is never left to take a grammar word merely
  // because it is the nearest one (כי next to "the book" is not "the"): in
  // the assignment a particle may take a grammar word only when it is its
  // gloss or one of these. The list is kept to senses the word really
  // carries standing alone, which is what stops כי answering "the" on a
  // line where it means "that" while still letting it answer "that".
  var PARTICLE_ALTS = {
    'כי': ['that', 'for', 'when', 'since', 'because', 'if'],
    'אם': ['whether'],
    'אשר': ['that', 'who', 'which'],
    'כל': ['all', 'every', 'any', 'each'],
    'עד': ['until', 'till', 'to'],
    'עם': ['with', 'together'],
    'אחרי': ['after', 'behind'],
    'לפני': ['before'],
    'תחת': ['under', 'beneath'],
    'ש': ['which', 'who'],
    'מה': ['why'],
    'בין': ['whether'],
    'ביני': ['whether'],
    'אלא': ['but', 'except'],
    'על': ['upon', 'over', 'above', 'by', 'against', 'about'],
    'אל': ['not'],
    'מן': ['of'],
    'אין': ['not', 'no'],
    'לית': ['not', 'no'],
    'יש': ['there', 'is'],
    'איכא': ['there'],
    'אייכא': ['there'],
    'אית': ['there'],
    'הוא': ['it'],
    'היא': ['it'],
    'זה': ['it'],
    'זאת': ['it'],
    'זו': ['it'],
    'אלה': ['those'],
    'אלו': ['those'],
    'כן': ['so'],
    'אף': ['also'],
    'לכן': ['so'],
    'כאשר': ['as'],
    'כדי': ['to', 'so'],
    'מפני': ['because'],
    'מנא': ['where', 'from'],
    'למאי': ['for', 'what'],
    'מינה': ['from'],
    'בינייהו': ['between'],
    'קמיה': ['before'],
    'והא': ['behold'],
    'מתניתין': ['mishnah'],
    'תניא': ['taught'],
    'דתנן': ['learned'],
    'כיון': ['when'],
    'דלמא': ['maybe'],
    'דילמא': ['maybe'],
    'אפלו': ['also'],
    'אפילו': ['also'],
    'גם': ['even'],
    'עוד': ['still'],
  };
  var PARTICLE_ALT_SETS = Object.create(null);
  Object.keys(PARTICLE_ALTS).forEach(function (token) {
    var set = Object.create(null);
    PARTICLE_ALTS[token].forEach(function (w) {
      set[w] = true;
    });
    PARTICLE_ALT_SETS[token] = set;
  });

  /** The set of alternate grammar glosses for a token (empty when none). */
  function particleAltsFor(token) {
    var set = token ? PARTICLE_ALT_SETS[token] : null;
    if (set) return set;
    if (token && token.length > 2 && token.charAt(0) === 'ו') {
      set = PARTICLE_ALT_SETS[token.slice(1)];
      if (set) return set;
    }
    return Object.create(null);
  }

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
    // The shipped data files set window.__OTZ_EN.lexiconData; a pack that
    // inlines the table sets NS.lexiconData instead. Read either, or the
    // shipped lexicon is loaded and then never seen.
    var raw = NS.lexiconData || (window.__OTZ_EN && window.__OTZ_EN.lexiconData);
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

  // ---- eflomal alignments -------------------------------------------------
  // A table learnt by a proper aligner (eflomal, a Bayesian HMM/IBM-4 model)
  // over the whole pack, one line per Hebrew token: the English words it was
  // actually aligned to, with the share of its occurrences each took. It is the
  // only evidence that reaches a word used once or twice: the positional
  // lexicon calls those "said" and the dictionary does not know the line's
  // wording, but the aligner ranks the right word in the list.
  WA.EFLOMAL_MIN_P = 0.30;
  var EFLOMAL = null;
  var eflomalState = 'idle';

  function parseEflomal() {
    var raw = NS.eflomalData || (window.__OTZ_EN && window.__OTZ_EN.eflomalData);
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

  function ensureEflomal() {
    if (eflomalState !== 'idle') return;
    eflomalState = 'loading';
    if (typeof document === 'undefined' || !document.createElement) {
      eflomalState = 'absent';
      return;
    }
    var el = document.createElement('script');
    el.src = 'data/eflomal.js';
    el.async = false;
    el.onload = function () {
      EFLOMAL = parseEflomal();
      eflomalState = EFLOMAL ? 'ready' : 'absent';
    };
    el.onerror = function () {
      eflomalState = 'absent';
    };
    document.head.appendChild(el);
  }

  // The aligner's answers are the reader's choice: they are guesses, and the
  // settings switch is what turns them on.
  function alignerOn() {
    return !!(NS.settings && NS.settings.aligner === true);
  }

  function eflomalOn() {
    return !!(EFLOMAL || NS.eflomalData || (window.__OTZ_EN && window.__OTZ_EN.eflomalData));
  }

  /** The aligned English words for this token, best first, or null. */
  function eflomalEntries(token) {
    if (!EFLOMAL) EFLOMAL = parseEflomal();
    if (!EFLOMAL) return null;
    return EFLOMAL[token] || null;
  }
  WA.loadEflomalData = function (raw) {
    NS.eflomalData = raw;
    EFLOMAL = parseEflomal();
    eflomalState = EFLOMAL ? 'ready' : 'absent';
    return !!EFLOMAL;
  };

  /** Hand the table straight in (tests, and a pack that inlines it). */
  WA.loadLexiconData = function (raw) {
    NS.lexiconData = raw;
    LEXICON = parseLexicon();
    lexiconState = LEXICON ? 'ready' : 'absent';
    clearAssignRows();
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
    var raw = NS.dictionaryData || (window.__OTZ_EN && window.__OTZ_EN.dictionaryData);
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

  // ---- Tanach morphology and Strong's lexicon -----------------------------------
  //
  // Built by build/make_morph.py from the Open Scriptures Hebrew Bible and
  // Strong's (both public domain). morphData ties a form the pack has never seen
  // to the lemma it belongs to (surface = H<strongs>:<pos>); strongData gives
  // that lemma's glosses. Tanach only: no other book has tags, and the plugin
  // simply finds nothing there.
  var MORPH = null;
  var STRONG = null;
  var morphState = 'idle';
  var strongState = 'idle';

  function parseMorph() {
    var raw = NS.morphData || (window.__OTZ_EN && window.__OTZ_EN.morphData);
    if (!raw) return null;
    var map = Object.create(null);
    String(raw).split('\n').forEach(function (line) {
      if (!line) return;
      var eq = line.indexOf('=');
      if (eq < 1) return;
      var tail = line.slice(eq + 1);
      var colon = tail.indexOf(':');
      map[line.slice(0, eq)] = {
        lemma: colon > 0 ? tail.slice(0, colon) : tail,
        pos: colon > 0 ? tail.slice(colon + 1) : '',
      };
    });
    return Object.keys(map).length ? map : null;
  }

  function parseStrong() {
    var raw = NS.strongData || (window.__OTZ_EN && window.__OTZ_EN.strongData);
    if (!raw) return null;
    var map = Object.create(null);
    String(raw).split('\n').forEach(function (line) {
      if (!line) return;
      var eq = line.indexOf('=');
      if (eq < 1) return;
      map[line.slice(0, eq)] = line.slice(eq + 1).split('|');
    });
    return Object.keys(map).length ? map : null;
  }

  function ensureMorph() {
    if (morphState !== 'idle') return;
    morphState = 'loading';
    if (typeof document === 'undefined' || !document.createElement) {
      morphState = 'absent';
      return;
    }
    var el = document.createElement('script');
    el.src = 'data/morph.js';
    el.async = false;
    el.onload = function () {
      MORPH = parseMorph();
      STRONG = parseStrong();
      morphState = MORPH ? 'ready' : 'absent';
      strongState = STRONG ? 'ready' : 'absent';
    };
    el.onerror = function () {
      morphState = 'absent';
      strongState = 'absent';
    };
    document.head.appendChild(el);
  }

  /** Hand the tables straight in (tests, and a pack that inlines them). */
  WA.loadMorphData = function (raw, strongRaw) {
    NS.morphData = raw;
    NS.strongData = strongRaw === undefined ? NS.strongData : strongRaw;
    MORPH = parseMorph();
    STRONG = parseStrong();
    morphState = MORPH ? 'ready' : 'absent';
    strongState = STRONG ? 'ready' : 'absent';
    return !!MORPH;
  };

  // The tags are the Hebrew Bible's: they say nothing about a commentary, a
  // mishnah or a piyyut, where the same letters are another language. The rung
  // answers only inside these books.
  var TANACH = Object.create(null);
  ('Genesis Exodus Leviticus Numbers Deuteronomy Joshua Judges I Samuel II Samuel ' +
   'I Kings II Kings Isaiah Jeremiah Ezekiel Hosea Joel Amos Obadiah Jonah Micah ' +
   'Nahum Habakkuk Zephaniah Haggai Zechariah Malachi Psalms Proverbs Job ' +
   'Song of Songs Ruth Lamentations Ecclesiastes Esther Daniel Ezra Nehemiah ' +
   'I Chronicles II Chronicles').split(' ')
    .reduce(function (acc, word) { acc.push(word); return acc; }, []);
  (function () {
    var names = ['Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy', 'Joshua',
      'Judges', 'I Samuel', 'II Samuel', 'I Kings', 'II Kings', 'Isaiah', 'Jeremiah',
      'Ezekiel', 'Hosea', 'Joel', 'Amos', 'Obadiah', 'Jonah', 'Micah', 'Nahum',
      'Habakkuk', 'Zephaniah', 'Haggai', 'Zechariah', 'Malachi', 'Psalms', 'Proverbs',
      'Job', 'Song of Songs', 'Ruth', 'Lamentations', 'Ecclesiastes', 'Esther',
      'Daniel', 'Ezra', 'Nehemiah', 'I Chronicles', 'II Chronicles'];
    for (var i = 0; i < names.length; i++) TANACH[names[i].toLowerCase()] = true;
  })();

  function tanachBook(chunk) {
    var title = chunk && chunk.book;
    if (!title || typeof title !== 'string') return false;
    return !!TANACH[title.toLowerCase().trim()];
  }

  /** The Mishneh Torah's own books, whose translation is formulaic. */
  function mtBook(chunk) {
    var title = chunk && chunk.book;
    if (!title || typeof title !== 'string') return false;
    return /^mishneh\s+torah/i.test(title.trim());
  }

  function morphOn() {
    return !NS.settings || NS.settings.morph !== false;
  }

  function morphEntry(token) {
    if (!MORPH) {
      ensureMorph();
      return null;
    }
    return MORPH[token] || null;
  }

  /** The glosses Strong's gives the lemma this word belongs to. */
  function lemmaGlosses(token) {
    var entry = morphEntry(token);
    if (!entry || !entry.lemma) return null;
    if (!STRONG) {
      ensureMorph();
      return null;
    }
    return STRONG[entry.lemma] || null;
  }

  /** Hand the table straight in (tests, and a pack that inlines it). */
  WA.loadDictionaryData = function (raw) {
    NS.dictionaryData = raw;
    DICTIONARY = parseDictionary();
    dictionaryState = DICTIONARY ? 'ready' : 'absent';
    // Sense token sets are derived from the table; a new table voids them.
    senseTokenCache = Object.create(null);
    senseTokenCacheSize = 0;
    clearAssignRows();
    return !!DICTIONARY;
  };

  /**
   * The dictionary's senses for a token as written, undressed the way the
   * lexicon is — but by the longest attested stem, not the first strip
   * that hits. First-hit undressing strips ושמירתן by וש+ן to מירת
   * ("must, juice"), an unrelated word, because the two-letter prefixes
   * are tried first; the longest stem that the dictionary actually lists
   * (שמירת, via ו alone) is the word the reader clicked a form of.
   * Ties go to the lighter undressing, then to prefix-before-suffix, as
   * before.
   */
  function dictionarySensesRaw(token) {
    if (!DICTIONARY) {
      ensureDictionary();
      return null;
    }
    var hit = DICTIONARY[token];
    if (hit) return hit;
    if (token.length < 4) return null;
    var best = null;
    var bestLen = -1;
    var bestCost = Infinity;
    function consider(stem, cost) {
      if (!DICTIONARY[stem]) return;
      if (stem.length > bestLen || (stem.length === bestLen && cost < bestCost)) {
        best = stem;
        bestLen = stem.length;
        bestCost = cost;
      }
    }
    var i;
    var j;
    for (i = 0; i < LEX_PREFIXES.length; i++) {
      var pre = LEX_PREFIXES[i];
      if (token.indexOf(pre) !== 0) continue;
      var rest = token.slice(pre.length);
      if (rest.length < 3) continue;
      consider(rest, pre.length);
      for (j = 0; j < LEX_SUFFIXES.length; j++) {
        var suf = LEX_SUFFIXES[j];
        if (rest.length - suf.length < 3) continue;
        if (rest.slice(-suf.length) !== suf) continue;
        consider(rest.slice(0, -suf.length), pre.length + suf.length);
      }
    }
    for (i = 0; i < LEX_SUFFIXES.length; i++) {
      var s2 = LEX_SUFFIXES[i];
      if (token.length - s2.length < 3) continue;
      if (token.slice(-s2.length) !== s2) continue;
      consider(token.slice(0, -s2.length), s2.length);
    }
    return best ? DICTIONARY[best] : null;
  }

  /**
   * The Hebrew headword a sense names instead of glossing: "third-person
   * feminine singular future of קָרַב" is a parse of תקרב, not a meaning of
   * it, and its meaning is whatever קרב is glossed as. The last Hebrew word
   * of the sense, unpointed, or null when the sense carries no Hebrew.
   */
  function lemmaOfSense(sense) {
    if (!sense || !/[\u0590-\u05FF]/.test(sense)) return null;
    var tokens = NS.normalizeHebrew(sense).split(/\s+/);
    for (var i = tokens.length - 1; i >= 0; i--) {
      if (/^[\u0590-\u05FF]+$/.test(tokens[i])) return tokens[i];
    }
    return null;
  }

  /**
   * A token's senses with the senses of any lemma they parse to appended
   * (two rounds of following, each lemma once). תקרב therefore carries
   * קרב's "to join, come near, be near" beside its own parse, and אדמת
   * carries אדמה's. A sense that only names a lemma contributes no English
   * of its own — its parse words ("third person feminine singular future")
   * are not meanings and must not be offered as answers.
   */
  function expandLemmaSenses(token, raw) {
    var out = (raw || []).slice();
    if (!out.length) return out;
    var seen = Object.create(null);
    seen['k' + token] = true;
    for (var round = 0; round < 2; round++) {
      var added = false;
      for (var i = 0; i < out.length; i++) {
        var lemma = lemmaOfSense(out[i]);
        if (!lemma || seen['k' + lemma]) continue;
        seen['k' + lemma] = true;
        var senses = dictionarySensesRaw(lemma);
        if (!senses) continue;
        senses.forEach(function (s) {
          if (out.indexOf(s) < 0) {
            out.push(s);
            added = true;
          }
        });
      }
      if (!added) break;
    }
    return out;
  }

  /** The dictionary's senses for a token, parses followed to their lemmas. */
  function dictionarySenses(token) {
    var raw = dictionarySensesRaw(token);
    if (!raw) return raw;
    return expandLemmaSenses(token, raw);
  }

  // Sense words read as evidence for the assignment, split by where they
  // came from: a token's own senses (`direct`) weigh more than a lemma's
  // (`lemma`), because a parse is one step removed from the word written.
  // Grammar words inside a sense phrase ("the Greek letter Chi", "to be
  // near") are not evidence for anything and are dropped, as is every word
  // of a sense that carries Hebrew — that sense is a parse, handled above.
  var senseTokenCache = Object.create(null);
  var senseTokenCacheSize = 0;

  function senseClauseTokens(clause, into) {
    if (/[\u0590-\u05FF]/.test(clause)) return;
    if (
      /\b(person|singular|plural|masculine|feminine)\b/.test(clause) &&
      /\b(future|past|perfect|imperfect)\b/.test(clause)
    ) {
      return;
    }
    String(clause)
      .toLowerCase()
      .replace(/[^a-z' ]+/g, ' ')
      .split(/\s+/)
      .forEach(function (w) {
        if (!w || w.length < 2) return;
        if (w.slice(-2) === "'s") w = w.slice(0, -2);
        if (STOPWORDS[w]) return;
        into[w] = true;
      });
  }

  function senseTokenSets(token) {
    var hit = senseTokenCache['k' + token];
    if (hit) return hit;
    var direct = Object.create(null);
    var lemma = Object.create(null);
    var raw = dictionarySensesRaw(token) || [];
    raw.forEach(function (sense) {
      String(sense).split(/[,;\/]/).forEach(function (clause) {
        senseClauseTokens(clause, direct);
      });
    });
    expandLemmaSenses(token, raw)
      .slice(raw.length)
      .forEach(function (sense) {
        String(sense).split(/[,;\/]/).forEach(function (clause) {
          var patch = Object.create(null);
          senseClauseTokens(clause, patch);
          for (var w in patch) if (!direct[w]) lemma[w] = true;
        });
      });
    var out = { direct: direct, lemma: lemma };
    if (senseTokenCacheSize < 8000) {
      senseTokenCache['k' + token] = out;
      senseTokenCacheSize++;
    }
    return out;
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
    var raw = NS.alignmentData || (window.__OTZ_EN && window.__OTZ_EN.alignmentData);
    if (!raw) return null;
    var map = Object.create(null);
    function offer(hebrew, text) {
      var entries = [];
      String(text || '').split(',').forEach(function (item) {
        var colon = item.lastIndexOf(':');
        if (colon < 1) return;
        entries.push({ form: item.slice(0, colon), p: Number(item.slice(colon + 1)) });
      });
      if (entries.length) map[hebrew] = entries;
    }
    // The table reaches us three ways: handed in as an object, built into a
    // pack as a JSON object, or as "hebrew=form:p,..." lines. Read all
    // three, or a pack built by build/make_alignment.py (a JSON object)
    // parses to nothing and the score's first term silently vanishes.
    if (typeof raw === 'object') {
      for (var hebrew in raw) offer(hebrew, raw[hebrew]);
      return Object.keys(map).length ? map : null;
    }
    var text = String(raw);
    var trimmed = text.replace(/^\s+/, '');
    if (trimmed.charAt(0) === '{') {
      try {
        var parsed = JSON.parse(trimmed);
        for (var key in parsed) offer(key, parsed[key]);
        return Object.keys(map).length ? map : null;
      } catch (err) {
        return null;
      }
    }
    text.split('\n').forEach(function (line) {
      if (!line) return;
      var eq = line.indexOf('=');
      if (eq < 1) return;
      offer(line.slice(0, eq), line.slice(eq + 1));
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
    clearAssignRows();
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

  /**
   * The lexicon's entries for a token, undressed to the stem the library
   * uses — by the longest attested stem, for the same reason as the
   * dictionary above: first-hit stripping can land on a shorter,
   * unrelated stem that happens to be in the table.
   */
  function lexiconEntries(token) {
    if (!LEXICON) return null;
    var hit = LEXICON[token];
    if (hit) return hit;
    if (token.length < 4) return null;
    var best = null;
    var bestLen = -1;
    var bestCost = Infinity;
    function consider(stem, cost) {
      if (!LEXICON[stem]) return;
      if (stem.length > bestLen || (stem.length === bestLen && cost < bestCost)) {
        best = stem;
        bestLen = stem.length;
        bestCost = cost;
      }
    }
    var i;
    var j;
    for (i = 0; i < LEX_PREFIXES.length; i++) {
      var pre = LEX_PREFIXES[i];
      if (token.indexOf(pre) !== 0) continue;
      var rest = token.slice(pre.length);
      if (rest.length < 3) continue;
      consider(rest, pre.length);
      for (j = 0; j < LEX_SUFFIXES.length; j++) {
        var suf = LEX_SUFFIXES[j];
        if (rest.length - suf.length < 3) continue;
        if (rest.slice(-suf.length) !== suf) continue;
        consider(rest.slice(0, -suf.length), pre.length + suf.length);
      }
    }
    for (i = 0; i < LEX_SUFFIXES.length; i++) {
      var s2 = LEX_SUFFIXES[i];
      if (token.length - s2.length < 3) continue;
      if (token.slice(-s2.length) !== s2) continue;
      consider(token.slice(0, -s2.length), s2.length);
    }
    return best ? LEXICON[best] : null;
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
    var gloss = glossFor(token);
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
  // Closed synonym relations, hand-checked on real lines: near/close/approach.
  // Small on purpose - every member is a word a translation really uses for the
  // same Hebrew word, so the group cannot turn a wrong word into a right one.
  var SYNONYM_CANON = {
    near: 'near', nearer: 'near', nearest: 'near', nearly: 'near',
    close: 'near', closer: 'near', closest: 'near', nearby: 'near',
    approach: 'near', approaches: 'near', approached: 'near', approaching: 'near',
  };
  var SYNONYM_GROUP = {};
  for (var synKey in SYNONYM_CANON) {
    var synCanon = SYNONYM_CANON[synKey];
    (SYNONYM_GROUP[synCanon] = SYNONYM_GROUP[synCanon] || []).push(synKey);
  }
  function synonymGroup(word) {
    var canon = SYNONYM_CANON[word];
    return canon && SYNONYM_GROUP[canon] ? SYNONYM_GROUP[canon] : null;
  }

  /**
   * The wider relation set - the closed list plus the relation table, when one
   * is loaded. Only the elimination window may use it: there the word has no
   * answer and the unclaimed English of its own line is the gate. In the
   * general path the relation table alone produced five wrong answers on a
   * Bava Kamma sweep, so it never answers there.
   */
  function synonymGroupWide(word) {
    var closed = synonymGroup(word);
    var related = WA.WORDNET_TABLE ? WA.WORDNET_TABLE[word] : null;
    if (!closed) return related || null;
    if (!related) return closed;
    var out = closed.slice();
    for (var i = 0; i < related.length; i++) if (out.indexOf(related[i]) < 0) out.push(related[i]);
    return out;
  }

  /** The comparative and superlative stems family() leaves alone. */
  function comparativeStem(word) {
    var w = String(word || '').toLowerCase();
    if (/iest$/.test(w) && w.length > 5) return w.slice(0, -4) + 'y';
    if (/ier$/.test(w) && w.length > 4) return w.slice(0, -3) + 'y';
    if (/est$/.test(w) && w.length > 4) return w.slice(0, -3);
    if (/er$/.test(w) && w.length > 3) return w.slice(0, -2);
    return w;
  }

  /**
   * Does the line's English use this rendering? Compared by word family, not by
   * exact string: the tables record the lemma's usual form ("damages", "pay")
   * and a line writes an inflected one ("damage", "paid"). A multi-word
   * rendering must still appear whole.
   */
  /** A word's family, with the irregular English forms folded in (went/go). */
  function famOf(word) {
    return IRREGULAR[word] || family(word);
  }

  function lineCarries(lineText, form) {
    var toks = englishTokens(lineText);
    if (!toks.length) return true;
    var want = String(form || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!want.length) return false;
    if (want.length > 1) {
      var wantFam = want.map(famOf).join(' ');
      if ((' ' + toks.join(' ') + ' ').indexOf(' ' + want.join(' ') + ' ') >= 0) return true;
      return (' ' + toks.map(famOf).join(' ') + ' ').indexOf(' ' + wantFam + ' ') >= 0;
    }
    var fam = famOf(want[0]);
    var flat = comparativeStem(want[0]);
    for (var i = 0; i < toks.length; i++) {
      if (famOf(toks[i]) === fam || comparativeStem(toks[i]) === flat) return true;
    }
    return false;
  }

  /**
   * A table entry can list several renderings of the same word ("wanted",
   * "wants", "desires"). The line may use only one of them, and the loose
   * family match would otherwise settle on whichever came first, showing a
   * tense the line does not use. Put the renderings the line prints verbatim
   * at the front; the family match still decides when none is exact, so this
   * can reorder the answer but never add or remove one.
   */
  function preferExactForm(list, lineText) {
    if (!list || list.length < 2 || !lineText) return list;
    var toks = englishTokens(lineText);
    if (!toks.length) return list;
    var flat = ' ' + toks.join(' ') + ' ';
    var exact = [], rest = [];
    for (var i = 0; i < list.length; i++) {
      var f = String(list[i] || '').toLowerCase().trim();
      if (f && flat.indexOf(' ' + f + ' ') >= 0) exact.push(list[i]);
      else rest.push(list[i]);
    }
    return exact.length ? exact.concat(rest) : list;
  }

  /**
   * The line's own wording of an answer. A table may list "says" while the line
   * prints "said"; the reader must be able to find the answer in the line, so
   * when the chosen rendering is not printed verbatim but a word of the same
   * family is, that word is shown instead. It never invents a word: it only
   * swaps in one the line already has.
   */
  /**
   * Of the renderings a line already carries, the one nearest where this word
   * sits in the Hebrew. A table lists several senses; the line uses one of them
   * at one place, and the place says which. Without this the first listed
   * sense wins wherever it appears anywhere in the line.
   */
  function pickRendering(list, lineText, hebrewLine, word) {
    if (!list || !list.length) return null;
    var passing = [], i;
    for (i = 0; i < list.length; i++) {
      if (!lineCarries(lineText, list[i])) continue;
      if (functionWordMismatch(word, { text: list[i] })) continue;
      passing.push(list[i]);
    }
    if (!passing.length) return null;
    if (passing.length === 1) return passing[0];
    // A rendering the line prints word for word beats any guess about place or
    // length: that is the reader's own wording.
    var flatLine = ' ' + englishTokens(lineText).join(' ') + ' ';
    for (i = 0; i < passing.length; i++) {
      if (flatLine.indexOf(' ' + String(passing[i]).toLowerCase() + ' ') >= 0) return passing[i];
    }
    var toks = NS.hebrewTokens(hebrewLine || '');
    var idx = -1;
    for (i = 0; i < toks.length; i++) if (toks[i] === word) { idx = i; break; }
    if (idx < 0 || toks.length < 2) return passing[0];
    var want = idx / (toks.length - 1);
    var ph = phrasesOf(lineText);
    // The more of the phrase a rendering covers, the more specific it is: a
    // three-word rendering that the line prints is that phrase, not the bare
    // verb inside it. Length first, then the place it sits.
    var best = passing[0], bestLen = 0, bestD = 9;
    for (i = 0; i < passing.length; i++) {
      var words = String(passing[i]).toLowerCase().split(/\s+/).filter(Boolean);
      var key = words.map(family).join(' ');
      var at = ph[key] ? ph[key].at : 0.5;
      var d = Math.abs(at - want);
      if (words.length > bestLen || (words.length === bestLen && d < bestD - 1e-9)) {
        bestLen = words.length;
        bestD = d;
        best = passing[i];
      }
    }
    return best;
  }

  function lineForm(text, lineText) {
    var toks = englishTokens(lineText);
    if (!toks.length) return text;
    var flat = ' ' + toks.join(' ') + ' ';
    var low = String(text || '').toLowerCase();
    if (!low) return text;
    if (flat.indexOf(' ' + low + ' ') >= 0) return text;
    var want = low.split(/\s+/).filter(Boolean);
    if (!want.length) return text;
    var i, j;
    if (want.length === 1) {
      var fam = famOf(want[0]);
      for (i = 0; i < toks.length; i++) if (famOf(toks[i]) === fam) return toks[i];
      return text;
    }
    for (i = 0; i + want.length <= toks.length; i++) {
      for (j = 0; j < want.length; j++) if (famOf(toks[i + j]) !== famOf(want[j])) break;
      if (j === want.length) return toks.slice(i, i + want.length).join(' ');
    }
    return text;
  }

  function association(chunk, token, word) {
    var cache = segmentsOf(chunk);
    var mine = cache.tokens[token] || [];
    var group = WA.SYNONYMS ? synonymGroup(word) : null;
    var keys = group || [word];
    var best = 0;
    for (var gi = 0; gi < keys.length; gi++) {
      var theirs = segmentsContaining(cache, keys[gi]);
      var both = overlap(mine, theirs);
      var total = mine.length + theirs.length;
      var score = total ? (2 * both) / total : 0;
      if (score > best) best = score;
    }
    return best;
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
    // Precision round: a token the alignment could not pin down stays
    // blank. Interpolating the English between its neighbours handed
    // the neighbours' phrase to the word in the middle (הראוי took
    // "attested danger to eat" from מועדת לאכל beside it).
    if (!span.length) return null;
    if (span.length > MAX_PHRASE) span = span.slice(0, MAX_PHRASE);
    for (var k = 1; k < span.length; k++) {
      if (span[k] !== span[k - 1] + 1) return null;
    }
    // Measured and rejected: taking the best-associated word in a window around
    // the aligned span (to absorb alignment near-misses) hands the same common
    // word to many tokens of a line - six words of one mishnah all answered
    // "crop" - so the aligned span is used as it is.
    for (var q = 0; q < span.length; q++) {
      if (association(chunk, tokens[at], family(words[span[q]])) < WA.MIN_ASSOCIATION) return null;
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
  //
  // Precision refinements on top of that baseline, in the order they were
  // forced by hand-checked failures:
  //  - A Hebrew word may now be left unmatched *inside* the optimisation,
  //    not only filtered out after it: every row carries dummy "null"
  //    columns scored at the floor, so a word with no honest answer
  //    prefers null to stealing a neighbour's English word. Forcing every
  //    pair and filtering afterwards let a banned pairing re-route its
  //    neighbours onto wrong words.
  //  - A particle may take a grammar word only when it is its own gloss or
  //    a listed alternate (PARTICLE_ALTS). In particular no particle but ה
  //    may take "the"/"a"/"an": an article is the following noun's luggage,
  //    never the particle's rendering. The blunt form of this rule (ban the
  //    articles, change nothing else) cost accuracy on Bava Kamma lines,
  //    because the Hungarian step then had nowhere honest to put the
  //    particle and handed it a content word instead; with the null
  //    columns above it simply stays blank, and the alternates keep the
  //    honest grammar answers ("that" for כי, "whether" for בין) reachable.
  //  - The alignment term log p gets a floor by rank in the word's own
  //    table. Model-1 probabilities are not calibrated across books — a
  //    fifth-ranked sense at p≈0.02 scored log p ≈ -4 and was vetoed by
  //    the floor even when the line, the position and the one-to-one
  //    competition all pointed at it (אדמת → "ground"). Flooring the term
  //    by rank (-1.7 for the table's first choice, easing down by rank)
  //    rescues exactly those entries without touching the scores — or
  //    the margins between candidates — anywhere log p already clears
  //    the floor, which is where the hand measurements above were made.
  //    A floored entry still has to win its English word against every
  //    other Hebrew word that claims it, and beat its own next best.
  //  - Dictionary senses that are grammatical parses are followed to the
  //    lemma they name (תקרב → קרב → "come near"), at a slightly lower
  //    weight than a direct sense; parse words themselves, and grammar
  //    words inside sense phrases, never count as evidence.
  //  - Passages too long for the dense optimisation (over 40 Hebrew or 60
  //    English words — most of Mishneh Torah) are matched greedily over
  //    evidence edges only, inside a locality window, under the same
  //    floor and margin gates. Before this they got no assignment at all.

  WA.ASSIGN_MIN_MARGIN = 0.3;
  // Abstention: the answer is dropped, not guessed, when the line holds the
  // same English word more than this many times, or the runner-up came this
  // close. Tuned on a judged sample, never on the fixed test.
  WA.ASSIGN_ABSTAIN = true;
  WA.ASSIGN_ABSTAIN_FAM = 1;
  WA.ASSIGN_ABSTAIN_MARGIN = 0.60;
  WA.ASSIGN_ABSTAIN_WIDE = false;   // the broad rule, measured as a coverage loss
  WA.ASSIGN_NULL_T = -2.2;
  WA.ASSIGN_WINDOW = 0;      // his 10% preference raised coverage and cost accuracy
  WA.ASSIGN_ALIGN_FLOOR = -1.7;
  WA.ASSIGN_ALIGN_FLOOR_STEP = 0.1;
  WA.ASSIGN_ALIGN_FLOOR_MIN = -2.1;
  // Half-width, in English words either side of a Hebrew word's expected
  // position, inside which evidence edges are considered on a long passage.
  // Scaled up a little with passage length in assignmentLong.
  WA.ASSIGN_LONG_WINDOW = 35;
  // Round three: place the words in order, or not at all.
  //
  // The hand-check the second pass was scored against found the wrong words
  // were not marginal, they were confident: הרגל took "kick" (which belongs
  // to לבעט, six words earlier), והמזיק took "injury" (which belongs to the
  // noun before it), בני took "must". No per-pair threshold separates those,
  // because each pair does have a real source in the tables — the tables
  // simply record that in *some* passages these words render with those
  // English words. What separates them is position. Hebrew and English run
  // in the same direction in these lines, so a rendering that belongs to a
  // word further along cannot belong here without another pairing crossing
  // over it, and a crossing pairing means one of the two is wrong.
  //
  // So the matching is monotone: read the Hebrew left to right, the English
  // left to right, and once a pairing has reached an English word, no later
  // pairing may go back to an earlier one. Rows the line cannot place are
  // skipped (they stay blank) and English words no Hebrew word claims are
  // skipped too, which is the "with nulls" part: neither side has to be
  // consumed. This is the optimal non-crossing matching, found by dynamic
  // programming over the evidence edges, so it replaces both the Hungarian
  // step on short lines and the greedy strongest-first pass on long ones
  // rather than patching their output after the fact.
  //
  // Set false to go back to the round-two matcher (Hungarian with null
  // columns, greedy evidence edges on long passages). Everything else —
  // pairScore's gates, the floor, the margin, the fallback guards — is
  // shared by the two, so this flag alone isolates the effect of ordering.
  WA.ASSIGN_MONOTONE = true;
  // How much one pairing may count towards the line's total. Raw scores
  // span -2.2 to +5 — a particle reading its own gloss lands at the top of
  // that range — and left uncapped the matching kept one loud pairing and
  // dropped the three honest neighbours it crossed, which is a coverage
  // loss and no accuracy gain. Past this much credit a pairing is simply a
  // pairing, so the matching prefers a reading with more placed words.
  WA.ASSIGN_MONOTONE_CAP = 2.0;
  // A column may be reached twice by pairings that each own the word there.
  // Hebrew repeats what English says once: four ולא to one "not", and the
  // line is still right about all four. Only a word the row's own gloss or
  // listed alternate can claim is shareable, so no content word is ever
  // handed to two Hebrew words by this rule.
  WA.ASSIGN_MONOTONE_SHARE_OWNED = true;
  // Whether to also order-constrain short lines (40 Hebrew words or fewer),
  // which are matched densely instead of over evidence edges.
  //
  // Measured, no: it costs and buys nothing. With the round-two gates taken
  // out — so that only ordering is doing the work — monotone matching on long
  // passages removed 4 of 9 hand-checked wrong answers (85.5% -> 90.9% of
  // shown answers right), while monotone matching on short lines removed zero
  // wrong answers and cost the answers it blanked. On the shipped pack that
  // flag alone is 6.7 points of Genesis coverage for nothing back. The reason
  // is in the two kinds of line: a verse of 20 words is where the translator
  // freely reorders — verb first in Hebrew, subject first in English, the
  // construct state unpacked into "the X of the Y" — while a 70-word mishnah
  // is long enough that a word reaching 30 places backwards is not a
  // reordering, it is a neighbour's rendering. So ordering is enforced where
  // it means something. Set true to apply it everywhere.
  WA.ASSIGN_MONOTONE_SHORT = false;
  // Apply the same ordering rule to the answers the line did *not* place.
  //
  // Hand-checking the load path showed where the wrong answers actually
  // come from: not the passage assignment, which the gates above hold, but
  // the rungs behind it — the word's most frequent rendering across the
  // book, offered to a token the line left blank. Every one of the errors
  // the second hand-check listed (חב "best of his land", הרגל "kick",
  // בדרך "break", המזיק "best", בני "must", מקום "private", הוא "one")
  // arrives that way, so a rule that only governs the matching changes
  // nothing visible. This one governs the visible part: a word the line
  // does not place may keep an answer only if that answer could belong
  // where the word sits. The placed words split the English into regions,
  // one per unplaced token, and an answer whose only occurrences in the
  // line lie in a region another Hebrew word was placed in is a rendering
  // reaching sideways into a neighbour's clause. That is the user's
  // monotone argument applied to the fallback, and it costs nothing when
  // the answer's English is not in this line at all — a word translated
  // somewhere else, or not at all, has nothing to be contradicted by.
  WA.ASSIGN_REGION_GUARD = true;
  var ASSIGN_CACHE = Object.create(null);
  var ASSIGN_STOP = Object.create(null);
  ('the a an and or of to in on for with by at from as is are was were be been being it its this ' +
    'that these those he she they we you i his her their our your my him them us me not if but than ' +
    'then when while which who whom whose what where into over under upon per so even thus hence do ' +
    'does did have has had himself herself itself themselves shall will would thou thee thy').split(' ')
    .forEach(function (w) { ASSIGN_STOP[w] = true; });

  // Precision gates for the second hand-check. The first pass raised
  // coverage by rescuing low-probability senses; hand-checking the real
  // pack then showed the cost: rare senses and neighbouring phrases were
  // being answered where the honest result was blank. The gates below are
  // ordered by the errors they were forced by: (1) an object marker or a
  // prefixed particle never takes a content word; (2) a noun carrying the
  // definite article never takes a verb; (3) a sense supported only by a
  // rare table entry does not answer at all; (4) an English phrase the
  // passage assignment has already given to another word is not handed
  // out again by a later rung.
  WA.ASSIGN_LEX_MIN_P = 0.35;
  WA.ASSIGN_ALIGN_STRONG_P = 0.18;
  WA.ASSIGN_LEX_VETO_P = 0.50;

  // Grammar words whose whole rendering is grammatical: pronouns,
  // particles, question and quantifier words. A glossed verb (אמר "said")
  // or name (רבא "Rava") is deliberately absent: those words may still be
  // answered by their own gloss, which is a content word.
  var PARTICLE_ONLY = Object.create(null);
  ('ו ה ב ל מ כ ש של על אל מן כי אם לא כל גם עם אשר הוא היא הם הן זה זו זאת אלה אלו יש אין או רק עוד שם פה כן אבל כאשר למה מה מי איך אצל בלי כדי מפני אחרי לפני תחת בין כמו עד כבר אולי אף לכן שהרי מאי למאי היכי איכא אית לית דלמא נמי אפלו אפילו אלא אי מנא היאך אנן התם הכא הכי מינה קמיה בינייהו כיצד והא הרי עליו עליה עליהם עלינו אך פן שמא יען טרם קודם ביני ביניהם עליך עליכם איהו איהי אינון אתון היכא אייכא השתא לבתר בתר מכדי כיון הואיל דהיינו כלומר דוקא דילמא את')
    .split(' ')
    .forEach(function (t) { PARTICLE_ONLY[t] = true; });

  /** The definite-object marker את (with a leading ו, ואת): it has no English word of its own. */
  function isObjectMarkerToken(token) {
    return token === 'את' ||
      (!!token && token.length > 2 && token.charAt(0) === 'ו' && token.slice(1) === 'את');
  }

  /**
   * The particle a token is, itself or under a prefix: ובין is בין with
   * "and" in front, בכל is כל with "in" in front. Only a remainder the
   * tables themselves list as a particle qualifies, so a content word
   * that merely begins with a prefix letter (בדרך, "on the way") is not
   * mistaken for one.
   */
  function particleStemFor(token) {
    if (!token) return null;
    if (PARTICLE_ONLY[token] || PARTICLE_ALT_SETS[token]) return token;
    var prefixes = ['וה', 'וב', 'ול', 'ומ', 'וש', 'כש', 'מה', 'ו', 'ה', 'ב', 'כ', 'ל', 'מ', 'ש', 'ד', 'ק'];
    for (var i = 0; i < prefixes.length; i++) {
      var pre = prefixes[i];
      if (token.indexOf(pre) !== 0) continue;
      var rest = token.slice(pre.length);
      if (rest && (PARTICLE_ONLY[rest] || PARTICLE_ALT_SETS[rest])) return rest;
    }
    return null;
  }

  /** Whether a token may answer only with a grammar word of its own. */
  function isParticleOnlyToken(token) {
    if (isObjectMarkerToken(token)) return true;
    if (particleStemFor(token)) return true;
    var gloss = glossFor(token);
    if (gloss) {
      var gl = String(gloss).toLowerCase();
      if (ASSIGN_STOP[gl] || gl === 'all' || gl === 'until' || gl === 'between') return true;
    }
    return false;
  }

  var ASSIGN_VERBISH = Object.create(null);
  ('make makes made making take takes took taken taking give gives gave given giving pay pays paid paying ' +
    'eat eats ate eaten eating break breaks broke broken breaking kick kicks kicked kicking push pushes pushed pushing ' +
    'dominate dominates dominated dominating injure injures injured injuring lead leads led leading go goes went gone going ' +
    'come comes came coming say says said saying know knows knew known see sees saw seen write writes wrote written ' +
    'speak speaks spoke spoken sink sinks sank sunk kill kills killed killing steal steals stole stolen hold holds held ' +
    'fall falls fell fallen stand stands stood sit sits sat drink drinks drank run runs ran throw throws threw thrown ' +
    'walk walks walked teach teaches taught learn learns learned help helps helped attest attests attested')
    .split(' ')
    .forEach(function (w) { ASSIGN_VERBISH[w] = true; });

  /** A crude verb-form test for an English candidate: never shown, only compared. */
  function looksVerbWord(w) {
    if (!w || ASSIGN_STOP[w]) return false;
    if (ASSIGN_VERBISH[w]) return true;
    return w.length > 4 && /(ed|ing)$/.test(w);
  }

  /** Whether an English verb form is barred for a definite noun (see isDefiniteNounToken). */
  function looksVerbForDefiniteNoun(w) {
    return looksVerbWord(w) || w === 'damages';
  }

  /** The numeral one itself (אחד after any prefix): the only token "one" may answer. */
  function isOneToken(token) {
    if (!token) return false;
    var stem = token.replace(/^[\u05d5\u05d1\u05dc\u05de\u05db\u05e9\u05d4]+/, '');
    return stem === 'אחד' || stem === 'אחת';
  }

  /** The stem under a written definite article (ה, וה, בה, …), or null. */
  function definiteArticleStem(token) {
    if (!token || token.length < 3) return null;
    var prefixes = ['וה', 'בה', 'לה', 'מה', 'כה', 'שה', 'ה'];
    for (var i = 0; i < prefixes.length; i++) {
      var pre = prefixes[i];
      if (token.indexOf(pre) !== 0) continue;
      var rest = token.slice(pre.length);
      if (rest.length >= 2) return rest;
    }
    return null;
  }

  /**
   * Whether a token is a noun wearing the definite article. The article
   * alone is not enough — a hiphil verb also begins with ה (העלה) — so the
   * stem must itself carry a noun rendering in the tables: הרגל stems to
   * רגל "foot", המזיק to מזיק "damages", while העלה stems to a verb and is
   * left alone.
   */
  function isDefiniteNounToken(token, light) {
    var stem = definiteArticleStem(token);
    if (!stem || isObjectMarkerToken(token) || particleStemFor(token)) return false;
    var stemLex = lexiconEntries(stem);
    if (stemLex && stemLex.length) {
      var top = stemLex[0].form;
      return !!(top && !looksVerbWord(top) && !ASSIGN_STOP[top]);
    }
    if (light) return false;
    var senses = senseTokenSets(stem);
    for (var w in senses.direct) {
      if (!looksVerbWord(w) && !ASSIGN_STOP[w]) return true;
    }
    return false;
  }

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
  // Rows are pure functions of the three shipped tables, so they are
  // cached across passages (a chapter-sized segment repeats most of its
  // vocabulary from the last one) and voided whenever a table is handed
  // in afresh. Without this a 2,919-word segment — the largest in the
  // pack — cost its row-building on every click.
  var ASSIGN_ROW_CACHE = Object.create(null);
  var assignRowCacheSize = 0;
  function clearAssignRows() {
    ASSIGN_ROW_CACHE = Object.create(null);
    assignRowCacheSize = 0;
  }

  var ASSIGN_EMPTY = Object.create(null);

  /**
   * Everything the score needs about one Hebrew token, gathered once.
   * `light` rows (for the longest passages, where building dictionary
   * sense sets for every distinct token would by itself spend the whole
   * click budget) skip the dictionary and rely on the alignment,
   * lexicon and gloss evidence; they are not cached across passages.
   */
  function assignmentRow(token, light) {
    if (!light) {
      var cached = ASSIGN_ROW_CACHE['k' + token];
      if (cached) return cached;
    }
    var entries = alignmentEntries(token) || [];
    var probs = Object.create(null);
    var ranks = Object.create(null);
    // The same evidence keyed by English word family (arouse/rouses): the
    // tables record the form they happened to learn, the line carries the
    // form this translator chose, and an exact-only match both misses the
    // true rendering and lets a junk exact form win in its place.
    var probsFam = Object.create(null);
    var ranksFam = Object.create(null);
    for (var e = 0; e < entries.length; e++) {
      probs[entries[e].form] = entries[e].p;
      var rank = 0;
      for (var e2 = 0; e2 < entries.length; e2++) {
        if (entries[e2].p > entries[e].p) rank++;
      }
      ranks[entries[e].form] = rank;
      var fam = family(entries[e].form);
      if (probsFam[fam] === undefined || entries[e].p > probsFam[fam]) {
        probsFam[fam] = entries[e].p;
        ranksFam[fam] = rank;
      }
    }
    var lex = lexiconEntries(token) || [];
    var forms = Object.create(null);
    var formsFam = Object.create(null);
    // The lexicon's own confidence, kept per form: a form the table lists
    // at p=0.04 is a rare sense, and the old code boosted it exactly as
    // hard as the word's common rendering.
    var lexP = Object.create(null);
    var lexPfam = Object.create(null);
    var lexMax = 0;
    for (var l = 0; l < lex.length; l++) {
      forms[lex[l].form] = true;
      var lexFam = family(lex[l].form);
      formsFam[lexFam] = true;
      var conf = lex[l].p || 0;
      if (lexP[lex[l].form] === undefined || conf > lexP[lex[l].form]) lexP[lex[l].form] = conf;
      if (lexPfam[lexFam] === undefined || conf > lexPfam[lexFam]) lexPfam[lexFam] = conf;
      if (conf > lexMax) lexMax = conf;
    }
    var senses = light ? { direct: ASSIGN_EMPTY, lemma: ASSIGN_EMPTY } : senseTokenSets(token);
    var pStem = particleStemFor(token);
    var gloss = glossFor(token) || (pStem ? glossFor(pStem) : null);
    // Line words are lowercased; a gloss like "Rava" must compare equal to
    // the token "rava" or it can never be boosted.
    var glossLower = gloss ? String(gloss).toLowerCase() : null;
    var glossWords = Object.create(null);
    if (glossLower) {
      glossLower.split(/\s+/).forEach(function (w) {
        glossWords[w] = true;
      });
    }
    var rowAlts = particleAltsFor(token);
    if (pStem && (!rowAlts || !Object.keys(rowAlts).length)) rowAlts = particleAltsFor(pStem);
    var objectMarker = isObjectMarkerToken(token);
    var allowOne = isOneToken(token);
    var particleOnly = !objectMarker && isParticleOnlyToken(token);
    var definiteNoun = !objectMarker && !particleOnly && isDefiniteNounToken(token, light);
    // Every English word that could serve as evidence for this token,
    // with its family precomputed: the long-passage matcher iterates
    // this list per occurrence, so it is built once with the row rather
    // than re-gathered from six sets on every line.
    var candWords = [];
    var seenCand = Object.create(null);
    function addCand(w) {
      if (seenCand[w]) return;
      seenCand[w] = true;
      candWords.push({ w: w, f: family(w) });
    }
    for (var cw in probs) addCand(cw);
    for (var cw2 in forms) addCand(cw2);
    for (var cw3 in senses.direct) addCand(cw3);
    for (var cw4 in senses.lemma) addCand(cw4);
    for (var cw5 in glossWords) addCand(cw5);
    for (var cw6 in rowAlts) addCand(cw6);
    var row = {
      probs: probs,
      ranks: ranks,
      probsFam: probsFam,
      ranksFam: ranksFam,
      forms: forms,
      formsFam: formsFam,
      lexP: lexP,
      lexPfam: lexPfam,
      lexMax: lexMax,
      objectMarker: objectMarker,
      allowOne: allowOne,
      particleOnly: particleOnly,
      definiteNoun: definiteNoun,
      particleStem: pStem,
      direct: senses.direct,
      lemma: senses.lemma,
      gloss: gloss,
      glossLower: glossLower,
      glossWords: glossWords,
      alts: rowAlts,
      candWords: candWords,
    };
    if (!light && assignRowCacheSize < 12000) {
      ASSIGN_ROW_CACHE['k' + token] = row;
      assignRowCacheSize++;
    }
    return row;
  }

  /** The score of pairing Hebrew row `i` with English word `w` at `j`. */
  function pairScore(row, i, j, w, n, m) {
    // (1) The object marker has no rendering of its own, in any line:
    // את answering "all", "living" or "man" was the statistics handing a
    // neighbour's word to the word that carries none.
    if (row.objectMarker) return -99;
    var s = -6;
    var p = row.probs[w];
    var rank = row.ranks[w] || 0;
    var famW = null;
    if (p == null || !row.forms[w]) {
      famW = family(w);
      if (p == null && row.probsFam[famW] != null) {
        p = row.probsFam[famW];
        rank = row.ranksFam[famW] || 0;
      }
    }
    var lexExactP = row.lexP ? row.lexP[w] : undefined;
    var lexFamP = famW && row.lexPfam ? row.lexPfam[famW] : undefined;
    var lexStrong = (lexExactP != null && lexExactP >= WA.ASSIGN_LEX_MIN_P) ||
      (lexFamP != null && lexFamP >= WA.ASSIGN_LEX_MIN_P);
    var lexAny = !!(row.forms[w] || (famW && row.formsFam[famW]));
    var dictDirect = !row.gloss && !!(row.direct && row.direct[w]);
    var dictLemma = !row.gloss && !dictDirect && !!(row.lemma && row.lemma[w]);
    var owned = !!((row.glossLower && w === row.glossLower) || row.alts[w]);
    // (1) A pronoun or particle — itself or under a prefix — answers only
    // with its own gloss or a listed alternate: הוא is "he"/"it", never
    // "one", however the alignment table ranked it.
    if (row.particleOnly && !owned) return -99;
    // (2) A noun with the definite article is a noun in the line too:
    // הרגל is "the leg" even where "kicked" stands a few words away.
    if (row.definiteNoun && looksVerbForDefiniteNoun(w)) return -99;
    // "one" is the tables' favourite filler sense (המזיק's second lexicon
    // sense, הוא's first alignment sense): only the numeral may take it.
    if (w === 'one' && !owned && !row.allowOne) return -99;
    if (p != null) {
      var a = Math.log(p + 1e-6);
      var floor = WA.ASSIGN_ALIGN_FLOOR - WA.ASSIGN_ALIGN_FLOOR_STEP * rank;
      if (floor < WA.ASSIGN_ALIGN_FLOOR_MIN) floor = WA.ASSIGN_ALIGN_FLOOR_MIN;
      if (a < floor) a = floor;
      s = Math.max(s, a);
    }
    if (lexStrong) s = Math.max(s, -1.0) + 0.6;
    else if (lexAny) s = Math.max(s, -1.8);
    // Dictionary senses are evidence for a content word only. A particle's
    // rendering is its gloss or a listed alternate; a sense token is how
    // עליך once took "go" from עלי's verb senses, and how כי took "like"
    // from a noun entry — the neighbour's word, offered by a dictionary
    // entry for a different lexeme the undressing landed on.
    if (dictDirect) s = Math.max(s, -1.5) + 0.4;
    else if (dictLemma) s = Math.max(s, -1.8) + 0.3;
    if (owned) {
      // A particle's own gloss (or a listed alternate) in this line: the
      // strongest claim a grammar word can make, short of nothing. The
      // position term below is applied afterwards on purpose: gloss and
      // alternates all land on the same boosted base, so position — which
      // of them sits where this particle sits — must be what separates
      // them, or every alternate ties at exactly 2 and the margin gate
      // blanks a particle it could have answered.
      s = Math.max(s, 0) + 2;
    } else if (ASSIGN_STOP[w]) {
      // A grammar word's slot belongs to a grammar word that owns it: a
      // content word may not take "of"/"the", and a particle may take one
      // only as its gloss or a listed alternate above. Every article but
      // ה's own "the" therefore sits behind this bar for every token.
      return -99;
    }
    // (3) A pairing needs one strong witness: a top alignment sense, a
    // confident lexicon form, a direct dictionary sense, or the word's
    // own gloss. A low-ranked alignment sense, a lexicon form listed at
    // p<0.35, or a lemma-only dictionary token is a rare sense — exactly
    // how בני took "must" and מקום took "private" from a neighbouring
    // phrase. Such a pairing stays blank however near the word stands.
    var alignStrong = p != null && (rank === 0 || p >= WA.ASSIGN_ALIGN_STRONG_P);
    if (!alignStrong && !lexStrong && !dictDirect && !owned) return -99;
    // A word whose lexicon carries a confident sense (p>=0.5) answers
    // with that sense or a direct dictionary sense, not with whatever
    // the alignment ranked first from the neighbouring words: מועדין's
    // lexicon sense is "forewarned", so it does not take "damage" (נזק's
    // word) merely because the alignment put damage first.
    if ((row.lexMax || 0) >= WA.ASSIGN_LEX_VETO_P && !lexStrong && !dictDirect && !owned &&
        !(p != null && p >= 0.65)) {
      return -99;
    }
    var pos = Math.abs(i / Math.max(1, n - 1) - j / Math.max(1, m - 1));
    s += (pos <= WA.ASSIGN_WINDOW ? 1.0 : 0) - 0.8 * pos;
    return s;
  }

  /**
   * Whether a non-assignment answer must stay blank under the same bars
   * as the assignment itself. The later rungs of analyse() answer one
   * word at a time, so without this guard they hand a neighbouring
   * phrase to every word near it: חב took "best of his land" (במיטב
   * הארץ's words), הראוי took "attested danger to eat" (מועדת לאכל's).
   * (4) is the overlap test: a word the passage assignment has already
   * given to another Hebrew word is spent, and a phrase containing it is
   * that other word's phrase, not this one's.
   */
  function primarySupportedByTables(word, text) {
    var words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    if (!LEXICON && !ALIGNMENT && !DICTIONARY) return true;
    var lex = lexiconEntries(word) || [];
    var align = alignmentEntries(word) || [];
    var senses = senseTokenSets(word);
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (ASSIGN_STOP[w]) continue;
      var fam = family(w);
      var ok = false;
      for (var l = 0; l < lex.length; l++) {
        if (family(lex[l].form) === fam && lex[l].p >= WA.ASSIGN_LEX_MIN_P) { ok = true; break; }
      }
      if (!ok) {
        for (var a = 0; a < align.length; a++) {
          if (family(align[a].form) === fam &&
              (a === 0 || align[a].p >= WA.ASSIGN_ALIGN_STRONG_P)) { ok = true; break; }
        }
      }
      if (!ok && (senses.direct[w] || senses.direct[fam])) ok = true;
      if (!ok) return false;
    }
    return true;
  }

  /** Where in the line's English words `text` occurs, as start indexes. */
  function textSpots(en, text) {
    var words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
    var out = [];
    if (!words.length) return out;
    var found = 0;
    for (var k = 0; k + words.length <= en.length; k++) {
      var hit = true;
      for (var w = 0; w < words.length; w++) {
        if (String(en[k + w]).toLowerCase() !== words[w]) {
          hit = false;
          break;
        }
      }
      if (hit) out.push(k);
      found++;
      if (found > 4000) break;
    }
    return out;
  }

  /**
   * Whether the line's own placed words leave room for `text` as a rendering
   * of `word`. The placed words bracket every unplaced token: between the
   * English position of the last word placed before it and the first placed
   * after it lies the stretch of translation this token can honestly be
   * read in. An answer that occurs in this line only outside that stretch is
   * a rendering taken from a neighbour's clause — הרגל reading "kick" out of
   * "not to butt, push, bite, trample, or kick", בדרך reading "break" out of
   * the verb before it. Answers whose English is nowhere in this line are
   * left alone: nothing here contradicts them, and blanking those would cost
   * the honest dictionary and book-wide readings further down the ladder.
   */
  function lineRegionAllows(word, text, lineOcc) {
    if (!WA.ASSIGN_REGION_GUARD || !lineOcc || !lineOcc.hebrew || !text) return true;
    var he = NS.hebrewTokens(lineOcc.hebrew);
    var en = englishTokens(lineOcc.literal || lineOcc.english || '');
    if (he.length < 4 || en.length < 4) return true;
    var assigned = assignmentFor(null, lineOcc);
    var anchors = [];
    for (var t in assigned) {
      if (t === word) continue;
      var a = assigned[t];
      if (!a || typeof a.pos !== 'number' || typeof a.row !== 'number') continue;
      anchors.push({ i: a.row, j: a.pos });
    }
    // Two anchors say nothing: the "region" between them is wherever the
    // translation happens to have put two words.
    if (anchors.length < 3) return true;
    var spots = textSpots(en, text);
    if (!spots.length) return true;
    var last = String(text).trim().split(/\s+/).filter(Boolean).length - 1;
    var placed = false;
    for (var i = 0; i < he.length; i++) {
      if (he[i] !== word) continue;
      placed = true;
      var lo = 0;
      var hi = en.length - 1;
      for (var k = 0; k < anchors.length; k++) {
        var an = anchors[k];
        if (an.i < i) {
          if (an.j + 1 > lo) lo = an.j + 1;
        } else if (an.i > i) {
          if (an.j - 1 < hi) hi = an.j - 1;
        }
      }
      // No room between its neighbours: the line is crowded and says nothing.
      if (lo > hi) return true;
      for (var p = 0; p < spots.length; p++) {
        if (spots[p] >= lo && spots[p] + last <= hi) return true;
      }
    }
    return !placed;
  }

  // The function words a rendering may be, and never the whole of a content
  // word's rendering: a participle wearing the article (השופך, המוציא) is a
  // verb, so "out" - the particle of its own verb - is not its rendering.
  var BARE_FUNCTION = Object.create(null);
  ('the of and in on out to for with that a an by from at as is was were be been being it this these those which who whom whose he she they you i we not no all any his her their its my your our one there here now then so if when what how why').split(' ')
    .forEach(function (w) { BARE_FUNCTION[w] = true; });

  /**
   * A definite participle is "the one who ..." - the article plus a verb form
   * used as a noun. Its rendering is participial ("says" never is), so a bare
   * finite verb beside it belongs to another word of the line: Mishneh Torah's
   * "the one who enters" takes "says" from the אומר next to it, and the reader
   * is told the wrong thing about the word he touched. Only the shape is
   * judged, and only for a single-word answer, so a phrase is untouched.
   */
  function definiteParticipleVerbMismatch(word, primary) {
    if (!WA.DEFINITE_VERB_GATE) return false;
    if (!primary || !primary.text) return false;
    if (!word || word.charAt(0) !== '\u05d4' || word.length < 4) return false;
    var text = String(primary.text).toLowerCase().trim();
    if (!text || text.indexOf(' ') >= 0) return false;
    if (text.slice(-3) === 'ing') return false;
    if (!ASSIGN_VERBISH[text]) return false;
    // Third person and past only. The participle rule is about a verb that
    // belongs to the token beside this one, and that is the shape those take
    // (says, commanded). An imperative or a bare "go" is how a translator
    // renders a participle of instruction, and Gemara lines are full of them.
    if (text.slice(-1) === 's' || text.slice(-2) === 'ed') return true;
    return !!VERB_PAST[text];
  }

  // The irregular pasts a line puts beside a participle.
  var VERB_PAST = Object.create(null);
  ('said put gave made took came went saw knew wrote spoke ate drank ran sat stood found held brought ' +
    'thought told became began kept left meant met paid read sent heard built')
    .split(' ').forEach(function (w) { VERB_PAST[w] = true; });

  function functionWordMismatch(word, primary) {
    if (!WA.FUNCTION_MISMATCH) return false;
    if (!primary || !primary.text) return false;
    // Only the definite form: ה+verb is the participle that wears the article,
    // where the bare verb of the line (יצא, "went out") is a different case.
    if (!word || word.charAt(0) !== 'ה' || word.length < 4) return false;
    if (isParticleOnlyToken(word) || glossFor(word)) return false;
    var words = String(primary.text).toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length !== 1) return false;
    return !!BARE_FUNCTION[words[0]];
  }

  function assignmentPrecisionBlocked(word, primary, lineOcc) {
    if (!precisionOn()) return false;
    if (!primary || !primary.text) return false;
    if (functionWordMismatch(word, primary)) return true;
    if (definiteParticipleVerbMismatch(word, primary)) return true;
    var text = String(primary.text).toLowerCase();
    var words = text.split(/\s+/).filter(Boolean);
    if (isObjectMarkerToken(word)) return true;
    if (isParticleOnlyToken(word)) {
      var pStem = particleStemFor(word);
      var gloss = glossFor(word) || (pStem ? glossFor(pStem) : null);
      var glossLower = gloss ? String(gloss).toLowerCase() : null;
      var glossWords = Object.create(null);
      if (glossLower) {
        glossLower.split(/\s+/).forEach(function (gw) { glossWords[gw] = true; });
      }
      var alts = particleAltsFor(word);
      if (pStem && !Object.keys(alts).length) alts = particleAltsFor(pStem);
      if (text === glossLower) return false;
      for (var i = 0; i < words.length; i++) {
        if (!glossWords[words[i]] && !alts[words[i]]) return true;
      }
      return false;
    }
    if (isDefiniteNounToken(word)) {
      for (var v = 0; v < words.length; v++) {
        if (looksVerbForDefiniteNoun(words[v])) return true;
      }
    }
    if (!isOneToken(word)) {
      for (var o = 0; o < words.length; o++) {
        if (words[o] === 'one') return true;
      }
    }
    if (lineOcc) {
      var assigned = assignmentFor(null, lineOcc);
      for (var tok in assigned) {
        if (tok !== word && words.indexOf(assigned[tok].text) >= 0) return true;
      }
      // The ordering rule, applied to the answer the line did not place.
      if (!lineRegionAllows(word, primary.text, lineOcc)) return true;
    }
    return !primarySupportedByTables(word, primary.text);
  }

  /**
   * Each candidate edge of one Hebrew row, measured against that row's
   * next-best *different* English word: "all … all" in one line is one
   * rendering at two positions, not an ambiguous word, so the margin is
   * against a different word and position — already inside the score —
   * decides between occurrences of the same one. Edges are appended to
   * `edges` with `.margin` set.
   */
  function edgeMargins(mine, en, edges) {
    var wordBest = Object.create(null);
    mine.forEach(function (e) {
      var w = en[e.j];
      if (wordBest[w] === undefined || e.s > wordBest[w]) wordBest[w] = e.s;
    });
    var topWord = null;
    var top1 = -6;
    var top2 = -6;
    for (var wb in wordBest) {
      if (wordBest[wb] > top1) {
        top2 = top1;
        top1 = wordBest[wb];
        topWord = wb;
      } else if (wordBest[wb] > top2) {
        top2 = wordBest[wb];
      }
    }
    mine.forEach(function (e) {
      e.margin = e.s - (en[e.j] === topWord ? top2 : top1);
      edges.push(e);
    });
  }

  /**
   * The highest-scoring non-crossing subset of `sorted`.
   *
   * `sorted` holds candidate edges in increasing Hebrew order (and, within a
   * row, increasing English order). A set of edges is non-crossing when both
   * orders advance together, which is what makes it a reading of the line:
   * rows may be skipped, columns may be skipped, and no English word is used
   * twice. The dynamic program keeps, for every English column, the best
   * chain ending there; a new edge extending column `j` continues the best
   * chain ending strictly before `j`, so the no-crossing rule is the
   * recurrence rather than a repair applied afterwards. A Fenwick tree answers
   * that prefix question in log m, so the cost is proportional to the
   * evidence edges, not to the passage's area, and a chapter-sized segment
   * matches in the time the dense matrix used to take.
   *
   * An edge contributes its score less the cost of leaving the row null — the
   * same accounting as the null columns in the round-two matcher — so a word
   * the line does place is never dropped for scoring below zero, and a pairing
   * that only buys its way by pushing a neighbour off its word is.
   */
  function monotoneEdges(sorted, m, floor, cap, share) {
    var treeV = [];
    var treeE = [];
    for (var t = 0; t <= m; t++) {
      treeV.push(0);
      treeE.push(-1);
    }
    // The best chain ending exactly at each column through a pairing that
    // owns the word there; this is the one reuse the matching allows.
    var ownV = [];
    var ownE = [];
    for (var t2 = 0; t2 < m; t2++) {
      ownV.push(-1);
      ownE.push(-1);
    }
    var chainV = [];
    var chainPrev = [];
    var bestV = -1;
    var bestE = -1;
    var k = 0;
    while (k < sorted.length) {
      var row = sorted[k].i;
      var first = k;
      // Queries read the tree as it stood before this row, so two pairings of
      // one Hebrew word cannot chain from each other; the row's own entries
      // go in together once it is done.
      while (k < sorted.length && sorted[k].i === row) {
        var e = sorted[k];
        var v = 0;
        var arg = -1;
        for (var x = e.j; x > 0; x -= x & -x) {
          if (treeV[x] > v) {
            v = treeV[x];
            arg = treeE[x];
          }
        }
        if (share && e.owned && ownV[e.j] > v) {
          v = ownV[e.j];
          arg = ownE[e.j];
        }
        var credit = e.s - floor;
        if (cap && credit > cap) credit = cap;
        chainV.push(v + credit + 0.002 * e.s);
        chainPrev.push(arg);
        if (chainV[k] > bestV) {
          bestV = chainV[k];
          bestE = k;
        }
        k++;
      }
      for (var u = first; u < k; u++) {
        var edge = sorted[u];
        for (var y = edge.j + 1; y <= m; y += y & -y) {
          if (chainV[u] > treeV[y]) {
            treeV[y] = chainV[u];
            treeE[y] = u;
          }
        }
        if (share && edge.owned && chainV[u] > ownV[edge.j]) {
          ownV[edge.j] = chainV[u];
          ownE[edge.j] = u;
        }
      }
    }
    var picked = [];
    while (bestE >= 0) {
      picked.push(sorted[bestE]);
      bestE = chainPrev[bestE];
    }
    picked.reverse();
    return picked;
  }

  /** Fill `out` with the best non-crossing subset of `edges`. */
  function applyMonotone(he, en, edges, out, m) {
    var keep = [];
    for (var i = 0; i < edges.length; i++) {
      if (edges[i].margin >= WA.ASSIGN_MIN_MARGIN) keep.push(edges[i]);
    }
    keep.sort(function (a, b) {
      return a.i - b.i || a.j - b.j;
    });
    var picked = monotoneEdges(keep, m, WA.ASSIGN_NULL_T, WA.ASSIGN_MONOTONE_CAP,
      WA.ASSIGN_MONOTONE_SHARE_OWNED);
    for (var t = 0; t < picked.length; t++) {
      var e = picked[t];
      var token = he[e.i];
      // A repeated token keeps its strongest answer, not whichever of its
      // occurrences the matching happened to list first.
      if (!out[token] || e.s > out[token].score) {
        out[token] = { text: en[e.j], score: e.s, margin: e.margin, pos: e.j, row: e.i };
      }
    }
    return picked;
  }

  /**
   * Long passages: evidence edges only, matched monotonically when
   * WA.ASSIGN_MONOTONE is on and greedily strongest-first when it is off.
   *
   * A candidate edge exists only where some source actually links the pair
   * (alignment entry, lexicon form, dictionary sense or lemma sense, or a
   * particle's gloss/alternate present in the line), inside a window
   * around the word's expected position — gloss and alternate matches are
   * exempt from the window, because a particle's rendering is known
   * wherever in a long passage the translator put it. Edges are taken in
   * descending score order, each English word once, each Hebrew word
   * once, under the same floor and margin gates as the dense assignment;
   * the margin is against the word's next-best evidence edge. The dense
   * matrix is never built, so a chapter-sized segment costs in proportion
   * to its evidence edges, not to the square of its length.
   */
  function assignmentLong(he, en, rowFor, out) {
    var n = he.length;
    var m = en.length;
    var positions = Object.create(null);
    var positionsFam = Object.create(null);
    en.forEach(function (w, j) {
      (positions[w] = positions[w] || []).push(j);
      var fam = family(w);
      (positionsFam[fam] = positionsFam[fam] || []).push(j);
    });
    var win = Math.max(WA.ASSIGN_LONG_WINDOW || 35, Math.min(120, Math.round(0.04 * m)));
    var edges = [];
    // Per-row dedupe of English positions by stamp, so a chapter of
    // occurrences costs no fresh object per Hebrew word.
    var seenStamp = [];
    for (var v0 = 0; v0 < m; v0++) seenStamp.push(0);
    var stamp = 0;
    for (var i = 0; i < n; i++) {
      var row = rowFor(he[i]);
      if (row.objectMarker) continue;
      var expected = n > 1 ? (i * (m - 1)) / (n - 1) : (m - 1) / 2;
      var mine = [];
      stamp++;
      var candWords = row.candWords;
      for (var ci = 0; ci < candWords.length; ci++) {
        var word = candWords[ci].w;
        var owns = !!(row.glossWords[word] || row.alts[word]);
        if (ASSIGN_STOP[word] && !owns) continue;
        // The family list holds the word's own occurrences plus its
        // inflected forms ("arouse"/"rouses"), which is everything an
        // evidence word can match in this line.
        var list = positionsFam[candWords[ci].f] || positions[word];
        if (!list) continue;
        for (var t = 0; t < list.length; t++) {
          var j = list[t];
          if (!owns && Math.abs(j - expected) > win) continue;
          if (seenStamp[j] === stamp) continue;
          seenStamp[j] = stamp;
          var s = pairScore(row, i, j, en[j], n, m);
          if (s < WA.ASSIGN_NULL_T) continue;
          mine.push({ i: i, j: j, s: s, owned: owns });
        }
      }
      if (!mine.length) continue;
      edgeMargins(mine, en, edges);
    }
    if (WA.ASSIGN_MONOTONE) {
      applyMonotone(he, en, edges, out, m);
      return;
    }
    edges.sort(function (x, y) {
      return y.s - x.s || y.margin - x.margin || x.i - y.i || x.j - y.j;
    });
    var usedHe = [];
    var usedEn = [];
    for (var u = 0; u < n; u++) usedHe.push(false);
    for (var v = 0; v < m; v++) usedEn.push(false);
    var answered = Object.create(null);
    edges.forEach(function (e) {
      if (usedHe[e.i] || usedEn[e.j] || answered[he[e.i]]) return;
      if (e.margin < WA.ASSIGN_MIN_MARGIN) return;
      usedHe[e.i] = true;
      usedEn[e.j] = true;
      answered[he[e.i]] = true;
      out[he[e.i]] = { text: en[e.j], score: e.s, margin: e.margin };
    });
  }

  /**
   * The same assignment as the build before the precision round: the
   * passage's own pairing, one-to-one, with only the score floor and the
   * margin. This is what "more answers" runs.
   * Only pairs the passage supports survive: a pair must clear the score floor
   * and beat the same word's next-best English word by the margin. Everything
   * else is left out, so a partly matched passage still answers the words it
   * can and leaves the rest to the passage view.
   */
  function assignmentForAnswers(chunk, lineObj) {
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
        s += (pos <= WA.ASSIGN_WINDOW ? 1.0 : 0) - 0.8 * pos;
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
  /**
   * Forget every answer cached under the current mode. The two modes pair a
   * passage differently, so a cached assignment from one mode must never
   * answer for the other: the settings switch calls this before repainting.
   */
  WA.clearCaches = function () {
    for (var k in ASSIGN_CACHE) delete ASSIGN_CACHE[k];
    clearAssignRows();
    senseTokenCache = Object.create(null);
    senseTokenCacheSize = 0;
  };

  /** The assignment for the reader's chosen mode. */
  function assignmentFor(chunk, lineObj) {
    return precisionOn() ? assignmentForPrecise(chunk, lineObj) : assignmentForAnswers(chunk, lineObj);
  }

  function assignmentForPrecise(chunk, lineObj) {
    var key = lineObj.hebrew + '\u0000' + (lineObj.literal || lineObj.english || '');
    if (ASSIGN_CACHE[key]) return ASSIGN_CACHE[key];
    var out = Object.create(null);
    var he = NS.hebrewTokens(lineObj.hebrew);
    // Every word of the line is a candidate, grammar words included: a particle's
    // answer ("not", "which", "upon") is one of them, and dropping them made every
    // particle blank or wrong. Grammar words are instead barred per-pair in
    // pairScore above, which is what keeps precision.
    var en = englishTokens(lineObj.literal || lineObj.english || '');
    ASSIGN_CACHE[key] = out;
    if (!he.length || !en.length) return out;
    var n = he.length;
    var m = en.length;
    var rowCache = Object.create(null);
    var lightRows = n > 1200;
    function rowFor(token) {
      var row = rowCache['k' + token];
      if (!row) {
        row = assignmentRow(token, lightRows);
        rowCache['k' + token] = row;
      }
      return row;
    }
    if (n > 40 || m > 60) {
      assignmentLong(he, en, rowFor, out);
      return out;
    }
    var S = [];
    var i;
    var j;
    for (i = 0; i < n; i++) {
      var row = rowFor(he[i]);
      var scores = [];
      for (j = 0; j < m; j++) scores.push(pairScore(row, i, j, en[j], n, m));
      S.push(scores);
    }
    if (WA.ASSIGN_MONOTONE && WA.ASSIGN_MONOTONE_SHORT) {
      // The same evidence, matched in order: a word may not reach past a
      // neighbour's rendering, and the line decides which candidate each row
      // keeps by looking at the whole reading rather than one row at a time.
      // Off by default — see WA.ASSIGN_MONOTONE_SHORT for the measurement.
      var edges = [];
      for (i = 0; i < n; i++) {
        var mrow = rowFor(he[i]);
        var mine = [];
        for (j = 0; j < m; j++) {
          if (S[i][j] < WA.ASSIGN_NULL_T) continue;
          mine.push({
            i: i,
            j: j,
            s: S[i][j],
            owned: !!(mrow.glossWords[en[j]] || mrow.alts[en[j]]),
          });
        }
        edgeMargins(mine, en, edges);
      }
      applyMonotone(he, en, edges, out, m);
      return out;
    }
    // Hebrew rows against English columns plus one null column per row,
    // scored at the floor: a row the passage cannot place honestly is
    // matched to null inside the optimisation, so it cannot steal a word
    // on its way to a forced pairing that is then filtered out. Taking
    // the null option costs exactly the floor, so no surviving real
    // pairing scores below it.
    var cost = [];
    for (i = 0; i < n; i++) {
      var crow = [];
      for (j = 0; j < m; j++) crow.push(-S[i][j]);
      for (j = 0; j < n; j++) crow.push(-WA.ASSIGN_NULL_T);
      cost.push(crow);
    }
    var pairs = hungarian(cost);
    for (var k = 0; k < pairs.length; k++) {
      var ii = pairs[k][0];
      var jj = pairs[k][1];
      if (jj >= m) continue;
      var score = S[ii][jj];
      if (score < WA.ASSIGN_NULL_T) continue;
      // The margin is against the next-best *different* English word, not
      // the next occurrence of the same one: "all … all" in one line does
      // not make "all" ambiguous, its position does the choosing.
      var alt = -99;
      for (var c = 0; c < m; c++) if (en[c] !== en[jj] && S[ii][c] > alt) alt = S[ii][c];
      var margin = score - alt;
      if (margin < WA.ASSIGN_MIN_MARGIN) continue;
      // A repeated token keeps its strongest answer, not whichever of its
      // occurrences the solver happened to list first.
      if (!out[he[ii]] || score > out[he[ii]].score) {
        out[he[ii]] = { text: en[jj], score: score, margin: margin, pos: jj, row: ii };
      }
    }
    return out;
  }
  WA.assignmentFor = assignmentFor;

  // The Bavli's own grammar words: a translation renders these with the small
  // words it uses on every line, so the alignment tables almost never place
  // them and the reader is left with a blank on the words that carry the
  // argument. The list is hand-checked, and an answer is only ever given when
  // the reader's own line carries that rendering (see the rung in `analyse`).
  var ARAMAIC_FUNCTION = {
    'נמי': ['also', 'too'],
    'אלא': ['but', 'rather', 'except'],
    'אי': ['if'],
    // Words whose first letters look like a prefix but are part of the word.
    // ודאי was being read as אי with a ו and a ד in front of it, and answered
    // "if" on Mishneh Torah lines; הלה as לה, and answered "it".
    'ודאי': ['certainly', 'surely', 'definitely'],
    'הלה': ['that', 'that one'],
    'כדין': ['as required', 'as is proper', 'according to law'],
    'האי': ['this'],
    'דהאי': ['this'],
    'כלה': ['finished', 'completed', 'bride'],
    'מלה': ['circumcised'],
    'ליה': ['him', 'it'],
    'לה': ['her', 'it'],
    'ביה': ['it', 'him'],
    'גבי': ['with', 'regarding', 'concerning'],
    'תנאי': ['condition', 'stipulation'],
    'דכתיב': ['written', 'as it is written'],
    'דתניא': ['taught', 'it was taught'],
    'מאי': ['what'],
    'במאי': ['what', 'with what'],
    'היכי': ['how'],
    'אמאי': ['why'],
    'מידי': ['something', 'anything'],
    'הכי': ['so', 'thus'],
    'השתא': ['now'],
    'דאמר': ['said', 'says'],
    'אמרי': ['say', 'said'],
    'רבנן': ['rabbis', 'sages'],
    'מתניתין': ['mishna'],
    'ברייתא': ['baraita'],
    'הלכתא': ['halakha', 'law'],
    'פליגי': ['disagree', 'dispute'],
    'קמיפלגי': ['disagree', 'dispute'],
    'מיתיבי': ['objected', 'raises'],
    'תיובתא': ['objection'],
    'קושיא': ['difficulty', 'question'],
    'דהא': ['since', 'as'],
    'והא': ['but', 'behold'],
    'לאפוקי': ['exclude', 'to exclude'],
    'איכא': ['there is', 'there are'],
    'ליכא': ['there is not', 'there is no'],
    'הוה': ['was', 'is'],
    'הוי': ['is', 'was', 'be'],
    'צריך': ['needs', 'requires', 'required'],
    'אסור': ['forbidden', 'prohibited'],
    'מותר': ['permitted', 'allowed'],
    'חייב': ['liable', 'obligated'],
    'פטור': ['exempt'],
    'קאמר': ['says', 'said'],
    'תנו': ['taught', 'we learned'],
    'שמעינן': ['we learned'],
    'משמע': ['it means', 'implies']
,
    // The Bavli's own common blanks: the transliterated objects and the
    // yeshiva vocabulary this translation keeps in Aramaic.
    'עמוד': ['rise', 'standing', 'pillar'],
    'מחיצה': ['mechitzah', 'partition'],
    'גויל': ['gvil'],
    'טפח': ['tefach', 'handbreadth'],
    'מאימתי': ['from what time', 'since when'],
    'מברך': ['recites', 'blesses'],
    'לפניה': ['before it'],
    'לאחריה': ['after it'],
    'שמע': ['shema'],
    'קאי': ['stands'],
    'ראיה': ['proof', 'evidence'],
    'שיעלה': ['the rise of', 'rises'],
    'בשבת': ['on the Sabbath', 'the Sabbath', 'on Shabbat'],
    'היה': ['was', 'it was'],
    'תני': ['we learned', 'taught', 'it was taught'],
    'תקנתא': ['ordinance', 'enactment', 'remedy'],
    'יהודה': ['Yehudah', 'Judah'],
    'ליום': ['for the day', 'to the day'],
    'הרביעי': ['fourth', 'the fourth', "Wednesday"],
    'שהן': ['that they are', 'they are'],
    'רב': ['Rav', 'rabbi'],
    'לחוץ': ['outside', 'to the outside'],
    'בעל': ["homeowner"],
    'ונתן': ["placed"],
    'ממש': ["itself"],
    'פסולה': ["not valid"],
    'מבוי': ["alley"],
    'הכל': ["Everyone", "everyone"],
    'רגל': ["Trampling", "regel"],
    'מכליא': ["fully consumes"],
    'ממילא': ["by its own volition"],
    'יגף': ["gores"],
    'חשיבא': ["significant"],
    'הכניסה': ["day of gathering"],
    'הבית': ["homeowner"],
    'חל': ["falls"],
    'ומוקפות': ["walled places"],
    'קרי': ["characterized as"],
    'מהן': ["some"],
    'תו': ["furthermore"],
    'לילך': ["to move"],
    'חיים': ["animating spirit"],
    'הרי': ["characteristics"],
    'בהן': ["them"],
    'הבא': ["has intercourse", "has connection"],
    'אחות': ["sister"],
    'אבות': ["generative categories"],
    'כיוצא': ["covered under", "alike"],
    'מכלל': ["implied"],
    'הדדי': ["simultaneously"],
    'בהדי': ["simultaneously"],
    'שדרכן': ["are wont to"],
    'שנא': ["difference", "differentiate"],
    'כהרי': ["similar to"],
    'אב': ["generative category", "primary category"],
    'תולדה': ["derivative category", "subcategory"],
    'המבעה': ["consumer"],
    'עביד': ["performs"],
    'עשאן': ["performed"],
    'הא': ["that which"],
    'והמפטם': ["compounds"],
    'ישבע': ["swears"],
    'שאין': ["does not", "doesn't"],
  };

  // Batch v1.1.75 (wider Bavli, fourth round): ממש "itself" (נגהי ממש = "morning"
  // itself), בעל "homeowner" (בעל הבית, the same answer the token הבית gives),
  // ונתן "placed" (ונתן לתוך ידו = "placed into the hand of"). 645/928 -> 654/928.
  // Measured wrong and left out: נזק "Damages" - the family match fires on any line
  // with "do damage" (Bava Kamma 1:4, where the translation folds it away).

  // Batch v1.1.74 (wider Bavli, third round): פסולה "not valid" (סוכה ...
  // פסולה = "is not valid"), מבוי "alley", הכל "Everyone" (הכל שוחטין =
  // "Everyone slaughters"). 12-tractate sample 638/928 -> 645/928.

  // Batch v1.1.73 (Bava Kamma 3:6, 3:10): שנא gains "differentiate" - "we don't
  // differentiate between complete consumption and partial". 378/633 -> 386/633.

  // Batch v1.1.72 (Bava Kamma, chapters 2-3 on a 40-segment sample):
  // רגל/הרגל "Trampling" where the translation names the category and "regel"
  // where it transliterates it, מכליא "fully consumes" (מכליא קרנא), ממילא
  // "by its own volition" (הא דאזיל ממילא). 362/633 -> 378/633.

  // Batch v1.1.71 (Bava Kamma, chapters 1-2 on a 24-segment sample):
  // יגף "gores" (כי יגף = "If an ox gores"), חשיבא "significant" (הך דהוה במשכן
  // חשיבא = "that which was a significant labor in the Tabernacle").
  // Bava Kamma 264/400 -> 268/400.

  // Batch v1.1.70 (Bava Kamma): אב gains "primary category" (Bava Kamma 1:9
  // "a labor that is its primary category", 2:1 "a Primary category can make
  // people and vessels impure") and כיוצא gains "alike" (תולדותיהן לאו כיוצא בהן
  // = "the derivatives are not alike the original"). 12-seg sample 321 -> 326.

  // Batch v1.1.69 (wider Bavli, second round): הכניסה "day of gathering"
  // (כפרים מקדימין ליום הכניסה), הרביעי gains "Wednesday" beside "fourth"
  // (בתולה נשאת ליום הרביעי = "A virgin is married on Wednesday").
  // 12-tractate sample 630/928 -> 638/928.

  // Batch v1.1.68 (wider Bavli): הבית "homeowner" (בעל הבית), חל "falls"
  // (חל להיות ארבעה עשר בשני = "If the fourteenth falls on Monday"), ומוקפות
  // "walled places" (ומוקפות חומה). 12-tractate sample 609/928 -> 630/928.

  // Batch v1.1.67: the same two tractates, one round further - הבא "has intercourse",
  // אחות "sister", הרי "characteristics" (לא הרי ... כהרי), בהן/שבהן "them", לילך "to move",
  // חיים "animating spirit" (רוח חיים), קרי "characterized as", מהן "some", תו "furthermore".
  // Bava Kamma 86/134 -> 93/134, Keritot 129/191 -> 137/191. לא "no" was measured wrong
  // (it fired in Exodus 2:3 on "no longer") and is deliberately absent.

  // Batch v1.1.66 (Bava Kamma + Keritot, the tractates the user asked for):
  // שנא "difference" (לא שנא = "There is no difference"), כהרי "similar to",
  // אב/אבות "generative category/categories", תולדה "derivative category",
  // המבעה "consumer", עביד "performs", עשאן "performed", כיוצא "covered under",
  // מכלל "implied", הדדי/בהדי "simultaneously" (the pair בהדי הדדי renders so),
  // שדרכן "are wont to", הא "that which" (הא דתנן), והמפטם "compounds".
  // Bava Kamma 57/134 -> 86/134, Keritot 123/191 -> 129/191 on an 8-segment
  // sample, every added row judged against its own line.

  // The Tanach's structural words, hand-checked against the pack's own lines
  // (the Koren text of the five Chumashim). Every one of these is left blank by
  // the per-book statistics and by all four shipped tables, and together they
  // are a large share of the Chumash's blanks: ויהי alone is the commonest blank
  // word in the Torah. A word is answered only with a phrase this line already
  // uses, so the answer is always something the reader can find in front of
  // them, and the list holds only renderings this translation really gives.
  var TANACH_STRUCTURAL = {
    'ויהי': ['there was', 'it became', 'and there was', 'and it became', 'it came to pass', 'and it came to pass', 'he became', 'she became', 'it was', 'and it was'],
    'ויהיו': ['there were', 'and there were', 'they became', 'these were'],
    'שמות': ['names'],
    'שמת': ['names', 'names of', 'the names of'],
    'פני': ['surface of', 'face of', 'surface', 'face', 'presence of', 'presence'],
    'בני': ["B'nei", 'B’nei', 'Bnei', 'sons of', 'the sons of', 'bnei'],
    'למטה': ['for each tribe', 'per tribe', 'for the tribe of', 'of the tribe of', 'a rod', 'downward', 'below'],
    'מבן': ['from twenty years old', 'from twenty', 'from the age of', 'from age'],
    'לכם': ['to you', 'for you', 'yours'],
    'אלהים': ['elohim', 'god', 'rulers', 'judges'],
    'ההוא': ['that'],
    'למינה': ['of its kind', 'according to its kind', 'its kind', 'after its kind'],
    'למינהם': ['of their kind', 'according to their kinds', 'their kind'],
    'ישראל': ['israel', 'yisrael', 'yisroel', 'israelites', 'bnei yisroel', 'bnei yisrael', 'jewish'],
    'נפש': ['living creature', 'creature', 'soul', 'person', 'life'],
    'חיה': ['living', 'animal', 'creature'],
    'אשה': ['woman', 'wife', 'women'],
    'מנחה': ['meal-offering', 'meal offering', 'offering', 'gift'],
    'עלה': ['burnt-offering', 'burnt offering', 'offering'],
    'על': ['on', 'upon', 'about', 'over'],
    'דבר': ['told', 'spoke', 'thing', 'matter', 'word'],
    'ריח': ["fragrance", "scent", "smell", "odor", "savour", "savor", "pleasing odor"],
  };

  // The Mishneh Torah's formulaic words. This translation says "It is an
  // affirmative precept", "of the Sages", "is obligated" - a fixed vocabulary
  // the per-book statistics never reach, and the reason half its words are
  // blank. Same rule as the Tanach table: the line has to carry the rendering.
  var MT_STRUCTURAL = {
    // Words that reached the table only through its prefix strip, where the
    // stripped form was a different word: כשהוא read as שהוא ("which is" for
    // "when it is"), כדין as דין ("rule"), לשלם as שלם ("paid" for "to pay"),
    // למכר as מכר ("sold" for "to sell").
    // The commonest blanks of the Mishneh Torah sample, each with the rendering
    // this translation really uses (checked against its own lines).
    // Batch v1.1.65: the book names inside verse citations - ויקרא "Leviticus",
    // שמות "Exodus", במדבר "Numbers", דברים "Deuteronomy" (the translation writes
    // "(Leviticus 12:3)"), שנאמר "as it is written", מפי "from the Oral Tradition"
    // (מפי השמועה). +36 on the first 30 books at 3 segs each, every row judged.
    // Batch v1.1.64: כל "whoever" (כל השומע = "Whoever hears"), חיב only in the
    // phrase "under an/the obligation" (bare "obligation" fired on חובתו lines and
    // was wrong), כלן "all" (כל הברכות כלן = "All blessings"), ואמר "told/telling",
    // וכן "also", אף "although/even though", אינו "need not" (אינו צריך = "need not"),
    // עליו "for which" (שמברכין עליו = "that for which it is recited").
    // The old-style English of the first books of the Mishneh Torah (Foundations,
    // Torah Study, Repentance, Prayer, Sabbath): "obliged", "mandatory",
    // "whenceonward", "thereafter" - none of which the earlier entries listed.
    // "עשה תשובה" is "repented", not "mandatory": the strip from שעשה must not
    // reach the עשה entry either.
    // Forbidden Foods, Marriage, Oaths, Sales, Slaves, Mourning.
    // Damages, Theft, Robbery, Hiring, Borrowing, Neighbors.
    // Plaintiff and Defendant, Testimony, Sanhedrin, Kings, Rebels, Injuries.
    // Divorce, Levirate Marriage, Vows, Naziriteship, Eruvin, Immersion Pools.
    // Tithes, Heave Offerings, First Fruits, Second Tithes, Sheqel Dues, Firstlings.
    // Sabbatical Year, Fasts, Shofar, Red Heifer, Substitution, Appraisals.
    // Defilement of Foods, Other Sources of Defilement, Bed or Seat, Immersion Pools,
    // Vessels, Trespass.
    // The offerings: Daily, Festival, Paschal, Sacrificial Procedure, Rendered
    // Unfit, Things Forbidden on the Altar.
    // The Temple, its vessels, admission, forbidden intercourse, human
    // dispositions, tefillin.
    // Leprosy, corpse defilement, the remaining offerings, leaven, the murderer.
    // New Month, Esther/Hanukkah, foreign worship, fringes, the Shema, Yom Kippur service.
    // Positive/Negative Mitzvot, the Overview, Sotah, Virgin Maiden, Order of Prayer.
    // Creditor and Debtor, Diverse Species, Gifts to the Poor, Inheritances,
    // Naziriteship.
    // Merged: duplicate keys collapsed (the last one used to win silently).
    'מצות': ["precept", "commandment", "mitzvah"],
    'מצוה': ["precept", "commandment", "mitzvah"],
    'ומצוה': ["and a precept", "and a commandment"],
    'עשה': ["affirmative", "positive", "mandatory commandment"],
    'לאו': ["prohibition", "negative", "negative precept"],
    'לברך': ["to say", "to bless", "to recite"],
    'מברך': ["recites", "blesses", "recite", "bless"],
    'מברכין': ["recite", "bless"],
    'ברכה': ["blessing"],
    'ברכות': ["blessings"],
    'אכילת': ["eating"],
    'אכילה': ["eating"],
    'דברים': ["words", "things", "matters"],
    'ואינו': ["and it is not", "but it is not", "and he is not", "neither", "and is not"],
    'אינו': ["is not", "he is not", "it is not", "need not"],
    'חיב': ["obliged", "is obligated", "is liable", "must", "is required", "under the obligation", "under an obligation"],
    'חייב': ["is obligated", "is liable", "must", "is required"],
    'חיבין': ["obliged", "are obligated", "are liable", "must"],
    'אלא': ["but", "rather", "except", "only", "unless", "however"],
    'כן': ["so", "thus"],
    'כך': ["so", "thus"],
    'שבע': ["satisfied", "seven"],
    'אכל': ["eat", "eats", "ate"],
    'על': ["about", "upon", "on"],
    'אחר': ["after", "other", "another"],
    'ואחר': ["and after", "after", "thereafter"],
    'יהנה': ["derives benefit", "benefits", "enjoys"],
    'נהנה': ["derives benefit", "benefits"],
    'הנהנה': ["derives benefit", "benefits", "one who derives benefit"],
    'ההניה': ["enjoyment", "benefit"],
    'אפלו': ["even"],
    'ואפלו': ["even"],
    'שהוא': ["that it is", "which is", "that he is", "that he", "he is"],
    'כשהוא': ["when it is", "when he is"],
    'כדין': ["according to law", "as the law requires", "as required"],
    'לשלם': ["to pay", "pay"],
    'למכר': ["to sell", "sell"],
    'אם': ["mother", "if"],
    'טוב': ["good", "well"],
    'מה': ["what"],
    'אינה': ["is not"],
    'צריכה': ["unnecessarily", "needed", "requires", "needs"],
    'צריכין': ["require", "must", "need"],
    'לאחריה': ["after it", "afterwards"],
    'יעשה': ["does", "performs", "fulfill"],
    'אותה': ["it", "her"],
    'רבות': ["many", "numerous"],
    'מלין': ["circumcise", "circumcised"],
    'ואמר': ["and said", "says", "said", "told", "and told", "telling"],
    'וכן': ["similarly", "and so", "likewise", "so", "thus", "also", "so too"],
    'מי': ["whoever", "who", "anyone"],
    'בזה': ["in this", "with this", "regarding this", "thereby"],
    'הסת': ["sh'vuat hesset", "hesset", "sh'vuat heset", "heset"],
    'אף': ["also", "even", "although", "even though"],
    'בשבת': ["on the Sabbath", "the Sabbath"],
    'יצא': ["has fulfilled", "fulfilled", "fulfills", "left", "departs", "went out"],
    'יענה': ["responds", "respond", "answer"],
    'עצמו': ["himself"],
    'כיוצא': ["the like", "similar", "like", "similar to", "the like of"],
    'בין': ["between"],
    'שהיה': ["that was", "who was", "which was"],
    'אותן': ["them"],
    'הרי': ["this is", "behold", "it is", "they are", "is like"],
    'בהן': ["in them", "them"],
    'שעשה': ["did repent", "that he did", "that he performed"],
    'תעשה': ["prohibitive", "do not", "do", "shall do", "perform", "you shall do"],
    'שנאמר': ["saying", "as it is said", "for it is said", "as it says", "as it states", "as the verse states", "as it is written", "as stated"],
    'תשובה': ["repent", "repents", "repentance", "return"],
    'לפי': ["according to", "in accordance with"],
    'אלו': ["these", "those"],
    'בית': ["house", "the house", "temple", "court", "the court"],
    'למדו': ["teach", "teaches"],
    'בזדון': ["presumptuously", "presumptuous", "wilfully", "intentionally", "deliberately"],
    'טהורה': ["kosher", "pure", "clean", "ritually pure"],
    'אמורים': ["spoken of", "mentioned", "stated"],
    'למעלה': ["above", "upward"],
    'ישראל': ["Israel", "Yisrael", "israel", "jew", "jewish"],
    'בו': ["in it", "it", "with it", "therein"],
    'לו': ["to him", "him", "for him"],
    'במה': ["in what", "what"],
    'חברו': ["colleague", "his colleague", "fellow", "his fellow", "his neighbor", "his friend"],
    'פטור': ["not liable", "exempt", "is not liable"],
    'כגון': ["for example", "for instance", "such as"],
    'עמו': ["with him", "him", "his people"],
    'אומר': ["says", "said"],
    'שיהיה': ["that it be", "that he be"],
    'בה': ["in it", "it"],
    'הדבר': ["the matter", "the thing"],
    'גדול': ["high", "great", "large"],
    'תורה': ["Torah", "the Torah"],
    'בכל': ["in all", "in every"],
    'לי': ["to me", "me", "for me"],
    'עליו': ["on him", "about him", "upon him", "for it", "for which"],
    'מעמידין': ["appoint", "establish"],
    'שלא': ["unless", "that not", "so that not", "lest"],
    'גרה': ["cud", "chews the cud", "chew the cud", "the cud", "chews"],
    'פי': ["mouth", "by", "according to", "mouth of"],
    'כמין': ["resembles", "like", "as"],
    'שתבוא': ["come", "comes", "that comes"],
    'גוזרין': ["decree", "decreeing"],
    'שמתענין': ["fast", "that we fast"],
    'לגוף': ["itself", "for the body", "body"],
    'הגט': ["get", "bill of divorce", "divorce"],
    'בכתב': ["in writing", "written", "writing"],
    'חיה': ["game", "wild animal", "beast"],
    'שאל': ["borrows", "borrowed", "borrow"],
    'ששאל': ["that he borrowed", "who borrowed", "borrowed"],
    'זרעים': ["seeds", "species"],
    'המרכיב': ["grafts", "one who grafts", "grafts trees"],
    'גובין': ["collect", "collects", "collecting"],
    'מועד': ["mu'ad", "muad", "attested danger", "forewarned"],
    'נוהגת': ["observed", "applies", "is observed"],
    'המעריך': ["pledges", "the one who pledges"],
    'זה': ["this", "that"],
    'עלי': ["on me", "to me", "me"],
    'אין': ["there is not", "there is no", "no"],
    'או': ["or"],
    'לה': ["her", "to her", "to it", "for it"],
    'אבל': ["but", "however"],
    'תרומה': ["terumah", "the terumah"],
    'מתנות': ["presents", "gifts", "the gifts"],
    'בארץ': ["in the land", "in the Land", "in the land of israel"],
    'לארץ': ["to the land", "to the Land", "the land of israel", "to the land of israel"],
    'עולי': ["who ascended", "ascended", "who came up", "those who came up"],
    'ערך': ["airech", "arechim", "valuation", "the valuation"],
    'הבהרת': ["baheret"],
    'ספחת': ["sapachat"],
    'הפתוך': ["mixed", "mixed in"],
    'זוכין': ["acquire", "acquires", "merit"],
    'שזוכין': ["that they acquire", "they acquire", "acquire"],
    'תמורה': ["substitution", "transfer", "exchange"],
    'כשרה': ["fit", "valid", "perfect"],
    'לוקה': ["lashes", "is lashed"],
    'עושין': ["we do", "perform", "one does"],
    'בתוך': ["inside", "within"],
    'אותו': ["it", "him"],
    'היו': ["were", "they were"],
    'כמו': ["like", "as"],
    'שהמיר': ["who transfers", "that transfers"],
    'מקבל': ["susceptible", "contracts", "receives"],
    'עליהן': ["them", "upon them", "on them", "about them"],
    'כלים': ["keilim", "vessels", "utensils"],
    'כלי': ["keili", "vessel", "utensil"],
    'אדם': ["person", "man", "human", "adam"],
    'טמאה': ["impurity", "impure", "unclean"],
    'טמאת': ["impurity", "impure", "unclean"],
    'הראיה': ["the pilgrimage offering", "pilgrimage offering", "the appearance offering", "appearance", "to appear", "appearing"],
    'חל': ["falls", "occurs", "applies"],
    'מקטירין': ["offered on the altar", "burned on the altar", "offer up", "burn"],
    'להיות': ["to be", "be"],
    'ביום': ["on the day", "on that day", "on the day of", "the day"],
    'כשר': ["fit", "valid", "suitable"],
    'קדש': ["sanctuary", "holy", "consecrated"],
    'אותם': ["them", "those"],
    'דעות': ["tendencies", "opinions", "views"],
    'צרעת': ["tzara'at", "leprosy", "affliction"],
    'נגע': ["blemish", "affliction", "plague"],
    'עולה': ["burnt-offering", "burnt offering", "the burnt-offering"],
    'זבה': ["zavah", "the zavah"],
    'מראות': ["shades", "appearances", "hues"],
    'השאת': ["the se'et", "se'et", "si'ait"],
    'כוכבים': ["stars", "the stars"],
    'שלשים': ["thirty", "thirty days"],
    'אחד': ["one"],
    'מעט': ["slightly", "a little", "little"],
    'יראה': ["seen", "fear", "will see"],
    'עבודת': ["service", "worship", "the service of"],
    'זו': ["this", "that"],
    'תסתרי': ["seclude yourself", "you seclude yourself"],
    'קנוי': ["warning", "the warning"],
    'כלאים': ["mixed species", "mixed seeds", "mixing", "kilayim", "mixed kinds", "diverse kinds", "mixtures"],
    'כלאי': ["mixed species", "mixed seeds", "mixed", "kilayim", "diverse kinds"],
    'נמצא': ["found", "it follows", "it emerges", "it turns out", "is found"],
    'מהן': ["of them", "from them"],
    'לבעל': ["to the husband", "to the owner", "the husband"],
    'תקנו': ["ordained", "instituted", "enacted"],
    'דרך': ["manner", "way", "by way of"],
    'ודרך': ["and manner", "and way"],
    'הודיה': ["thanksgiving", "thanks"],
    'והודיה': ["and thanksgiving", "thanksgiving"],
    'בקשה': ["request", "supplication"],
    'לזכר': ["to mention", "to remember"],
    'הבורא': ["the creator"],
    'תמיד': ["always", "constantly", "continuous offering", "the continuous offering", "daily"],
    'מדברי': ["of the sages", "by the words of the sages", "of the scribes"],
    'ומדברי': ["of the sages", "by the words of the sages", "of the scribes"],
    'סופרים': ["sages", "scribes"],
    'חכמים': ["sages", "the sages"],
    'אסור': ["forbidden", "prohibited"],
    'מותר': ["permitted", "allowed"],
    'פטורים': ["are exempt"],
    'דין': ["law", "rule", "judgment"],
    'הדין': ["the law", "the rule"],
    'הלכה': ["halakha", "law"],
    'הלכות': ["laws", "halakhot"],
    'דבר': ["thing", "matter", "word", "something"],
    'טמא': ["impure", "unclean", "ritually impure"],
    'מתר': ["permitted", "allowed", "permissible", "permits"],
    'כל': ["all", "every", "any", "whoever"],
    'לכל': ["all", "to all", "for all"],
    'מעלה': ["chews", "brings up", "raises"],
    'מעלת': ["chews", "brings up", "bring up", "raises"],
    'שנתכון': ["was intended", "that was intended"],
    'שהרי': ["since", "for", "as"],
    'כתב': ["wrote", "writes", "written"],
    // וְחָיָה ("and he shall live") and וְחַיָּה ("and a wild animal") share this
    // unpointed form, and the bare "live" was matching the line's "living
    // thing" by family, answering a negation-of-meaning in Forbidden Foods 1:1.
    // Only the phrase renderings stand, which "living thing" cannot satisfy.
    'וחיה': ["and lives", "shall live", "shall he live", "live by"],
    'ספר': ["book", "scroll", "scribe"],
    'מצא': ["found", "finds"],
    'מין': ["kind", "species", "type"],
    'מביתו': ["from his house", "his house", "from his home", "his home"],
    'לפניו': ["before him", "before"],
    'עבר': ["transgressed", "passed", "committed"],
    'שעבר': ["that transgressed", "who transgressed", "that passed"],
    'הכפורים': ["atonement", "the atonement"],
    'עליהם': ["on them", "upon them", "about them"],
    'יום': ["day"],
    'תפלת': ["prayer", "the prayer of"],
    'התפלות': ["prayers", "the prayers"],
    'תעזב': ["forsake", "abandon", "leave"],
    'כרת': ["excision", "cut off"],
    'ועשה': ["and does", "and performs", "does"],
    'ודוי': ["confession", "confessing"],
    'מוסף': ["additional", "musaf"],
    'חמץ': ["leaven", "hametz", "leavened bread", "leavened"],
    'מפני': ["because of", "on account of", "due to", "before"],
    'מוציא': ["brings forth", "takes out", "removes"],
    'עשר': ["tithe", "ten", "rich"],
    'ידי': ["hands of", "hand of", "by"],
    'שמע': ["hear", "shema"],
    'מכת': ["plague", "striking", "beating"],
    'למחר': ["the next day", "tomorrow"],
    'התוקע': ["blows", "the one who blows"],
    'תוקעין': ["blow", "blow the shofar"],
    'תוקע': ["blows", "blow"],
    'תקע': ["blow", "blows"],
    'תרועת': ["teruah", "sounding", "blast"],
    'האוכל': ["eats", "one who eats"],
    'ארבעה': ["four"],
    'קודמין': ["precede", "take precedence", "come first", "takes precedence"],
    'קודם': ["precedes", "before", "prior"],
    'זרע': ["seed", "offspring", "descendants"],
    'השומר': ["the watchman", "the bailee", "watchman"],
    'שומר': ["watchman", "bailee", "guardian"],
    'היה': ["was", "would be", "is"],
    'הכל': ["everything", "all", "the whole"],
    'שמות': ["names", "Exodus"],
    'סוף': ["end", "ultimately"],
    'מת': ["died", "dies", "dead"],
    'מיד': ["immediately", "from the hand of"],
    'יכול': ["can", "could", "is able"],
    'כיצד': ["how", "what is implied", "in what manner"],
    'לך': ["to you", "for you", "yours"],
    'קנה': ["acquired", "buys", "purchases"],
    'מכר': ["sold", "sells"],
    'הפקדון': ["the deposit", "the deposited item"],
    'פלוני': ["so-and-so"],
    'ועל': ["and on", "and about"],
    'ויקרא': ["and he called", "he called", "Leviticus"],
    'עבד': ["slave", "servant", "serves"],
    'תולדות': ["offspring", "descendants", "generations"],
    'שלם': ["paid", "complete", "intact", "whole", "pays", "pay", "full"],
    'מזיק': ["damager", "one who causes damage"],
    'ניזק': ["the injured party", "the damaged party"],
    'שור': ["ox"],
    'בור': ["pit"],
    'אש': ["fire"],
    'פתח': ["opening", "opening of", "entrance"],
    'שהתקינו': ["that they ordained", "which they ordained", "instituted"],
    'עמוד': ["standing", "pillar"],
    'לחתם': ["to seal", "to conclude", "to sign"],
    'וסים': ["and concludes", "concludes"],
    'שניה': ["second"],
    'מקום': ["place"],
    'יציאת': ["the emergence", "going out", "rising of"],
    'הנץ': ["sunrise", "the rising of the sun"],
    'במעריב': ["in the evening", "the evening service"],
    'ביוצר': ["in the morning", "the morning service"],
    'שתעלה': ["that rises", "that goes up"],
    'תפלין': ["tefillin"],
    'ציצית': ["fringes", "tzitzit"],
    'מזוזה': ["mezuzah"],
    'טלית': ["tallit", "cloak"],
    'חוצה': ["outside", "abroad"],
    'מעשר': ["tithe", "the tithe"],
    'תרומות': ["heave offerings", "terumot", "the heave offerings"],
    'שלו': ["his", "of his"],
    'שהחזיקו': ["who took possession", "that took possession", "who held"],
    'קדשה': ["consecrated", "designated"],
    'עשרה': ["ten", "ten of"],
    'למותר': ["to the remainder", "the remainder", "surplus"],
    'בשבט': ["in the tribe of", "in the tribe", "with a rod"],
    'עלתה': ["arose", "came up", "went up", "rose"],
    'שני': ["second", "two"],
    'במקוה': ["in the mikveh", "in a mikveh", "in the pool"],
    'ראש': ["head", "first", "beginning"],
    'לעונת': ["for the season", "for the period", "for the term"],
    'להבא': ["for the future", "henceforth", "in the future"],
    'קוראין': ["read", "they read", "one reads"],
    'וקוראין': ["and read", "and they read"],
    'מלאכות': ["melachot", "labors", "the labors", "forbidden labors"],
    'בשני': ["on the second", "the second"],
    'חדש': ["month", "new month", "the month"],
    'קריאתה': ["its reading", "the reading of it"],
    'יד': ["hand", "handbreadth"],
    'חלוקה': ["division", "dispute"],
    'התובע': ["the plaintiff", "claimant"],
    'הבא': ["the next", "who comes", "the coming"],
    'מרדות': ["lashes", "flogging"],
    'לזה': ["to this", "this one"],
    'כלן': ["all"],
    'במדבר': ["Numbers"],
    // Batch v1.1.88: Ritual Slaughter, whose line prints the rendering itself
    // ("to slaughter", "in its death throes", "salted ... washed", "the fowl").
    'שישחט': ["to slaughter", "that he slaughter", "he should slaughter"],
    'שירצה': ["desires", "who desires", "wishes"],
    'יאכל': ["partake", "shall eat", "will eat"],
    'לאכל': ["to partake", "to eat"],
    'מבקרך': ["your cattle"],
    'ומצאנך': ["and your sheep", "your sheep"],
    'הצבי': ["the deer", "a deer"],
    'עוף': ["fowl", "bird"],
    'העוף': ["the fowl", "the bird"],
    'ושפך': ["shed", "and shed", "poured out"],
    'ששפיכת': ["shedding", "that shedding"],
    'יצוד': ["will snare", "that will snare"],
    'ציד': ["prey"],
    'מפרכסת': ["in its death throes", "convulsing"],
    'ומדיחו': ["washed", "and washes it"],
    'ומולחו': ["salted", "and salts it"],
    'בקר': ["cattle", "oxen"],
    // Batch v1.1.89: the Oaths chapter, whose line prints the rendering
    // ("sh'vuat bitui", "sh'vuat shav", "no one has a doubt", "in his possession").
    'בטוי': ["bitui"],
    'שוא': ["shav", "in vain"],
    'תשבע': ["will take an oath", "shall swear"],
    'נחלקת': ["subdivides", "is divided"],
    'ספק': ["doubt"],
    'רצופים': ["consecutive"],
    'שקר': ["a false oath", "falsely"],
    'תכחשו': ["deny", "denies"],
    'בידו': ["in his possession"],
    'שיתענה': ["that he would fast", "fast"],
    'תשא': ["shall take", "take"],
    'שכפר': ["he denies", "denies"],
    // Batch v1.1.90: the Neighbors chapter (division of shared property).
    // חלוקה and בית already have keys in this table and are left alone.
    'לכף': ["to compel", "compel"],
    'כופה': ["compel", "compels"],
    'פתחו': ["his opening", "opening"],
    'זריעת': ["to sow", "sowing"],
    'לקנות': ["to purchase", "to buy"],
    // Batch v1.1.91: Theft and Testimony.
    'ממון': ["property"],
    'הגונב': ["steals", "the one who steals"],
    'השה': ["a sheep", "sheep"],
    'שהעידו': ["testify", "that they testified"],
    'שואלין': ["ask", "they ask"],
    'בבדיקות': ["examinations", "in examinations"],
    'חקירות': ["interrogatories", "interrogations"],
    'המעשה': ["the action done"],
    'איני': ["I do not know"],
    'הרגו': ["killed", "they killed"],
    'העידו': ["testify", "they testified"],
    // Batch v1.1.92: Robbery and Lost Property.
    'פרוטה': ["p'rutah"],
    'דמיה': ["its value", "the value"],
    'שוות': ["worth"],
    'שהחזיר': ["returns", "returned", "that he returned"],
    'השבת': ["returning", "the return"],
    'והשיב': ["and he shall return", "shall return"],
    'לוקין': ["lashes"],
    'נותן': ["pays", "pay"],
    'עצמה': ["itself"],
    // Batch v1.1.92b: Sales and Slaves.
    'השטר': ["the deed", "deed of sale"],
    'המקח': ["the purchase", "purchase"],
    'התנה': ["makes the stipulation", "stipulates", "made a condition"],
    'הדמים': ["the money"],
    'אקנה': ["I will acquire"],
    'בפרך': ["excruciating labor", "with excruciating labor"],
    // Batch v1.1.93: Gifts to the Poor and Mourning.
    'שמניח': ["he should leave", "leave"],
    'פאה': ["the edge of the field", "edge of the field"],
    'שהשכחה': ["has forgotten", "forgotten"],
    'שקצר': ["reaps", "harvests"],
    'נפל': ["stillborn"],
    // Batch v1.1.94: Hiring, Marriage and Vessels.
    'העשויין': ["made", "that are made"],
    'רצה': ["wanted", "wants", "desires", "wishes"],
    'קדושין': ["marriage", "betrothal"],
    'שמסר': ["entrusted", "handed over"],
    // Batch v1.1.95: Levirate Marriage and Nazariteship.
    'החליצה': ["chalitzah"],
    'היבום': ["yibbum"],
    'פוטר': ["frees", "exempts"],
    'פרע': ["grow", "let grow"],
    'אהיה': ["I will be"],
    // Batch v1.1.96: Murderer and Kings.
    'ממיתין': ["put to death", "put him to death"],
    'המלכות': ["the monarchy", "monarchy"],
    // Batch v1.1.97: the Sanhedrin chapter (Rebels).
    'הראשונים': ["the original", "original"],
    'תקנה': ["edict", "an edict"],
    'טעם': ["rationale", "reason"],
    // Batch v1.1.98: the sin-offering chapter.
    'ברשות': ["with license"],
    'שגג': ["inadvertently", "inadvertent"],
    'בשגגה': ["inadvertently", "erroneously"],
    'קבועה': ["fixed"],
    'מעשה': ["a deed", "deed"],
    // Batch v1.1.99: the festival offering and the incomplete-atonement offerings.
    'חגיגה': ["festive offering", "the festive offering"],
    'תולין': ["we attribute", "attribute"],
    'לידות': ["births", "childbirths"],
    'זוב': ["zivah", "discharge"],
    // Batch v1.1.99b: the Day of Atonement service.
    'זהב': ["golden", "gold"],
    'כהן': ["high priest", "the high priest", "priest", "the priest"],
    'לבן': ["white"],
    'ופושט': ["removing", "removes"],
    'מפי': ["from the Oral Tradition"],
    // Batch v1.2.01: sacrificial procedure, diverse species, firstlings, tithes.
    'מינים': ["species", "types", "type"],
    'שלמים': ["peace-offerings", "peace offerings", "peace-offering"],
    'שלמי': ["peace offerings", "peace-offerings"],
    'כבשים': ["sheep", "lambs", "lamb"],
    'התנופה': ["waved", "wave offering"],
    'מקריבין': ["offers", "offer", "offered"],
    'המחפה': ["covers", "cover"],
    'וחפה': ["covered", "covers"],
    'בעפר': ["with dirt", "dirt", "dust", "earth"],
    'בכלי': ["with an instrument", "instrument", "vessel", "utensil"],
    'בעציץ': ["planter"],
    'פטר': ["first issue", "first issues"],
    'באדם': ["among humans", "in humans"],
    'נפדים': ["redeemed", "redeem"],
    'ופדיונם': ["the redemption", "redemption"],
    'טרפות': ["treifot"],
    'הנשאר': ["remaining"],
    // Batch v1.1.102: daily offerings, things forbidden on the altar, the anointing oil.
    'תמידין': ["continuous offering", "continuous offerings"],
    'לרצון': ["to arouse favor", "arouse favor", "favor"],
    'המור': ["musk"],
    'והקנמון': ["cinnamon"],
    'והקדה': ["costus"],
    // Batch v1.1.103: one who injures a person or property, borrowing and deposit.
    'החובל': ["injures", "injure"],
    'בחברו': ["his friend", "his neighbor"],
    'ורפוי': ["healing"],
    'ושבת': ["loss of work"],
    'היפה': ["the best", "best"],
    'המזיקין': ["damagers", "damages"],
    'משתלמים': ["are paid", "paid"],
    'שבנכסיו': ["of his property", "his property"],
    'רעהו': ["a colleague", "his colleague", "colleague"],
    // Batch v1.1.104: repentance and the plaintiff's claim.
    'האל': ["God"],
    'הודה': ["acknowledges", "acknowledged", "acknowledge"],
    'כפר': ["denies", "deny", "denied"],
    'יאמר': ["says", "say"],
  };

  /**
   * The Bavli's own extra vocabulary, kept out of the Aramaic table on purpose:
   * these are Hebrew forms whose Aramaic-table rendering ("no" for לא) would be
   * wrong in a Tanach line that says "could no longer", so they answer in the
   * tractates only.
   */
  var BAVLI_STRUCTURAL = {
    'לא': ['no', 'not'],
    'בלא': ['without'],
    'מנלן': ['from where', 'where do we learn', 'from where do we learn'],
    'תמו': ['entirety', 'to entirety', 'completely'],
    'קרן': ['goring', 'horn', 'keren'],
    'קרנא': ['keren', 'goring', 'horn'],
    'שלוחי': ['sent out', 'being sent', 'messengers'],
    'אבות': ['primary categories', 'primary category', 'fathers'],
    'הנאה': ['pleasure', 'benefit', 'enjoyment'],
    'אדם': ['person', 'man', 'people'],
    'אני': ['I'],
    'בשבת': ['week', 'on Shabbat', 'Shabbat', 'Sabbath'],
    'משכים': ['go early', 'goes early', 'rise early', 'early'],
    'שקדו': ['assiduous', 'diligent', 'were assiduous'],
    'דיני': ['cases', 'laws', 'judgments'],
    'גזילות': ['theft', 'robbery'],
    'ארבעה': ['four'],
    'תשלומי': ['payments', 'payment'],
    'לקרות': ['reading', 'to read', 'read', 'recite'],
    'מצותן': ['obligation', 'duty'],
    'עלה': ['rise', 'risen', 'goes up'],
    'הקטר': ['burning', 'to burn', 'burn'],
    'ואברים': ['parts', 'limbs'],
    'תני': ['teaches', 'taught', 'it was taught'],
    'תקנתא': ['ordinance', 'enactment', 'decree'],
    'מעשר': ['tithe', 'tenth'],
    'ורחבו': ['and its width', 'width', 'wide'],
    'שנהגו': ['customary', 'accustomed', 'the custom'],
  };

  /** The hand-checked stock renderings of a Tanach structural word. */
  function structuralRenderings(word) {
    if (!word) return null;
    return TANACH_STRUCTURAL[String(word)] || null;
  }

  /** The hand-checked renderings of an Aramaic grammar word, prefixes off. */
  function aramaicRenderings(word) {
    if (!word) return null;
    var w = String(word);
    var hit = ARAMAIC_FUNCTION[w];
    if (hit) return hit;
    if (w.length > 2 && 'ודהבלמשכ'.indexOf(w.charAt(0)) >= 0) {
      hit = ARAMAIC_FUNCTION[w.slice(1)];
      if (hit) return hit;
    }
    if (w.length > 3 && 'שדהודבלמכ'.indexOf(w.slice(0, 2)) >= 0) {
      hit = ARAMAIC_FUNCTION[w.slice(2)];
      if (hit) return hit;
    }
    return null;
  }

  /** The Bavli's extra renderings, prefixes off. Tractates only. */
  function bavliRenderings(word) {
    if (!word) return null;
    var w = String(word);
    var hit = BAVLI_STRUCTURAL[w];
    if (hit) return hit;
    if (w.length > 2 && 'ודהבלמשכ'.indexOf(w.charAt(0)) >= 0) {
      hit = BAVLI_STRUCTURAL[w.slice(1)];
      if (hit) return hit;
    }
    if (w.length > 3 && 'שדהודבלמכ'.indexOf(w.slice(0, 2)) >= 0) {
      hit = BAVLI_STRUCTURAL[w.slice(2)];
      if (hit) return hit;
    }
    return null;
  }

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
      // A title is not a content word: the answer is the title, before any rung
      // speaks. Berakhot's statistics hand רבי the "said" beside it, and no line
      // ever means that. Tanach keeps its own sense of רבי ("my master").
      if (!tanachBook(chunk) && titleFor(wordInfo.word)) {
        var titleLine0 = pass.line.length ? (pass.line[0].english || '') : '';
        var titleText = titleAnswer(wordInfo.word, titleLine0, '');
        result.primary = { text: titleText, label: titleText, count: 1, words: 1, title: true };
        result.listing = [result.primary];
        result.occurrences = pass.occurrences;
        result.totalOccurrences = pass.occurrences.length;
        result.analysed = pass.line.slice(0, 1);
        result.mode = 'analysed';
        return result;
      }
      // His method: the passage is matched as a whole, one English word to one
      // Hebrew word. A word the passage places comes from there and from
      // nowhere else, so the rest of the ladder never overrules it.
      if (pass.line.length && assignmentOn(chunk)) {
        var assigned = assignmentFor(chunk, pass.line[0]);
        var mine = assigned[wordInfo.word];
        if (mine && functionWordMismatch(wordInfo.word, mine)) mine = null;
        if (mine && definiteParticipleVerbMismatch(wordInfo.word, mine)) mine = null;
        // Abstain rather than guess. The assignment's answer is only as good as
        // its margin and its uniqueness in the line: when the same English word
        // sits in the line several times, or the runner-up scored nearly as
        // well, the answer is a coin toss dressed as a rendering, and a blank
        // is better than a wrong word in front of the reader.
        if (mine && WA.ASSIGN_ABSTAIN) {
          var lineEn = englishTokens(pass.line[0].literal || pass.line[0].english || '');
          var famWant = famOf(String(mine.text).split(/\s+/)[0] || '');
          var famCount = 0;
          for (var fe = 0; fe < lineEn.length; fe++) if (famOf(lineEn[fe]) === famWant) famCount++;
          var tooAmbiguous = famCount > WA.ASSIGN_ABSTAIN_FAM;
          var tooClose = mine.margin != null && mine.margin < WA.ASSIGN_ABSTAIN_MARGIN;
          // Only a grammar word is at risk this way: a content word's answer
          // is evidence, while "the"/"it"/"to" are chosen by position alone.
          // Narrow on purpose: only a grammar word, only when the line uses
          // that word more than once, and only when its own margin is poor.
          // Measured 12:47: the broad rule blanked 23 correct answers out of 24.
          var isGrammarWord = !!STOPWORDS[String(mine.text).split(/\s+/)[0] || ''];
          var weak = mine.margin != null && mine.margin < WA.ASSIGN_ABSTAIN_MARGIN;
          if (isGrammarWord && tooAmbiguous && weak) mine = null;
          else if (tooClose && WA.ASSIGN_ABSTAIN_WIDE) mine = null;
        }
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
        if (aligned && !assignmentPrecisionBlocked(wordInfo.word, aligned, pass.line[0])) {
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
      // The per-word statistics above cannot see the passage assignment:
      // clear anything the precision bars bar, and let the later rungs
      // (which are gated on the tables) try instead.
      if (result.primary && !result.selectedCandidate &&
          assignmentPrecisionBlocked(wordInfo.word, result.primary, pass.line.length ? pass.line[0] : null)) {
        result.primary = null;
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
            var planned = { text: plan[spot], label: plan[spot], count: 1, words: plan[spot].split(' ').length, planned: true };
            if (!assignmentPrecisionBlocked(wordInfo.word, planned, pass.line[0])) {
              result.primary = planned;
              result.listing = [result.primary];
              result.analysed = pass.line.slice(0, 1);
            }
          }
        }
      }
      // The Tanach's structural words come from the hand-checked table above,
      // and only with a rendering this line actually uses - the same rule the
      // Aramaic table and the lexicon obey. The statistics never reach them.
      if (!result.primary && pass.line.length && tanachBook(chunk)) {
        var structuralList = preferExactForm(structuralRenderings(wordInfo.word),
          pass.line[0].literal || pass.line[0].english || '');
        if (structuralList) {
          var lineStructural = pass.line[0].literal || pass.line[0].english || '';
          var pickedStructural = pickRendering(structuralList, lineStructural, opts.line, wordInfo.word);
          if (pickedStructural) {
            result.primary = { text: pickedStructural, label: pickedStructural, count: 0, words: pickedStructural.split(' ').length, fromStructural: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
          }
        }
      }
      // The aligner's table answers what every other source misses, and only
      // with a word this line already uses - the same rule the lexicon obeys.
      // It is placed here, after the lexicon and the dictionaries, because it
      // speaks last: its list is a distribution, not a rendering.
      if (!result.primary && pass.line.length && eflomalOn() && alignerOn() && !isObjectMarkerToken(wordInfo.word) &&
          !glossFor(wordInfo.word)) {
        var eflomalList = eflomalEntries(wordInfo.word);
        if (eflomalList) {
          var lineEflomal = englishForLine(result.occurrences, opts.line) ||
            (pass.line[0].literal || pass.line[0].english || '');
          // A word of the line that another Hebrew token owns more strongly is
          // that token's rendering, not this one's: the aligner ranks a line's
          // words by their own tokens, so the owner is visible in the table.
          var eflomalClaimed = Object.create(null);
          var lineTokensEf = NS.hebrewTokens(opts.line || '');
          for (var lt3 = 0; lt3 < lineTokensEf.length; lt3++) {
            if (lineTokensEf[lt3] === wordInfo.word) continue;
            var otherEf = eflomalEntries(lineTokensEf[lt3]);
            if (otherEf && otherEf.length && otherEf[0].p >= WA.EFLOMAL_MIN_P) {
              eflomalClaimed[otherEf[0].form] = otherEf[0].p;
            }
          }
          for (var ef = 0; ef < eflomalList.length; ef++) {
            var efForm = eflomalList[ef].form;
            if (!efForm || ASSIGN_STOP[efForm]) continue;
            if (eflomalList[ef].p < WA.EFLOMAL_MIN_P) continue;
            if (eflomalClaimed[efForm] && eflomalClaimed[efForm] > eflomalList[ef].p) continue;
            if (!lineCarries(lineEflomal, efForm)) continue;
            if (functionWordMismatch(wordInfo.word, { text: efForm })) continue;
            result.primary = { text: efForm, label: efForm, count: 0, words: efForm.split(' ').length, fromEflomal: true, guess: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
          }
        }
      }
      // The Mishneh Torah's formulaic words, the same way: only with a
      // rendering this line already carries.
      if (!result.primary && pass.line.length && mtBook(chunk)) {
        var mtList = MT_STRUCTURAL[String(wordInfo.word)];
        if (!mtList && wordInfo.word && String(wordInfo.word).length > 3 && 'ושהכל'.indexOf(String(wordInfo.word).charAt(0)) >= 0) {
          mtList = MT_STRUCTURAL[String(wordInfo.word).slice(1)];
        }
        var lineMt = englishForLine(result.occurrences, opts.line);
        mtList = preferExactForm(mtList, lineMt);
        if (mtList) {
          var pickedMt = pickRendering(mtList, lineMt, opts.line, wordInfo.word);
          if (pickedMt) {
            result.primary = { text: pickedMt, label: pickedMt, count: 0, words: pickedMt.split(' ').length, fromStructural: true, fromMishneh: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
          }
        }
      }
      // The Bavli's own grammar words come from the hand-checked table above,
      // and only with a rendering this line actually uses - the same rule the
      // lexicon below obeys, and the reason these answers cannot invent a word
      // the reader cannot find in the translation.
      if (!result.primary && pass.line.length) {
        var aramList = preferExactForm(aramaicRenderings(wordInfo.word),
          pass.line[0].literal || pass.line[0].english || '');
        if (aramList) {
          var lineEnglishA = pass.line[0].literal || pass.line[0].english || '';
          for (var al = 0; al < aramList.length; al++) {
            if (!lineCarries(lineEnglishA, aramList[al])) continue;
            result.primary = { text: aramList[al], label: aramList[al], count: 0, words: 1, fromAramaic: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
          }
        }
      }
      // The Bavli's extra vocabulary: the tractates' own forms, answered the
      // same way - only with a rendering this line actually carries.
      if (!result.primary && pass.line.length && !tanachBook(chunk) && !mtBook(chunk)) {
        var bavliList = preferExactForm(bavliRenderings(wordInfo.word),
          pass.line[0].literal || pass.line[0].english || '');
        if (bavliList) {
          var lineBavli = pass.line[0].literal || pass.line[0].english || '';
          for (var bv = 0; bv < bavliList.length; bv++) {
            if (!lineCarries(lineBavli, bavliList[bv])) continue;
            result.primary = { text: bavliList[bv], label: bavliList[bv], count: 0, words: bavliList[bv].split(' ').length, fromStructural: true, fromBavli: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
          }
        }
      }
      // A particle answers with its own gloss or one of the grammar words it
      // really stands for, and only when this line uses that word. Without
      // this the single gloss misses the line that says "upon" for על, and the
      // particle stays blank on a word every reader can see in front of them.
      // It speaks after the hand-checked tables, not before them: a rendering
      // a table gives for this line is hand-checked, and a generic guess must
      // never outrank it.
      if (!result.primary && pass.line.length) {
        var particleCands = particleCandidates(wordInfo.word);
        if (particleCands.length) {
          var lineParticle = pass.line[0].literal || pass.line[0].english || '';
          for (var pc = 0; pc < particleCands.length; pc++) {
            if (!lineCarries(lineParticle, particleCands[pc])) continue;
            if (functionWordMismatch(wordInfo.word, { text: particleCands[pc] })) continue;
            result.primary = { text: particleCands[pc], label: particleCands[pc], count: 0, words: particleCands[pc].split(' ').length, fromParticle: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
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
          // The reader's own segment, not the whole passage: a word printed
          // somewhere else in the chapter is not a word this line has.
          var lineEnglish3 = englishForLine(result.occurrences, opts.line) ||
            pass.line[0].literal || pass.line[0].english || '';
          var lineWords3 = ' ' + englishTokens(lineEnglish3).join(' ') + ' ';
          for (var le = 0; le < entries.length; le++) {
            if (precisionOn() && WA.LEXICON_GATE && lineWords3.indexOf(' ' + entries[le].form + ' ') < 0) continue;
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
          var lineEnglish4 = englishForLine(result.occurrences, opts.line) ||
            pass.line[0].literal || pass.line[0].english || '';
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
      // Tanach morphology answers before the alignment table: a form the pack
      // has never seen is still tied to the lemma it belongs to, and Strong's
      // glosses that lemma. Same rule as the dictionary - only a gloss the
      // line in front of the reader actually uses.
      if (!result.primary && morphOn() && pass.line.length && !glossFor(wordInfo.word) &&
          tanachBook(chunk)) {
        var lemmaText = englishForLine(result.occurrences, opts.line) ||
          pass.line[0].literal || pass.line[0].english || '';
        var lemmaSenses = lemmaGlosses(wordInfo.word);
        if (lemmaSenses) {
          for (var lg = 0; lg < lemmaSenses.length; lg++) {
            var lemmaGloss = String(lemmaSenses[lg]).trim();
            if (!lemmaGloss) continue;
            if (!lineCarries(lemmaText, lemmaGloss)) continue;
            // The same rule as every other rung: a content word is not rendered
            // by a bare function word, however often the line uses one.
            if (functionWordMismatch(wordInfo.word, { text: lemmaGloss })) continue;
            result.primary = { text: lemmaGloss, label: lemmaGloss, count: 0, words: lemmaGloss.split(' ').length, fromLemma: true };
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
            var answerForm = aligned2[ae].form;
            if (lineWords5.indexOf(' ' + answerForm + ' ') < 0) {
              // A synonym of the table's form, when the line itself uses it:
              // תקרב is rendered "closer" where the table says "near".
              var synGroup = WA.SYNONYMS ? synonymGroup(answerForm) : null;
              var synHit = null;
              if (synGroup) {
                var lineTokens5 = englishTokens(lineEnglish5);
                for (var lt = 0; lt < lineTokens5.length && !synHit; lt++) {
                  var fam = family(lineTokens5[lt]);
                  var flat = comparativeStem(lineTokens5[lt]);
                  for (var sg = 0; sg < synGroup.length; sg++) {
                    if (family(synGroup[sg]) === fam || comparativeStem(synGroup[sg]) === flat) { synHit = lineTokens5[lt]; break; }
                  }
                }
              }
              if (!synHit) continue;
              answerForm = synHit;
            }
            result.primary = { text: answerForm, label: answerForm, count: 0, words: answerForm.split(' ').length, fromAlignment: true };
            result.listing = [result.primary];
            result.analysed = pass.line.slice(0, 1);
            break;
          }
        }
      }
      if (result.primary && !result.selectedCandidate && !result.primary.fromLemma && !result.primary.fromStructural && !result.primary.fromEflomal && !result.primary.fromLexicon &&
          assignmentPrecisionBlocked(wordInfo.word, result.primary, pass.line.length ? pass.line[0] : null)) {
        result.primary = null;
        // The gate refused a word the passage guessed at. A hand-checked table
        // answer the line carries is still the better answer than nothing:
        // שמות was refused here and the Tanach table's "names" never got a
        // chance, because the rung above it had already spoken.
        if (pass.line.length && tanachBook(chunk)) {
          var fallbackList = structuralRenderings(wordInfo.word);
          if (fallbackList) {
            var fallbackLine = pass.line[0].literal || pass.line[0].english || '';
            for (var fb = 0; fb < fallbackList.length; fb++) {
              if (!lineCarries(fallbackLine, fallbackList[fb])) continue;
              if (functionWordMismatch(wordInfo.word, { text: fallbackList[fb] })) continue;
              result.primary = { text: fallbackList[fb], label: fallbackList[fb], count: 0, words: fallbackList[fb].split(' ').length, fromStructural: true };
              result.listing = [result.primary];
              result.analysed = pass.line.slice(0, 1);
              break;
            }
          }
        }
        // The same last look for the Mishneh Torah's formulaic vocabulary.
        if (!result.primary && pass.line.length && mtBook(chunk)) {
          var fbMtList = MT_STRUCTURAL[String(wordInfo.word)];
          if (!fbMtList && String(wordInfo.word).length > 3 && 'ושהכל'.indexOf(String(wordInfo.word).charAt(0)) >= 0) {
            fbMtList = MT_STRUCTURAL[String(wordInfo.word).slice(1)];
          }
          if (fbMtList) {
            var fbMtLine = englishForLine(result.occurrences, opts.line);
            for (var fm = 0; fm < fbMtList.length; fm++) {
              if (!lineCarries(fbMtLine, fbMtList[fm])) continue;
              if (functionWordMismatch(wordInfo.word, { text: fbMtList[fm] })) continue;
              result.primary = { text: fbMtList[fm], label: fbMtList[fm], count: 0, words: fbMtList[fm].split(' ').length, fromStructural: true, fromMishneh: true };
              result.listing = [result.primary];
              result.analysed = pass.line.slice(0, 1);
              break;
            }
          }
        }
        // And for the Bavli's hand-checked grammar words.
        if (!result.primary && pass.line.length) {
          var fbAramList = aramaicRenderings(wordInfo.word);
          if (fbAramList) {
            var fbAramLine = pass.line[0].literal || pass.line[0].english || '';
            for (var fa = 0; fa < fbAramList.length; fa++) {
              if (!lineCarries(fbAramLine, fbAramList[fa])) continue;
              if (functionWordMismatch(wordInfo.word, { text: fbAramList[fa] })) continue;
              result.primary = { text: fbAramList[fa], label: fbAramList[fa], count: 0, words: 1, fromAramaic: true };
              result.listing = [result.primary];
              result.analysed = pass.line.slice(0, 1);
              break;
            }
          }
        }
        // And for the Bavli's extra vocabulary, which the tractates need and
        // a Tanach line must not see.
        if (!result.primary && pass.line.length && !tanachBook(chunk) && !mtBook(chunk)) {
          var fbBavliList = bavliRenderings(wordInfo.word);
          if (fbBavliList) {
            var fbBavliLine = pass.line[0].literal || pass.line[0].english || '';
            for (var fbv = 0; fbv < fbBavliList.length; fbv++) {
              if (!lineCarries(fbBavliLine, fbBavliList[fbv])) continue;
              result.primary = { text: fbBavliList[fbv], label: fbBavliList[fbv], count: 0, words: fbBavliList[fbv].split(' ').length, fromStructural: true, fromBavli: true };
              result.listing = [result.primary];
              result.analysed = pass.line.slice(0, 1);
              break;
            }
          }
        }
      }
      if (result.primary && opts.line && (result.primary.fromStructural || result.primary.fromEflomal)) {
        var lineForForm = englishForLine(result.occurrences, opts.line);
        var shown = lineForm(result.primary.text, lineForForm);
        if (shown && shown !== result.primary.text) {
          result.primary.text = shown;
          result.primary.label = shown;
          result.primary.words = shown.split(' ').length;
        }
      }
      if (result.primary) {
        result.primary.label = originalCase(result.analysed, result.primary.text);
        result.mode = 'analysed';
        return result;
      }
      result.reason = result.totalOccurrences ? 'unstable' : 'not-found';
    }
    // Elimination pass: the confident words of the line are placed, so a blank
    // may still be settled by the English words none of them claimed.
    if (!result.primary && WA.ELIMINATION && opts.line) {
      var lineEnglish = englishForLine(result.occurrences, opts.line);
      var filledByElim = eliminationAnswer(wordInfo.word, opts.line, lineEnglish, chunk);
      if (filledByElim) {
        result.primary = filledByElim;
        result.listing = [filledByElim];
        result.mode = 'analysed';
        result.reason = 'eliminated';
        return result;
      }
    }
    // The word the line leaves unclaimed between its translated neighbours.
    if (!result.primary && WA.ISLAND && opts.line) {
      var lineEng3 = englishForLine(result.occurrences, opts.line);
      var isl = islandAnswer(wordInfo.word, opts.line, lineEng3, chunk);
      if (isl) {
        result.primary = isl;
        result.listing = [isl];
        result.mode = 'analysed';
        result.reason = 'island';
        return result;
      }
    }
    // The same word with its clitic taken off, if the line carries both halves.
    if (!result.primary && WA.CLITIC_BACKOFF && opts.line) {
      var lineEng4 = englishForLine(result.occurrences, opts.line);
      var clitic = cliticBackoff(wordInfo.word, lineEng4, chunk, opts.line);
      if (clitic) {
        result.primary = clitic;
        result.listing = [clitic];
        result.mode = 'analysed';
        result.reason = 'clitic';
        return result;
      }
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
  // The definite-participle rule holds on every path out of `analyse` - the
  // assignment, the alignment, the lexicon rendering and the listing all end
  // somewhere different - so it is applied once, to whatever came back.
  (function () {
    var inner = WA.analyse;
    WA.analyse = function (book, chunk, wordInfo, opts) {
      var result = inner(book, chunk, wordInfo, opts);
      if (result && result.primary && !(opts && opts.selectedCandidate) &&
          definiteParticipleVerbMismatch(wordInfo && wordInfo.word, result.primary)) {
        result.primary = null;
        result.listing = [];
      }
      return result;
    };
  })();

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
      var candidateEl = el('div', 'word-candidate', primary.label || primary.text);
      // A guess is labelled as one: the aligner's answers are the reader's
      // switch, and a marked guess is worth more than an unmarked one.
      if (primary.guess) {
        candidateEl.appendChild(el('span', 'guess-mark', ' · guess'));
      }
      answer.appendChild(candidateEl);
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
  ensureEflomal();
  // The Tanach tags are fetched with it, so the first click already has them.
  ensureMorph();
})();
