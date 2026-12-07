// state-machine.js — lesson loop state machine (plan.md §5 step 4; design in
// plan.md §3.3). It exists mainly to survive the iOS bugs in plan §1.2:
//
//   IDLE → INTRO_TTS → LISTENING → (command matched) → dispatch
//   LISTENING → (no match / error) → RECOVERING → LISTENING
//   GUARD_PAUSE between any TTS end and the next recognition.start().
//
// Rules implemented (plan §3.3):
// 1. Only one audio actor at a time: TTS ends → GUARD_PAUSE → recognition
//    starts; recognition fully stopped (stop(), wait for end/force) before TTS.
// 2. Watchdog in every state (recognition.js LISTEN_TIMEOUT_MS + retry cap
//    here) falling back to IDLE with a touch-hint — the known failure mode is
//    silence, not errors.
// 3. Recognition restarted per interaction turn (recognition.js makes a fresh
//    instance every start).
// 4. Every voice action is also a big on-screen button (wired in app.js).
//
// Phase 2 will add ASKING / ANSWERING states (plan §4) — the optional
// expected_ja/expected_romaji lesson fields are kept untouched.

import * as ui from './ui.js';
import * as tts from './speech/tts.js';
import * as rec from './speech/recognition.js';
import { parseCommand, HELP_TEXT_IT } from './speech/commands.js';

export const States = Object.freeze({
  IDLE: 'IDLE',
  INTRO_TTS: 'INTRO_TTS',
  LISTENING: 'LISTENING',
  RECOVERING: 'RECOVERING',
  GUARD_PAUSE: 'GUARD_PAUSE',
});

/** Mandatory pause TTS end → recognition.start(). Tune on device: 3/4/5 s
 *  (plan §1.2 partial-workaround evidence, §5 step 3). Start at 4 s. */
export const GUARD_PAUSE_MS = 2000; // tuned to 2 s on device (user, step 5)
let guardPauseMs = GUARD_PAUSE_MS;
/** Tune the pause on a real device (plan §5 step 3: test 3/4/5 s). */
export function setGuardPauseMs(ms) {
  guardPauseMs = Math.max(0, Number(ms) || 0);
}

const MAX_LISTEN_RETRIES = 3; // RECOVERING attempts before touch-only fallback

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Plan §3.3 rule 2 (watchdog everywhere): INTRO_TTS must not hang forever.
 *  Real-device bug (plan §8.3.2): if speak() never fires end/error (iOS Safari
 *  silent failure), runLoop stayed on "leggo…" forever. On timeout we give up
 *  on the audio for that item and CONTINUE the loop (guard pause → listening),
 *  so voice navigation keeps working without sound. */
export const TTS_TIMEOUT_MS = 15000;
let ttsTimeoutMs = TTS_TIMEOUT_MS;
export function setTtsTimeoutMs(ms) {
  ttsTimeoutMs = Math.max(0, Number(ms) || 0);
}

/** Resolves 'timeout' if `p` has not settled within the TTS timeout. */
async function withTtsTimeout(p) {
  if (ttsTimeoutMs <= 0) return p;
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((r) => { timer = setTimeout(() => r('timeout'), ttsTimeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createStateMachine() {
  let gen = 0;             // generation token: bumping it invalidates running loops
  let state = States.IDLE;
  let loopRunning = false;
  let retries = 0;

  const activeStates = [States.INTRO_TTS, States.LISTENING,
                        States.RECOVERING, States.GUARD_PAUSE];
  const isActive = () => activeStates.includes(state);

  function setState(s, text, kind = 'idle') {
    state = s;
    ui.setStatus(text, kind);
  }

  /** GUARD_PAUSE state: wait GUARD_PAUSE_MS; false if superseded meanwhile. */
  async function guardPause(token) {
    setState(States.GUARD_PAUSE, 'preparo il microfono…');
    await sleep(guardPauseMs);
    return gen === token;
  }

  /**
   * One listening turn. Resolves:
   *   { kind:'result', text } | { kind:'nomatch' } | { kind:'error', code }
   *   { kind:'giveup' }  (watchdog silent twice → touch fallback hint)
   */
  function listenTurn() {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };

      if (!rec.isRecognitionAvailable()) {
        setState(States.IDLE, 'riconoscimento vocale non disponibile — usa i pulsanti', 'error');
        done({ kind: 'error', code: 'not-supported' });
        return;
      }

      setState(States.LISTENING, 'in ascolto… di\' un comando', 'listening');
      ui.setListening?.(true);
      rec.startRecognition({
        onInterim: (t) => { if (!settled) ui.setStatus(`in ascolto… «${t}»`, 'listening'); },
        onResult: (t) => { ui.setListening?.(false); done({ kind: 'result', text: t }); },
        onNomatch: () => { ui.setListening?.(false); done({ kind: 'nomatch' }); },
        onError: (code) => { ui.setListening?.(false); done({ kind: 'error', code }); },
        onGiveUp: () => { ui.setListening?.(false); done({ kind: 'giveup' }); },
      });
    });
  }

  /** Main loop: speak item → GUARD_PAUSE → listen → dispatch → repeat. */
  async function runLoop(token) {
    loopRunning = true;
    ui.setPlaying(true);
    retries = 0;

    while (gen === token) {
      const item = ui.getCurrentItem();
      if (!item) { fullStop(); return; }

      // Rule 1: recognition fully stopped before any TTS.
      await rec.stopRecognition();
      if (gen !== token) return;

      tts.cancelSpeech();
      setState(States.INTRO_TTS, 'leggo…');
      const r = await withTtsTimeout(tts.speakJa(item.ja));
      if (gen !== token) return;
      if (r === 'timeout') {
        // Watchdog: utterance never settled (iOS silent failure, plan §8.3.2).
        // Clear the stuck utterance and keep the loop alive — the user can
        // still give voice commands and use the buttons.
        console.warn('[state-machine] TTS timed out after', ttsTimeoutMs, 'ms — continuing without audio');
        tts.cancelSpeech();
        ui.setStatus('audio non disponibile — continuo senza voce', 'error');
        await sleep(1500); // let the user read the hint before listening resumes
        if (gen !== token) return;
        // NB: do NOT `continue` here — that would re-speak the same item and
        // time out forever. Fall through to guard pause + listening instead.
      } else if (r === 'canceled') {
        return; // loop cancelled elsewhere
      }

      if (!(await guardPause(token))) return;

      const out = await listenTurn();
      if (gen !== token) return;
      await rec.stopRecognition(); // rule 1: no overlap with the next TTS

      if (out.kind === 'result') {
        retries = 0;
        const cmd = parseCommand(out.text);
        if (!cmd) {
          // Garbled / out of grammar: RECOVERING → LISTENING (plan §3.3).
          setState(States.RECOVERING, `non ho capito «${out.text}» — riprovo`);
          await sleep(800);
          if (gen !== token) return;
          continue;
        }
        const stop = await dispatch(cmd, token);
        if (stop || gen !== token) return;
        continue;
      }

      if (out.kind === 'nomatch' || out.kind === 'error') {
        retries += 1;
        if (retries >= MAX_LISTEN_RETRIES) {
          // Rule 2: fall back to a safe state with a touch hint.
          setState(States.IDLE, 'microfono non affidabile — usa i pulsanti', 'error');
          loopRunning = false;
          ui.setPlaying(false);
          return;
        }
        setState(States.RECOVERING, `non ho sentito (${out.kind}) — riprovo`);
        await sleep(600);
        if (gen !== token) return;
        continue;
      }

      if (out.kind === 'giveup') {
        setState(States.IDLE, 'microfono muto (bug iOS?) — usa i pulsanti', 'error');
        loopRunning = false;
        ui.setPlaying(false);
        return;
      }
    }
  }

  /** Apply a parsed command. Returns true when the loop must end (stop/exit). */
  async function dispatch(cmd, token) {
    switch (cmd.intent) {
      case 'start-lesson': {
        const n = cmd.arg || 0;
        // arg 0 ("inizia" without a number) → restart the current lesson
        // (fallback: the first one, e.g. on the home screen).
        const idx = n >= 1 ? n - 1 : (ui.getCurrentLessonIndex() ?? 0);
        if (idx >= ui.getLessonCount()) {
          await tts.speakIt('lezione non trovata');
          return false;
        }
        openLesson(idx); // bumps gen: the old loop exits by token
        return false;
      }
      case 'stop':
      case 'exit':
        fullStop();
        return true;
      case 'repeat':
        // Loop continues and re-speaks the current item.
        return false;
      case 'next':
        ui.nextItem();
        tts.cancelSpeech();
        return false;
      case 'previous':
        ui.prevItem();
        tts.cancelSpeech();
        return false;
      case 'slower':
        tts.setRate(0.75);
        await tts.speakIt('velocità lenta');
        return false;
      case 'normal':
        tts.setRate(1.0);
        await tts.speakIt('velocità normale');
        return false;
      case 'help':
        await tts.speakIt(HELP_TEXT_IT);
        return false;
      default:
        return false;
    }
  }

  function openLesson(index) {
    gen += 1;
    tts.cancelSpeech();
    rec.abortRecognition();
    ui.openLesson(index);
    runLoop(gen);
  }

  /** Full stop: silence everything, → IDLE. Voice and buttons share this. */
  function fullStop() {
    gen += 1;
    loopRunning = false;
    tts.cancelSpeech();
    rec.abortRecognition();
    ui.setListening?.(false);
    ui.setPlaying(false);
    setState(States.IDLE, 'in pausa — tocca ▶ o di\' un comando');
  }

  return {
    /** State name (for tests/diagnostics). */
    getState: () => state,
    isActive,
    /** Open lesson `index` (0-based) and run the loop. */
    openLesson,
    /** Play/pause button: resume the loop or full stop. */
    togglePlay() {
      if (isActive() || loopRunning) { fullStop(); return; }
      if (!ui.getCurrentItem()) { setState(States.IDLE, 'apri prima una lezione', 'error'); return; }
      gen += 1;
      runLoop(gen);
    },
    /** Big ⏮/⏭ buttons. */
    manualNav(dir) {
      if (!ui.getCurrentItem()) return;
      if (isActive() || loopRunning) {
        // Loop is running: change the item and let it speak the new one.
        if (dir === 'next') ui.nextItem(); else ui.prevItem();
        tts.cancelSpeech();
      } else {
        // Idle: move and speak the item once, without the listening loop.
        if (dir === 'next') ui.nextItem(); else ui.prevItem();
        tts.cancelSpeech();
        tts.speakJa(ui.getCurrentItem().ja);
      }
    },
    /**
     * Home-screen voice button: listen once for "inizia la lezione N"
     * (or a bare number). Mic permission needs a user gesture on iOS, so this
     * is triggered by the tap on 🎤 (plan §3.3 rule 4: voice is additive).
     */
    async startVoiceFromHome() {
      const token = ++gen;
      tts.cancelSpeech();
      rec.abortRecognition();
      if (!rec.isRecognitionAvailable()) {
        ui.setStatus('riconoscimento vocale non disponibile', 'error');
        return;
      }
      setState(States.LISTENING, 'di\' «inizia la lezione uno»', 'listening');
      const out = await new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        rec.startRecognition({
          onResult: (t) => done({ kind: 'result', text: t }),
          onNomatch: () => done({ kind: 'nomatch' }),
          onError: (code) => done({ kind: 'error', code }),
          onGiveUp: () => done({ kind: 'giveup' }),
        });
      });
      if (gen !== token) return;
      await rec.stopRecognition();
      const cmd = out.kind === 'result' ? parseCommand(out.text) : null;
      if (cmd?.intent === 'start-lesson' && cmd.arg >= 1 && cmd.arg <= ui.getLessonCount()) {
        openLesson(cmd.arg - 1);
      } else {
        setState(States.IDLE, out.kind === 'result'
          ? `non ho capito «${out.text}» — tocca una lezione`
          : 'non ho sentito — tocca una lezione', out.kind === 'result' ? 'idle' : 'error');
      }
    },
    /** Feed a transcript from outside (tests / future push-to-talk). */
    async handleTranscript(text) {
      const cmd = parseCommand(text);
      if (cmd) await dispatch(cmd, gen);
      return cmd;
    },
    fullStop,
  };
}