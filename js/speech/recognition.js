// speech/recognition.js — Web Speech recognition wrapper with watchdog
// (plan.md §5 step 3; design constraints in plan.md §1.1/§1.2/§3.3).
//
// API facts verified against MDN (fetched this session):
// - Constructor: window.SpeechRecognition || window.webkitSpeechRecognition
//   (the MDN error_event example uses exactly this expression).
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/error_event
// - Properties: lang, continuous (default false), interimResults (default false),
//   maxAlternatives (default 1).
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition
// - Methods: start(), stop() (returns captured audio, then result or nomatch),
//   abort() (stops, no result returned).
//   Sources: .../SpeechRecognition/start, .../SpeechRecognition/stop,
//            https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/abort
// - Final transcript: event.results[i][0].transcript.
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/result_event
// - Errors: event.error on SpeechRecognitionErrorEvent.
//   Source: https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/error_event
// - Events: start, result (final or interim if interimResults), nomatch, error, end.
//   Source: .../SpeechRecognition (Events section).
//
// Design rules implemented here (plan §1.2/§3.3):
// - A FRESH SpeechRecognition instance per interaction turn (never left running
//   continuously): bounds the damage of WebKit bug 321436 (silent recognition
//   death after media playback).
// - Watchdog: if the session produces NO event within LISTEN_TIMEOUT_MS, the
//   session is aborted and restarted ONCE; a second silence reports onGiveUp()
//   so the caller can show the touch-fallback hint.
// - GUARD_PAUSE: the mandatory pause between TTS end and start() is owned by
//   the state machine (state-machine.js GUARD_PAUSE_MS, default 4 s, tune on
//   device 3/4/5 s per plan §3.3). startRecognition() takes an optional
//   guardMs, default 0, so the pause is not applied twice.
// - confidence is NOT used as a grading signal (plan §1.1).
// - Contextual biasing via recognition.phrases (drill mode): NOT set here —
//   SpeechRecognitionPhrase shape and iOS Safari support are [NOT VERIFIED];
//   verify on device before adding (plan §3.4/§5 step 3).

export const LISTEN_TIMEOUT_MS = 8000; // plan §3.3: no event within TIMEOUT → watchdog

let session = null; // current active session { rec, handlers, watchdog, restarted, closed }

// Stray-event guard (real-device bug, 2026-12, plan §8): on iOS Safari an
// aborted SpeechRecognition can deliver a late 'end'/'error' AFTER we already
// replaced it with a new session (home mic → voice command → lesson loop).
// A handler attached to the OLD instance must not touch the NEW session.
// Fix: every handler checks that its session is still the current one.
// [Hypothesis for the real-device bug — see plan §8: NOT reproduced with the
// mocks in the container; to be confirmed on the iPhone after this fix.]

/** True when the browser exposes a SpeechRecognition constructor. */
export function isRecognitionAvailable() {
  return typeof window !== 'undefined' &&
    typeof (window.SpeechRecognition || window.webkitSpeechRecognition) === 'function';
}

/**
 * Start one listening turn. Calls (all optional) handlers:
 *   onStart()                  — recognition service began listening
 *   onInterim(text)            — interim transcript (for the live status line)
 *   onResult(text)             — final transcript, turn is over (caller decides)
 *   onNomatch()                — service finished without a significant result
 *   onError(code)              — event.error code (caller treats as recoverable)
 *   onGiveUp()                 — watchdog fired twice: show touch-fallback hint
 * `options.guardMs` inserts an extra pause before start() (default 0 — the
 * state machine already applies its GUARD_PAUSE; see plan §3.3).
 */
export function startRecognition(handlers = {}, options = {}) {
  closeSession('replaced'); // rule: one session at a time (plan §3.3 rule 1)

  if (!isRecognitionAvailable()) {
    handlers.onError?.('not-supported');
    return;
  }

  const guardMs = Number(options.guardMs) || 0;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : LISTEN_TIMEOUT_MS;
  const guardTimer = guardMs > 0 ? setTimeout(() => begin(handlers, false), guardMs) : null;
  session = { closed: false, guardTimer, guardMs, timeoutMs, handlers, rec: null, watchdog: null };
  if (guardMs === 0) begin(handlers, false);
}

/** True when `s` is still the current session and not closed. */
function isCurrent(s) {
  return session === s && !s.closed;
}

function begin(handlers, isRestart) {
  const s = session;
  if (!s || s.closed) return;

  const rec = new (window.SpeechRecognition || window.webkitSpeechRecognition)();
  s.rec = rec;
  rec.lang = 'it-IT';          // plan §3.4: recognition language is Italian
  rec.continuous = false;      // one command per turn (plan §3.3 rule 3)
  rec.interimResults = true;   // live status line while the user speaks
  // maxAlternatives left at default (1).

  const armWatchdog = () => {
    if (!isCurrent(s)) return;
    clearTimeout(s.watchdog);
    s.watchdog = setTimeout(() => onSilence(isRestart), s.timeoutMs);
  };
  // Any event (even a silent one) counts as life: the failure mode of bug
  // 321436 is *no* event, so the watchdog arms only while nothing fires.
  const alive = () => { if (isCurrent(s)) armWatchdog(); };
  // Stray-event guard: a late event from THIS instance after it was aborted/
  // replaced must not touch a newer session (real-device bug, plan §8).
  const mine = () => isCurrent(s);

  rec.onstart = () => { if (mine()) { alive(); handlers.onStart?.(); } };
  rec.onspeechstart = alive;
  rec.onsoundstart = alive;
  rec.onresult = (event) => {
    if (!mine()) return;
    alive();
    for (let i = 0; i < event.results.length; i++) {
      const alt = event.results[i][0]; // SpeechRecognitionAlternative (MDN result_event)
      if (event.results[i].isFinal) {
        endSession(s);                // final result ends the turn
        handlers.onResult?.(alt.transcript);
        return;
      }
      handlers.onInterim?.(alt.transcript);
    }
  };
  rec.onnomatch = () => { if (!mine()) return; alive(); endSession(s); handlers.onNomatch?.(); };
  rec.onerror = (event) => {
    if (!mine()) return;
    // 'aborted' is our own abort() — not an engine failure.
    if (event.error === 'aborted' && s.closed) return;
    alive();
    endSession(s);
    handlers.onError?.(event.error);
  };
  rec.onend = () => { if (mine()) { endSession(s); handlers.onEnd?.(); } };

  armWatchdog(); // also covers the case where start() itself produces no event
  try {
    rec.start();
  } catch (e) {
    // start() on an already-started instance throws — with a fresh instance
    // per turn this should not happen; report it as an engine error anyway.
    if (mine()) {
      endSession(s);
      handlers.onError?.(String(e?.name ?? e));
    }
  }
}

/** WebKit 321436 failure mode: total silence. Abort, restart ONCE, then give up. */
function onSilence(wasRestart) {
  const s = session;
  if (!s || s.closed) return;
  // [keep existing behaviour]
  console.warn('[recognition] watchdog: no event within', s.timeoutMs, 'ms — abort+restart');
  // Mark closed BEFORE abort(): abort() may synchronously fire 'end' on some
  // engines, and that must not tear down the restart path.
  s.closed = true;
  clearTimeout(s.watchdog);
  try { s.rec?.abort(); } catch { /* ignore */ }
  if (wasRestart) {
    session = null;
    s.handlers.onGiveUp?.();
  } else {
    session = { closed: false, guardTimer: null, guardMs: 0, timeoutMs: s.timeoutMs,
                handlers: s.handlers, rec: null, watchdog: null };
    begin(s.handlers, true);
  }
}

/** Detach a session. `s` may be null; only clears the global slot if `s` is current. */
function endSession(s) {
  if (!s) return;
  s.closed = true; // stops alive()/mine() from re-arming via stray events
  clearTimeout(s.watchdog);
  if (session === s) session = null;
}

/**
 * Stop the current session (graceful: stop(), wait for 'end').
 * Resolves with 'none' | 'end' | 'forced' | 'error'.
 * Force-aborts after FORCE_STOP_MS because iOS can also fail silently there
 * (plan §1.2) — the state machine must not hang waiting for 'end'.
 */
export function stopRecognition() {
  return new Promise((resolve) => {
    const s = session;
    if (!s) { resolve('none'); return; }
    // Detach the turn handlers first; the turn is over either way. The local
    // finish() below is the ONLY callback on this instance afterwards, so a
    // stray 'end' from the old engine cannot affect any newer session.
    endSession(s);
    let done = false;
    let fw = null;
    const finish = (r) => { if (!done) { done = true; clearTimeout(fw); resolve(r); } };
    if (s.rec) {
      s.rec.onend = () => finish('end');
      s.rec.onerror = () => finish('error');
      fw = setTimeout(() => { try { s.rec.abort(); } catch { /* ignore */ } finish('forced'); },
                      FORCE_STOP_MS);
      try { s.rec.stop(); } catch { finish('error'); return; }
    } else {
      finish('none');
    }
  });
}

export const FORCE_STOP_MS = 1500;

/** Immediately discard the current session without waiting (used on full stop). */
function closeSession(_reason) {
  const s = session;
  if (!s) return;
  endSession();
  clearTimeout(s.guardTimer);
  if (s.rec) {
    s.rec.onstart = s.onresult = s.onerror = s.onnomatch = s.onend = null;
    try { s.rec.abort(); } catch { /* ignore */ }
  }
}

/**
 * Abort any pending/active listening NOW (no promise wait). Used by full-stop
 * paths (stop/exit intents, page hide). Safe to call when nothing runs.
 */
export function abortRecognition() {
  closeSession('abort');
}