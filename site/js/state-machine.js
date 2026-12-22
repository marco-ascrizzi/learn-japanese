// state-machine.js — the lesson loop:
//
//   speak the phrase → (pronunciation turn: record → grade or play back)
//   → guard pause → listen for a command → repeat
//
// Rules, learned on the real iPhone (archived.md §3.3, §8):
// 1. One audio actor at a time: the mic is released before speaking, and a
//    guard pause separates speech from the next recognition start.
// 2. Every wait has a timeout: the known iOS failure is silence, not an error.
// 3. Each run has a generation number. Any user action bumps it, and older runs
//    notice and stop touching the screen or the audio.
// 4. Everything voice can do also has a button.

import * as ui from './ui.js';
import * as tts from './speech/tts.js';
import * as rec from './speech/recognition.js';
import { parseCommand, HELP_TEXT_IT } from './speech/commands.js';
import { recordAnswer, isRecorderAvailable, encodeWav, TARGET_RATE } from './speech/recorder.js';
import { assess, grade, isGradingEnabled } from './speech/grading.js';
import { playChime, playSamples, stopPlayback } from './audio.js';

/** Milliseconds. guard = 2 s was tuned by the user on the iPhone. */
export const timing = { guard: 2000, tts: 15000, relisten: 300, notice: 1200, listen: rec.LISTEN_TIMEOUT_MS };

const MAX_SILENCES = 4;
const DENIED = new Set(['not-allowed', 'service-not-allowed']);
const DENIED_TEXT = 'microfono bloccato: controlla il permesso in Safari e che Dettatura sia attiva';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createStateMachine({ keepAwake = () => {} } = {}) {
  let gen = 0;
  let state = 'IDLE'; // IDLE | SPEAKING | RECORDING | GRADING | GUARD | LISTENING
  let looping = false; // false also while a button reads one phrase during a pause
  let recording = null; // AbortController of the recording in progress

  const setState = (s, text, kind) => { state = s; ui.setStatus(text, kind); };

  /** Silence everything and invalidate the running loop. */
  function halt() {
    gen += 1;
    recording?.abort();
    recording = null;
    stopPlayback();
    tts.cancelSpeech();
    rec.abortRecognition();
    return gen;
  }

  function idle(text = 'in pausa: tocca il sole per riprendere', kind = 'idle') {
    halt();
    looping = false;
    keepAwake(false);
    ui.setPlaying(false);
    setState('IDLE', text, kind);
  }

  function run() {
    const token = halt();
    looping = true;
    keepAwake(true);
    ui.setPlaying(true);
    loop(token).catch((err) => {
      console.error(err);
      if (gen === token) idle('qualcosa è andato storto: tocca il sole per riprovare', 'error');
    });
  }

  /** Speak with a timeout (rule 2). */
  async function say(promise) {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r('timeout'), timing.tts); });
    const result = await Promise.race([promise, late]);
    clearTimeout(timer);
    if (result === 'timeout') tts.cancelSpeech();
    return result;
  }

  function listen() {
    return new Promise((resolve) => {
      setState('LISTENING', 'ti ascolto', 'listening');
      playChime();
      rec.startRecognition({
        onInterim: (t) => ui.setStatus(`«${t}»`, 'listening'),
        onResult: (text) => resolve({ kind: 'result', text }),
        onNomatch: () => resolve({ kind: 'silence' }),
        onError: (code) => resolve({ kind: DENIED.has(code) ? 'denied' : 'silence' }),
        onGiveUp: () => resolve({ kind: 'dead' }),
      }, { timeoutMs: timing.listen });
    });
  }

  async function loop(token) {
    const live = () => gen === token;
    let silences = 0;
    let speak = true;

    while (live()) {
      await rec.stopRecognition();
      if (!live()) return;

      if (speak) {
        const ok = await present(token);
        if (!live()) return;
        if (!rec.isRecognitionAvailable()) {
          idle('comandi vocali non disponibili qui: usa i pulsanti');
          return;
        }
        if (!ok) await sleep(timing.notice);
        if (!live()) return;
        setState('GUARD', 'un attimo…');
        await sleep(timing.guard);
      } else {
        await sleep(timing.relisten);
      }
      if (!live()) return;

      const heard = await listen();
      if (!live()) return;

      if (heard.kind === 'denied') { idle(DENIED_TEXT, 'error'); return; }
      if (heard.kind === 'dead') { idle('il microfono non risponde: usa i pulsanti', 'error'); return; }
      if (heard.kind === 'silence') {
        silences += 1;
        if (silences >= MAX_SILENCES) { idle('non ti sento più: tocca il sole per riprendere'); return; }
        speak = silences % 2 === 0; // read the phrase again every second silence
        continue;
      }

      silences = 0;
      const cmd = parseCommand(heard.text);
      if (!cmd) {
        // Usually the user repeating the Japanese phrase: keep listening.
        ui.setStatus(`«${heard.text}» non è un comando`);
        await sleep(timing.notice);
        speak = false;
        continue;
      }
      await rec.stopRecognition();
      if (!live()) return;
      speak = await dispatch(cmd);
    }
  }

  /** Speak the current phrase (or the end-of-lesson message). False if silent. */
  async function present(token) {
    if (ui.isFinished()) {
      setState('SPEAKING', 'lezione finita', 'speaking');
      return (await say(tts.speakIt(ui.hasNextLesson()
        ? 'Lezione finita. Di\' prossima per continuare, o ripeti per rifarla.'
        : 'Hai finito tutte le lezioni. Di\' ripeti per rifare questa, o esci.'))) === 'end';
    }
    const item = ui.getCurrentItem();
    ui.clearFeedback();
    setState('SPEAKING', 'ascolta', 'speaking');
    const spoken = (await say(tts.speakJa(item.ja, item.romaji))) === 'end';
    if (gen !== token) return spoken;
    if (!spoken) ui.setStatus('audio non disponibile', 'error');
    if (ui.isPractice()) await practiceTurn(item, token);
    return spoken;
  }

  /** Record the user's repetition, then grade it or play it back. */
  async function practiceTurn(item, token) {
    const live = () => gen === token;
    if (!isRecorderAvailable()) { ui.setStatus('registrazione non disponibile', 'error'); return; }
    const abort = (recording = new AbortController());
    let take;
    setState('RECORDING', 'preparo il microfono…');
    try {
      take = await recordAnswer({
        signal: abort.signal,
        onReady: () => {
          if (live()) { setState('RECORDING', 'ora ripeti tu', 'listening'); playChime(); }
        },
      });
    } catch (err) {
      if (live()) { ui.setStatus(err?.name === 'NotAllowedError' ? DENIED_TEXT : 'registrazione non riuscita', 'error'); await sleep(timing.notice); }
      return;
    }
    if (!live()) return;
    if (take.reason !== 'speech-end' && take.reason !== 'max') {
      ui.setStatus('non ti ho sentito');
      await sleep(timing.notice);
      return;
    }

    if (!isGradingEnabled()) {
      setState('SPEAKING', 'riascoltati', 'speaking');
      await playSamples(take.samples, TARGET_RATE);
      return;
    }

    setState('GRADING', 'valuto la pronuncia…');
    let result;
    try {
      result = await assess(encodeWav(take.samples), item.expected_ja ?? item.ja);
    } catch (err) {
      if (live()) { ui.setStatus(`valutazione non riuscita: ${err.message}`, 'error'); await sleep(timing.notice); }
      return;
    }
    if (!live()) return;
    if (result.status !== 'Success') {
      ui.setStatus('non ho capito la frase');
      await say(tts.speakIt('Non ho capito. Riprova.'));
      return;
    }
    ui.showFeedback(result);
    setState('SPEAKING', `pronuncia: ${result.score} su 100`, 'speaking');
    const praise = { good: 'Ottimo', fair: 'Abbastanza bene', bad: 'Da ripetere' }[grade(result.score)];
    await say(tts.speakIt(`${praise}: ${result.score} su cento.`));
    const weak = result.words.filter((w) => w.error !== 'Insertion' && (w.error !== 'None' || grade(w.score) === 'bad'));
    if (live() && weak.length && weak.length < result.words.length) {
      await say(tts.speakIt('Attenzione a:'));
      for (const w of weak.slice(0, 2)) if (live()) await say(tts.speakJa(w.word));
    }
  }

  /** Apply a command. Returns whether the loop should speak the phrase again:
   *  true after anything spoken, so that the guard pause is respected. */
  async function dispatch({ intent, arg }) {
    switch (intent) {
      case 'start-lesson': {
        const index = arg ? arg - 1 : ui.getLessonIndex();
        if (index < ui.getLessonCount()) { open(index); return true; }
        await say(tts.speakIt(`La lezione ${arg} non c'è.`));
        return true;
      }
      case 'next-lesson': return changeLesson(1);
      case 'previous-lesson': return changeLesson(-1);
      case 'next':
        if (ui.isFinished()) return changeLesson(1);
        ui.nextItem();
        return true;
      case 'previous': ui.prevItem(); return true;
      case 'repeat':
        if (ui.isFinished()) open(ui.getLessonIndex());
        return true;
      case 'slower': setSlow(true); return true;
      case 'normal': setSlow(false); return true;
      case 'practice': ui.setPractice(!ui.isPractice()); return true;
      case 'help':
        setState('SPEAKING', 'comandi', 'speaking');
        await say(tts.speakIt(HELP_TEXT_IT));
        return true;
      case 'stop': idle(); return false;
      case 'exit': goHome(); return false;
      default: return false;
    }
  }

  async function changeLesson(step) {
    const index = ui.getLessonIndex() + step;
    if (index >= 0 && index < ui.getLessonCount()) { open(index); return true; }
    await say(tts.speakIt('Non ci sono altre lezioni.'));
    return true;
  }

  function setSlow(slow) {
    ui.setSlow(slow);
    tts.setSlow(slow);
  }

  function open(index, item = 0) {
    halt();
    ui.openLesson(index, item);
    run();
  }

  function goHome() {
    idle('pronto');
    ui.showHome();
  }

  return {
    getState: () => state,
    isActive: () => state !== 'IDLE',
    open,
    goHome,
    pause: () => idle(),
    togglePlay() { if (looping) idle(); else run(); },
    /** Buttons: same commands as voice. During a lesson the loop restarts on the
     *  new phrase; while paused the phrase is read once and the mic stays off. */
    async press(intent) {
      if (!ui.getCurrentItem() && !ui.isFinished()) return;
      const token = halt();
      await dispatch({ intent });
      if (gen !== token) return; // dispatch already started something else
      if (looping) { run(); return; }
      await present(token);
      if (gen === token) idle();
    },
    /** Home screen: listen once for "lezione N" or "riprendi". */
    async listenFromHome() {
      if (state !== 'IDLE') { idle('pronto'); return; }
      const token = halt();
      if (!rec.isRecognitionAvailable()) {
        ui.setStatus('comandi vocali non disponibili qui: tocca una lezione', 'error');
        return;
      }
      const heard = await listen();
      if (gen !== token) return;
      await rec.stopRecognition();
      if (gen !== token) return;
      const cmd = heard.kind === 'result' ? parseCommand(heard.text) : null;
      const resume = ui.getResumePoint();
      if (cmd?.intent === 'start-lesson' && (cmd.arg || 1) <= ui.getLessonCount()) open((cmd.arg || 1) - 1);
      else if (cmd?.intent === 'next' && resume) open(resume.index, resume.item);
      else if (heard.kind === 'denied') idle(DENIED_TEXT, 'error');
      else if (heard.kind === 'result') idle(`«${heard.text}»: non ho capito, tocca una lezione`);
      else idle('non ti ho sentito: riprova o tocca una lezione');
    },
  };
}
