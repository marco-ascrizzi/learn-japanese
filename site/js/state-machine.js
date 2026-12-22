// state-machine.js — the lesson loop:
//
//   speak Italian, then Japanese → guard pause → listen for a command → repeat
//
// With «Pronuncia» on, a pronunciation turn follows the phrase: record (commands
// are heard too) → check. Good: next phrase. Otherwise: record again, until it is
// good or the user says a command. Without the check: play back, then listen.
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
import { assess, grade, verdict, VERDICT_IT, isGradingEnabled } from './speech/grading.js';
import { playChime, playSamples, stopPlayback } from './audio.js';

/** Milliseconds. guard = 2 s was tuned by the user on the iPhone. */
export const timing = { guard: 2000, tts: 15000, relisten: 300, notice: 1200, transcript: 1000, listen: rec.LISTEN_TIMEOUT_MS };

const MAX_SILENCES = 4;
const DENIED = new Set(['not-allowed', 'service-not-allowed']);
const SILENT_TEXT = 'non ti sento più: tocca il sole per riprendere';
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
    let again = false; // record once more without reading the phrase again

    while (live()) {
      await rec.stopRecognition();
      if (!live()) return;

      if (speak || again) {
        const { ok = true, cmd, next } = again ? await practiceTurn(ui.getCurrentItem(), token) : await present(token);
        if (!live()) return;
        again = false;
        if (cmd) { silences = 0; speak = await dispatch(cmd); continue; }
        if (next === 'good') { silences = 0; speak = await dispatch({ intent: 'next' }); continue; }
        if (next === 'again') { silences = 0; again = true; speak = false; continue; }
        if (next === 'silence') {
          silences += 1;
          if (silences >= MAX_SILENCES) { idle(SILENT_TEXT); return; }
          speak = silences % 2 === 0;
          again = !speak;
          continue;
        }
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
        if (silences >= MAX_SILENCES) { idle(SILENT_TEXT); return; }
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

  /** Speak the translation and the phrase (or the end-of-lesson message).
   *  → { ok: was it audible, and what practiceTurn() returned, if it ran } */
  async function present(token) {
    if (ui.isFinished()) {
      setState('SPEAKING', 'lezione finita', 'speaking');
      const said = await say(tts.speakIt(ui.hasNextLesson()
        ? 'Lezione finita. Di\' prossima per continuare, o ripeti per rifarla.'
        : 'Hai finito tutte le lezioni. Di\' ripeti per rifare questa, o esci.'));
      return { ok: said === 'end' };
    }
    const item = ui.getCurrentItem();
    ui.clearFeedback();
    setState('SPEAKING', 'ascolta', 'speaking');
    await say(tts.speakIt(item.it));
    if (gen !== token) return { ok: false };
    const ok = (await say(tts.speakJa(item.ja, item.romaji))) === 'end';
    if (gen !== token) return { ok };
    if (!ok) ui.setStatus('audio non disponibile', 'error');
    return { ok, ...(ui.isPractice() ? await practiceTurn(item, token) : {}) };
  }

  /** Listen for a command while recording. The probe on the target iPhone showed
   *  that both can use the mic at once (logs/iphone-capture-probe.json); if
   *  recognition fails, the recording simply goes on without it. */
  function listenWhileRecording(onCommand) {
    let interim = '';
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const heard = (text) => {
      const cmd = parseCommand(text);
      // Japanese misheard as Italian must not count: only short sentences, and
      // a lesson number needs the word "lezione" (はい、せい… can sound like "sei").
      const sure = cmd && text.trim().split(/\s+/).length <= 5 && (cmd.intent !== 'start-lesson' || /lezione/i.test(text));
      return sure ? cmd : null;
    };
    rec.startRecognition({
      onInterim: (t) => { interim = t; },
      onResult: (t) => { const cmd = heard(t); if (cmd) onCommand(); finish(cmd); },
      onNomatch: () => finish(null), onError: () => finish(null), onGiveUp: () => finish(null),
    }, { timeoutMs: timing.listen });
    /** The command said, if any; waits briefly for a late transcript. */
    return () => Promise.race([done, sleep(timing.transcript).then(() => heard(interim))]);
  }

  /** Record the user's repetition, then check it or play it back.
   *  → { cmd } if the user said a command instead, { next: 'good' | 'again' |
   *  'silence' }, or {} when the usual listening turn should follow. */
  async function practiceTurn(item, token) {
    const live = () => gen === token;
    if (!isRecorderAvailable()) { ui.setStatus('registrazione non disponibile', 'error'); return {}; }
    setState('GUARD', 'un attimo…');
    await sleep(timing.guard); // recognition needs the pause after speech
    if (!live()) return {};
    const abort = (recording = new AbortController());
    let take;
    let command = async () => null;
    setState('RECORDING', 'preparo il microfono…');
    try {
      take = await recordAnswer({
        signal: abort.signal,
        onReady: () => {
          if (!live()) return;
          setState('RECORDING', 'ora ripeti tu', 'listening');
          playChime();
          if (rec.isRecognitionAvailable()) command = listenWhileRecording(() => abort.abort());
        },
      });
    } catch (err) {
      if (live()) { ui.setStatus(err?.name === 'NotAllowedError' ? DENIED_TEXT : 'registrazione non riuscita', 'error'); await sleep(timing.notice); }
      return {};
    }
    if (!live()) return {};
    const cmd = await command();
    if (!live()) return {};
    await rec.stopRecognition();
    if (!live()) return {};
    if (cmd) return { cmd };
    if (take.reason !== 'speech-end' && take.reason !== 'max') {
      ui.setStatus('non ti ho sentito');
      await sleep(timing.notice);
      return { next: 'silence' };
    }

    const playBack = async () => {
      setState('SPEAKING', 'riascoltati', 'speaking');
      await playSamples(take.samples, TARGET_RATE);
      return {};
    };
    if (!isGradingEnabled()) return playBack();

    setState('GRADING', 'controllo la pronuncia…');
    let result;
    try {
      result = await assess(encodeWav(take.samples), item.words);
    } catch (err) {
      if (!live()) return {};
      ui.setStatus(`controllo non riuscito: ${err.message}`, 'error');
      await sleep(timing.notice);
      return live() ? playBack() : {};
    }
    if (!live()) return {};
    if (!result.heard) { // only noise
      ui.setStatus('non ho sentito parole');
      await sleep(timing.notice);
      return { next: 'silence' };
    }
    ui.showFeedback(result);
    const v = verdict(result);
    setState('SPEAKING', `ho sentito: ${result.heard}`, 'speaking');
    await say(tts.speakIt(`${VERDICT_IT[v]}.`));
    // Say again, in Japanese, the two weakest words; if all was wrong, the phrase.
    const weak = result.words.filter((w) => grade(w.score) !== 'good').sort((a, b) => a.score - b.score);
    if (v === 'bad') { if (live()) await say(tts.speakJa(item.ja, item.romaji)); }
    else if (v === 'fair' && weak.length) {
      if (live()) await say(tts.speakIt('Attenzione a:'));
      for (const w of weak.slice(0, 2)) if (live()) await say(tts.speakJa(w.word));
    }
    return { next: v === 'good' ? 'good' : 'again' };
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
      let { cmd, next } = await present(token);
      while (gen === token && (cmd || next === 'again')) {
        if (cmd) await dispatch(cmd);
        if (gen !== token) return;
        ({ cmd, next } = cmd ? await present(token) : await practiceTurn(ui.getCurrentItem(), token));
      }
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
