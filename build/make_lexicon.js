/* Build the cross-book rendering lexicon that ships with the plugin.
 *
 *   node build/make_lexicon.js <data-dir> <out-file>
 *
 * <data-dir> is the directory of built chunk-*.js files (dist/full-data). For
 * every short segment (<= 20 Hebrew tokens, where a word's place in the line
 * still means something) each Hebrew token votes for the English words nearest
 * its proportional position; over the whole library the noise averages out and
 * the surviving pairs are the renderings worth shipping. Stop words are left
 * out of the English side: they belong to the grammar table, not here.
 *
 * The output is one line per token, "token=form:prob,form:prob", which the
 * plugin parses on first use.
 */

'use strict';
const fs = require('fs');
const path = require('path');
const HEB = /[\u0590-\u05FF]/;
const NQ = /[\u0591-\u05c7]/g;
const STOP = new Set(('the a an and or of to in on for with by at from as is are was were be been being ' +
  'it its this that these those he she they we you i his her their our your my him them us me ' +
  'not if but than then when while which who whom whose what where into over under upon per ' +
  'so even thus hence do does did have has had himself herself itself themselves shall will ' +
  'would thou thee thy').split(' '));
function hebrewTokens(t){const s=String(t||'').replace(NQ,'').replace(/\{[^}]*\}/g,' ').replace(/<[^>]*>/g,' ').replace(/[\u05be\u2010-\u2015]/g,' ').replace(/[0-9]/g,'').replace(/[,.:;!?()[\]{}"']/g,' ');return s.split(/\s+/).filter(x=>x&&HEB.test(x));}
function englishTokens(t){const s=String(t||'').replace(/<[^>]*>/g,' ').toLowerCase().replace(/[0-9]+/g,' ');return (s.match(/[a-z]+(?:'[a-z]+)*/g)||[]).filter(w=>!STOP.has(w)&&w.length>1);}
function family(w){if(w.length<=3)return w;let t=w.endsWith("'s")?w.slice(0,-2):w;if(t.length>4&&t.endsWith('ies'))t=t.slice(0,-3)+'y';else if(t.length>4&&/(ches|shes|sses|xes)$/.test(t))t=t.slice(0,-2);else if(t.length>3&&/[^su]s$/.test(t))t=t.slice(0,-1);if(t.length>5&&t.endsWith('ing'))t=t.slice(0,-3).replace(/([^aeiouls])\1$/,'$1');else if(t.length>4&&t.endsWith('ed'))t=t.slice(0,-2).replace(/([^aeiouls])\1$/,'$1');if(t.length>3&&t.endsWith('e'))t=t.slice(0,-1);return t;}
// Editions that mark the literal translation (Koren / Steinsaltz set it in
// bold) hand over a target far closer to the Hebrew than the whole segment,
// which also carries the explanation. Reading only the marked text is the
// cheapest sharpening available.
function literalText(html){
  const runs=String(html||'').match(/<b>([\s\S]*?)<\/b>/gi);
  if(!runs) return null;
  const text=runs.map(r=>r.replace(/<[^>]*>/g,' ')).join(' ').trim();
  return text.split(/\s+/).filter(Boolean).length>=3 ? text : null;
}

function parseChunk(file){const raw=fs.readFileSync(file,'utf8');const s=raw.indexOf('{'),e=raw.lastIndexOf('}');if(s<0||e<0)return null;try{return JSON.parse(raw.slice(s,e+1));}catch(err){return null;}}

const dataDir=process.argv[2], outFile=process.argv[3];
const files=fs.readdirSync(dataDir).filter(f=>f.startsWith('chunk-')&&f.endsWith('.js')).sort();
const tokens=Object.create(null);   // token -> {fam: count}
const totals=Object.create(null);
const formOf=Object.create(null);   // fam -> most common surface form

function prune(keep){
  for(const tok in tokens){
    const row=tokens[tok];
    const keys=Object.keys(row);
    if(keys.length>keep){
      keys.sort((a,b)=>row[b]-row[a]);
      for(let i=keep;i<keys.length;i++) delete row[keys[i]];
    }
  }
}
let processed=0;
for(const f of files){
  const chunk=parseChunk(path.join(dataDir,f));
  processed++;
  if(!chunk||!chunk.units) continue;
  for(const unit of chunk.units){
    if(!unit.h) continue;
    for(let s=0;s<unit.h.length;s++){
      const he=unit.h[s], rawEn=unit.e&&unit.e[s];
      if(!he||!rawEn) continue;
      const marked=literalText(rawEn);
      const en=marked||rawEn;
      const toks=hebrewTokens(he), words=englishTokens(en);
      if(!toks.length||!words.length) continue;
      if(toks.length>20) continue;
      const fams=words.map(family);
      for(let i=0;i<toks.length;i++){
        const at=toks.length>1?i/(toks.length-1):0.5;
        const centre=at*(fams.length-1);
        const lo=Math.max(0,Math.floor(centre)-1), hi=Math.min(fams.length-1,Math.ceil(centre)+1);
        const row=tokens[toks[i]]||(tokens[toks[i]]=Object.create(null));
        totals[toks[i]]=(totals[toks[i]]||0)+1;
        const seen={};
        for(let k=lo;k<=hi;k++){
          const fam=fams[k];
          if(seen[fam])continue; seen[fam]=1;
          row[fam]=(row[fam]||0)+1;
          if(!formOf[fam]) formOf[fam]=words[k];
        }
      }
    }
  }
  if(processed%100===0) prune(8);
}
prune(6);

// ---- morphology -----------------------------------------------------------------
//
// A word the table does not list is usually a listed word wearing a prefix or a
// suffix. Rather than inventing forms, every token is folded onto the stem it
// actually shares with a word the library uses: a strip is accepted only when
// what is left is at least three letters and appears in the library on its own.
const PREFIXES = ['וה','וב','ול','ומ','וש','כש','מה','ו','ה','ב','כ','ל','מ','ש','ד','ק'];
const SUFFIXES = ['יהם','יהן','יכם','יכן','ינו','אני','ים','ות','יו','יה','יך','כם','כן','ין','י','ך','ם','ן','ה','ת','א',''];

// Only a suffix folds a word onto its stem: a prefix adds a word of its own
// ("and", "in", "that"), so pooling a prefixed form's votes into the bare stem
// would teach the stem the prefix's meaning.
function stemOf(token, totals) {
  if (token.length < 4) return token;
  let best = token;
  let bestCount = totals[token] || 0;
  for (const suf of SUFFIXES) {
    if (!suf || !token.endsWith(suf)) continue;
    const stem = token.slice(0, -suf.length);
    if (stem.length < 3) continue;
    const count = totals[stem] || 0;
    if (count > bestCount) {
      best = stem;
      bestCount = count;
    }
  }
  return best;
}

const MIN_TOTAL=8, MIN_P=0.3, KEEP=3;
// Fold every token onto its stem and let the stem carry the votes of all its
// forms. The table then answers a form it never saw, provided the stem it
// belongs to is one the library uses.
const stems=Object.create(null);
const stemTotals=Object.create(null);
for(const tok in tokens){
  const total=totals[tok]||0;
  if(total<2) continue;
  const stem=stemOf(tok, totals);
  const row=stems[stem]||(stems[stem]=Object.create(null));
  stemTotals[stem]=(stemTotals[stem]||0)+total;
  const mine=tokens[tok];
  for(const fam in mine) row[fam]=(row[fam]||0)+mine[fam];
}

const out=[];
let kept=0;
const emit=(table, sums, minTotal)=>{
  for(const key in table){
    const total=sums[key]||1;
    if(total<minTotal) continue;
    const row=table[key];
    const entries=Object.keys(row).map(f=>[f,row[f]/total,row[f]]).filter(e=>e[1]>=MIN_P&&e[2]>=5).sort((a,b)=>b[1]-a[1]).slice(0,KEEP);
    if(!entries.length) continue;
    kept++;
    out.push(key+'='+entries.map(e=>formOf[e[0]]+':'+Math.round(e[1]*100)).join(','));
  }
};
// The stem row first (every form's votes pooled), then the exact token row, so a
// word with a sense of its own keeps it.
emit(stems, stemTotals, MIN_TOTAL);
emit(tokens, totals, MIN_TOTAL);
// Function words are the other half of the job: a particle's rendering is
// grammatical and the same everywhere, so it does not need the reader's line to
// vouch for it. They are kept apart because they are used differently.
const functionWords=[];
const contentWords=[];
for(const line of out){
  const eq=line.indexOf('=');
  const first=line.slice(eq+1).split(',')[0];
  const colon=first.lastIndexOf(':');
  const form=first.slice(0,colon), p=Number(first.slice(colon+1))/100;
  if(STOP.has(form) && p>=0.6) functionWords.push(line);
  else contentWords.push(line);
}
const body=contentWords.join('\n')+'\n---\n'+functionWords.join('\n');
fs.writeFileSync(outFile,'window.__OTZ_EN.lexicon("'+'x'+'",function(){return "'+''+'";});\n'+body);
fs.writeFileSync(outFile,
  '/* Built by build/make_lexicon.js from the pack this ships with. */\n' +
  'window.__OTZ_EN = window.__OTZ_EN || {};\n' +
  'window.__OTZ_EN.lexiconData = ' + JSON.stringify(body) + ';\n');
process.stdout.write('files ' + processed + ' tokens ' + Object.keys(tokens).length + ' kept ' + kept +
  ' bytes ' + fs.statSync(outFile).size + '\n');
