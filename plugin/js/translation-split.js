/* otsaplugin — which part of a translated segment is translation?
 *
 * A pack segment is one English passage sitting beside one Hebrew passage, but
 * not every English word in it renders the Hebrew. Some editions say so in the
 * markup and some do not:
 *
 *   bold split   The Koren / William Davidson Talmud (Steinsaltz) bolds the
 *                words that render the text and leaves the interpolated
 *                explanation plain: "The defining characteristic of <b>Ox is
 *                not similar to</b> the defining characteristic of ...".
 *                Here the bold runs are the literal translation and the rest is
 *                the explanation, about a quarter of the characters.
 *
 *   bracket      Editions that keep the translator's additions in square
 *                brackets: "and there was [only] light".
 *
 *   none         A plain running translation: the JPS Chumash has no literal /
 *                explanation distinction to make, only a verse of English. Bold
 *                there marks footnote lemmas, which the build already strips.
 *
 * This module decides that per edition, from the edition's own text, and then
 * answers for one segment: which characters are translation. It never edits
 * what the reader sees — the display keeps the whole segment — it only says
 * which words may count as evidence that this English word renders this Hebrew
 * word. Where the edition draws no distinction, it says so and hands back the
 * whole segment: guessing a split would be inventing evidence.
 */
(function () {
  'use strict';

  var NS = (window.OtzEn = window.OtzEn || {});
  var TR = (NS.Translation = {});

  // How many segments of a book are read before deciding what the edition does.
  TR.SAMPLE = 240;
  // A bold split needs most segments to carry bold, and bold to be a real share
  // of the text but not all of it (all bold is a label, not a distinction).
  TR.BOLD_SEGMENTS = 0.6;
  TR.BOLD_MIN_SHARE = 0.12;
  TR.BOLD_MAX_SHARE = 0.92;
  // Bracketed additions are only read as explanation when they are a habit of
  // the edition, not an occasional aside.
  TR.BRACKET_SEGMENTS = 0.3;

  var TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;

  function plain(html) {
    return NS.safeText(html || '');
  }

  /** The segment with footnote bodies and markers removed. */
  function withoutFootnotes(html) {
    return String(html || '')
      .replace(/<i[^>]*class\s*=\s*["']?footnote["']?[^>]*>[\s\S]*?<\/i>/gi, '')
      .replace(/<sup[^>]*class\s*=\s*["']?footnote-marker["']?[^>]*>[\s\S]*?<\/sup>/gi, '');
  }

  /**
   * A bold label such as "MISHNA:" or "GEMARA:" opens a segment. It names the
   * kind of passage, it does not render a Hebrew word, so it is neither
   * translation nor explanation.
   */
  function isLabel(text) {
    return /^\s*[A-Z][A-Z0-9 ,'’.\-]{1,30}:\s*$/.test(text || '');
  }

  /**
   * The bold and plain runs of one segment.
   * @returns {{bold:string, plain:string, boldChars:number, chars:number}}
   */
  function runs(html) {
    var source = withoutFootnotes(html);
    var bold = [];
    var plainParts = [];
    var boldChars = 0;
    var depth = 0;
    var last = 0;
    var m;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(source))) {
      var text = source.slice(last, m.index);
      last = m.index + m[0].length;
      if (text) {
        if (depth > 0) {
          bold.push(text);
          boldChars += text.length;
        } else {
          plainParts.push(text);
        }
      }
      var tag = m[1].toLowerCase();
      var closing = m[0].charAt(1) === '/';
      if (tag === 'b' || tag === 'strong') depth = Math.max(0, depth + (closing ? -1 : 1));
    }
    var tail = source.slice(last);
    if (tail) {
      if (depth > 0) {
        bold.push(tail);
        boldChars += tail.length;
      } else {
        plainParts.push(tail);
      }
    }
    var chars = boldChars + plainParts.join('').replace(/\s+/g, ' ').length;
    return { bold: bold.join(' '), plain: plainParts.join(''), boldChars: boldChars, chars: chars };
  }
  TR.runs = runs;

  /** Segments of the chunk, as `{english, hebrew}` in book order. */
  function segmentsOf(chunk) {
    if (chunk._splitSegments) return chunk._splitSegments;
    var out = [];
    (chunk.units || []).forEach(function (unit) {
      if (!unit.h || !unit.e) return;
      for (var i = 0; i < unit.h.length; i++) {
        var english = unit.e[i] || '';
        if (!plain(english).trim()) continue;
        out.push(english);
      }
    });
    Object.defineProperty(chunk, '_splitSegments', { value: out, configurable: true });
    return out;
  }

  /**
   * What this edition does, judged from its own text.
   * @returns {{kind:string, segments:number, boldSegments:number, boldShare:number,
   *            bracketSegments:number, source:string}}
   *   kind is 'bold', 'brackets' or 'none'.
   */
  TR.profile = function (chunk) {
    if (chunk && chunk._translationProfile) return chunk._translationProfile;
    var segments = chunk ? segmentsOf(chunk) : [];
    var profile = {
      kind: 'none',
      segments: segments.length,
      boldSegments: 0,
      boldShare: 0,
      bracketSegments: 0,
      source: 'none',
    };
    if (segments.length) {
      var step = Math.max(1, Math.floor(segments.length / TR.SAMPLE));
      var seen = 0;
      var boldChars = 0;
      var chars = 0;
      for (var i = 0; i < segments.length; i += step) {
        var r = runs(segments[i]);
        seen++;
        if (r.boldChars > 0) profile.boldSegments++;
        boldChars += r.boldChars;
        chars += r.chars;
        if (/\[[^\]]+\]/.test(plain(withoutFootnotes(segments[i])))) profile.bracketSegments++;
      }
      profile.boldShare = chars ? boldChars / chars : 0;
      var boldPart = profile.boldSegments / seen;
      if (boldPart >= TR.BOLD_SEGMENTS && profile.boldShare >= TR.BOLD_MIN_SHARE && profile.boldShare <= TR.BOLD_MAX_SHARE) {
        profile.kind = 'bold';
        profile.source = 'bold-runs';
      } else if (profile.bracketSegments / seen >= TR.BRACKET_SEGMENTS) {
        profile.kind = 'brackets';
        profile.source = 'square-brackets';
      }
    }
    if (chunk) Object.defineProperty(chunk, '_translationProfile', { value: profile, configurable: true });
    return profile;
  };

  /**
   * The translation part of one segment, as HTML.
   * @param {string} html   the segment as shipped (footnotes already extracted)
   * @param {object} profile from TR.profile
   * @returns {{literal:string, explanation:string, kind:string, split:boolean}}
   *   `literal` is '' when this segment carries no split of its own; callers
   *   then use the whole segment, exactly as before this module existed.
   */
  TR.split = function (html, profile) {
    var kind = (profile && profile.kind) || 'none';
    var result = { literal: '', explanation: '', kind: kind, split: false };
    if (!html || kind === 'none') return result;
    if (kind === 'bold') {
      var r = runs(html);
      // A bracketed word inside the bold run is the translator's insertion
      // ("the barrel [ dedanna ]"), not the rendering of a Hebrew word.
      var bold = r.bold.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
      // A bold run that only labels the passage ("MISHNA:") is not a rendering.
      if (isLabel(bold)) return result;
      if (!bold || !r.plain.trim()) return result;
      result.literal = bold;
      result.explanation = r.plain.trim();
      result.split = true;
      return result;
    }
    if (kind === 'brackets') {
      var text = withoutFootnotes(html);
      var kept = text.replace(/\[[^\]]*\]/g, ' ');
      if (plain(kept).trim() === plain(text).trim()) return result;
      result.literal = kept;
      result.explanation = text;
      result.split = true;
      return result;
    }
    return result;
  };

  /**
   * The text that may count as evidence for a rendering: the translation part
   * when the edition separates one, the whole segment when it does not.
   */
  TR.literal = function (html, profile) {
    var s = TR.split(html, profile);
    return s.split ? s.literal : html || '';
  };

  /** The explanatory part, or '' when the edition draws no distinction. */
  TR.explanation = function (html, profile) {
    var s = TR.split(html, profile);
    return s.split ? s.explanation : '';
  };

  /** True when this edition separates translation from explanation at all. */
  TR.hasSplit = function (profile) {
    return !!profile && (profile.kind === 'bold' || profile.kind === 'brackets');
  };
})();
