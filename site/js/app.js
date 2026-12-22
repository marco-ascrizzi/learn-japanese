// app.js — starts everything and connects buttons to the state machine.

import * as ui from './ui.js';
import { loadState } from './lesson-store.js';
import { initTts, warmUpSpeech, setSlow } from './speech/tts.js';
import { initGrading, takeCodeFromUrl } from './speech/grading.js';
import { unlockAudio } from './audio.js';
import { createStateMachine } from './state-machine.js';

// Keep the screen on during a lesson: when the iPhone locks, Safari stops the
// microphone and the lesson pauses. Not essential, so failures are ignored.
let wakeLock = null;
let wantAwake = false;
async function keepAwake(on) {
  wantAwake = on;
  try {
    if (on && !wakeLock) {
      wakeLock = await navigator.wakeLock?.request('screen') ?? null;
      wakeLock?.addEventListener('release', () => { wakeLock = null; });
      if (!wantAwake) await wakeLock?.release();
    } else if (!on) {
      await wakeLock?.release();
    }
  } catch { /* low battery, unsupported */ }
}

const sm = createStateMachine({ keepAwake });

/** Every tap also unlocks speech and audio (iOS requires a user gesture). */
function onTap(id, fn) {
  document.getElementById(id).addEventListener('click', () => {
    unlockAudio();
    if (!sm.isActive()) warmUpSpeech();
    fn();
  });
}

async function main() {
  takeCodeFromUrl();
  initTts();
  setSlow(loadState().slow);
  ui.onLessonTap((index, item) => {
    unlockAudio();
    warmUpSpeech();
    sm.open(index, item);
  });

  onTap('btn-voice', () => sm.listenFromHome());
  onTap('btn-play', () => sm.togglePlay());
  for (const [id, intent] of [['btn-prev', 'previous'], ['btn-next', 'next'], ['btn-repeat', 'repeat'],
    ['btn-practice', 'practice'], ['btn-again', 'repeat'], ['btn-next-lesson', 'next']]) {
    onTap(id, () => sm.press(intent));
  }
  onTap('btn-slow', () => sm.press(ui.isSlow() ? 'normal' : 'slower'));
  onTap('btn-back', () => sm.goHome());
  document.getElementById('btn-about').addEventListener('click', () => { sm.goHome(); ui.showAbout(); });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && sm.isActive()) sm.pause();
  });

  await ui.init();
  initGrading();
}

main().catch((err) => {
  console.error(err);
  ui.setStatus(`errore: ${err.message}`, 'error');
});
