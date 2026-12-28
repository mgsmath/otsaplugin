/* Build the bilingual dictionary that ships with the plugin.
 *
 *   node build/make_dictionary.js <out-file> [--cache DIR] [--no-fetch]
 *
 * Two sources, both public domain:
 *   Jastrow (1903), Dictionary of the Targumim, Talmud Babli, Yerushalmi and
 *   Midrashic Literature - the register the Talmud actually uses, fetched as
 *   JSONL from the pinned revision of the UniquePixels/jastrow transcription;
 *   Wiktionary's Hebrew entries, extracted by wiktextract (kaikki.org) - the
 *   modern Hebrew side, weaker for Tanakh but the only free list of its size.
 *
 * Jastrow sets the rendering itself: the English gloss of an entry is the first
 * italic run inside it. Everything else in the entry is discussion. So the
 * italic run is read, and runs that are grammatical labels ("Hif", "Pa",
 * "Ithpe") or cross references are skipped - they were leaking into the gloss
 * as answers like נזק -> "Hif".
 *
 * The output is one line per headword, "headword=gloss|gloss|gloss", unpointed,
 * which the plugin parses on first use. It is a fallback: the plugin consults
 * it only for a word the book's own statistics and the rendering lexicon could
 * not answer, and only with a gloss the reader's own line carries.
 */

'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const JASTROW_REPO = 'UniquePixels/jastrow';
const JASTROW_PIN = '5641c3f4dfdf5e2b84ee0fafee7c10a8e68996fe';
const JASTROW_PARTS = ['data/jastrow-part1.jsonl', 'data/jastrow-part2.jsonl'];
const WIKTIONARY_URL = 'https://kaikki.org/dictionary/Hebrew/kaikki.org-dictionary-Hebrew.jsonl';

const NIKUD = /[\u05b0-\u05c7]/g;
const LABEL = /^(Hif|Hif'il|Hifil|Kal|Qal|Pa|Pa'el|Pael|Ithpe|Ithpe'el|Ithpa|Af|Shaf|Shaf'el|Po|Hitpa|Nif|Nif'al|Pi|Pu|Huf|Hof|Pe'al|Peal|v|n|adj|adv|m|f|pl|sing|conj|prep|pron)\b/i;
const LETTER_HEAD = /^(Aleph|Beth|Gimel|Daleth|He|Vav|Zayin|Heth|Teth|Yod|Kaph|Lamed|Mem|Nun|Samekh|Ayin|Pe|Sade|Qoph|Resh|Shin|Tav)\b/;
const MAX_SENSE = 70;
const KEEP = 3;

function unpoint(text) {
  return String(text || '').replace(NIKUD, '');
}

function plain(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function tidy(sense) {
  return sense
    .replace(/\([^)]*\)/g, '')
    .replace(/^[=\s,;:.]+/, '')
    .replace(/[\s,;:.]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function usable(sense) {
  if (!sense || sense.length < 2 || sense.length > MAX_SENSE) return false;
  if (LABEL.test(sense) || LETTER_HEAD.test(sense)) return false;
  if (/[{}]/.test(sense)) return false;
  if (/undefined|null|NaN/.test(sense)) return false;
  if (!/[a-z]{2}/i.test(sense)) return false;
  return true;
}

/** Jastrow's own rendering: the first italic run of the entry. */
function jastrowSense(entry) {
  const sections = (entry.c && entry.c.s) || [];
  for (const section of sections) {
    const runs = String(section.d || '').match(/<i>([\s\S]*?)<\/i>/gi) || [];
    for (const run of runs) {
      const sense = tidy(plain(run));
      if (usable(sense)) return sense;
    }
  }
  return '';
}

/** Wiktionary: the shortest gloss is the most dictionary-like one. */
function wiktionarySense(entry) {
  let best = '';
  for (const sense of entry.senses || []) {
    for (const gloss of sense.glosses || []) {
      const cleaned = tidy(plain(gloss));
      if (!usable(cleaned)) continue;
      if (!best || cleaned.length < best.length) best = cleaned;
    }
  }
  return best;
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (target) => {
      https
        .get(target, { headers: { 'user-agent': 'otsaplugin-build' } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            get(res.headers.location);
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(target + ' -> HTTP ' + res.statusCode));
            return;
          }
          res.pipe(file);
          file.on('finish', () => file.close(() => resolve(dest)));
        })
        .on('error', reject);
    };
    get(url);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch one source from the first mirror that answers.
 *
 * The release build failed once on a 503 from raw.githubusercontent.com, which
 * is a hiccup, not a missing file: every source gets several attempts with a
 * widening wait, and a CDN mirror is tried before the origin. A mirror that
 * refuses (jsDelivr will not serve a file over 20 MB) just moves to the next.
 */
async function ensure(urls, dest, allowFetch) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return dest;
  if (!allowFetch) throw new Error('missing ' + dest + ' and --no-fetch was given');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const list = [].concat(urls);
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(2000 * Math.pow(2, attempt - 1));
    for (const url of list) {
      try {
        await download(url, dest);
        return dest;
      } catch (err) {
        last = err;
        if (fs.existsSync(dest)) fs.unlinkSync(dest);
      }
    }
  }
  throw new Error('could not fetch ' + path.basename(dest) + ': ' + (last && last.message));
}

function add(table, word, sense) {
  if (!word || !sense) return;
  const key = unpoint(word).trim();
  if (!key || /\s/.test(key)) return;
  const senses = table.get(key) || [];
  if (senses.indexOf(sense) >= 0) return;
  if (senses.length >= KEEP) return;
  senses.push(sense);
  table.set(key, senses);
}

async function main() {
  const outFile = process.argv[2];
  if (!outFile) {
    console.error('usage: node build/make_dictionary.js <out-file> [--cache DIR] [--no-fetch]');
    process.exit(2);
  }
  const allowFetch = process.argv.indexOf('--no-fetch') < 0;
  const cacheAt = process.argv.indexOf('--cache');
  const cache = cacheAt > 0 ? process.argv[cacheAt + 1] : path.join('build', '.cache');

  const table = new Map();
  let jastrowEntries = 0;
  let hebrewEntries = 0;

  for (const part of JASTROW_PARTS) {
    const urls = [
      'https://cdn.jsdelivr.net/gh/' + JASTROW_REPO + '@' + JASTROW_PIN + '/' + part,
      'https://raw.githubusercontent.com/' + JASTROW_REPO + '/' + JASTROW_PIN + '/' + part,
    ];
    const file = await ensure(urls, path.join(cache, path.basename(part)), allowFetch);
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (err) {
        continue;
      }
      jastrowEntries++;
      add(table, entry.hw, jastrowSense(entry));
    }
  }

  const wik = await ensure([WIKTIONARY_URL], path.join(cache, 'hebrew-wiktionary.jsonl'), allowFetch);
  for (const line of fs.readFileSync(wik, 'utf8').split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (err) {
      continue;
    }
    if (entry.lang_code && entry.lang_code !== 'he') continue;
    hebrewEntries++;
    add(table, entry.word, wiktionarySense(entry));
  }

  const lines = [];
  for (const [word, senses] of table) lines.push(word + '=' + senses.join('|'));
  lines.sort();
  const payload = lines.join('\n');
  const body = '/* Built by build/make_dictionary.js. Jastrow (1903) + Wiktionary Hebrew. */\n' +
    'window.__OTZ_EN = window.__OTZ_EN || {};\n' +
    'window.__OTZ_EN.dictionaryData = ' + JSON.stringify(payload) + ';\n';
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, body);
  console.error('jastrow entries ' + jastrowEntries + ', wiktionary entries ' + hebrewEntries +
    ', headwords ' + table.size + ', ' + body.length + ' bytes -> ' + outFile);
}

main().catch((err) => {
  // A dictionary source being down must not stop a release: the switch simply
  // has nothing to add until the next build. The table is a fallback, never the
  // reason a pack exists.
  console.error('dictionary build skipped: ' + err.message);
  const outFile = process.argv[2];
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(
      outFile,
      '/* Built by build/make_dictionary.js. Sources unavailable at build time; the dictionary is empty. */\n' +
        'window.__OTZ_EN = window.__OTZ_EN || {};\n' +
        'window.__OTZ_EN.dictionaryData = "";\n'
    );
  }
  process.exit(0);
});
