// lesson-store.js — loads lessons/*.json, tracks progress (plan.md §3.2).
//
// Lesson JSON schema (plan.md §2.2, forward-compatible with Phase 2 per §4):
// {
//   "id": "01-saluti",
//   "title_it": "...",
//   "prompt_it": "...",              // instructions read/shown to the user
//   "license": "CC BY-SA 4.0",       // license of THIS file (share-alike: Japaneseness material)
//   "attribution": "...",            // human-readable note for the about screen
//   "items": [
//     {
//       "ja": "...",
//       "romaji": "...",             // ours (Hepburn), not from the sources
//       "it": "...",                 // Italian gloss/translation
//       "expected_ja": "...",        // OPTIONAL, Phase 2 (pronunciation grading)
//       "expected_romaji": "...",    // OPTIONAL, Phase 2
//       "source": { ... }            // per-item attribution (plan.md §5 step 0)
//     }
//   ]
// }

const LESSON_FILES = [
  'lessons/01-saluti.json',
  'lessons/02-directions.json',
];

let cache = null;

export async function loadLessons() {
  if (cache) return cache;
  cache = await Promise.all(
    LESSON_FILES.map(async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`impossibile caricare ${url}: HTTP ${res.status}`);
      const lesson = await res.json();
      if (!lesson.id || !Array.isArray(lesson.items)) {
        throw new Error(`file lezione non valido: ${url}`);
      }
      return lesson;
    })
  );
  return cache;
}

// --- progress tracking (Phase 1: last lesson + item index, localStorage) ---

const PROGRESS_KEY = 'learn_japanese.progress';

export function saveProgress(lessonId, itemIndex) {
  try {
    localStorage.setItem(PROGRESS_KEY, JSON.stringify({ lessonId, itemIndex }));
  } catch {
    // private mode etc. — progress is non-essential, ignore
  }
}

export function loadProgress() {
  try {
    return JSON.parse(localStorage.getItem(PROGRESS_KEY)) ?? null;
  } catch {
    return null;
  }
}
