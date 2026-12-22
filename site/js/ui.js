// ui.js — everything that touches the page: screens, lesson card, status, feedback.

import { loadLessons, loadState, saveState } from './lesson-store.js';
import { grade, verdict, VERDICT_IT } from './speech/grading.js';

const $ = (id) => document.getElementById(id);
const KANJI = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

let lessons = [];
let state = loadState();
let lesson = null;
let item = 0; // equal to lesson.items.length when the lesson is finished
let lessonTap = () => {};

/** Create an element: el('p', { className }, 'text', child, …) */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const ja = (tag, className, text) => el(tag, { className, lang: 'ja' }, text);

export async function init() {
  lessons = await loadLessons();
  renderAbout();
  renderToggles();
  showHome();
}

export const onLessonTap = (fn) => { lessonTap = fn; };

// ------------------------------------------------------------------ screens

function show(name) {
  document.body.dataset.screen = name;
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== `screen-${name}`;
  $('btn-back').hidden = name === 'home';
  scrollTo(0, 0);
}

export function showHome() {
  lesson = null;
  renderHome();
  show('home');
}

export const showAbout = () => show('about');

function renderHome() {
  $('lesson-list').replaceChildren(...lessons.map((l, i) => {
    const seen = Math.min(state.seen[l.id] ?? 0, l.items.length);
    const done = seen === l.items.length;
    const bar = el('span', { className: 'bar' });
    bar.style.setProperty('--done', seen / l.items.length);
    const btn = el('button', { type: 'button', className: 'lesson' },
      ja('span', 'num', KANJI[i] ?? String(i + 1)),
      el('span', { className: 'names' },
        el('span', { className: 'name' }, l.title_it),
        ja('span', 'name-ja', l.title_ja ?? '')),
      el('span', { className: 'count' }, done ? 'fatta' : `${seen}/${l.items.length}`),
      bar);
    btn.setAttribute('aria-label',
      `Lezione ${i + 1}: ${l.title_it}, ${done ? 'completata' : `${seen} frasi su ${l.items.length}`}`);
    btn.addEventListener('click', () => lessonTap(i, 0));
    return el('li', {}, btn);
  }));

  const resume = getResumePoint();
  $('btn-resume').hidden = !resume;
  if (resume) {
    const l = lessons[resume.index];
    $('btn-resume').replaceChildren(
      el('span', { className: 'resume-label' }, `Riprendi ${l.title_it}, frase ${resume.item + 1}`),
      ja('span', 'resume-ja', l.items[resume.item].ja));
    $('btn-resume').onclick = () => lessonTap(resume.index, resume.item);
  }
}

/** Where the last unfinished lesson was left, or null. */
export function getResumePoint() {
  const index = lessons.findIndex((l) => l.id === state.last?.lessonId);
  const at = state.last?.item ?? 0;
  return index >= 0 && at > 0 && at < lessons[index].items.length ? { index, item: at } : null;
}

// ------------------------------------------------------------------- lesson

export const getLessonCount = () => lessons.length;
export const getLessonIndex = () => Math.max(0, lessons.indexOf(lesson));
export const hasNextLesson = () => getLessonIndex() + 1 < lessons.length;
export const isFinished = () => !!lesson && item >= lesson.items.length;
export const getCurrentItem = () => lesson?.items[item] ?? null;

export function openLesson(index, at = 0) {
  lesson = lessons[index];
  $('lesson-title').textContent = lesson.title_it;
  $('steps').replaceChildren(...lesson.items.map(() => el('li')));
  show('lesson');
  goTo(at);
}

export const nextItem = () => goTo(item + 1);
export const prevItem = () => goTo(Math.max(0, item - 1));

function goTo(at) {
  item = Math.min(at, lesson.items.length);
  const reached = isFinished() ? item : item + 1;
  state = saveState({
    last: { lessonId: lesson.id, item },
    seen: { ...state.seen, [lesson.id]: Math.max(state.seen[lesson.id] ?? 0, reached) },
  });
  clearFeedback();
  [...$('steps').children].forEach((li, i) => {
    li.className = i < item ? 'past' : i === item ? 'now' : '';
  });
  $('card').hidden = isFinished();
  $('done').hidden = !isFinished();
  if (isFinished()) {
    $('lesson-count').textContent = 'finita';
    $('btn-next-lesson').hidden = !hasNextLesson();
    if (hasNextLesson()) $('btn-next-lesson').textContent = `Vai a ${lessons[getLessonIndex() + 1].title_it}`;
    return;
  }
  const it = getCurrentItem();
  $('lesson-count').textContent = `${item + 1} di ${lesson.items.length}`;
  $('item-ja').textContent = it.ja;
  $('item-ja').dataset.size = it.ja.length > 12 ? 'long' : it.ja.length > 7 ? 'medium' : 'short';
  $('item-romaji').textContent = it.romaji ?? '';
  $('item-it').textContent = it.it;
}

// ------------------------------------------------------- status and settings

/** kind: 'idle' | 'speaking' | 'listening' | 'error' — also drives the sun. */
export function setStatus(text, kind = 'idle') {
  $('status-text').textContent = text;
  document.body.dataset.phase = kind;
}

export function setPlaying(playing) {
  document.body.toggleAttribute('data-playing', playing);
  $('btn-play').setAttribute('aria-label', playing ? 'Pausa' : 'Avvia');
}

export const isSlow = () => state.slow;
export const isPractice = () => state.practice;
export function setSlow(slow) { state = saveState({ slow }); renderToggles(); }
export function setPractice(practice) { state = saveState({ practice }); renderToggles(); }

function renderToggles() {
  $('btn-slow').setAttribute('aria-pressed', state.slow);
  $('btn-practice').setAttribute('aria-pressed', state.practice);
}

// ----------------------------------------------------------------- feedback

export function clearFeedback() {
  $('feedback').hidden = true;
}

/** result = { score, words: [{ word, score, heard }] } from /assess.
 *  Under each word that was not perfect: the sounds that were heard. */
export function showFeedback(result) {
  const v = verdict(result);
  $('verdict').textContent = VERDICT_IT[v];
  $('verdict').className = `verdict ${v}`;
  $('words').replaceChildren(...result.words.map((w) => el('li', { className: grade(w.score) },
    ja('span', 'word', w.word),
    el('span', { className: 'heard' }, w.score === 100 ? '✓' : w.heard ? `«${w.heard}»` : 'non sentita'))));
  $('feedback').hidden = false;
}

// -------------------------------------------------------------- attribution

function renderAbout() {
  const link = (href, text) => el('a', { href, target: '_blank', rel: 'noopener' }, text);
  $('about-text').replaceChildren(...lessons.flatMap((l) => [
    el('h2', {}, l.title_it),
    el('p', {}, l.attribution ?? ''),
    el('ul', {}, ...l.items.map(({ ja: text, source: s }) => el('li', {},
      ja('span', '', text), ' ',
      link(s.url, s.source === 'tatoeba' ? `Tatoeba #${s.sentence_id}` : 'japaneseness.com'),
      s.owner ? ` di ${s.owner}, ` : ', ',
      link(s.license_url, s.license),
      s.note_it ? `. Nota: ${s.note_it}` : ''))),
  ]));
}
