// speech/grading.js — client of the Worker route /assess (worker/index.js).
//
// The route is protected by an access code. Open the site once as
//   https://…/#codice=IL-CODICE
// and the code is remembered on that device.

const CODE_KEY = 'learn_japanese.code';
let enabled = false;

export function takeCodeFromUrl() {
  const m = location.hash.match(/^#codice=(.+)$/);
  if (!m) return;
  try { localStorage.setItem(CODE_KEY, decodeURIComponent(m[1])); } catch { /* private mode */ }
  history.replaceState(null, '', location.pathname);
}

const headers = () => {
  let code = '';
  try { code = localStorage.getItem(CODE_KEY) ?? ''; } catch { /* private mode */ }
  return code ? { 'X-Access-Code': encodeURIComponent(code) } : {};
};

/** Ask the Worker whether grading is configured and our code is accepted. */
export async function initGrading() {
  try {
    const res = await fetch('/assess', { headers: headers() });
    enabled = res.ok && (await res.json()).enabled === true;
  } catch {
    enabled = false;
  }
  return enabled;
}

export const isGradingEnabled = () => enabled;

/** Check a WAV against the phrase (item.words) → { heard, score, words[] }. */
export async function assess(wav, words) {
  const res = await fetch(`/assess?words=${encodeURIComponent(words)}`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'audio/wav' },
    body: wav,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

/** Calibrated on 135 synthetic recordings (plan.md): a different phrase never
 *  got above 79, a Japanese voice is almost always above 90. */
export const grade = (score) => (score >= 90 ? 'good' : score >= 60 ? 'fair' : 'bad');

/** The whole phrase is good only if no single word is clearly off. */
export function verdict({ score, words }) {
  const g = grade(score);
  return g === 'good' && words.some((w) => w.score < 75) ? 'fair' : g;
}

export const VERDICT_IT = { good: 'Capito bene', fair: 'Quasi', bad: 'Riprova' };
