// speech/tts.js — speech synthesis: voice choice, queue, speed.
//
// iOS facts measured on the target iPhone (logs/iphone-voices.json): ja-JP voice
// "Kyoko" and it-IT voice "Alice" exist, but getVoices() is empty until the
// 'voiceschanged' event. Both `voice` and `lang` must be set. 'end' may never
// fire, so callers add a timeout and cancelSpeech() settles the pending job.

const SLOW = 0.75;
const synth = globalThis.window?.speechSynthesis;

let jaVoice = null;
let itVoice = null;
let voicesLoaded = false;
let jaRate = 1;

let queue = [];
let active = null; // current job; it keeps a reference to its utterance, or the
                   // browser may garbage-collect it and never fire 'end'

/** iOS wants the first speak() inside a tap: an empty utterance unlocks the rest. */
export function warmUpSpeech() {
  try { synth?.speak(new SpeechSynthesisUtterance('')); }
  catch (e) { console.warn('[tts] warm-up failed:', e); }
}

export function initTts() {
  if (!synth) { showBanner('Questo browser non può leggere le frasi'); return; }
  resolveVoices();
  synth.addEventListener?.('voiceschanged', resolveVoices);
}

function resolveVoices() {
  const voices = synth.getVoices();
  const pick = (tag) =>
    voices.find((v) => v.lang.replace('_', '-') === tag) ??
    voices.find((v) => v.lang.startsWith(tag.slice(0, 2))) ?? null;
  jaVoice = pick('ja-JP');
  itVoice = pick('it-IT');
  voicesLoaded = voices.length > 0;
  // An empty list only means "not loaded yet": do not alarm the user.
  if (voicesLoaded && !jaVoice) showBanner('Voce giapponese non installata: leggo la trascrizione');
  else document.getElementById('tts-banner')?.classList.add('hidden');
}

function showBanner(text) {
  const el = document.getElementById('tts-banner');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
}

export const setSlow = (slow) => { jaRate = slow ? SLOW : 1; };

/** Speak Japanese → 'end' | 'error' | 'canceled'. An Italian voice cannot read
 *  kanji, so without a Japanese voice it reads the romaji. */
export function speakJa(text, romaji) {
  if (voicesLoaded && !jaVoice && romaji) return enqueue(romaji, 'it-IT', itVoice, jaRate);
  return enqueue(text, 'ja-JP', jaVoice, jaRate);
}

export const speakIt = (text) => enqueue(text, 'it-IT', itVoice, 1);

function enqueue(text, lang, voice, rate) {
  if (!synth) return Promise.resolve('error');
  return new Promise((resolve) => {
    queue.push({ text, lang, voice, rate, resolve });
    pump();
  });
}

function pump() {
  if (active || !queue.length) return;
  const job = (active = queue.shift());
  const u = (job.utterance = new SpeechSynthesisUtterance(job.text));
  if (job.voice) u.voice = job.voice;
  u.lang = job.voice?.lang ?? job.lang;
  u.rate = job.rate;
  const finish = (result) => {
    if (active !== job) return;
    active = null;
    job.resolve(result);
    pump();
  };
  u.addEventListener('end', () => finish('end'));
  u.addEventListener('error', () => finish('error'));
  try { synth.speak(u); } catch { finish('error'); }
}

/** Silence everything; pending promises resolve with 'canceled'. */
export function cancelSpeech() {
  const jobs = active ? [active, ...queue] : queue;
  queue = [];
  active = null;
  jobs.forEach((j) => j.resolve('canceled'));
  synth?.cancel();
}
