// worker/score.js — compare what Whisper heard with the expected phrase, by sound.
//
// `words` comes from the lesson file: "駅=えき は=は,わ どこ ですか", that is
// surface=reading[,other reading], or just the surface when it is all kana.
// Both sides become simplified romaji, then one alignment (edit distance over
// the whole phrase) tells which sounds belong to which word.

import { toRomaji } from 'wanakana';

/** Spellings Whisper chose for lesson phrases, same sound but other kanji. */
const HOMOPHONES = [['使用', 'しよう'], ['未知', 'みち'], ['下さい', 'ください'], ['良い', 'よい'], ['今日は', 'こんにちは']];

export function parseWords(spec) {
  return spec.trim().split(/\s+/).map((part) => {
    const [surface, readings] = part.split('=');
    return { surface, readings: (readings ?? surface).split(',') };
  });
}

/** Kana or romaji → one letter per sound; long vowels are doubled letters. */
export function sounds(text) {
  return toRomaji(text.normalize('NFKC').replace(/[をヲ]/g, 'お').replace(/[づヅ]/g, 'ず').replace(/[ぢヂ]/g, 'じ').replace(/[〜～]/g, 'ー'))
    .toLowerCase()
    .replace(/([aiueo])-+/g, '$1$1')
    .replace(/tch|cch|ch/g, (m) => (m === 'ch' ? 'C' : 'CC')).replace(/ssh/g, 'SS').replace(/sh/g, 'S').replace(/tts/g, 'TT').replace(/ts/g, 'T')
    .replace(/ou/g, 'oo').replace(/ei/g, 'ee')
    .replace(/[^a-zCST\p{Script=Han}]/gu, '');
}

const readable = (s) => s.replace(/CC/g, 'cch').replace(/SS/g, 'ssh').replace(/TT/g, 'tts').replace(/C/g, 'ch').replace(/S/g, 'sh').replace(/T/g, 'ts');

/** 曲がって=まがって → [曲, ま]: also right for other spellings of the ending. */
function stem({ surface, readings: [reading] }) {
  let a = 0;
  while (a < surface.length && surface[a] === reading[a]) a++;
  let b = 0;
  while (b < surface.length - a && b < reading.length - a && surface.at(-1 - b) === reading.at(-1 - b)) b++;
  return [surface.slice(a, surface.length - b), reading.slice(a, reading.length - b)];
}

/** Adding or dropping half of a long vowel or double consonant is a lighter error. */
const indel = (s, i) => (s[i] === s[i - 1] ? 0.5 : 1);

/** → { score 0-100, words: [{ word, score, heard }] } */
export function scorePhrase(spec, heardText) {
  const words = parseWords(spec);
  const kanji = [...HOMOPHONES, ...words.map(stem).filter(([k]) => /\p{Script=Han}/u.test(k)).sort((a, b) => b[0].length - a[0].length)];
  const heard = sounds(kanji.reduce((t, [k, r]) => t.replaceAll(k, r), heardText));
  const n = heard.length;

  // row[j] = cheapest way to explain heard[0..j) with the words so far;
  // from[j] = where in `heard` the current word started on that way.
  let row = new Array(n + 1).fill(0);
  for (let j = 1; j <= n; j++) row[j] = row[j - 1] + indel(heard, j - 1);
  const steps = [];
  words.forEach((w, index) => {
    let best = null;
    for (const target of w.readings.map(sounds)) {
      // The first word also owns whatever was said before it.
      let cur = [...row];
      let from = row.map((_, j) => (index ? j : 0));
      for (let i = 1; i <= target.length; i++) {
        const next = [cur[0] + indel(target, i - 1)];
        const nextFrom = [from[0]];
        for (let j = 1; j <= n; j++) {
          const options = [
            [cur[j - 1] + (target[i - 1] === heard[j - 1] ? 0 : 1), from[j - 1]],
            [cur[j] + indel(target, i - 1), from[j]],
            [next[j - 1] + indel(heard, j - 1), nextFrom[j - 1]],
          ];
          [next[j], nextFrom[j]] = options.reduce((a, b) => (b[0] < a[0] ? b : a));
        }
        cur = next; from = nextFrom;
      }
      if (!best) best = cur.map((cost, j) => ({ cost, from: from[j], size: target.length }));
      else cur.forEach((cost, j) => { if (cost < best[j].cost) best[j] = { cost, from: from[j], size: target.length }; });
    }
    steps.push({ before: row, best });
    row = best.map((b) => b.cost);
  });

  const result = [];
  let end = n;
  for (let k = words.length - 1; k >= 0; k--) {
    const { cost, from, size } = steps[k].best[end];
    const own = cost - (k ? steps[k].before[from] : 0);
    result.unshift({ word: words[k].surface, size, score: Math.max(0, Math.round(100 * (1 - own / size))), heard: readable(heard.slice(from, end)) });
    end = from;
  }
  const total = result.reduce((s, w) => s + w.size, 0);
  const score = Math.round(result.reduce((s, w) => s + w.score * w.size, 0) / total);
  return { score, words: result.map(({ size, ...w }) => w) };
}
