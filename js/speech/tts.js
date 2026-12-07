// speech/tts.js — TTS: voice resolution, caching, utterance queue, rate control
// (plan.md §5 step 2; design constraints in plan.md §1.2 / §2.3).
//
// Verified against MDN (fetched during this session):
// - speechSynthesis.getVoices() returns array of SpeechSynthesisVoice; often
//   empty on first call → use the "voiceschanged" event.
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/getVoices
// - "voiceschanged" event on SpeechSynthesis (addEventListener or onvoiceschanged).
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/voiceschanged_event
// - utterance.voice = SpeechSynthesisVoice object from getVoices(); utterance.lang =
//   BCP 47 tag; set BOTH (plan §1.2: lang alone is not enough on Safari).
//   Sources: https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisUtterance/voice
//            https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisUtterance/lang
// - utterance.rate: 0.1..10, default 1 ("normal"). 0.75/1.0 per plan §3.4.
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisUtterance/rate
// - speechSynthesis.speak(u) enqueues; speechSynthesis.cancel() removes the whole
//   queue immediately.
//   Sources: https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/speak
//            https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/cancel
// - utterance events: "end" (finished), "error" (failed).
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisUtterance
//
// OPEN QUESTION gated on real device (plan §5 step 2): iOS 18 ja-JP voice reports
// exist; until getVoices() output is recorded on the real iPhone (use
// tools/device-voice-probe.html), the ja-JP audio strategy is provisional.
// This module implements the plan's fallback either way, so it is safe to run.

const RATES = Object.freeze({ SLOW: 0.75, NORMAL: 1.0 });

const JA_LANG_PREFIX = 'ja';          // plan §1.2: v.lang.startsWith('ja')
const JA_LANG_TAG = 'ja-JP';
const IT_LANG_PREFIX = 'it';

const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;

let jaVoice = null;        // cached SpeechSynthesisVoice for Japanese (or null)
let itVoice = null;        // cached SpeechSynthesisVoice for Italian (or null)
let voicesResolved = false;
let jaAvailable = false;   // getVoices().filter(v => v.lang.startsWith('ja')).length > 0
let currentRate = RATES.NORMAL;

let queue = [];            // pending { text, langTag, voiceOrNull } — FIFO, one at a time
let active = false;        // only one audio actor at a time (plan §3.3 rule 1)
let activeJob = null;      // the currently-speaking job (may never fire end on iOS)

const listeners = new Set(); // notified after each voice re-resolution

// ---------------------------------------------------------------- init / voices

/**
 * Unlock TTS inside a user-gesture handler. iOS Safari is reported to require
 * the first speechSynthesis.speak() to run synchronously inside a tap/click;
 * speaking an EMPTY utterance inside the gesture unlocks speech for the whole
 * session (community workaround, reported working on iOS Safari).
 * Sources (community, NOT primary/official — Apple documents no gesture rule):
 *   https://stackoverflow.com/questions/67655133/when-will-speechsynthesis-speak-work-on-ios-safari
 *   https://stackoverflow.com/questions/61658740 (fetched this session)
 * Safe no-op if speechSynthesis is missing; the empty utterance is inaudible.
 */
export function warmUpSpeech() {
  if (!synth) return;
  try {
    const u = new SpeechSynthesisUtterance('');
    synth.speak(u);
  } catch (e) {
    console.warn('[tts] warm-up speak() threw:', e);
  }
}

export function initTts() {
  if (!synth) {
    console.error('[tts] window.speechSynthesis not available');
    jaAvailable = false;
    showBanner('Voce giapponese non disponibile');
    return;
  }
  // getVoices() is often empty on first call → resolve now AND on voiceschanged.
  resolveVoices();
  synth.addEventListener('voiceschanged', () => resolveVoices());
}

function resolveVoices() {
  if (!synth) return;
  const voices = synth.getVoices();

  // PLAN §5 STEP 2: log the actual getVoices() output — record on a real iPhone
  // (tools/device-voice-probe.html) before finalizing the audio strategy.
  console.log('[tts] getVoices():', voices.map(
    (v) => `${v.name} | lang=${v.lang} | default=${v.default}`
  ));
  try {
    // JSON copy for easy extraction from the device (Safari console / probe page).
    console.log('[tts] getVoices() JSON:', JSON.stringify(
      voices.map((v) => ({ name: v.name, lang: v.lang, default: v.default,
                           localService: v.localService }))));
  } catch (_e) { /* structured clone issue — the line above is enough */ }

  voicesResolved = voices.length > 0;

  // Prefer an exact ja-JP voice, then any ja-* voice (plan §1.2 runtime check).
  jaVoice =
    voices.find((v) => v.lang === JA_LANG_TAG) ??
    voices.find((v) => v.lang.startsWith(JA_LANG_PREFIX)) ??
    null;
  jaAvailable = voices.filter((v) => v.lang.startsWith(JA_LANG_PREFIX)).length > 0;

  // Italian voice for instructions and as Japanese fallback (plan §2.3).
  itVoice =
    voices.find((v) => v.lang === 'it-IT') ??
    voices.find((v) => v.lang.startsWith(IT_LANG_PREFIX)) ??
    null;

  if (jaAvailable) {
    hideBanner();
  } else {
    // plan §1.2/§2.3: visible banner + fallback voice reading the Japanese text.
    showBanner('Voce giapponese non disponibile');
  }

  for (const fn of listeners) {
    try { fn({ jaVoice, itVoice, jaAvailable, voicesResolved }); }
    catch (e) { console.error('[tts] listener error', e); }
  }
}

/** Subscribe to voice-resolution updates. Returns an unsubscribe function. */
export function onVoicesChanged(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Current voice state (for the state machine / UI, steps 3–4). */
export function getVoiceState() {
  return { jaVoice, itVoice, jaAvailable, voicesResolved };
}

export function isJaAvailable() {
  return jaAvailable;
}

// ---------------------------------------------------------------- rate control

/** Set utterance rate: RATES.SLOW (0.75, "più lento") or RATES.NORMAL (1.0). */
export function setRate(rate) {
  currentRate = (rate === RATES.SLOW) ? RATES.SLOW : RATES.NORMAL;
}

export function getRate() {
  return currentRate;
}

// ---------------------------------------------------------------- banner

function showBanner(text) {
  const el = typeof document !== 'undefined' ? document.getElementById('tts-banner') : null;
  if (el) {
    el.textContent = text;
    el.classList.remove('hidden');
  }
}

function hideBanner() {
  const el = typeof document !== 'undefined' ? document.getElementById('tts-banner') : null;
  if (el) el.classList.add('hidden');
}

// ---------------------------------------------------------------- queue / speak

/**
 * Speak Japanese text. Uses the cached ja-JP voice; if none, falls back to the
 * it-IT voice reading the Japanese text (plan §2.3). Resolves with
 * 'end' | 'error' | 'canceled' when this utterance finishes.
 */
export function speakJa(text) {
  if (!synth) return Promise.resolve('error');
  // Fallback: Italian voice reading Japanese text. We set voice AND lang to the
  // it voice's tag so iOS actually selects it (setting voice alone has iOS
  // quirks; setting lang alone is not enough — plan §1.2). If an it voice has
  // not resolved yet, fall back to no voice and let the engine default apply.
  const voice = jaVoice ?? itVoice;
  const langTag = jaVoice ? JA_LANG_TAG : (itVoice ? itVoice.lang : JA_LANG_TAG);
  return enqueue(text, langTag, voice);
}

/** Speak Italian text (instructions, help) with the it-IT system voice. */
export function speakIt(text) {
  if (!synth) return Promise.resolve('error');
  return enqueue(text, itVoice ? itVoice.lang : 'it-IT', itVoice);
}

function enqueue(text, langTag, voiceOrNull) {
  return new Promise((resolve) => {
    queue.push({ text, langTag, voiceOrNull, resolve });
    pump();
  });
}

function pump() {
  if (active || queue.length === 0 || !synth) return;
  active = true;
  const job = (activeJob = queue.shift());
  const u = new SpeechSynthesisUtterance(job.text);
  // Set BOTH voice (SpeechSynthesisVoice object) and lang (BCP 47 string).
  // Sources: MDN SpeechSynthesisUtterance/voice, SpeechSynthesisUtterance/lang.
  if (job.voiceOrNull) u.voice = job.voiceOrNull;
  u.lang = job.langTag;
  u.rate = currentRate; // 0.75 slow / 1.0 normal (plan §3.4)

  let settled = false;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    active = false;
    activeJob = null;
    job.resolve(result);
    pump(); // next in queue
  };
  job.finish = finish; // callable from cancelSpeech() (end may never fire on iOS)
  u.addEventListener('end', () => finish('end'));
  u.addEventListener('error', (e) => {
    console.error('[tts] utterance error:', e.error ?? 'unknown');
    finish('error');
  });

  try {
    synth.speak(u);
  } catch (e) {
    console.error('[tts] speak() threw:', e);
    finish('error');
  }
}

/**
 * Stop everything: clear the queue and cancel current+queued speech
 * (MDN: cancel() removes both from the queue immediately).
 * Pending promises resolve with 'canceled'. Used before recognition starts
 * (plan §3.3 rule 1: only one audio actor at a time) — wiring in step 4.
 */
export function cancelSpeech() {
  const pending = queue;
  queue = [];
  for (const job of pending) job.resolve('canceled');
  // The active utterance's 'end'/'error' may never fire on iOS (WebKit silent
  // failure mode, plan §1.2) — settle it explicitly here.
  if (activeJob && activeJob.finish) activeJob.finish('canceled');
  if (synth) synth.cancel();
  active = false;
  activeJob = null;
}
