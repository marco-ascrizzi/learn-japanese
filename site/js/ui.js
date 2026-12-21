// ui.js — rendering of lesson card, status line, big buttons (plan.md §3.2/§3.5).
//
// Phase 1 scope (checklist step 1): renders the lesson list and the lesson card
// from static JSON. The big buttons and voice commands are wired in step 4
// (plan.md §5) — here they exist but are inert placeholders.

import { loadLessons, saveProgress } from './lesson-store.js';

let lessons = [];
let currentLesson = null;
let currentItem = 0;
let lessonTapHandler = null; // set by app.js → state machine

export async function init() {
  lessons = await loadLessons();
  renderLessonList();
  renderAbout();
  showScreen('home');
}

function showScreen(name) {
  for (const s of document.querySelectorAll('.screen')) s.classList.add('hidden');
  document.getElementById(`screen-${name}`).classList.remove('hidden');
}

export function setStatus(text, kind = 'idle') {
  document.getElementById('status-text').textContent = text;
  const dot = document.getElementById('status-dot');
  dot.className = 'status-dot' + (kind === 'listening' ? ' listening' : kind === 'error' ? ' error' : '');
}

function renderLessonList() {
  const ul = document.getElementById('lesson-list');
  ul.textContent = '';
  lessons.forEach((lesson, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = `${i + 1}. ${lesson.title_it} (${lesson.items.length} frasi)`;
    btn.addEventListener('click', () => {
      if (lessonTapHandler) lessonTapHandler(i);
      else openLesson(i);
    });
    li.appendChild(btn);
    ul.appendChild(li);
  });
}

/** How many lessons are loaded (for voice "inizia la lezione N"). */
export function getLessonCount() {
  return lessons.length;
}

export function showHome() {
  showScreen('home');
}

/** Index of the open lesson in the loaded list, or null on the home screen. */
export function getCurrentLessonIndex() {
  return currentLesson ? lessons.indexOf(currentLesson) : null;
}

/** Mic activity flag on the status bar (diagnostics / styling hook). */
export function setListening(on) {
  document.getElementById('status-bar')?.toggleAttribute('data-listening', !!on);
  if (on) playListenChime();
}

// --------------------------------------------------------------- chime (ring)
// Short two-note "ring" played by the WebAudio API when the mic starts
// listening, so the user knows it is safe to talk (no audio file needed).
// Created lazily; every iOS/desktop browser supports AudioContext (modern
// Safari: webkitAudioContext fallback). Silent failure — the ring is a nicety,
// never a hard dependency (plan §3.3 rule 4: voice is additive).
let audioCtx = null;
export function playListenChime() {
  try {
    const Ctx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Ctx) return;
    audioCtx ??= new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t0 = audioCtx.currentTime;
    // two quick sine beeps: E5 → A5, ~90 ms each
    const notes = [
      { f: 659.25, t: 0 },
      { f: 880.0, t: 0.1 },
    ];
    for (const n of notes) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = n.f;
      gain.gain.setValueAtTime(0.0001, t0 + n.t);
      gain.gain.exponentialRampToValueAtTime(0.25, t0 + n.t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.t + 0.09);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t0 + n.t);
      osc.stop(t0 + n.t + 0.1);
    }
  } catch (e) {
    console.warn('[ui] chime not played:', e);
  }
}

/** Update the play/pause button glyph (state machine drives it). */
export function setPlaying(playing) {
  document.getElementById('btn-play').textContent = playing ? '⏸' : '▶';
}

/** Register the handler for lesson-list taps (app.js wires the state machine). */
export function onLessonTap(fn) {
  lessonTapHandler = fn;
}

export function openLesson(index) {
  currentLesson = lessons[index];
  currentItem = 0;
  document.getElementById('lesson-title').textContent = currentLesson.title_it;
  document.getElementById('lesson-instruction').textContent = currentLesson.prompt_it;
  renderItem();
  showScreen('lesson');
  saveProgress(currentLesson.id, 0);
}

function renderItem() {
  const item = currentLesson.items[currentItem];
  document.getElementById('item-ja').textContent = item.ja;
  document.getElementById('item-romaji').textContent = item.romaji ?? '';
  document.getElementById('item-it').textContent = item.it;
  document.getElementById('lesson-meta').textContent =
    `Lezione ${lessons.indexOf(currentLesson) + 1}/${lessons.length} · ` +
    `voce ${currentItem + 1}/${currentLesson.items.length}`;
}

/** Current lesson item { ja, romaji, it, ... }, or null on the home screen. */
export function getCurrentItem() {
  return currentLesson ? currentLesson.items[currentItem] : null;
}

export function nextItem() {
  if (!currentLesson) return;
  currentItem = (currentItem + 1) % currentLesson.items.length;
  renderItem();
  saveProgress(currentLesson.id, currentItem);
}

export function prevItem() {
  if (!currentLesson) return;
  currentItem = (currentItem - 1 + currentLesson.items.length) % currentLesson.items.length;
  renderItem();
  saveProgress(currentLesson.id, currentItem);
}

function renderAbout() {
  const box = document.getElementById('about-text');
  box.textContent = '';
  const seen = new Set();
  for (const lesson of lessons) {
    const p = document.createElement('p');
    p.textContent = lesson.attribution ?? '';
    box.appendChild(p);
    for (const item of lesson.items) {
      const src = item.source;
      if (!src || seen.has(src.source + (src.sentence_id ?? src.url))) continue;
      const lic = src.license_url
        ? `<a href="${src.license_url}">${src.license}</a>`
        : src.license;
      if (src.source === 'tatoeba') {
        seen.add(src.source + src.sentence_id);
        const a = document.createElement('p');
        a.innerHTML =
          `Tatoeba, frase <a href="https://tatoeba.org/en/sentences/show/${src.sentence_id}">` +
          `#${src.sentence_id}</a>${src.owner ? ` (autore: ${src.owner})` : ''} — ${lic}.`;
        box.appendChild(a);
      } else if (src.source === 'japaneseness' && !seen.has('japaneseness')) {
        seen.add('japaneseness');
        const a = document.createElement('p');
        a.innerHTML =
          `Vocabolario: <a href="${src.url}">japaneseness.com</a> — set «${src.set}», ${lic}.`;
        box.appendChild(a);
      }
    }
  }
  document.getElementById('btn-about').addEventListener('click', () => showScreen('about'));
}
