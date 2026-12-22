// lesson-store.js — loads the lessons and remembers progress and settings.
//
// To add a lesson: create lessons/<id>.json and add <id> to lessons/index.json.
// Item: { ja, romaji, it, expected_ja (text sent to grading), source (attribution) }.

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`impossibile caricare ${url}: HTTP ${res.status}`);
  return res.json();
}

export async function loadLessons() {
  const ids = await getJson('lessons/index.json');
  const results = await Promise.allSettled(ids.map((id) => getJson(`lessons/${id}.json`)));
  const lessons = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value.id && r.value.items?.length) lessons.push(r.value);
    else console.error('[lessons] skipped:', r.reason ?? 'invalid file');
  }
  if (!lessons.length) throw new Error('nessuna lezione disponibile');
  return lessons;
}

const KEY = 'learn_japanese.progress';
const EMPTY = { last: null, seen: {}, slow: false, practice: false };

/** { last: {lessonId, item} | null, seen: {lessonId: items reached}, slow, practice } */
export function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    // Phase-1 format was { lessonId, itemIndex }.
    if (s?.lessonId) return { ...EMPTY, seen: {}, last: { lessonId: s.lessonId, item: s.itemIndex ?? 0 } };
    return { ...EMPTY, ...s, seen: { ...s?.seen } };
  } catch {
    return { ...EMPTY, seen: {} };
  }
}

export function saveState(patch) {
  const s = { ...loadState(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode: not essential */ }
  return s;
}
