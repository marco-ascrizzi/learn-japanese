// speech/recognition.js — one listening turn with the Web Speech API (it-IT).
//
// Shaped by iOS Safari problems (archived.md §1.2, §8):
// - WebKit bug 321436: after audio playback, start() can produce no event at
//   all → watchdog, one restart, then onGiveUp().
// - A replaced session can deliver late events → each handler checks that its
//   turn is still the current one.
// - The engine can still hold the mic after the final result → stopRecognition()
//   waits for its real 'end' before anything is spoken.

export const LISTEN_TIMEOUT_MS = 8000;
export const FORCE_STOP_MS = 1500;

let turn = null;   // current turn { handlers, timeoutMs, timer, engine, started, interim, restarted }
let engine = null; // last engine that may still hold the mic { rec, ended, waiters }

const Ctor = () => globalThis.window?.SpeechRecognition ?? globalThis.window?.webkitSpeechRecognition;

export const isRecognitionAvailable = () => typeof Ctor() === 'function';

/** End turn `t` with one outcome. Every turn gets exactly one, or is aborted. */
function settle(t, outcome, arg) {
  if (turn !== t) return;
  turn = null;
  clearTimeout(t.timer);
  t.handlers[outcome]?.(arg);
}

function abortEngine(e) {
  if (e && !e.ended) { try { e.rec.abort(); } catch { /* already dead */ } }
}

/**
 * Handlers (exactly one of the last four is called, unless the turn is aborted):
 *   onInterim(text), onResult(text), onNomatch(), onError(code), onGiveUp()
 */
export function startRecognition(handlers = {}, { timeoutMs = LISTEN_TIMEOUT_MS } = {}) {
  abortRecognition();
  if (!isRecognitionAvailable()) { handlers.onError?.('not-supported'); return; }
  turn = { handlers, timeoutMs, timer: null, engine: null, started: false, interim: '', restarted: false };
  begin(turn);
}

function begin(t) {
  const rec = new (Ctor())();
  const e = { rec, ended: false, waiters: [] };
  t.engine = engine = e;
  rec.lang = 'it-IT';
  rec.continuous = false;
  rec.interimResults = true;

  const mine = () => turn === t && t.engine === e;
  const alive = () => {
    if (!mine()) return;
    clearTimeout(t.timer);
    t.timer = setTimeout(() => onSilence(t), t.timeoutMs);
  };

  rec.onstart = () => { if (mine()) { t.started = true; alive(); } };
  rec.onspeechstart = rec.onsoundstart = alive;
  rec.onresult = (event) => {
    if (!mine()) return;
    alive();
    const results = Array.from(event.results);
    const text = results.map((r) => r[0].transcript).join(' ').trim();
    if (!text) return;
    if (results.every((r) => r.isFinal)) { settle(t, 'onResult', text); return; }
    t.interim = text;
    t.handlers.onInterim?.(text);
  };
  rec.onnomatch = () => { if (mine()) finishEmpty(t); };
  rec.onerror = (event) => {
    if (!mine()) return;
    if (event.error === 'no-speech' || event.error === 'aborted') finishEmpty(t);
    else settle(t, 'onError', event.error);
  };
  rec.onend = () => {
    e.ended = true;
    e.waiters.splice(0).forEach((f) => f('end'));
    if (mine()) finishEmpty(t); // ended with no final result: the turn must still close
  };

  alive(); // also covers a start() that never produces an event
  try { rec.start(); } catch (err) { e.ended = true; settle(t, 'onError', String(err?.name ?? err)); }
}

/** No final result: use what was heard so far, if anything. */
function finishEmpty(t) {
  if (t.interim) settle(t, 'onResult', t.interim);
  else settle(t, 'onNomatch');
}

function onSilence(t) {
  if (turn !== t) return;
  const e = t.engine;
  if (t.started) {
    finishEmpty(t); // the engine is alive, nobody spoke
  } else if (!t.restarted) {
    console.warn('[recognition] no event at all: restarting once');
    t.restarted = true;
    t.engine = null; // detach first: abort() may fire 'end' synchronously
    abortEngine(e);
    begin(t);
    return;
  } else {
    settle(t, 'onGiveUp');
  }
  abortEngine(e);
}

/** Resolves when the microphone is really released ('none' | 'end' | 'forced'). */
export function stopRecognition() {
  if (turn) { clearTimeout(turn.timer); turn = null; }
  const e = engine;
  if (!e || e.ended) return Promise.resolve('none');
  return new Promise((resolve) => {
    const force = setTimeout(() => { abortEngine(e); e.ended = true; resolve('forced'); }, FORCE_STOP_MS);
    e.waiters.push((r) => { clearTimeout(force); resolve(r); });
    try { e.rec.stop(); } catch { /* the timer resolves */ }
  });
}

/** Drop the current turn now, without calling its handlers. */
export function abortRecognition() {
  if (turn) { clearTimeout(turn.timer); turn = null; }
  abortEngine(engine);
}
