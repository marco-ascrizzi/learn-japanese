// app.js — bootstrap, screen router, button wiring (plan.md §3.2, §5 step 4).
//
// Voice actions and big buttons share the same state machine (plan §3.3 rule 4:
// voice is additive, never the only path). GUARD_PAUSE / watchdog live in
// speech/recognition.js + state-machine.js (plan §3.3).

import * as ui from './ui.js';
import { loadProgress } from './lesson-store.js';
import { initTts, warmUpSpeech } from './speech/tts.js';
import { createStateMachine } from './state-machine.js';

const sm = createStateMachine();

async function main() {
  try {
    await ui.init();
    initTts(); // step 2: voice resolution + fallback banner (js/speech/tts.js)

    const progress = loadProgress();
    if (progress?.lessonId) {
      ui.setStatus(`ultima lezione ${progress.lessonId}`);
    }

    // Lesson list taps: open + run the lesson loop (state machine).
    ui.onLessonTap((index) => { warmUpSpeech(); sm.openLesson(index); });

    // Big buttons on the lesson screen (plan §3.5).
    document.getElementById('btn-prev').addEventListener('click', () => sm.manualNav('prev'));
    document.getElementById('btn-next').addEventListener('click', () => sm.manualNav('next'));
    document.getElementById('btn-play').addEventListener('click', () => { warmUpSpeech(); sm.togglePlay(); });
    document.getElementById('btn-home').addEventListener('click', () => {
      sm.fullStop();
      ui.showHome();
    });

    // Home screen: one tap arms the mic for "inizia la lezione N"
    // (iOS needs a user gesture for the mic — plan §3.3 rule 4).
    document.getElementById('btn-voice').addEventListener('click', () => {
      // iOS Safari reportedly requires the FIRST speak() inside a tap gesture;
      // unlock TTS here so the async post-recognition speakJa() can play
      // (community workaround — see tts.js warmUpSpeech, not device-verified).
      warmUpSpeech();
      sm.startVoiceFromHome();
    });

    // If Safari is backgrounded, recognition likely stops (plan §5 test
    // script): on return, drop to IDLE with a touch hint instead of resuming.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && sm.isActive()) {
        sm.fullStop();
      }
    });
  } catch (err) {
    console.error(err);
    ui.setStatus('errore caricamento lezioni', 'error');
    document.getElementById('status-text').textContent = `errore: ${err.message}`;
  }
}

main();